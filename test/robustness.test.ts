import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { isSafeRelativeArtifact } from '../lib/check-run.js';
import { resolveSpawnCommand } from '../lib/cli-discovery.js';
import { readJsonFile, writeFileAtomic } from '../lib/fs-utils.js';
import { DEFAULT_PACKAGE_ROOT, loadManifest, MANIFEST_NAME } from '../lib/manifest.js';
import { handleMcpMessage, startMcpServer } from '../lib/mcp-server.js';
import { terminateChild } from '../lib/proc.js';
import { setupRoleWorktree } from '../lib/run-engine.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

// Keep git independent of the developer's global and system configuration.
const gitConfig = path.join(makeTempDir('sdlc-gitcfg-'), 'config');
fs.writeFileSync(gitConfig, '');
process.env.GIT_CONFIG_GLOBAL = gitConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const HOSTILE_ARGS = [
  'a" & echo INJECTED & "b',
  '%PATH% !x! ^ | < > ( )',
  'trailing backslash\\',
  'model_reasoning_effort="high"',
];

function initRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      stdio: 'ignore',
    });
  };
  git('init');
  git('commit', '--allow-empty', '-m', 'init');
}

test('resolveSpawnCommand leaves no unescaped cmd.exe metacharacter in .cmd shim arguments', () => {
  const spec = resolveSpawnCommand('C:\\npm\\tool.cmd', HOSTILE_ARGS, undefined, 'win32');
  const line = spec.args[3] ?? '';
  const argsPart = line.slice('""C:\\npm\\tool.cmd" '.length, -1);
  assert.equal(argsPart.replace(/\^./g, '').match(/[()%!"<>&|]/), null);
});

test('Windows .cmd shim receives hostile arguments verbatim', { skip: process.platform !== 'win32' }, () => {
  const dir = makeTempDir('sdlc-cmd-');
  fs.writeFileSync(path.join(dir, 'argv.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  const shim = path.join(dir, 'tool.cmd');
  fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "%~dp0argv.js" %*\r\n`);
  const spec = resolveSpawnCommand(shim, HOSTILE_ARGS);
  const res = spawnSync(spec.command, spec.args, { encoding: 'utf8', windowsVerbatimArguments: true });
  assert.deepEqual(JSON.parse(res.stdout), HOSTILE_ARGS);
});

test('MCP stdio frames Content-Length by bytes, even when a chunk splits a character', async () => {
  const proj = makeTempDir('sdlc-frame-');
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (d: Buffer) => {
    out += d.toString('utf8');
  });
  const done = startMcpServer({ cwd: proj, homeDir: proj, input, output });

  const frame = (id: number): Buffer => {
    const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'ping', params: { note: 'café 🚀' } });
    return Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, 'utf8');
  };
  const bytes = Buffer.concat([frame(1), frame(2)]);
  const cut = bytes.indexOf(Buffer.from('é')) + 1;
  input.write(bytes.subarray(0, cut));
  input.write(bytes.subarray(cut));
  input.write('not json\n{"jsonrpc":"2.0","id":3}\n');
  input.end();
  await done;

  const replies = out
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    replies.map((r) => r.error?.code ?? r.id),
    [1, 2, -32700, -32600],
  );
});

test('MCP tools reject paths outside the workspace and wrongly typed arguments', () => {
  const base = makeTempDir('sdlc-scope-');
  const repo = path.join(base, 'app');
  initRepo(repo);
  const sibling = path.join(base, 'app-backend');
  execFileSync('git', ['worktree', 'add', sibling, '-b', 'feat'], { cwd: repo, stdio: 'ignore' });
  const outside = path.join(base, 'elsewhere');
  fs.mkdirSync(outside);
  const ctx = { cwd: repo, homeDir: makeTempDir('sdlc-scope-home-'), packageRoot: DEFAULT_PACKAGE_ROOT };

  const call = (name: string, args: Record<string, unknown>): { isError?: boolean; text: string } => {
    const res = handleMcpMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      ctx,
    );
    const result = res?.result as { content: Array<{ text: string }>; isError?: boolean };
    return { ...(result.isError ? { isError: true } : {}), text: result.content[0]?.text ?? '' };
  };

  assert.match(call('sdlc_init_run', { taskDir: path.join(outside, 't'), force: true }).text, /outside the MCP/);
  assert.match(call('sdlc_inspect', { cwd: '..' }).text, /outside the MCP/);
  assert.equal(fs.existsSync(path.join(outside, 't')), false);
  assert.equal(call('sdlc_inspect', { cwd: sibling }).isError, undefined);
  assert.equal(call('sdlc_init_run', { taskDir: '.claude/tasks/demo' }).isError, undefined);
  assert.match(call('sdlc_prepare_step', { taskDir: '.' }).text, /Missing required argument "step"/);
  assert.match(call('sdlc_inspect', { cwd: { a: 1 } }).text, /must be a string/);
});

test('writeFileAtomic replaces content through symlinks and readJsonFile names corrupt files', () => {
  const dir = makeTempDir('sdlc-atomic-');
  const real = path.join(dir, 'real.json');
  const link = path.join(dir, 'link.json');
  fs.writeFileSync(real, '{}');
  const linked = process.platform !== 'win32';
  if (linked) fs.symlinkSync(real, link);

  writeFileAtomic(linked ? link : real, '{"a":1}');
  assert.deepEqual(readJsonFile(real), { a: 1 });
  if (linked) assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(
    fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')),
    [],
  );

  fs.writeFileSync(real, '{"a":');
  assert.throws(() => readJsonFile(real), /Invalid JSON in .*real\.json/);
});

test('worktree role names cannot escape the sibling directory, and drive paths are unsafe', () => {
  const repo = path.join(makeTempDir('sdlc-role-'), 'app');
  initRepo(repo);
  const home = makeTempDir('sdlc-role-home-');
  assert.throws(() => setupRoleWorktree(repo, 'x/../../foo', 'work', { homeDir: home }), /Invalid role name/);
  assert.equal(isSafeRelativeArtifact('C:foo'), false);
  assert.equal(isSafeRelativeArtifact('C:\\x'), false);
});

test('terminateChild escalates to SIGKILL when SIGTERM is ignored', {
  skip: process.platform === 'win32',
}, async () => {
  const child = spawn(process.execPath, [
    '-e',
    "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);",
  ]);
  await new Promise((resolve) => child.stdout.once('data', resolve));
  const exited = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
  terminateChild(child, 100);
  assert.equal(await exited, 'SIGKILL');
});

test('writeFileAtomic does not reuse a pre-planted predictable temp file', () => {
  const dir = makeTempDir('sdlc-atomic-tmp-');
  const target = path.join(dir, 'cfg.json');
  const planted = path.join(dir, `.cfg.json.${process.pid}.tmp`);
  fs.writeFileSync(planted, 'attacker');
  writeFileAtomic(target, '{"ok":true}');
  assert.deepEqual(readJsonFile(target), { ok: true });
  assert.equal(fs.readFileSync(planted, 'utf8'), 'attacker');
});

test('loadManifest rejects corrupt JSON and ignores malformed ownership records', () => {
  const home = makeTempDir('sdlc-manifest-');
  fs.mkdirSync(path.join(home, '.sdlc-kit'), { recursive: true });
  const file = path.join(home, MANIFEST_NAME);
  fs.writeFileSync(file, '{"files":');
  assert.throws(() => loadManifest(home), /Corrupt manifest/);

  const good = path.join(home, 'a.md');
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, files: { [good]: 'h', [`${home}/x/../notes.md`]: 'h', rel: 'h', bad: 3 } }),
  );
  const m = loadManifest(home);
  assert.deepEqual(Object.keys(m.files), [good]);
  assert.equal(m.version, null);

  fs.writeFileSync(file, JSON.stringify({ files: [] }));
  assert.deepEqual(loadManifest(home).files, {});
});

test('MCP stdio rejects oversized and malformed Content-Length frames and keeps serving', async () => {
  const proj = makeTempDir('sdlc-bigframe-');
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (d: Buffer) => {
    out += d.toString('utf8');
  });
  const done = startMcpServer({ cwd: proj, homeDir: proj, input, output });
  input.write('Content-Length: 999999999\r\n\r\n');
  input.write('Content-Length: abc\r\n\r\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n');
  input.end();
  await done;
  const replies = out
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(replies[0].error.code, -32600);
  assert.equal(replies[1].error.code, -32600);
  assert.equal(replies.at(-1).id, 9);
});

test('MCP stdio bounds an unterminated header and an oversized newline frame', async () => {
  const proj = makeTempDir('sdlc-bigline-');
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (d: Buffer) => {
    out += d.toString('utf8');
  });
  const done = startMcpServer({ cwd: proj, homeDir: proj, input, output });
  input.write(`Content-Length: 5${'x'.repeat(9 * 1024 * 1024)}`);
  input.write(`${'y'.repeat(9 * 1024 * 1024)}\n{"jsonrpc":"2.0","id":4,"method":"ping"}\n`);
  input.end();
  await done;
  const replies = out
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.ok(replies.filter((r) => r.error?.code === -32600).length >= 2);
  assert.equal(replies.at(-1).id, 4);
});
