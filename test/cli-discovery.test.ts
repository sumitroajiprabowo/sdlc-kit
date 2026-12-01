import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { buildDispatchCommand, CLI_SPECS, detectClisWithModels, probeCliModelAsync } from '../lib/cli-discovery.js';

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
    const roCmd = buildDispatchCommand({
      cli: spec.id,
      model: spec.curatedModels[0],
      effort: 'high',
      mode: 'read-only',
      prompt: 'review diff',
      sessionId: 'sess-123',
    });
    const joined = `${writeCmd.command} ${writeCmd.args.join(' ')} | ${roCmd.command} ${roCmd.args.join(' ')}`;
    assert.equal(forbidden.test(joined), false, `${spec.id} must never emit permission-bypass flags`);
    assert.ok(writeCmd.args.includes('implement feature'));
    assert.ok(roCmd.args.includes('review diff'));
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

  const custom = buildDispatchCommand({ cli: 'my-agent', mode: 'write', prompt: 'hello' });
  assert.deepEqual(custom, { command: 'my-agent', args: ['hello'] });
});

test('detectClisWithModels TTL cache saves & reuses results and bypasses on refresh', () => {
  const home = makeTempDir('sdlc-cache-home-');
  const binDir = makeTempDir('sdlc-cache-bin-');
  const markerFile = path.join(home, 'invoked.txt');

  // Fake opencode binary that appends a line each time it is actually invoked
  const ocBin = path.join(binDir, 'opencode');
  fs.writeFileSync(ocBin, `#!/bin/sh\necho hit >> "${markerFile}"\necho "opencode/fast-free"\n`, { mode: 0o755 });

  const first = detectClisWithModels({ envPath: binDir, homeDir: home, useCache: true });
  assert.equal(first.find((c) => c.id === 'opencode')?.available, true);
  assert.ok(fs.existsSync(path.join(home, '.sdlc-kit', 'cli-cache.json')));
  assert.equal(fs.readFileSync(markerFile, 'utf8').trim().split('\n').length, 1);

  // Second call hits cache -> binary not executed again
  const second = detectClisWithModels({ envPath: binDir, homeDir: home, useCache: true });
  assert.equal(second.find((c) => c.id === 'opencode')?.models[0], 'opencode/fast-free');
  assert.equal(fs.readFileSync(markerFile, 'utf8').trim().split('\n').length, 1);

  // refresh: true bypasses cache
  detectClisWithModels({ envPath: binDir, homeDir: home, useCache: true, refresh: true });
  assert.equal(fs.readFileSync(markerFile, 'utf8').trim().split('\n').length, 2);
});

test('probeCliModelAsync resolves PONG cleanly on fake binary', async () => {
  const binDir = makeTempDir('sdlc-async-probe-');
  const fakeClaude = path.join(binDir, 'claude');
  fs.writeFileSync(fakeClaude, '#!/bin/sh\necho "PONG"\n', { mode: 0o755 });

  const res = await probeCliModelAsync('claude', 'sonnet', { binaryPath: fakeClaude, effort: 'low' });
  assert.equal(res.ok, true);
  assert.equal(res.cli, 'claude');
  assert.equal(res.model, 'sonnet');
  assert.equal(res.effort, 'low');
});
