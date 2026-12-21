import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const CLI_PATH = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');

// A stand-in for the `claude` binary: reads the brief from its prompt argument, writes the
// artifacts that brief asks for into $FAKE_TASK_DIR, logs the call, and prints a headless-JSON report.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const prompt = process.argv.slice(2).find((a) => a.includes('# Brief:')) || '';
const step = (prompt.match(/# Brief: (\\S+)/) || [])[1] || 'unknown';
const panelist = (prompt.match(/Panelist role: (\\S+)/) || [])[1] || '';
const taskDir = process.env.FAKE_TASK_DIR;
// A real agent revises its output on every run; the anti-cheat baseline rejects byte-identical artifacts.
const nonce = process.hrtime.bigint().toString();
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ step, panelist, cwd: process.cwd() }) + '\\n');
const section = (prompt.split('## Expected Artifacts')[1] || '').split('##')[0];
for (const m of section.matchAll(/- \`([^\`]+)\`/g)) {
  const file = path.join(taskDir, m[1]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '# ' + step + '\\nproduced by fake agent ' + nonce + '\\n');
}
let status = 'DONE';
const marker = path.join(path.dirname(process.env.FAKE_LOG), 'failed-once');
if (process.env.FAKE_FAIL_ONCE === step && !fs.existsSync(marker)) {
  fs.writeFileSync(marker, '1');
  status = 'FAIL';
}
process.stdout.write(JSON.stringify({
  session_id: 'sess-' + (panelist || step),
  result: 'Status: ' + status + '\\n- fake report for ' + step + ' ' + nonce,
  usage: { input_tokens: 10, output_tokens: 5 },
  total_cost_usd: 0.01,
}));
`;

function setupWorkspace() {
  const home = makeTempDir('sdlc-scn-home-');
  const ws = makeTempDir('sdlc-scn-ws-');
  const binDir = makeTempDir('sdlc-scn-bin-');
  const logDir = makeTempDir('sdlc-scn-log-');
  const umbrella = path.join(ws, 'billing');
  const log = path.join(logDir, 'calls.jsonl');
  fs.writeFileSync(path.join(binDir, 'claude'), FAKE_CLAUDE, { mode: 0o755 });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    GIT_AUTHOR_NAME: 'SDLC Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'SDLC Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: path.join(logDir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    FAKE_LOG: log,
  };
  fs.writeFileSync(path.join(logDir, 'gitconfig'), '');

  const repos = ['api-svc', 'web-app'].map((name) => path.join(umbrella, name));
  for (const repo of repos) {
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: path.basename(repo), scripts: { lint: 'true', typecheck: 'true', test: 'true' } }),
    );
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, env, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: repo, env, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, env, stdio: 'pipe' });
    // Write roles refuse to run on the default branch.
    execFileSync('git', ['checkout', '-b', 'feat-scenario'], { cwd: repo, env, stdio: 'pipe' });
  }

  fs.mkdirSync(path.join(umbrella, '.sdlc'), { recursive: true });
  const claude = (model: string, extra: Record<string, unknown> = {}) => ({
    cli: 'claude',
    model,
    enabled: true,
    ...extra,
  });
  fs.writeFileSync(
    path.join(umbrella, '.sdlc', 'team.json'),
    JSON.stringify({
      version: 1,
      roles: {
        'tech-lead': claude('claude-opus-5-5'),
        backend: claude('claude-sonnet-5-5', { repo: 'api-svc', paths: ['internal/'] }),
        frontend: claude('claude-sonnet-5-5', { repo: 'web-app', paths: ['src/'] }),
        mobile: claude('claude-sonnet-5-5', { enabled: false }),
        qa: claude('claude-haiku-5-5'),
        devops: claude('claude-sonnet-5-5', { enabled: false }),
        security: claude('claude-opus-5-5'),
        reviewer: claude('claude-opus-5-5'),
      },
    }),
  );

  const taskDir = path.join(umbrella, '.claude', 'tasks', 'scenario');
  env.FAKE_TASK_DIR = taskDir;

  const run = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [CLI_PATH, ...args], {
      cwd: umbrella,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
    });
  const calls = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { step: string; panelist: string; cwd: string })
      : [];
  const stepStatus = (id: string): string | undefined => {
    const state = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')) as {
      steps: Record<string, { status: string }>;
    };
    return state.steps[id]?.status;
  };
  return { umbrella, repos, taskDir, run, calls, stepStatus, log };
}

