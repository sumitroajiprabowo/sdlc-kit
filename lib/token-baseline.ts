import fs from 'node:fs';
import path from 'node:path';
import { AGENT_FILES, COMMAND_FILES, DEFAULT_PACKAGE_ROOT, SKILL_NAMES } from './manifest.js';

export type BaselineKind = 'skill' | 'command' | 'agent' | 'reference';

export interface BaselineFile {
  path: string;
  kind: BaselineKind;
  /** Bytes the agent loads up-front: the YAML frontmatter block only. */
  alwaysBytes: number;
  /** Bytes of the whole file. */
  fullBytes: number;
}

export interface BaselineResult {
  files: BaselineFile[];
  alwaysTokens: number;
  fullTokens: number;
  /** alwaysBytes / fullBytes, 0..1. */
  ratio: number;
}

/** Ceiling for `alwaysTokens` of the shipped package; the budget test fails above it. */
export const TOKEN_BASELINE_BUDGET = 700;

const BYTES_PER_TOKEN = 4;

// Opening fence, optional body lines, closing fence on its own line (LF or CRLF, or end of file).
const FRONTMATTER = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??---[ \t]*(?:\r?\n|$)/;

export function frontmatterBytes(content: string): number {
  const match = FRONTMATTER.exec(content);
  return match ? Buffer.byteLength(match[0]) : 0;
}

function measureFile(root: string, rel: string, kind: BaselineKind): BaselineFile {
  const content = fs.readFileSync(path.join(root, rel), 'utf8');
  return {
    path: rel.split(path.sep).join('/'),
    kind,
    alwaysBytes: kind === 'reference' ? 0 : frontmatterBytes(content),
    fullBytes: Buffer.byteLength(content),
  };
}

function walkMarkdown(root: string, relDir: string): string[] {
  const abs = path.join(root, relDir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.join(relDir, entry.name);
    if (entry.isDirectory()) out.push(...walkMarkdown(root, rel));
    else if (entry.name.endsWith('.md')) out.push(rel);
  }
  return out.sort();
}

/** Measure what the package loads up-front (frontmatter) versus on demand (everything else). */
export function measureTokenBaseline(packageRoot: string = DEFAULT_PACKAGE_ROOT): BaselineResult {
  const files: BaselineFile[] = [];
  for (const skill of SKILL_NAMES) {
    files.push(measureFile(packageRoot, path.join('skills', skill, 'SKILL.md'), 'skill'));
    for (const ref of walkMarkdown(packageRoot, path.join('skills', skill, 'references'))) {
      files.push(measureFile(packageRoot, ref, 'reference'));
    }
  }
  for (const f of COMMAND_FILES) files.push(measureFile(packageRoot, path.join('commands', f), 'command'));
  for (const f of AGENT_FILES) files.push(measureFile(packageRoot, path.join('agents', f), 'agent'));

  const always = files.reduce((n, f) => n + f.alwaysBytes, 0);
  const full = files.reduce((n, f) => n + f.fullBytes, 0);
  return {
    files,
    alwaysTokens: Math.ceil(always / BYTES_PER_TOKEN),
    fullTokens: Math.ceil(full / BYTES_PER_TOKEN),
    ratio: full === 0 ? 0 : always / full,
  };
}

export function formatTokenBaseline(result: BaselineResult): string {
  const kinds: BaselineKind[] = ['skill', 'command', 'agent', 'reference'];
  const lines = ['Token baseline (estimate: bytes / 4)'];
  for (const kind of kinds) {
    const of = result.files.filter((f) => f.kind === kind);
    const always = Math.ceil(of.reduce((n, f) => n + f.alwaysBytes, 0) / BYTES_PER_TOKEN);
    const full = Math.ceil(of.reduce((n, f) => n + f.fullBytes, 0) / BYTES_PER_TOKEN);
    lines.push(`  ${kind.padEnd(10)} ${String(of.length).padStart(2)} file(s)  up-front ~${always}  full ~${full}`);
  }
  lines.push(
    `~${result.alwaysTokens} tokens loaded up-front vs ~${result.fullTokens} if everything were inlined (${(result.ratio * 100).toFixed(1)}% up-front)`,
  );
  return lines.join('\n');
}
