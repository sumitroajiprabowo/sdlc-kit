import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  buildDispatchCommand,
  CLI_SPECS,
  detectClisWithModels,
  findExecutableInPath,
  probeCliModelAsync,
  resolveSpawnCommand,
} from '../lib/cli-discovery.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildDispatchCommand generates safe write, read-only, and resume commands for all 12 CLIs', () => {
  const forbidden = /dangerously|--yolo|bypassPermissions|--allow-all/;
  for (const spec of CLI_SPECS) {
    const writeCmd = buildDispatchCommand({
      cli: spec.id,
      model: spec.curatedModels[0],
      effort: 'medium',
      mode: 'write',
      prompt: 'implement feature',
    });
    // Amp has no read-only mode and is refused; covered below.
    const roCmd = buildDispatchCommand({
      cli: spec.id === 'amp' ? 'claude' : spec.id,
      model: spec.curatedModels[0],
      effort: 'high',
      mode: 'read-only',
      prompt: 'review diff',
      sessionId: 'sess-123',
    });
    // agy write is the one deliberate exception (asserted below): headless accept-edits denies all shell.
    const writeArgs =
      spec.id === 'agy' ? writeCmd.args.filter((a) => a !== '--dangerously-skip-permissions') : writeCmd.args;
    const joined = `${writeCmd.command} ${writeArgs.join(' ')} | ${roCmd.command} ${roCmd.args.join(' ')}`;
    assert.equal(forbidden.test(joined), false, `${spec.id} must never emit permission-bypass flags`);
    assert.ok(writeCmd.args.includes('implement feature'));
    assert.ok(roCmd.args.includes('review diff'));
  }

  const codexNet = 'sandbox_workspace_write.network_access=true';
  for (const sessionId of [undefined, 'sess-1']) {
    const w = buildDispatchCommand({ cli: 'codex', model: 'm', mode: 'write', prompt: 'p', sessionId });
    const r = buildDispatchCommand({ cli: 'codex', model: 'm', mode: 'read-only', prompt: 'p', sessionId });
    assert.ok(w.args.includes(codexNet), 'codex write roles may bind localhost for test suites');
    assert.equal(r.args.includes(codexNet), false, 'codex read-only roles get no network');
  }

  const copilotWrite = buildDispatchCommand({
    cli: 'copilot',
    model: 'gpt-5.4',
    effort: 'medium',
    mode: 'write',
    prompt: 'hi',
  });
  assert.ok(copilotWrite.args.includes('--allow-tool=write'));
  assert.ok(copilotWrite.args.includes('--effort'));
  assert.ok(copilotWrite.args.includes('medium'));

  const agy = (mode: 'write' | 'read-only') => buildDispatchCommand({ cli: 'agy', mode, prompt: 'hi' }).args;
  assert.ok(agy('write').includes('--dangerously-skip-permissions'));
  assert.ok(agy('write').includes('accept-edits'));
  assert.equal(agy('read-only').includes('--dangerously-skip-permissions'), false);
  assert.ok(agy('read-only').includes('plan'));

  const gemini = (mode: 'write' | 'read-only') => buildDispatchCommand({ cli: 'gemini', mode, prompt: 'hi' }).args;
  assert.deepEqual(gemini('read-only').slice(0, 2), ['--approval-mode', 'default']);
  assert.deepEqual(gemini('write').slice(0, 2), ['--approval-mode', 'auto_edit']);

  assert.throws(() => buildDispatchCommand({ cli: 'amp', mode: 'read-only', prompt: 'hi' }), /no read-only mode/);
  assert.deepEqual(buildDispatchCommand({ cli: 'amp', mode: 'write', prompt: 'hi' }).args, ['-x', 'hi']);

  const custom = buildDispatchCommand({ cli: 'my-agent', mode: 'write', prompt: 'hello' });
  assert.deepEqual(custom, { command: 'my-agent', args: ['hello'] });
});