test('run-all scenario: gates, retry, and send-back drive a multi-repo feature to completion via a fake agent CLI', {
  skip: process.platform === 'win32',
}, () => {
  const { umbrella, repos, taskDir, run, calls, stepStatus } = setupWorkspace();
  const [apiRepo, webRepo] = repos as [string, string];
  const real = (p: string) => fs.realpathSync(p);

  const init = run(['--init-run', taskDir, '--workflow', 'feature']);
  assert.equal(init.status, 0, init.stderr);

  // Phase 1: runs clarify -> design -> design-review (panel) and stops at the first gate.
  const first = run(['--run-all', taskDir, '--json']);
  assert.equal(first.status, 0, first.stderr);
  const firstRes = JSON.parse(first.stdout) as { status: string; gateSteps: string[] };
  assert.equal(firstRes.status, 'waiting-gate');
  assert.deepEqual(firstRes.gateSteps, ['gate-design']);
  assert.deepEqual(
    calls()
      .filter((c) => !c.panelist)
      .map((c) => c.step),
    ['clarify', 'design'],
  );
  const panel = calls().filter((c) => c.step === 'design-review');
  assert.deepEqual(panel.map((c) => c.panelist).sort(), ['backend', 'frontend', 'qa']);
  for (const art of ['plan.md', 'contracts/api.md']) assert.ok(fs.existsSync(path.join(taskDir, art)), art);
  assert.equal(stepStatus('gate-design'), 'pending');

  // The gate cannot be skipped: another run-all does not advance past it.
  const before = calls().length;
  assert.equal(JSON.parse(run(['--run-all', taskDir, '--json']).stdout).status, 'waiting-gate');
  assert.equal(calls().length, before);

  // Phase 2: approve, then backend fails once; run-all reports failure, the retry succeeds.
  const approve = run(['--approve-gate', taskDir, 'gate-design']);
  assert.equal(approve.status, 0, approve.stderr);
  assert.equal(stepStatus('gate-design'), 'done');

  const second = run(['--run-all', taskDir, '--json'], { FAKE_FAIL_ONCE: 'backend' });
  assert.equal(second.status, 1, second.stdout);
  assert.equal(stepStatus('backend'), 'failed');

  // run-all only schedules pending steps: a failed step is retried explicitly, then the wave continues.
  // A failed step with nothing else runnable is reported as failed, not idle.
  assert.equal(run(['--run-all', taskDir, '--json']).status, 1);
  assert.equal(calls().filter((c) => c.step === 'backend').length, 1);
  const retry = run(['--run-step', taskDir, 'backend']);
  assert.equal(retry.status, 0, retry.stderr + retry.stdout);
  assert.equal(stepStatus('backend'), 'done');
  assert.equal(calls().filter((c) => c.step === 'backend').length, 2);

  const third = run(['--run-all', taskDir, '--json']);
  assert.equal(third.status, 0, third.stderr + third.stdout);
  assert.equal(JSON.parse(third.stdout).status, 'waiting-gate');
  assert.deepEqual(JSON.parse(third.stdout).gateSteps, ['gate-accept']);

  // Multi-repo routing: each write role ran inside its own repo.
  const cwdOf = (step: string) =>
    calls()
      .filter((c) => c.step === step && !c.panelist)
      .map((c) => real(c.cwd));
  assert.ok(cwdOf('backend').every((c) => c === real(apiRepo)));
  assert.deepEqual(cwdOf('frontend'), [real(webRepo)]);
  assert.equal(stepStatus('mobile'), 'skipped');

  // Phase 3: send design back; only design and its dependents re-run.
  const mark = calls().length;
  const rerun = run(['--rerun-from', taskDir, 'design', '--reason', 'contract changed']);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(stepStatus('design'), 'pending');
  assert.equal(stepStatus('clarify'), 'done');
  const afterRerun = run(['--run-all', taskDir, '--json']);
  assert.equal(JSON.parse(afterRerun.stdout).status, 'waiting-gate');
  const rerunSteps = calls()
    .slice(mark)
    .filter((c) => !c.panelist)
    .map((c) => c.step);
  assert.deepEqual(rerunSteps, ['design']);

  // Phase 4: approve everything again and finish.
  const reapprove = run(['--approve-gate', taskDir, 'gate-design']);
  assert.equal(reapprove.status, 0, reapprove.stdout + reapprove.stderr);
  const finish = run(['--run-all', taskDir, '--json']);
  assert.equal(JSON.parse(finish.stdout).status, 'waiting-gate');
  assert.equal(run(['--approve-gate', taskDir, 'gate-accept']).status, 0);
  const done = JSON.parse(run(['--run-all', taskDir, '--json']).stdout) as { status: string };
  assert.equal(done.status, 'completed');

  const check = run(['--check-run', taskDir]);
  assert.ok(check.stdout.includes('0 error(s)'), check.stdout + check.stderr);
  assert.ok(fs.existsSync(umbrella));
});
