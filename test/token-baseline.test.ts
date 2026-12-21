import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { AGENT_FILES, COMMAND_FILES, SKILL_NAMES } from '../lib/manifest.js';
import {
  formatTokenBaseline,
  frontmatterBytes,
  measureTokenBaseline,
  TOKEN_BASELINE_BUDGET,
} from '../lib/token-baseline.js';

const tmpRoots: string[] = [];
after(() => {
  for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function fakePackage(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-baseline-'));
  tmpRoots.push(root);
  const write = (rel: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  };
  for (const skill of SKILL_NAMES) write(`skills/${skill}/SKILL.md`, '---\nname: x\n---\nbody\n');
  write(`skills/${SKILL_NAMES[0]}/references/deep/ref.md`, 'no frontmatter here\n');
  for (const f of COMMAND_FILES) write(`commands/${f}`, '---\ndescription: "d"\n---\nbody body\n');
  for (const f of AGENT_FILES) write(`agents/${f}`, '---\nname: a\n---\nbody\n');
  return root;
}

test('shipped package stays within the up-front token budget', () => {
  const result = measureTokenBaseline();
  assert.ok(
    result.alwaysTokens <= TOKEN_BASELINE_BUDGET,
    `up-front baseline ~${result.alwaysTokens} tokens exceeds budget ${TOKEN_BASELINE_BUDGET}; shorten frontmatter or raise TOKEN_BASELINE_BUDGET deliberately`,
  );
  assert.ok(result.fullTokens > result.alwaysTokens);
});

test('every shipped skill, command and agent has a measured frontmatter', () => {
  const { files } = measureTokenBaseline();
  for (const kind of ['skill', 'command', 'agent'] as const) {
    const expected =
      kind === 'skill' ? SKILL_NAMES.length : kind === 'command' ? COMMAND_FILES.length : AGENT_FILES.length;
    const of = files.filter((f) => f.kind === kind);
    assert.equal(of.length, expected, `${kind} count`);
    for (const f of of) assert.ok(f.alwaysBytes > 0, `${f.path} has no frontmatter`);
  }
  assert.ok(files.some((f) => f.kind === 'reference'));
});

test('measures exact bytes in a hermetic fake package root', () => {
  const result = measureTokenBaseline(fakePackage());
  const skill = result.files.find((f) => f.kind === 'skill');
  assert.equal(skill?.alwaysBytes, Buffer.byteLength('---\nname: x\n---\n'));
  assert.equal(skill?.fullBytes, Buffer.byteLength('---\nname: x\n---\nbody\n'));
  const ref = result.files.find((f) => f.kind === 'reference');
  assert.equal(ref?.path, `skills/${SKILL_NAMES[0]}/references/deep/ref.md`);
  assert.equal(ref?.alwaysBytes, 0);
  const sum = (key: 'alwaysBytes' | 'fullBytes'): number => result.files.reduce((n, f) => n + f[key], 0);
  assert.equal(result.alwaysTokens, Math.ceil(sum('alwaysBytes') / 4));
  assert.equal(result.fullTokens, Math.ceil(sum('fullBytes') / 4));
  assert.ok(result.ratio > 0 && result.ratio < 1);
});

test('formatTokenBaseline reports each kind and the up-front summary', () => {
  const out = formatTokenBaseline(measureTokenBaseline(fakePackage()));
  for (const kind of ['skill', 'command', 'agent', 'reference']) assert.match(out, new RegExp(kind));
  assert.match(out, /tokens loaded up-front vs/);
});

test('frontmatterBytes handles edge cases', () => {
  const bytes = Buffer.byteLength;
  assert.equal(frontmatterBytes('no frontmatter\n'), 0);
  assert.equal(frontmatterBytes('---\nname: x\nnever closed\n'), 0);
  assert.equal(frontmatterBytes('---\n---\nbody\n---\n'), bytes('---\n---\n'), 'empty frontmatter');
  assert.equal(frontmatterBytes('---\nname: x\n---'), bytes('---\nname: x\n---'), 'closing fence at EOF');
  assert.equal(frontmatterBytes('---\r\nname: x\r\n---\r\nbody'), bytes('---\r\nname: x\r\n---\r\n'), 'CRLF');
  assert.equal(
    frontmatterBytes('---\nname: x\n---foo\n----\n---\nbody'),
    bytes('---\nname: x\n---foo\n----\n---\n'),
    'fence-like lines',
  );
});