function writeFakeCli(dir: string, name: string, shBody: string, cmdBody: string): string {
  if (process.platform === 'win32') {
    const file = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(file, `@echo off\r\n${cmdBody}\r\n`);
    return file;
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${shBody}\n`, { mode: 0o755 });
  return file;
}

test('detectClisWithModels TTL cache saves & reuses results and bypasses on refresh', () => {
  const home = makeTempDir('sdlc-cache-home-');
  const binDir = makeTempDir('sdlc-cache-bin-');
  const markerFile = path.join(home, 'invoked.txt');

  // Fake opencode binary that appends a line each time it is actually invoked
  writeFakeCli(
    binDir,
    'opencode',
    `echo hit >> "${markerFile}"\necho "opencode/fast-free"`,
    `echo hit>>"${markerFile}"\r\necho opencode/fast-free`,
  );

  const first = detectClisWithModels({ envPath: binDir, homeDir: home, useCache: true });
  assert.equal(first.find((c) => c.id === 'opencode')?.available, true);
  assert.ok(fs.existsSync(path.join(home, '.sdlc-kit', 'cli-cache.json')));
  assert.equal(fs.readFileSync(markerFile, 'utf8').trim().split(/\r?\n/).length, 1);

  // Second call hits cache -> binary not executed again
  const second = detectClisWithModels({ envPath: binDir, homeDir: home, useCache: true });
  assert.equal(second.find((c) => c.id === 'opencode')?.models[0], 'opencode/fast-free');
  assert.equal(fs.readFileSync(markerFile, 'utf8').trim().split(/\r?\n/).length, 1);

  // refresh: true bypasses cache
  detectClisWithModels({ envPath: binDir, homeDir: home, useCache: true, refresh: true });
  assert.equal(fs.readFileSync(markerFile, 'utf8').trim().split(/\r?\n/).length, 2);
});

test('probeCliModelAsync resolves PONG cleanly on fake binary', async () => {
  const binDir = makeTempDir('sdlc-async-probe-');
  const fakeClaude = writeFakeCli(binDir, 'claude', 'echo "PONG"', 'echo PONG');

  const res = await probeCliModelAsync('claude', 'sonnet', { binaryPath: fakeClaude, effort: 'low' });
  assert.equal(res.ok, true);
  assert.equal(res.cli, 'claude');
  assert.equal(res.model, 'sonnet');
  assert.equal(res.effort, 'low');
});

test('findExecutableInPath prefers Windows PATHEXT shims and resolveSpawnCommand wraps .cmd/.bat', () => {
  const binDir = makeTempDir('sdlc-win-shim-');
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho posix\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'claude.cmd'), '@echo off\r\necho win\r\n');

  const found = findExecutableInPath('claude', binDir, 'win32', '.COM;.EXE;.BAT;.CMD');
  assert.ok(found?.toLowerCase().endsWith('claude.cmd'), `expected .cmd shim, got ${found}`);

  const wrapped = resolveSpawnCommand('C:\\tools\\claude.cmd', ['-p', 'Reply with exactly PONG'], undefined, 'win32');
  assert.match(wrapped.command, /cmd\.exe/i);
  assert.deepEqual(wrapped.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.ok(wrapped.args[3]?.includes('"C:\\tools\\claude.cmd"'));
  assert.ok(wrapped.args[3]?.includes('^^^"Reply with exactly PONG^^^"'));
  assert.equal(wrapped.windowsVerbatimArguments, true);

  const posix = resolveSpawnCommand('/usr/bin/claude', ['-p', 'hi'], undefined, 'darwin');
  assert.deepEqual(posix, { command: '/usr/bin/claude', args: ['-p', 'hi'] });
});

test('goose always pins GOOSE_MODE (even without a model) and selects sessions separately', () => {
  const ro = buildDispatchCommand({ cli: 'goose', mode: 'read-only', prompt: 'p' });
  assert.equal(ro.env?.GOOSE_MODE, 'chat');
  const resumed = buildDispatchCommand({ cli: 'goose', mode: 'write', prompt: 'p', sessionId: 'abc' });
  assert.deepEqual(resumed.args.slice(1, 4), ['--resume', '--session-id', 'abc']);
});

test('custom CLI dispatch rejects relative executable paths', () => {
  assert.throws(() => buildDispatchCommand({ cli: './tool', mode: 'write', prompt: 'p' }), /relative path/);
  assert.equal(buildDispatchCommand({ cli: 'mytool', mode: 'write', prompt: 'p' }).command, 'mytool');
});
