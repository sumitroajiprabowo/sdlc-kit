import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { checkRun, findSeparationViolations } from '../lib/check-run.js';
import { parseArgs } from '../lib/installer.js';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';
import { runProcess } from '../lib/proc.js';
import {
  approveGate,
  assertTargetRepo,
  cleanRoleWorktrees,
  collectRunStats,
  extractWorkerOutput,
  getRunStatus,
  initRun,
  prepareStep,
  rerunFromStep,
  resolveChecksCommand,
  resolveOwnerRoles,
  resolveRoleRepoDir,
  resolveScriptRepoDirs,
  routeMessagesToBoard,
  runNextWave,
  runScriptStep,
  runStepAsync,
  runUntilGate,
  setupRoleWorktree,
  verifyOwnedPaths,
  withRunLock,
} from '../lib/run-engine.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('initRun, prepareStep, artifact anti-cheat, role drift, and rerunFromStep work end-to-end', () => {
  const home = makeTempDir('sdlc-re-home-');
  const proj = makeTempDir('sdlc-re-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 'demo');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  const teamPath = path.join(proj, '.sdlc', 'team.json');
  fs.writeFileSync(
    teamPath,
    JSON.stringify({
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true, paths: ['src/api/'] },
        frontend: { cli: 'codex', model: 'gpt-6.2-sol', enabled: true, paths: ['src/web/'] },
        mobile: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: false, paths: ['mobile/'] },
      },
    }),
  );

  const init = initRun(taskDir, 'feature', { homeDir: home, cwd: DEFAULT_PACKAGE_ROOT });
  assert.equal(init.workflow, 'feature');
  assert.equal(init.steps.mobile?.status, 'skipped');
  assert.equal(init.steps.clarify?.status, 'pending');
  assert.ok(fs.existsSync(init.boardPath));

  // Add a contract & board line, then prepare clarify
  fs.writeFileSync(path.join(taskDir, 'contracts', 'api.md'), '# API v1\n');
  fs.appendFileSync(
    init.boardPath,
    '[clarify] backend → tech-lead: QUESTION #1 auth?\n[clarify] backend → frontend: HANDOFF ignore\n',
  );

  const prep = prepareStep(taskDir, 'clarify');
  const brief = fs.readFileSync(prep.briefPath, 'utf8');
  assert.ok(brief.includes('QUESTION #1 auth?'));
  assert.equal(brief.includes('HANDOFF ignore'), false);
  assert.ok(brief.includes('contracts/api.md'));
  assert.ok(brief.includes('Allowed TYPE:'));

  // Anti-cheat: mark clarify done without creating plan.md -> error
  const runData = JSON.parse(fs.readFileSync(init.runPath, 'utf8'));
  runData.steps.clarify = { status: 'done', attempts: 1 };
  fs.writeFileSync(init.runPath, JSON.stringify(runData, null, 2));
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('missing artifact "plan.md"')));

  // Empty or placeholder artifact -> error
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '   \n');
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('is empty')));
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Plan\n{{TODO_FILL_IN}}\n');
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('unfilled placeholder')));

  // Unchanged baseline after second prepare -> stale artifact error
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Plan\nReal content.\n');
  prepareStep(taskDir, 'clarify');
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('unchanged since prepare')));

  // Modify plan.md after prepare -> passes checkRun
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Plan\nUpdated real content.\n');
  assert.deepEqual(checkRun(taskDir, { homeDir: home }).errors, []);

  // Role drift detection
  fs.writeFileSync(
    teamPath,
    JSON.stringify({
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-sonnet-4', enabled: true },
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true, paths: ['src/api/'] },
        frontend: { cli: 'codex', model: 'gpt-6.2-sol', enabled: true, paths: ['src/web/'] },
        mobile: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: false, paths: ['mobile/'] },
      },
    }),
  );
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('config drifted')));

  // Rerun from clarify resets transitive dependents and records sendback
  const rerun = rerunFromStep(taskDir, 'clarify', { from: 'gate-design', reason: 'scope change' });
  assert.ok(rerun.resetSteps.includes('clarify'));
  assert.ok(rerun.resetSteps.includes('design'));
  assert.ok(rerun.resetSteps.includes('gate-accept'));
  const afterRerun = JSON.parse(fs.readFileSync(init.runPath, 'utf8'));
  assert.equal(afterRerun.steps.clarify.status, 'pending');
  assert.equal(afterRerun.steps.clarify.stale, true);
  assert.equal(afterRerun.sendbacks.length, 1);
});

test('verifyOwnedPaths enforces role path boundaries in a real git repo', () => {
  const repo = makeTempDir('sdlc-re-git-');
  execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  fs.mkdirSync(path.join(repo, 'src/api'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/api/index.ts'), 'export const a = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

  // Edit inside owned prefix
  fs.writeFileSync(path.join(repo, 'src/api/index.ts'), 'export const a = 2;\n');
  const okRes = verifyOwnedPaths(repo, ['src/api']);
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.violations, []);

  // Sibling prefix src/api2 must NOT match src/api
  fs.mkdirSync(path.join(repo, 'src/api2'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/api2/leak.ts'), 'export const b = 1;\n');
  const badRes = verifyOwnedPaths(repo, ['src/api']);
  assert.equal(badRes.ok, false);
  assert.deepEqual(badRes.violations, ['src/api2/leak.ts']);
});

test('extractWorkerOutput handles claude, agy, opencode, codex, and delta costs', () => {
  const claudeRaw = JSON.stringify({
    session_id: 'ses-claude-1',
    result: 'noise\nStatus: DONE\n- Files: a.ts',
    usage: { input_tokens: 1200, output_tokens: 300 },
    total_cost_usd: 0.45,
  });
  const claudeOut = extractWorkerOutput('claude', claudeRaw, { previousCostUsd: 0.2 });
  assert.equal(claudeOut.sessionId, 'ses-claude-1');
  assert.equal(claudeOut.hasStatusLine, true);
  assert.ok(claudeOut.reportText.startsWith('Status: DONE'));
  assert.equal(claudeOut.tokens?.input, 1200);
  assert.equal(claudeOut.costDeltaUsd, 0.25);

  const agyOut = extractWorkerOutput(
    'agy',
    JSON.stringify({ conversation_id: 'conv-1', response: 'Status: FAIL\nbad test' }),
  );
  assert.equal(agyOut.sessionId, 'conv-1');
  assert.equal(agyOut.hasStatusLine, true);

  const ocRaw = [
    JSON.stringify({ sessionID: 'ses_oc1', part: { text: 'working...' } }),
    JSON.stringify({
      sessionID: 'ses_oc1',
      part: { text: 'Status: DONE\nok' },
      usage: { input_tokens: 50, output_tokens: 10 },
    }),
  ].join('\n');
  const ocOut = extractWorkerOutput('opencode', ocRaw);
  assert.equal(ocOut.sessionId, 'ses_oc1');
  assert.equal(ocOut.tokens?.output, 10);

  const codexOut = extractWorkerOutput('codex', 'Status: DONE\nready', { stderr: 'session id: codex-99\n' });
  assert.equal(codexOut.sessionId, 'codex-99');
  assert.equal(codexOut.hasStatusLine, true);

  const codexJsonRaw = [
    JSON.stringify({ type: 'thread.started', thread_id: 'codex-json-1' }),
    JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Status: DONE\nok' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 420, output_tokens: 15 } }),
  ].join('\n');
  const codexJsonOut = extractWorkerOutput('codex', codexJsonRaw);
  assert.equal(codexJsonOut.sessionId, 'codex-json-1');
  assert.equal(codexJsonOut.hasStatusLine, true);
  assert.equal(codexJsonOut.tokens?.input, 420);
  assert.equal(codexJsonOut.tokens?.output, 15);

  const longLines = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
  const bounded = extractWorkerOutput('claude', `not-json\n${longLines}`);
  assert.equal(bounded.hasStatusLine, false);
  assert.equal(bounded.reportText.split('\n').length, 50);
});

test('runScriptStep captures logs, handles failures/timeouts, and getRunStatus computes readySteps', () => {
  const home = makeTempDir('sdlc-re-scr-home-');
  const proj = makeTempDir('sdlc-re-scr-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  initRun(taskDir, 'hotfix', { homeDir: home, cwd: proj });

  const passRes = runScriptStep(taskDir, 'checks', { command: 'node -e "console.log(123)"', cwd: proj });
  assert.equal(passRes.ok, true);
  assert.equal(passRes.status, 'done');
  assert.ok(fs.readFileSync(passRes.logPath, 'utf8').includes('123'));

  const failRes = runScriptStep(taskDir, 'checks', { command: 'node -e "process.exit(2)"', cwd: proj });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 2);

  const timeoutRes = runScriptStep(taskDir, 'checks', {
    command: 'node -e "setTimeout(() => {}, 400)"',
    cwd: os.tmpdir(),
    timeoutMs: 100,
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.timedOut, true);

  const status = getRunStatus(taskDir, { homeDir: home });
  assert.equal(status.workflow, 'hotfix');
  assert.ok(status.readySteps.includes('reproduce'));
  assert.ok(status.totals.durationMs >= 0);
});

const SHARED_MODEL_ROLES = {
  qa: { cli: 'codex', model: 'm1', paths: ['test/'] },
  reviewer: { cli: 'codex', model: 'm1' },
};

test('--run-status prints the text of each validation error', () => {
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const proj = makeTempDir('sdlc-re-status-err-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  const env = { ...process.env, HOME: proj, USERPROFILE: proj };
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  const teamPath = path.join(proj, '.sdlc', 'team.json');
  fs.writeFileSync(teamPath, JSON.stringify({ roles: { qa: { cli: 'codex', model: 'm1', paths: ['test/'] } } }));
  execFileSync(process.execPath, [cliPath, '--init-run', taskDir, '--workflow', 'hotfix'], {
    encoding: 'utf8',
    env,
    cwd: proj,
  });
  fs.writeFileSync(teamPath, JSON.stringify({ roles: SHARED_MODEL_ROLES }));
  const res = spawnSync(process.execPath, [cliPath, '--run-status', taskDir], { encoding: 'utf8', env, cwd: proj });
  assert.equal(res.status, 1);
  assert.ok(res.stdout.includes('[ERROR] team.json: separation of duties'), res.stdout);
});

test('--init-run refuses a roster that breaks separation of duties and writes no run.json', () => {
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const proj = makeTempDir('sdlc-re-init-sod-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  const env = { ...process.env, HOME: proj, USERPROFILE: proj };
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.sdlc', 'team.json'), JSON.stringify({ roles: SHARED_MODEL_ROLES }));
  const res = spawnSync(process.execPath, [cliPath, '--init-run', taskDir, '--workflow', 'hotfix', '--force'], {
    encoding: 'utf8',
    env,
    cwd: proj,
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr + res.stdout, /separation of duties: "reviewer" shares codex\/m1 with write role "qa"/);
  assert.match(res.stderr + res.stdout, /sdlc-kit team --role reviewer/);
  assert.equal(fs.existsSync(path.join(taskDir, 'run.json')), false);
});

test('runStepAsync refuses to dispatch when team.json later breaks separation of duties', async () => {
  const { taskDir } = writeTask([{ id: 'impl', type: 'agent', role: 'qa' }], SHARED_MODEL_ROLES);
  let dispatched = 0;
  await assert.rejects(
    runStepAsync(taskDir, 'impl', {
      cwd: path.join(taskDir, '..', '..', '..'),
      homeDir: path.join(taskDir, '..', '..', '..'),
      asyncRunner: async () => {
        dispatched += 1;
        return okRun();
      },
    }),
    /separation of duties/,
  );
  assert.equal(dispatched, 0);
});

test('CLI subprocess smoke for --inspect, --init-run, --prepare-step, --rerun-from, --run-status', () => {
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const proj = makeTempDir('sdlc-re-cli-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  const env = { ...process.env, HOME: proj, USERPROFILE: proj };

  const inspectOut = execFileSync(process.execPath, [cliPath, '--inspect'], { encoding: 'utf8', env });
  assert.ok(JSON.parse(inspectOut).stacks.includes('node'));

  const initOut = execFileSync(process.execPath, [cliPath, '--init-run', taskDir, '--workflow', 'hotfix'], {
    encoding: 'utf8',
    env,
  });
  assert.ok(initOut.includes('Initialized hotfix run'));

  const prepOut = execFileSync(process.execPath, [cliPath, '--prepare-step', taskDir, 'reproduce'], {
    encoding: 'utf8',
    env,
  });
  assert.ok(prepOut.includes('Prepared reproduce'));

  const statusOut = execFileSync(process.execPath, [cliPath, '--run-status', taskDir], { encoding: 'utf8', env });
  assert.ok(statusOut.includes('Workflow: hotfix'));
  assert.ok(statusOut.includes('Ready: reproduce'));
  assert.ok(statusOut.includes('Totals:'));

  const rerunOut = execFileSync(
    process.execPath,
    [cliPath, '--rerun-from', taskDir, 'reproduce', '--from', 'user', '--reason', 'retry'],
    { encoding: 'utf8', env },
  );
  assert.ok(rerunOut.includes('Reset steps: reproduce'));

  // --check-paths CLI subprocess (pass, violation, missing --role, unknown role)
  const repo = makeTempDir('sdlc-re-cli-git-');
  execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  fs.mkdirSync(path.join(repo, '.sdlc'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src/api'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.sdlc', 'team.json'),
    JSON.stringify({ roles: { backend: { cli: 'agy', model: 'gemini-4-neon-medium', paths: ['src/api/'] } } }),
  );
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'src/api/a.ts'), 'export const a = 1;\n');
  const cpOk = execFileSync(process.execPath, [cliPath, '--check-paths', repo, '--role', 'backend'], {
    encoding: 'utf8',
    env,
  });
  assert.ok(cpOk.includes('OK ('));

  fs.writeFileSync(path.join(repo, 'outside.ts'), 'export const x = 1;\n');
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--check-paths', repo, '--role', 'backend'], { stdio: 'pipe', env }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--check-paths', repo], { stdio: 'pipe', env }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--check-paths', repo, '--role', 'ghost'], { stdio: 'pipe', env }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );

  // Error exit codes for invalid workflow / step
  assert.throws(
    () =>
      execFileSync(process.execPath, [cliPath, '--init-run', taskDir, '--workflow', 'nonexistent'], {
        stdio: 'pipe',
        env,
      }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--prepare-step', taskDir, 'nonexistent'], { stdio: 'pipe', env }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--rerun-from', taskDir, 'nonexistent'], { stdio: 'pipe', env }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );

  // --check-paths on a non-git directory exits 1 cleanly without stack trace
  const nonGitDir = makeTempDir('sdlc-re-nongit-');
  fs.mkdirSync(path.join(nonGitDir, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(nonGitDir, '.sdlc', 'team.json'),
    JSON.stringify({ roles: { backend: { cli: 'agy', model: 'gemini-4-neon-medium', paths: ['src/api/'] } } }),
  );
  let nonGitErr: (NodeJS.ErrnoException & { status?: number; stderr?: string }) | undefined;
  try {
    execFileSync(process.execPath, [cliPath, '--check-paths', nonGitDir, '--role', 'backend'], {
      encoding: 'utf8',
      stdio: 'pipe',
      env,
    });
  } catch (err) {
    nonGitErr = err as NodeJS.ErrnoException & { status?: number; stderr?: string };
  }
  assert.equal(nonGitErr?.status, 1);
  assert.ok(String(nonGitErr?.stderr ?? '').includes('Error:'));
  assert.equal(String(nonGitErr?.stderr ?? '').includes('at execFileSync'), false);
});

test('prepareStep scopes panel messages and rerunFromStep preserves disabled roles and refreshes baselines', () => {
  const home = makeTempDir('sdlc-re-panel-home-');
  const proj = makeTempDir('sdlc-re-panel-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 'demo');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true, paths: ['src/api/'] },
        frontend: { cli: 'codex', model: 'gpt-6.2-sol', enabled: true, paths: ['src/web/'] },
        mobile: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: false, paths: ['mobile/'] },
        qa: { cli: 'codex', model: 'gpt-6.2-sol', enabled: true },
        devops: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true, paths: ['.github/'] },
      },
    }),
  );

  const init = initRun(taskDir, 'feature', { homeDir: home, cwd: DEFAULT_PACKAGE_ROOT });
  fs.appendFileSync(
    init.boardPath,
    `${[
      '[design] tech-lead → backend: QUESTION #1 check API contract?',
      '[design] tech-lead → devops: QUESTION #2 infra unrelated',
    ].join('\n')}\n`,
  );

  const panelPrep = prepareStep(taskDir, 'design-review');
  const panelBrief = fs.readFileSync(panelPrep.briefPath, 'utf8');
  // Member-addressed lines are delivered per panelist at dispatch, never in the shared brief.
  assert.equal(panelBrief.includes('QUESTION #1 check API contract?'), false);
  assert.equal(panelBrief.includes('QUESTION #2 infra unrelated'), false);

  // Complete clarify with valid artifact, then rerunFromStep(clarify) with default from="user"
  prepareStep(taskDir, 'clarify');
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Plan\nInitial plan.\n');
  const runData = JSON.parse(fs.readFileSync(init.runPath, 'utf8'));
  runData.steps.clarify = { status: 'done', attempts: 1 };
  fs.writeFileSync(init.runPath, JSON.stringify(runData, null, 2));
  assert.deepEqual(checkRun(taskDir, { homeDir: home }).errors, []);

  rerunFromStep(taskDir, 'clarify', { homeDir: home });
  const afterRerun = JSON.parse(fs.readFileSync(init.runPath, 'utf8'));
  assert.equal(afterRerun.steps.clarify.status, 'pending');
  assert.equal(afterRerun.steps.mobile.status, 'skipped');
  assert.deepEqual(checkRun(taskDir, { homeDir: home }).errors, []);

  // Re-marking clarify done without changing plan.md (and without re-calling prepareStep) must fail stale check
  afterRerun.steps.clarify = { status: 'done', attempts: 2 };
  fs.writeFileSync(init.runPath, JSON.stringify(afterRerun, null, 2));
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('unchanged since prepare')));
});

test('initRun overwrite guard, orphan modifier rejection, and verifyOwnedPaths edge cases', () => {
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const home = makeTempDir('sdlc-re-hard-home-');
  const proj = makeTempDir('sdlc-re-hard-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 'guard');
  const env = { ...process.env, HOME: home, USERPROFILE: home };

  initRun(taskDir, 'hotfix', { homeDir: home, cwd: proj });
  assert.throws(() => initRun(taskDir, 'feature', { homeDir: home, cwd: proj }), /already exists/);
  const forced = initRun(taskDir, 'bugfix', { homeDir: home, cwd: proj, force: true });
  assert.equal(forced.workflow, 'bugfix');

  // CLI --init-run refuses overwrite without --force and succeeds with --force
  assert.throws(
    () =>
      execFileSync(process.execPath, [cliPath, '--init-run', taskDir, '--workflow', 'hotfix'], { stdio: 'pipe', env }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );
  const cliForced = execFileSync(
    process.execPath,
    [cliPath, '--init-run', taskDir, '--workflow', 'hotfix', '--force'],
    { encoding: 'utf8', env },
  );
  assert.ok(cliForced.includes('Initialized hotfix run'));

  // parseArgs rejects orphan modifier flags
  for (const args of [
    ['--workflow', 'hotfix'],
    ['--from', 'qa'],
    ['--reason', 'fix'],
    ['--role', 'backend'],
    ['--base', 'main'],
  ]) {
    assert.throws(() => parseArgs(args), /requires? --/);
  }
  assert.equal(parseArgs(['--worktree-clean', 'dir', '--role', 'backend']).role, 'backend');
  assert.equal(parseArgs(['--run-step', 'dir', 'clarify', '--role', 'tech-lead']).role, 'tech-lead');
  assert.equal(parseArgs(['--approve-gate', 'dir', 'gate-design', '--reason', 'looks good']).reason, 'looks good');

  // verifyOwnedPaths: spaces in filenames, baseRef flag injection, and read-only roles
  const repo = makeTempDir('sdlc-re-hard-git-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  fs.mkdirSync(path.join(repo, '.sdlc'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src/api'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.sdlc', 'team.json'),
    JSON.stringify({
      roles: {
        backend: { cli: 'agy', model: 'gemini-4-neon-low', paths: ['src/api/'] },
        reviewer: { cli: 'claude', model: 'haiku', paths: [] },
      },
    }),
  );
  fs.writeFileSync(path.join(repo, 'src/api/base.ts'), 'export const x = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

  fs.writeFileSync(path.join(repo, 'src/api/my file.ts'), 'export const y = 2;\n');
  const spaceOk = verifyOwnedPaths(repo, ['src/api/']);
  assert.equal(spaceOk.ok, true);
  assert.ok(spaceOk.changedFiles.includes('src/api/my file.ts'));

  assert.throws(() => verifyOwnedPaths(repo, ['src/api/'], { baseRef: '--output=/tmp/x' }), /Invalid baseRef/);

  const roRes = verifyOwnedPaths(repo, [], { readOnly: true });
  assert.equal(roRes.ok, false);
  assert.deepEqual(roRes.violations, ['src/api/my file.ts']);

  assert.throws(
    () =>
      execFileSync(process.execPath, [cliPath, '--check-paths', repo, '--role', 'reviewer'], { stdio: 'pipe', env }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );
});

test('prepareStep writes ## Scope and --check-paths resolves role.repo & cwd team.json fallback', () => {
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const home = makeTempDir('sdlc-re-mr-home-');
  const umbrella = makeTempDir('sdlc-re-mr-ws-');
  const apiRepo = path.join(umbrella, 'api-svc');
  const wtApi = makeTempDir('sdlc-re-mr-wt-');
  const env = { ...process.env, HOME: home, USERPROFILE: home };

  fs.mkdirSync(path.join(umbrella, '.sdlc'), { recursive: true });
  fs.mkdirSync(path.join(apiRepo, 'internal'), { recursive: true });
  fs.writeFileSync(
    path.join(umbrella, '.sdlc', 'team.json'),
    JSON.stringify({
      roles: {
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', repo: 'api-svc', paths: ['internal/'] },
      },
    }),
  );

  execFileSync('git', ['init', '-b', 'main'], { cwd: apiRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: apiRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: apiRepo, stdio: 'pipe' });
  fs.writeFileSync(path.join(apiRepo, 'internal/svc.go'), 'package internal\n');
  execFileSync('git', ['add', '.'], { cwd: apiRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: apiRepo, stdio: 'pipe' });

  const taskDir = path.join(umbrella, '.claude', 'tasks', 't-mr');
  initRun(taskDir, 'feature', { homeDir: home, cwd: umbrella });
  const prep = prepareStep(taskDir, 'backend', { homeDir: home });
  const brief = fs.readFileSync(prep.briefPath, 'utf8');
  assert.ok(brief.includes('## Scope'));
  assert.ok(brief.includes('Repo: `api-svc`'));
  assert.ok(brief.includes('Owned paths: `internal/`'));

  assert.equal(resolveRoleRepoDir(umbrella, 'api-svc'), apiRepo);
  assert.equal(resolveRoleRepoDir(wtApi, 'api-svc'), wtApi);

  // Modify inside owned path in api-svc and run --check-paths from umbrella root
  fs.writeFileSync(path.join(apiRepo, 'internal/svc.go'), 'package internal\n// v2\n');
  const okFromUmbrella = execFileSync(process.execPath, [cliPath, '--check-paths', umbrella, '--role', 'backend'], {
    cwd: umbrella,
    encoding: 'utf8',
    env,
  });
  assert.ok(okFromUmbrella.includes('OK ('));

  // External worktree created from api-svc (no .sdlc inside wt) resolves team.json via process.cwd()
  execFileSync('git', ['worktree', 'add', wtApi, '-b', 'feat-api'], { cwd: apiRepo, stdio: 'pipe' });
  fs.writeFileSync(path.join(wtApi, 'outside.txt'), 'leak\n');
  assert.throws(
    () =>
      execFileSync(process.execPath, [cliPath, '--check-paths', wtApi, '--role', 'backend'], {
        cwd: umbrella,
        stdio: 'pipe',
        env,
      }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );
  execFileSync('git', ['worktree', 'remove', '--force', wtApi], { cwd: apiRepo, stdio: 'pipe' });
});

test('extractWorkerOutput parses copilot/gemini JSON, and runStepAsync + approveGate + budget + worktrees work end-to-end', async () => {
  const copilotOut = extractWorkerOutput(
    'copilot',
    JSON.stringify({
      session_id: 'cop-123',
      result: 'Implemented endpoint\nStatus: DONE\n- Files Modified: src/a.ts',
      usage: { input_tokens: 150, output_tokens: 45 },
      total_cost_usd: 0.02,
    }),
  );
  assert.equal(copilotOut.sessionId, 'cop-123');
  assert.equal(copilotOut.hasStatusLine, true);
  assert.equal(copilotOut.tokens?.input, 150);
  assert.equal(copilotOut.costDeltaUsd, 0.02);

  const geminiOut = extractWorkerOutput(
    'gemini',
    JSON.stringify({
      session_id: 'gem-1',
      response: 'Status: DONE\n- OK',
      usage: { input_tokens: 50, output_tokens: 10 },
    }),
  );
  assert.equal(geminiOut.sessionId, 'gem-1');
  assert.equal(geminiOut.hasStatusLine, true);

  const home = makeTempDir('sdlc-runstep-home-');
  const proj = makeTempDir('sdlc-runstep-proj-');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({
      version: 1,
      budget: { maxCostUsd: 0.05 },
      roles: {
        'tech-lead': { cli: 'claude', model: 'opus', enabled: true, paths: [] },
        backend: { cli: 'copilot', model: 'gpt-5.4', effort: 'medium', enabled: true, paths: ['src/'] },
        frontend: { cli: 'codex', model: 'gpt-5.4', enabled: false, paths: [] },
        mobile: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: false, paths: [] },
        qa: { cli: 'opencode', model: 'opencode/fast', enabled: false, paths: [] },
        devops: { cli: 'copilot', model: 'gpt-5.4', enabled: false, paths: [] },
        security: { cli: 'agy', model: 'gemini-4-neon-high', enabled: false, paths: [] },
        reviewer: { cli: 'claude', model: 'opus', enabled: false, paths: [] },
      },
    }),
  );

  const taskDir = path.join(proj, '.claude', 'tasks', 'rs-1');
  initRun(taskDir, 'feature', { homeDir: home, cwd: proj });

  // Run clarify step with mocked runner -> records session & cost
  const stepRes = await runStepAsync(taskDir, 'clarify', {
    homeDir: home,
    cwd: proj,
    asyncRunner: async () => ({
      status: 0,
      stdout: JSON.stringify({
        session_id: 'lead-sess-1',
        result: 'Status: DONE\n- Clarified scope',
        total_cost_usd: 0.06,
      }),
      stderr: '',
    }),
  });
  assert.equal(stepRes.ok, true);
  assert.equal(stepRes.status, 'done');
  assert.equal(stepRes.sessionId, 'lead-sess-1');

  // Budget guardrail now blocks next step because 0.06 >= 0.05
  const status = getRunStatus(taskDir, { homeDir: home });
  assert.equal(status.budgetExceeded, true);
  const blocked = await runStepAsync(taskDir, 'design', { homeDir: home, cwd: proj });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'blocked-budget');

  // Worktree setup & clean in real git repo
  const gitRepo = makeTempDir('sdlc-wt-repo-');
  execFileSync('git', ['init'], { cwd: gitRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepo, stdio: 'pipe' });
  fs.writeFileSync(path.join(gitRepo, 'README.md'), '# test\n');
  execFileSync('git', ['add', '.'], { cwd: gitRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo, stdio: 'pipe' });

  const wt = setupRoleWorktree(gitRepo, 'backend', 'feat-wt', { homeDir: home });
  assert.equal(wt.created, true);
  assert.ok(fs.existsSync(wt.worktreeDir));
  const cleaned = cleanRoleWorktrees(gitRepo, ['backend'], { homeDir: home });
  assert.equal(cleaned.removed.length, 1);
  assert.equal(fs.existsSync(wt.worktreeDir), false);

  // approveGate rejects when prior steps aren't done yet
  const badGate = approveGate(taskDir, 'gate-design', { homeDir: home });
  assert.equal(badGate.ok, false);
  assert.ok(badGate.errors.length > 0);
});

test('runUntilGate executes parallel panel & routes messages until gate-design, plus stack-aware checks & stats', async () => {
  const home = makeTempDir('sdlc-wave-home-');
  const goProj = makeTempDir('sdlc-wave-go-');
  fs.writeFileSync(path.join(goProj, 'go.mod'), 'module example.com/wave\n');
  fs.mkdirSync(path.join(goProj, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(goProj, '.sdlc', 'team.json'),
    JSON.stringify({
      version: 1,
      roles: {
        'tech-lead': { cli: 'claude', model: 'opus', enabled: true, paths: [] },
        backend: { cli: 'copilot', model: 'gpt-5.4', enabled: true, paths: ['internal/'] },
        frontend: { cli: 'codex', model: 'gpt-5.4', enabled: false, paths: [] },
        mobile: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: false, paths: [] },
        qa: { cli: 'opencode', model: 'opencode/fast', enabled: true, paths: ['test/'] },
        devops: { cli: 'copilot', model: 'gpt-5.4', enabled: false, paths: [] },
        security: { cli: 'agy', model: 'gemini-4-neon-high', enabled: false, paths: [] },
        reviewer: { cli: 'claude', model: 'opus', enabled: false, paths: [] },
      },
    }),
  );

  // Stack-aware checks synthesis on Go repo
  const resolvedCmd = resolveChecksCommand(
    { id: 'checks', type: 'script', run: 'npm run lint && npm run typecheck && npm test' },
    { slug: 'w', workflow: 'feature', steps: {} },
    goProj,
  );
  assert.equal(resolvedCmd, 'go build ./... && go test ./...');

  const taskDir = path.join(goProj, '.claude', 'tasks', 'wave-1');
  initRun(taskDir, 'feature', { homeDir: home, cwd: goProj });

  // Owner resolution from checks.log
  fs.writeFileSync(path.join(taskDir, 'checks.log'), 'FAIL internal/auth/handler.go:42\n');
  const owners = resolveOwnerRoles(
    taskDir,
    new Map([
      ['backend', { paths: ['internal/'], enabled: true }],
      ['qa', { paths: ['test/'], enabled: true }],
    ]),
  );
  assert.deepEqual(owners, ['backend']);

  // runUntilGate runs clarify -> design -> parallel design-review panel -> stops at gate-design
  const waveRes = await runUntilGate(taskDir, {
    homeDir: home,
    cwd: goProj,
    asyncRunner: async (_cmd, args) => {
      const prompt = args[args.length - 1] ?? '';
      if (prompt.includes('Brief: clarify')) {
        fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Plan\n- Auth\n');
      } else if (prompt.includes('Brief: design')) {
        fs.mkdirSync(path.join(taskDir, 'contracts'), { recursive: true });
        fs.writeFileSync(path.join(taskDir, 'contracts', 'api.md'), '# API\nGET /health\n');
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          session_id: 's-1',
          result: 'Status: DONE\n- to: tech-lead | DECISION | looks good',
          usage: { input_tokens: 100, output_tokens: 20 },
          total_cost_usd: 0.01,
        }),
        stderr: '',
      };
    },
  });

  assert.equal(waveRes.status, 'waiting-gate');
  assert.ok(waveRes.gateSteps.includes('gate-design'));
  assert.ok(fs.existsSync(path.join(taskDir, 'design-review.md')));
  assert.ok(fs.readFileSync(path.join(taskDir, 'board.md'), 'utf8').includes('DECISION looks good'));

  const routed = routeMessagesToBoard(taskDir, 'qa', 'qa', '- to: all | HANDOFF | ready\n');
  assert.equal(routed, 1);

  const stats = collectRunStats(goProj);
  assert.equal(stats.totalRuns, 1);
  assert.ok(stats.totalCostUsd > 0);
  // Ensure runStepAsync also exports & executes cleanly
  assert.equal(typeof runStepAsync, 'function');
});

function writeTask(steps: unknown[], roles: Record<string, unknown> = {}): { proj: string; taskDir: string } {
  const proj = makeTempDir('sdlc-async-');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.sdlc', 'team.json'), JSON.stringify({ version: 1, roles }));
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.mkdirSync(path.join(proj, '.sdlc', 'workflows'));
  const workflow = { name: 't', steps: [...steps, { id: 'gate-ship', type: 'gate' }] };
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify(workflow));
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify({ slug: 't', workflow: 't', steps: {} }));
  return { proj, taskDir };
}

test('runStepAsync runs a compound script command through a shell', async () => {
  const run = `node -e "console.log('one')" && node -e "console.log('two')"`;
  const { proj, taskDir } = writeTask([{ id: 'checks', type: 'script', run }]);

  const res = await runStepAsync(taskDir, 'checks', { cwd: proj });

  assert.equal(res.status, 'done', res.output);
  const log = fs.readFileSync(path.join(taskDir, 'checks.log'), 'utf8');
  assert.match(log, /one[\s\S]*two/);
});

test('runStepAsync script timeout also stops the commands started by the shell', async () => {
  const run = `node -e "setTimeout(()=>require('fs').writeFileSync('late','x'),2500)" && node -e ""`;
  const { proj, taskDir } = writeTask([{ id: 'checks', type: 'script', run }]);

  const res = await runStepAsync(taskDir, 'checks', { cwd: proj, timeoutMs: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 2500));

  assert.equal(res.exitCode, 124);
  assert.equal(fs.existsSync(path.join(proj, 'late')), false);
});

test('runStepAsync reports a refused panelist as a failed step', async () => {
  const { proj, taskDir } = writeTask(
    [{ id: 'review', type: 'agent', role: 'panel', panel: ['reviewer', 'security'] }],
    {
      reviewer: { cli: 'claude', model: 'opus', enabled: true },
      security: { cli: 'amp', enabled: true },
    },
  );
  let calls = 0;

  const res = await runStepAsync(taskDir, 'review', {
    cwd: proj,
    homeDir: proj,
    asyncRunner: async () => {
      calls++;
      return { status: 0, stdout: JSON.stringify({ result: 'Status: PASS' }), stderr: '' };
    },
  });

  assert.equal(calls, 1);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.match(res.output ?? '', /## security \(amp\)\nStatus: FAIL - .*read-only/i);
});

test('runProcess reports timeout as 124 and abort as 130, also when aborted before spawning', async () => {
  const sleep = ['-e', 'setTimeout(()=>{},5000)'];

  const timedOut = await runProcess(process.execPath, sleep, { timeoutMs: 200 });
  assert.equal(timedOut.status, 124);
  assert.equal(timedOut.timedOut, true);

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const aborted = await runProcess(process.execPath, sleep, { timeoutMs: 5000, signal: ac.signal });
  assert.equal(aborted.status, 130);
  assert.equal(aborted.aborted, true);

  const early = await runProcess(process.execPath, sleep, { timeoutMs: 5000, signal: ac.signal });
  assert.equal(early.status, 130);
});

test('extractWorkerOutput accepts a markdown-decorated Status line', () => {
  for (const line of ['**Status: DONE.**', '> Status: DONE', '## Status: DONE']) {
    const out = extractWorkerOutput('codex', `intro\n${line}\nbody`);
    assert.equal(out.hasStatusLine, true, line);
    assert.match(out.reportText, /^(\*\*|>|##)/, line);
  }
  assert.equal(extractWorkerOutput('codex', 'The Status: DONE flag').hasStatusLine, false);
});

function writeMultiRepoTask(): { proj: string; taskDir: string } {
  const role = (repo: string) => ({ cli: 'claude', model: 'opus', enabled: true, repo, paths: [] });
  const { proj, taskDir } = writeTask(
    [
      { id: 'be', type: 'agent', role: 'backend' },
      { id: 'fe', type: 'agent', role: 'frontend' },
      {
        id: 'checks',
        type: 'script',
        needs: ['be', 'fe'],
        run: `node -e "require('fs').writeFileSync('ran.txt','x');process.exit(require('fs').existsSync('fail')?3:0)"`,
      },
    ],
    { backend: role('svc-a'), frontend: role('svc-b') },
  );
  for (const repo of ['svc-a', 'svc-b']) fs.mkdirSync(path.join(proj, repo, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      slug: 't',
      workflow: 't',
      steps: { be: { status: 'done', attempts: 1 }, fe: { status: 'done', attempts: 1 } },
    }),
  );
  return { proj, taskDir };
}

async function inDir<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
  }
}

test('runStepAsync runs a script step in each finished role repo and fails if any repo fails', async () => {
  const { proj, taskDir } = writeMultiRepoTask();

  const ok = await inDir(proj, () => runStepAsync(taskDir, 'checks', { homeDir: proj }));
  assert.equal(ok.status, 'done', ok.output);
  assert.equal(fs.existsSync(path.join(proj, 'svc-a', 'ran.txt')), true);
  assert.equal(fs.existsSync(path.join(proj, 'svc-b', 'ran.txt')), true);
  assert.equal(fs.existsSync(path.join(proj, 'ran.txt')), false);
  assert.match(fs.readFileSync(path.join(taskDir, 'checks.log'), 'utf8'), /== svc-a[\s\S]*== svc-b/);

  fs.writeFileSync(path.join(proj, 'svc-b', 'fail'), '');
  const bad = await inDir(proj, () => runStepAsync(taskDir, 'checks', { homeDir: proj, force: true }));
  assert.equal(bad.status, 'failed');
  assert.equal(bad.exitCode, 3);
});

test('runStepAsync keeps running a script step at the base dir when no role has a repo', async () => {
  const { proj, taskDir } = writeTask([
    { id: 'checks', type: 'script', run: `node -e "require('fs').writeFileSync('ran.txt','x')"` },
  ]);
  const res = await inDir(proj, () => runStepAsync(taskDir, 'checks', { homeDir: proj }));
  assert.equal(res.status, 'done', res.output);
  assert.equal(fs.existsSync(path.join(proj, 'ran.txt')), true);
});

test('runStepAsync records timedOut for a script step that exceeds its timeout', async () => {
  const { proj, taskDir } = writeTask([{ id: 'checks', type: 'script', run: `node -e "setTimeout(()=>{},5000)"` }]);

  const res = await runStepAsync(taskDir, 'checks', { cwd: proj, timeoutMs: 500 });

  assert.equal(res.ok, false);
  assert.equal(res.timedOut, true);
  const state = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  assert.equal(state.steps.checks.timedOut, true);
});

test('runStepAsync records timedOut for an agent step and clears it on a clean rerun', async () => {
  const { proj, taskDir } = writeTask([{ id: 'plan', type: 'agent', role: 'tech-lead' }], {
    'tech-lead': { cli: 'claude', model: 'opus', enabled: true, paths: [] },
  });
  const timedOut = await runStepAsync(taskDir, 'plan', {
    cwd: proj,
    homeDir: proj,
    asyncRunner: async () => ({ status: null, stdout: '', stderr: '', timedOut: true }),
  });
  assert.equal(timedOut.timedOut, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).steps.plan.timedOut, true);

  const clean = await runStepAsync(taskDir, 'plan', {
    cwd: proj,
    homeDir: proj,
    force: true,
    asyncRunner: async () => ({ status: 0, stdout: JSON.stringify({ result: 'Status: DONE' }), stderr: '' }),
  });
  assert.equal(clean.ok, true);
  assert.equal(clean.timedOut, undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).steps.plan.timedOut, undefined);
});

test('checkRun reports drift and skip-while-enabled as warnings once every gate is approved', () => {
  const { proj, taskDir } = writeTask([{ id: 'impl', type: 'agent', role: 'backend' }], {
    backend: { cli: 'claude', model: 'opus', enabled: true, paths: [] },
  });
  const write = (gate: Record<string, unknown>) =>
    fs.writeFileSync(
      path.join(taskDir, 'run.json'),
      JSON.stringify({
        slug: 't',
        workflow: 't',
        roleFingerprints: { backend: 'stale' },
        steps: { impl: { status: 'skipped', attempts: 0 }, 'gate-ship': gate },
      }),
    );

  write({ status: 'pending', attempts: 0 });
  const open = checkRun(taskDir, { homeDir: proj });
  assert.ok(open.errors.some((e) => e.includes('drifted')));
  assert.ok(open.errors.some((e) => e.includes('cannot be skipped while role')));
  assert.deepEqual(open.warnings, []);

  write({ status: 'done', attempts: 1, approvedBy: 'user' });
  const closed = checkRun(taskDir, { homeDir: proj });
  assert.deepEqual(closed.errors, []);
  assert.ok(closed.warnings.some((w) => w.includes('drifted')));
  assert.ok(closed.warnings.some((w) => w.includes('cannot be skipped while role')));
});

test('parseArgs validates --timeout', () => {
  assert.equal(parseArgs(['--run-step', 'd', 's', '--timeout', '600']).timeout, 600);
  assert.equal(parseArgs(['--run-all', 'd', '--timeout', '1']).timeout, 1);
  for (const bad of ['0', 'abc', '1.5', '3601', '-5']) {
    assert.throws(() => parseArgs(['--run-step', 'd', 's', '--timeout', bad]), /--timeout must be/);
  }
  assert.throws(() => parseArgs(['--timeout', '30']), /--timeout requires/);
});

const okRun = (text = 'Status: DONE') => ({ status: 0, stdout: JSON.stringify({ result: text }), stderr: '' });

test('a panelist without a status line fails the panel and its raw log is kept', async () => {
  const { proj, taskDir } = writeTask(
    [{ id: 'review', type: 'agent', role: 'panel', panel: ['reviewer', 'security'] }],
    {
      reviewer: { cli: 'claude', model: 'opus', enabled: true },
      security: { cli: 'claude', model: 'opus', enabled: true },
    },
  );
  const res = await runStepAsync(taskDir, 'review', {
    cwd: proj,
    homeDir: proj,
    asyncRunner: async (_c, args) =>
      args.join(' ').includes('Panelist role: security')
        ? { status: 0, stdout: JSON.stringify({ result: 'no output produced' }), stderr: 'permission auto-denied' }
        : okRun('Status: PASS'),
  });
  assert.equal(res.ok, false);
  assert.match(res.output ?? '', /## security \(claude\)\nStatus: FAIL - no status line \(see review-security\.log\)/);
  assert.match(fs.readFileSync(path.join(taskDir, 'review-security.log'), 'utf8'), /permission auto-denied/);
  assert.ok(fs.existsSync(path.join(taskDir, 'review-reviewer.log')));
});

test('a timed-out panelist records timedOut on the panel step', async () => {
  const { proj, taskDir } = writeTask([{ id: 'review', type: 'agent', role: 'panel', panel: ['reviewer'] }], {
    reviewer: { cli: 'claude', model: 'opus', enabled: true },
  });
  const res = await runStepAsync(taskDir, 'review', {
    cwd: proj,
    homeDir: proj,
    asyncRunner: async () => ({ status: null, stdout: '', stderr: '', timedOut: true }),
  });
  assert.equal(res.timedOut, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).steps.review.timedOut, true);
});

test('prepareStep hands read-only roles the log of the script step they need, and write roles nothing', () => {
  const roles = {
    reviewer: { cli: 'codex', model: 'gpt-6.2-astra', enabled: true },
    frontend: { cli: 'agy', model: 'gemini-4-neon-high', enabled: true },
  };
  const { proj, taskDir } = writeTask(
    [
      { id: 'checks', type: 'script', run: 'node -e ""' },
      { id: 'review', type: 'agent', role: 'reviewer', needs: ['checks'] },
      { id: 'fix', type: 'agent', role: 'frontend', needs: ['checks'] },
    ],
    roles,
  );
  const lines = Array.from({ length: 60 }, (_, i) => `check line ${i}`);
  fs.writeFileSync(path.join(taskDir, 'checks.log'), `${lines.join('\n')}\n`);
  const run = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  run.steps = { checks: { status: 'done', attempts: 1 } };
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify(run));

  const review = fs.readFileSync(prepareStep(taskDir, 'review', { homeDir: proj }).briefPath, 'utf8');
  assert.match(review, /## Check Results/);
  assert.match(review, /### checks \(status: done, last 40 lines of checks\.log\)/);
  assert.ok(review.includes('check line 59'));
  assert.equal(review.includes('check line 5\n'), false);

  const fix = fs.readFileSync(prepareStep(taskDir, 'fix', { homeDir: proj }).briefPath, 'utf8');
  assert.equal(fix.includes('## Check Results'), false);

  fs.rmSync(path.join(taskDir, 'checks.log'));
  const noLog = fs.readFileSync(prepareStep(taskDir, 'review', { homeDir: proj }).briefPath, 'utf8');
  assert.equal(noLog.includes('## Check Results'), false);
});

test('agent steps write <step>.log with raw stderr', async () => {
  const { proj, taskDir } = writeTask([{ id: 'plan', type: 'agent', role: 'tech-lead' }], {
    'tech-lead': { cli: 'claude', model: 'opus', enabled: true },
  });
  await runStepAsync(taskDir, 'plan', {
    cwd: proj,
    homeDir: proj,
    asyncRunner: async () => ({ status: 1, stdout: '', stderr: 'You are not logged in' }),
  });
  assert.match(fs.readFileSync(path.join(taskDir, 'plan.log'), 'utf8'), /You are not logged in/);
  assert.match(fs.readFileSync(path.join(taskDir, 'plan-report.md'), 'utf8'), /not logged in/);
});

test('a retry after a failed step starts a fresh session, but a first run resumes', async () => {
  const { proj, taskDir } = writeTask([{ id: 'plan', type: 'agent', role: 'tech-lead' }], {
    'tech-lead': { cli: 'claude', model: 'opus', enabled: true },
  });
  const runPath = path.join(taskDir, 'run.json');
  const seen: string[][] = [];
  const asyncRunner = async (_c: string, args: string[]) => {
    seen.push(args);
    return okRun('Status: FAIL');
  };
  fs.writeFileSync(
    runPath,
    JSON.stringify({ slug: 't', workflow: 't', steps: {}, sessions: { 'tech-lead': { cli: 'claude', id: 'old-1' } } }),
  );
  await runStepAsync(taskDir, 'plan', { cwd: proj, homeDir: proj, asyncRunner });
  assert.ok(seen[0]?.includes('old-1'), 'first run resumes the existing session');

  const state = JSON.parse(fs.readFileSync(runPath, 'utf8'));
  state.sessions['tech-lead'] = { cli: 'claude', id: 'old-2' };
  fs.writeFileSync(runPath, JSON.stringify(state));
  await runStepAsync(taskDir, 'plan', { cwd: proj, homeDir: proj, asyncRunner });
  assert.equal(seen[1]?.includes('old-2'), false, 'retry after failure must not resume');
});

function gitRepo(branch: string): string {
  const dir = makeTempDir('sdlc-branch-');
  execFileSync('git', ['init', '-q', '-b', branch], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], {
    cwd: dir,
  });
  return dir;
}

test('write steps refuse to run on a default branch unless forced', async () => {
  const steps = [{ id: 'impl', type: 'agent', role: 'backend' }];
  const roles = { backend: { cli: 'claude', model: 'opus', enabled: true } };
  const { taskDir } = writeTask(steps, roles);
  const main = gitRepo('main');
  const asyncRunner = async () => okRun();

  await assert.rejects(
    runStepAsync(taskDir, 'impl', {
      cwd: main,
      homeDir: main,
      asyncRunner,
      rosterPath: path.join(taskDir, '..', '..', '..', '.sdlc', 'team.json'),
    }),
    /would run on branch "main".*create a feature branch/,
  );
  const forced = await runStepAsync(taskDir, 'impl', {
    cwd: main,
    homeDir: main,
    asyncRunner,
    force: true,
    rosterPath: path.join(taskDir, '..', '..', '..', '.sdlc', 'team.json'),
  });
  assert.equal(forced.ok, true);

  const feature = gitRepo('feat/x');
  const ok = await runStepAsync(taskDir, 'impl', {
    cwd: feature,
    homeDir: feature,
    asyncRunner,
    force: false,
    rosterPath: path.join(taskDir, '..', '..', '..', '.sdlc', 'team.json'),
  });
  assert.equal(ok.ok, true);
});

test('read-only roles may run on a default branch', async () => {
  const { taskDir } = writeTask([{ id: 'plan', type: 'agent', role: 'tech-lead' }], {
    'tech-lead': { cli: 'claude', model: 'opus', enabled: true },
  });
  const main = gitRepo('main');
  const res = await runStepAsync(taskDir, 'plan', {
    cwd: main,
    homeDir: main,
    asyncRunner: async () => okRun(),
    rosterPath: path.join(taskDir, '..', '..', '..', '.sdlc', 'team.json'),
  });
  assert.equal(res.ok, true);
});

test('prepareStep brief has one-command rules, and the no-commit rule only for write roles', () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 'impl', type: 'agent', role: 'backend' },
      { id: 'plan', type: 'agent', role: 'reviewer' },
    ],
    { backend: { cli: 'claude', enabled: true }, reviewer: { cli: 'claude', enabled: true } },
  );
  const opts = { homeDir: proj, rosterPath: path.join(proj, '.sdlc', 'team.json') };
  const write = fs.readFileSync(prepareStep(taskDir, 'impl', opts).briefPath, 'utf8');
  const read = fs.readFileSync(prepareStep(taskDir, 'plan', opts).briefPath, 'utf8');
  assert.match(write, /one shell command per tool call/);
  assert.match(write, /Do not commit, push, or switch branches/);
  assert.match(read, /one shell command per tool call/);
  assert.doesNotMatch(read, /Do not commit/);
});

test('initRun --skip-role skips roles for this run only, and checkRun accepts it', () => {
  const role = (cli = 'claude') => ({ cli, model: 'm', enabled: true, paths: [] });
  const { proj, taskDir } = writeTask(
    [
      { id: 'impl', type: 'agent', role: 'backend' },
      { id: 'ui', type: 'agent', role: 'frontend' },
      { id: 'review', type: 'agent', role: 'panel', panel: ['backend', 'frontend'] },
    ],
    { backend: role(), frontend: role() },
  );
  const rosterPath = path.join(proj, '.sdlc', 'team.json');
  fs.rmSync(path.join(taskDir, 'run.json'));
  const res = initRun(taskDir, 't', { homeDir: proj, rosterPath, skipRoles: ['frontend'] });
  assert.equal(res.steps.ui?.status, 'skipped');
  assert.equal(res.steps.impl?.status, 'pending');
  assert.equal(res.steps.review?.status, 'pending');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).skipRoles, ['frontend']);

  const check = checkRun(taskDir, { homeDir: proj, rosterPath });
  assert.deepEqual(
    check.errors.filter((e) => /skipped|skipRoles/.test(e)),
    [],
  );
  fs.appendFileSync(
    path.join(taskDir, 'board.md'),
    '[s] impl → backend: for-backend\n[s] ui → frontend: for-frontend\n',
  );
  const brief = fs.readFileSync(prepareStep(taskDir, 'review', { homeDir: proj, rosterPath }).briefPath, 'utf8');
  assert.doesNotMatch(brief, /for-backend/);
  assert.doesNotMatch(brief, /for-frontend/);

  assert.throws(
    () => initRun(taskDir, 't', { homeDir: proj, rosterPath, force: true, skipRoles: ['qa'] }),
    /protected/,
  );
  assert.throws(
    () => initRun(taskDir, 't', { homeDir: proj, rosterPath, force: true, skipRoles: ['nope'] }),
    /unknown role/,
  );

  const runPath = path.join(taskDir, 'run.json');
  const state = JSON.parse(fs.readFileSync(runPath, 'utf8'));
  state.skipRoles = ['qa'];
  fs.writeFileSync(runPath, JSON.stringify(state));
  assert.ok(checkRun(taskDir, { homeDir: proj, rosterPath }).errors.some((e) => /protected role "qa"/.test(e)));
});

test('a skipped panelist is excluded from the panel run', async () => {
  const role = { cli: 'claude', model: 'm', enabled: true };
  const { proj, taskDir } = writeTask(
    [{ id: 'review', type: 'agent', role: 'panel', panel: ['backend', 'frontend'] }],
    {
      backend: role,
      frontend: role,
    },
  );
  const rosterPath = path.join(proj, '.sdlc', 'team.json');
  fs.rmSync(path.join(taskDir, 'run.json'));
  initRun(taskDir, 't', { homeDir: proj, rosterPath, skipRoles: ['frontend'] });
  const prompts: string[] = [];
  await runStepAsync(taskDir, 'review', {
    cwd: proj,
    homeDir: proj,
    rosterPath,
    asyncRunner: async (_c, args) => {
      prompts.push(args.join(' '));
      return okRun('Status: PASS');
    },
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0] ?? '', /Panelist role: backend/);
});

test('parseArgs validates --skip-role', () => {
  assert.deepEqual(parseArgs(['--init-run', 'd', '--skip-role', 'frontend, mobile']).skipRoles, ['frontend', 'mobile']);
  assert.throws(() => parseArgs(['--skip-role', 'frontend']), /--skip-role requires --init-run/);
});

test('initRun --repo stores a run-level repo and rejects unsafe or non-git targets', () => {
  const { proj, taskDir } = writeTask([{ id: 'impl', type: 'agent', role: 'backend' }], {
    backend: { cli: 'claude', model: 'm', enabled: true, paths: [] },
  });
  const rosterPath = path.join(proj, '.sdlc', 'team.json');
  fs.mkdirSync(path.join(proj, 'svc', '.git'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'plain'));
  fs.rmSync(path.join(taskDir, 'run.json'));
  initRun(taskDir, 't', { homeDir: proj, rosterPath, cwd: proj, repo: 'svc' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).repo, 'svc');
  for (const repo of ['plain', 'missing', '../svc']) {
    assert.throws(
      () => initRun(taskDir, 't', { homeDir: proj, rosterPath, cwd: proj, force: true, repo }),
      /--repo/,
      repo,
    );
  }
});

test('resolveScriptRepoDirs uses the role an owner step ran as, then the run-level repo', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-repo-dirs-'));
  after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const d of ['api', 'svc']) fs.mkdirSync(path.join(base, d, '.git'), { recursive: true });
  const byId = new Map<string, { id: string; type: string; role?: string }>([
    ['fix', { id: 'fix', type: 'agent', role: 'owner' }],
  ]);
  const roster = new Map([['backend', { cli: 'claude', enabled: true, paths: [], repo: 'api' }]]);
  const run = (state: object) =>
    resolveScriptRepoDirs(base, state as never, byId as never, roster as never).map((d) => path.basename(d));

  assert.deepEqual(run({ steps: { fix: { status: 'done', attempts: 1, role: 'backend' } } }), ['api']);
  assert.deepEqual(run({ steps: { fix: { status: 'done', attempts: 1 } } }), [path.basename(base)]);
  assert.deepEqual(run({ repo: 'svc', steps: { fix: { status: 'done', attempts: 1, role: 'ghost' } } }), ['svc']);
});

test('parseArgs validates --repo', () => {
  assert.equal(parseArgs(['--init-run', 'd', '--repo', 'svc']).repo, 'svc');
  assert.throws(() => parseArgs(['--repo', 'svc']), /--repo requires/);
});

test('worktree setup/clean use --repo for roles without their own repo, and reject bad targets', () => {
  const umbrella = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-wt-repo-'));
  after(() => fs.rmSync(umbrella, { recursive: true, force: true }));
  const svc = path.join(umbrella, 'svc');
  fs.mkdirSync(path.join(umbrella, '.sdlc'), { recursive: true });
  fs.mkdirSync(svc);
  fs.writeFileSync(
    path.join(umbrella, '.sdlc', 'team.json'),
    JSON.stringify({ roles: { backend: { cli: 'agy', model: 'm', paths: [] } } }),
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: svc, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: svc, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: svc, stdio: 'pipe' });
  fs.writeFileSync(path.join(svc, 'a.txt'), 'a\n');
  execFileSync('git', ['add', '.'], { cwd: svc, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: svc, stdio: 'pipe' });

  const res = setupRoleWorktree(umbrella, 'backend', 'x', { homeDir: umbrella, cwd: umbrella, repo: 'svc' });
  assert.equal(res.repoDir, svc);
  assert.equal(res.worktreeDir, path.join(umbrella, 'svc-backend'));
  assert.ok(fs.existsSync(res.worktreeDir));

  const cleaned = cleanRoleWorktrees(umbrella, ['backend'], { homeDir: umbrella, cwd: umbrella, repo: 'svc' });
  assert.deepEqual(cleaned.removed, [res.worktreeDir]);

  for (const repo of ['missing', '../svc']) {
    assert.throws(() => assertTargetRepo(umbrella, repo), /--repo/);
    assert.throws(
      () => setupRoleWorktree(umbrella, 'backend', 'y', { homeDir: umbrella, cwd: umbrella, repo }),
      /--repo/,
    );
  }
});

test('parseArgs accepts --repo with worktree and check-paths commands', () => {
  assert.equal(parseArgs(['--worktree-setup', 'd', '--role', 'backend', '--repo', 'svc']).repo, 'svc');
  assert.equal(parseArgs(['--worktree-clean', 'd', '--repo', 'svc']).repo, 'svc');
  assert.equal(parseArgs(['--check-paths', 'd', '--role', 'backend', '--repo', 'svc']).repo, 'svc');
});

test('prepareStep adds ## Plan before ## Contracts and an owner step sees backend and owner board lines', () => {
  const { proj, taskDir } = writeTask([{ id: 'fix', type: 'agent', role: 'owner' }], {
    backend: { cli: 'codex', model: 'm1' },
  });
  const rosterPath = path.join(proj, '.sdlc', 'team.json');
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Plan\n- unique-plan-marker\n');
  fs.mkdirSync(path.join(taskDir, 'contracts'));
  fs.writeFileSync(path.join(taskDir, 'contracts', 'c.md'), 'contract body\n');
  fs.writeFileSync(
    path.join(taskDir, 'board.md'),
    '[s] qa → backend: HANDOFF for-backend\n[s] qa → owner: HANDOFF for-owner\n[s] qa → frontend: HANDOFF for-frontend\n',
  );

  const brief = fs.readFileSync(prepareStep(taskDir, 'fix', { homeDir: proj, rosterPath }).briefPath, 'utf8');

  assert.match(brief, /for-backend/);
  assert.match(brief, /for-owner/);
  assert.doesNotMatch(brief, /for-frontend/);
  assert.ok(brief.indexOf('## Plan') > -1 && brief.indexOf('## Plan') < brief.indexOf('## Contracts'));
  assert.match(brief, /unique-plan-marker/);
});

test('runStepAsync regenerates a stale brief after contracts change', async () => {
  const { proj, taskDir } = writeTask([{ id: 'impl', type: 'agent', role: 'backend' }], {
    backend: { cli: 'codex', model: 'm1' },
  });
  fs.mkdirSync(path.join(taskDir, 'contracts'));
  fs.writeFileSync(path.join(taskDir, 'contracts', 'c.md'), 'old-contract\n');
  prepareStep(taskDir, 'impl', { homeDir: proj });
  fs.writeFileSync(path.join(taskDir, 'contracts', 'c.md'), 'new-contract\n');

  let seen = '';
  await runStepAsync(taskDir, 'impl', {
    cwd: proj,
    homeDir: proj,
    force: true,
    asyncRunner: async (_cmd, args) => {
      seen = args[args.length - 1] ?? '';
      return { status: 0, stdout: 'Status: DONE\n', stderr: '', timedOut: false };
    },
  });

  assert.match(seen, /new-contract/);
  assert.doesNotMatch(seen, /old-contract/);
});

test('runStepAsync marks **Status:** FAIL and Status: FAIL followed by >50 lines as failed', async () => {
  const { proj, taskDir } = writeTask([{ id: 'impl', type: 'agent', role: 'backend' }], {
    backend: { cli: 'codex', model: 'm1' },
  });

  const boldFail = await runStepAsync(taskDir, 'impl', {
    cwd: proj,
    homeDir: proj,
    force: true,
    asyncRunner: async () => ({
      status: 0,
      stdout: '**Status:** FAIL\n- test failure\n',
      stderr: '',
      timedOut: false,
    }),
  });
  assert.equal(boldFail.ok, false);
  assert.equal(boldFail.status, 'failed');

  const longFailBody = `Status: FAIL\n${Array.from({ length: 52 }, (_, i) => `- detail ${i + 1}`).join('\n')}\n`;
  const longFail = await runStepAsync(taskDir, 'impl', {
    cwd: proj,
    homeDir: proj,
    force: true,
    asyncRunner: async () => ({
      status: 0,
      stdout: longFailBody,
      stderr: '',
      timedOut: false,
    }),
  });
  assert.equal(longFail.ok, false);
  assert.equal(longFail.status, 'failed');
});

test('runStepAsync does not mark a panel done when a panelist returns Status: BLOCKED', async () => {
  const { proj, taskDir } = writeTask(
    [{ id: 'design-review', type: 'agent', role: 'panel', panel: ['backend', 'frontend'] }],
    {
      backend: { cli: 'codex', model: 'm1', enabled: true },
      frontend: { cli: 'claude', model: 'm2', enabled: true },
    },
  );

  const res = await runStepAsync(taskDir, 'design-review', {
    cwd: proj,
    homeDir: proj,
    force: true,
    asyncRunner: async (cmd) => ({
      status: 0,
      stdout: cmd === 'codex' ? 'Status: DONE\n- looks good\n' : 'Status: BLOCKED\n- missing API contract\n',
      stderr: '',
      timedOut: false,
    }),
  });

  assert.equal(res.ok, false);
  assert.equal(res.status, 'blocked');
});

test('runStepAsync rejects a panel when an enabled panelist has no configured CLI', async () => {
  const { proj, taskDir } = writeTask(
    [{ id: 'design-review', type: 'agent', role: 'panel', panel: ['backend', 'frontend'] }],
    {
      backend: { cli: 'codex', model: 'm1', enabled: true },
      frontend: { enabled: true },
    },
  );

  await assert.rejects(
    () =>
      runStepAsync(taskDir, 'design-review', {
        cwd: proj,
        homeDir: proj,
        force: true,
        asyncRunner: async () => ({ status: 0, stdout: 'Status: DONE\n', stderr: '', timedOut: false }),
      }),
    /cli|panel|frontend/i,
  );
});

test('extractWorkerOutput and runStepAsync accept documented - **Status**: DONE format', async () => {
  const extracted = extractWorkerOutput('codex', '- **Status**: DONE\n- **Files Modified**: `a.ts`\n');
  assert.equal(extracted.hasStatusLine, true);

  const { proj, taskDir } = writeTask([{ id: 'impl', type: 'agent', role: 'backend' }], {
    backend: { cli: 'codex', model: 'm1' },
  });

  const doneRes = await runStepAsync(taskDir, 'impl', {
    cwd: proj,
    homeDir: proj,
    force: true,
    asyncRunner: async () => ({
      status: 0,
      stdout: '- **Status**: DONE\n- **Verification**: ok\n',
      stderr: '',
      timedOut: false,
    }),
  });
  assert.equal(doneRes.ok, true);
  assert.equal(doneRes.status, 'done');

  const failRes = await runStepAsync(taskDir, 'impl', {
    cwd: proj,
    homeDir: proj,
    force: true,
    asyncRunner: async () => ({
      status: 0,
      stdout: '- **Status**: FAIL\n- **Verification**: failed\n',
      stderr: '',
      timedOut: false,
    }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.status, 'failed');
});

test('runStepAsync gives each panelist an individually scoped board brief', async () => {
  const { proj, taskDir } = writeTask(
    [{ id: 'design-review', type: 'agent', role: 'panel', panel: ['backend', 'frontend'] }],
    {
      backend: { cli: 'codex', model: 'm1', enabled: true },
      frontend: { cli: 'claude', model: 'm2', enabled: true },
    },
  );
  fs.writeFileSync(
    path.join(taskDir, 'board.md'),
    `${[
      '[clarify] tech-lead → backend: QUESTION backend-only-note',
      '[clarify] tech-lead → frontend: QUESTION frontend-only-note',
      '[clarify] tech-lead → all: DECISION shared-note',
    ].join('\n')}\n`,
  );

  const promptsByCli = new Map<string, string>();
  await runStepAsync(taskDir, 'design-review', {
    cwd: proj,
    homeDir: proj,
    force: true,
    asyncRunner: async (cmd, args) => {
      promptsByCli.set(cmd, args.join('\n'));
      return { status: 0, stdout: 'Status: DONE\n', stderr: '', timedOut: false };
    },
  });

  const backendPrompt = promptsByCli.get('codex') ?? '';
  const frontendPrompt = promptsByCli.get('claude') ?? '';
  assert.match(backendPrompt, /backend-only-note/);
  assert.match(backendPrompt, /shared-note/);
  assert.doesNotMatch(backendPrompt, /frontend-only-note/);
  assert.match(frontendPrompt, /frontend-only-note/);
  assert.match(frontendPrompt, /shared-note/);
  assert.doesNotMatch(frontendPrompt, /backend-only-note/);
});

test('extractWorkerOutput ignores an unfilled status template and takes the real status line', () => {
  assert.equal(extractWorkerOutput('codex', 'Status: DONE | FAIL | BLOCKED\n').hasStatusLine, false);
  const extracted = extractWorkerOutput(
    'codex',
    'Status: DONE\nNote: the old Status: BLOCKED text\n- **Status**: FAIL\n',
  );
  assert.equal(extracted.status, 'FAIL');
});

test('gates and steps with unmet prerequisites are not ready and cannot be run or approved', async () => {
  const home = makeTempDir('sdlc-re-prereq-home-');
  const proj = makeTempDir('sdlc-re-prereq-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  initRun(taskDir, 'bugfix', { homeDir: home, cwd: proj });

  const status = getRunStatus(taskDir, { homeDir: home });
  assert.ok(status.readySteps.includes('reproduce'));
  assert.ok(!status.readySteps.includes('gate-accept'));
  assert.ok(!status.readySteps.includes('fix'));

  const approval = approveGate(taskDir, 'gate-accept', { homeDir: home });
  assert.equal(approval.ok, false);
  assert.ok(
    approval.errors.some((e) => /not ready/.test(e)),
    JSON.stringify(approval.errors),
  );
  const after = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  assert.notEqual(after.steps['gate-accept']?.approvedBy, 'user');

  await assert.rejects(runStepAsync(taskDir, 'fix', { homeDir: home }), /not ready: waiting for/);
});

test('runUntilGate stops with the validation errors when the board is invalid', async () => {
  const home = makeTempDir('sdlc-re-wave-home-');
  const proj = makeTempDir('sdlc-re-wave-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  initRun(taskDir, 'bugfix', { homeDir: home, cwd: proj });
  fs.appendFileSync(path.join(taskDir, 'board.md'), '[reproduce] tech-lead → all: INFO bogus\n');

  const res = await runUntilGate(taskDir, { homeDir: home });
  assert.equal(res.status, 'failed');
  assert.ok(res.errors.length > 0);
  assert.equal(res.results.length, 0);
});

test('a second worker cannot claim a step that is already running', async () => {
  const { proj, taskDir } = writeTask([{ id: 'checks', type: 'script', run: 'node -e ""' }]);
  let calls = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runner = async () => {
    calls += 1;
    await gate;
    return { status: 0, stdout: 'ok', stderr: '' };
  };
  const first = runStepAsync(taskDir, 'checks', { cwd: proj, asyncRunner: runner });
  await assert.rejects(runStepAsync(taskDir, 'checks', { cwd: proj, asyncRunner: runner }), /already running/);
  release();
  const res = await first;
  assert.equal(res.status, 'done');
  assert.equal(calls, 1);
  const run = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  assert.equal(run.steps.checks.claim, undefined);
  assert.equal(fs.existsSync(path.join(taskDir, 'run.lock')), false);
});

test('a result from a reset step is discarded instead of overwriting the reset state', async () => {
  const { proj, taskDir } = writeTask([{ id: 'checks', type: 'script', run: 'node -e ""' }]);
  const runner = async () => {
    rerunFromStep(taskDir, 'checks', { homeDir: proj });
    return { status: 0, stdout: 'late', stderr: '' };
  };
  await assert.rejects(runStepAsync(taskDir, 'checks', { cwd: proj, asyncRunner: runner }), /reset or superseded/);
  const run = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  assert.equal(run.steps.checks.status, 'pending');
  assert.equal(run.steps.checks.claim, undefined);
});

test('a wave waits for sibling steps before surfacing a rejection', async () => {
  const roles = { 'tech-lead': { cli: 'claude', model: 'opus', enabled: true } };
  const { proj, taskDir } = writeTask(
    [
      { id: 'a', type: 'agent', role: 'tech-lead' },
      { id: 'b', type: 'agent', role: 'tech-lead' },
    ],
    roles,
  );
  const initial = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  initial.steps = { a: { status: 'pending', attempts: 0 }, b: { status: 'pending', attempts: 0 } };
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify(initial));
  let siblingFinished = false;
  let started = 0;
  const runner = async () => {
    started += 1;
    if (started === 1) throw new Error('boom');
    await new Promise((r) => setTimeout(r, 50));
    siblingFinished = true;
    return okRun();
  };
  await assert.rejects(runNextWave(taskDir, { cwd: proj, homeDir: proj, asyncRunner: runner }), /boom/);
  assert.equal(siblingFinished, true);
});

test('initRun --force archives the previous board instead of reusing its stale messages', () => {
  const home = makeTempDir('sdlc-re-force-home-');
  const proj = makeTempDir('sdlc-re-force-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  initRun(taskDir, 'feature', { homeDir: home, cwd: proj });
  fs.appendFileSync(path.join(taskDir, 'board.md'), '[design] backend → all: DECISION old\n');
  initRun(taskDir, 'bugfix', { homeDir: home, cwd: proj, force: true });
  assert.equal(fs.readFileSync(path.join(taskDir, 'board.md'), 'utf8').includes('DECISION old'), false);
  assert.ok(fs.readdirSync(taskDir).some((f) => /^board\..*\.prev\.md$/.test(f)));
  assert.deepEqual(checkRun(taskDir, { homeDir: home }).errors, []);
});

function initGitRepo(prefix: string): string {
  const repo = makeTempDir(prefix);
  execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  fs.mkdirSync(path.join(repo, 'src/api'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs/a.md'), 'doc\n');
  fs.writeFileSync(path.join(repo, 'src/api/keep.ts'), 'k\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  return repo;
}

test('verifyOwnedPaths flags a rename whose source is outside the owned paths', () => {
  const repo = initGitRepo('sdlc-wt-rename-');
  execFileSync('git', ['mv', 'docs/a.md', 'src/api/a.md'], { cwd: repo, stdio: 'pipe' });
  const res = verifyOwnedPaths(repo, ['src/api']);
  assert.equal(res.ok, false);
  assert.ok(res.violations.includes('docs/a.md'), `violations: ${res.violations.join(',')}`);
});

test('setupRoleWorktree refuses an unrelated sibling dir; cleanRoleWorktrees refuses foreign and dirty worktrees', () => {
  const home = makeTempDir('sdlc-wt-home-');
  const repo = initGitRepo('sdlc-wt-own-');
  const sibling = path.resolve(repo, '..', `${path.basename(repo)}-backend`);
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'precious.txt'), 'keep me\n');
  assert.throws(() => setupRoleWorktree(repo, 'backend', 'w', { homeDir: home }), /not a git worktree/);
  assert.throws(() => cleanRoleWorktrees(repo, ['backend'], { homeDir: home }), /refusing to use/);
  assert.ok(fs.existsSync(path.join(sibling, 'precious.txt')));
  fs.rmSync(sibling, { recursive: true, force: true });
  fs.symlinkSync(repo, sibling, 'dir');
  assert.throws(() => setupRoleWorktree(repo, 'backend', 'w', { homeDir: home }), /symlink/);
  fs.unlinkSync(sibling);

  const wt = setupRoleWorktree(repo, 'backend', 'w', { homeDir: home });
  fs.writeFileSync(path.join(wt.worktreeDir, 'wip.txt'), 'uncommitted\n');
  assert.throws(() => cleanRoleWorktrees(repo, ['backend'], { homeDir: home }), /uncommitted changes/);
  assert.ok(fs.existsSync(wt.worktreeDir));
  fs.rmSync(path.join(wt.worktreeDir, 'wip.txt'));
  assert.equal(cleanRoleWorktrees(repo, ['backend'], { homeDir: home }).removed.length, 1);
});

test('cleanRoleWorktrees surfaces roster errors instead of cleaning nothing', () => {
  const repo = initGitRepo('sdlc-wt-roster-');
  fs.mkdirSync(path.join(repo, '.sdlc'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.sdlc/team.json'), '{ not json');
  assert.throws(() => cleanRoleWorktrees(repo, ['backend'], { homeDir: repo, cwd: repo }));
});

test('dispatch rejects disabled roles and read-only/write step role swaps', async () => {
  const { taskDir } = writeTask([{ id: 'rev', type: 'agent', role: 'reviewer' }], {
    reviewer: { cli: 'claude', model: 'opus', enabled: true },
    backend: { cli: 'codex', model: 'gpt', enabled: true },
    qa: { cli: 'claude', model: 'sonnet', enabled: false },
  });
  const base = {
    asyncRunner: async () => okRun(),
    rosterPath: path.join(taskDir, '..', '..', '..', '.sdlc', 'team.json'),
  };
  await assert.rejects(() => runStepAsync(taskDir, 'rev', { ...base, role: 'backend', force: true }), /cannot replace/);
  await assert.rejects(() => runStepAsync(taskDir, 'rev', { ...base, role: 'qa', force: true }), /disabled or skipped/);
});

test('separation of duties treats an unspecified model as the CLI default', () => {
  const roster = new Map([
    ['backend', { cli: 'codex', enabled: true }],
    ['reviewer', { cli: 'codex', enabled: true }],
  ]);
  assert.equal(findSeparationViolations(roster).length, 1);
});

test('initRun --force refuses to write through a symlinked run.json', () => {
  const home = makeTempDir('sdlc-sym-home-');
  const taskDir = makeTempDir('sdlc-sym-task-');
  const outside = path.join(makeTempDir('sdlc-sym-out-'), 'victim.json');
  fs.writeFileSync(outside, 'keep');
  fs.symlinkSync(outside, path.join(taskDir, 'run.json'));
  assert.throws(() => initRun(taskDir, 'bugfix', { homeDir: home, force: true }), /symlink/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
});

test('parseArgs rejects conflicting actions, flag-like values, bad limits and dry-run on mutations', () => {
  assert.throws(() => parseArgs(['--check-run', 'x', '--inspect']), /Conflicting actions/);
  assert.throws(() => parseArgs(['--init-run', '-h']), /requires a value/);
  assert.throws(() => parseArgs(['issues', '--limit', '3abc']), /--limit must be/);
  assert.throws(() => parseArgs(['--worktree-clean', 'd', '--dry-run']), /--dry-run is not supported/);
  assert.throws(() => parseArgs(['--prepare-step', 'd', 's', '--dry-run']), /--dry-run is not supported/);
  assert.equal(parseArgs(['--issues', '--search', '-label:wontfix']).search, '-label:wontfix');
  assert.throws(() => parseArgs(['--setup-team', '-g', '-p']), /either -g/);
});

test('resolveOwnerRoles matches backslash paths from Windows logs', () => {
  const dir = makeTempDir('sdlc-owner-bs-');
  fs.writeFileSync(path.join(dir, 'checks.log'), 'FAIL web\\src\\index.ts:3\n');
  const owners = resolveOwnerRoles(
    dir,
    new Map([
      ['backend', { paths: ['api/'], enabled: true }],
      ['frontend', { paths: ['web/'], enabled: true }],
    ]),
  );
  assert.deepEqual(owners, ['frontend']);
});

test('rerunFromStep keeps spent budget and clears nothing it should carry', () => {
  const home = makeTempDir('sdlc-carry-home-');
  const proj = makeTempDir('sdlc-carry-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 'carry');
  initRun(taskDir, 'feature', { homeDir: home, cwd: proj });
  const state = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  state.steps.clarify = { status: 'done', attempts: 1, tokens: { costUsd: 1 } };
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify(state));
  rerunFromStep(taskDir, 'clarify', { homeDir: home });
  const after = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  assert.equal(after.carriedCostUsd, 1);
  assert.equal(getRunStatus(taskDir, { homeDir: home }).totals.costUsd, 1);
});

test('runProcess never rejects on invalid arguments', async () => {
  const res = await runProcess(process.execPath, ['-e', '1', 'bad\0arg'], { timeoutMs: 5000 });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /NUL|null bytes|invalid/i);
});

test('a stale run.lock with dead owner is taken over and leaves no claim or tmp files', async () => {
  const { proj, taskDir } = writeTask([{ id: 'checks', type: 'script', run: 'node -e ""' }]);
  const lock = path.join(taskDir, 'run.lock');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid ?? 999_999;
  fs.writeFileSync(lock, `${deadPid}-dead`);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);

  const runner = async () => ({ status: 0, stdout: 'ok', stderr: '' });
  const res = await runStepAsync(taskDir, 'checks', { cwd: proj, asyncRunner: runner });
  assert.equal(res.status, 'done');
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(
    fs.readdirSync(taskDir).filter((f) => f.startsWith('run.lock.claim-') || f.endsWith('.tmp')),
    [],
  );
});

test('a direct step retry keeps the spend of the failed attempt', async () => {
  const { proj, taskDir } = writeTask([{ id: 'plan', type: 'agent', role: 'tech-lead' }], {
    'tech-lead': { cli: 'claude', model: 'opus', enabled: true },
  });
  const asyncRunner = async () => ({
    status: 0,
    stdout: JSON.stringify({ result: 'Status: FAIL', total_cost_usd: 0.5 }),
    stderr: '',
  });
  await runStepAsync(taskDir, 'plan', { cwd: proj, homeDir: proj, asyncRunner });
  await runStepAsync(taskDir, 'plan', { cwd: proj, homeDir: proj, asyncRunner, force: true });
  const run = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  assert.equal(run.carriedCostUsd, 0.5);
  assert.equal(getRunStatus(taskDir, { homeDir: proj }).totals.costUsd, 1);
});

test('a step holding a fresh claim is not offered as ready', () => {
  const { taskDir } = writeTask([{ id: 'checks', type: 'script', run: 'node -e ""' }]);
  const runPath = path.join(taskDir, 'run.json');
  const state = JSON.parse(fs.readFileSync(runPath, 'utf8'));
  state.steps.checks = { status: 'pending', attempts: 0, claim: { id: 'w1', at: Date.now(), ttlMs: 60_000 } };
  fs.writeFileSync(runPath, JSON.stringify(state));
  assert.deepEqual(getRunStatus(taskDir, {}).readySteps, []);
  state.steps.checks.claim.at = Date.now() - 120_000;
  fs.writeFileSync(runPath, JSON.stringify(state));
  assert.deepEqual(getRunStatus(taskDir, {}).readySteps, ['checks']);
});

test('a superseded agent worker leaves no log, report or board entry behind', async () => {
  const { proj, taskDir } = writeTask([{ id: 'plan', type: 'agent', role: 'tech-lead' }], {
    'tech-lead': { cli: 'claude', model: 'opus', enabled: true },
  });
  const board = path.join(taskDir, 'board.md');
  const before = fs.existsSync(board) ? fs.readFileSync(board, 'utf8') : '';
  const asyncRunner = async () => {
    rerunFromStep(taskDir, 'plan', { homeDir: proj });
    return okRun('Status: DONE\nMESSAGE tech-lead -> backend: hello');
  };
  await assert.rejects(runStepAsync(taskDir, 'plan', { cwd: proj, homeDir: proj, asyncRunner }), /superseded/);
  assert.equal(fs.existsSync(path.join(taskDir, 'plan-report.md')), false);
  assert.equal(fs.existsSync(path.join(taskDir, 'plan.log')), false);
  assert.equal(fs.existsSync(board) ? fs.readFileSync(board, 'utf8') : '', before);
});

test('rerunFromStep marks the board so strikes restart for the new attempt', () => {
  const home = makeTempDir('sdlc-rr-home-');
  const proj = makeTempDir('sdlc-rr-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 'rr');
  initRun(taskDir, 'feature', { homeDir: home, cwd: proj });
  rerunFromStep(taskDir, 'clarify', { homeDir: home });
  assert.match(fs.readFileSync(path.join(taskDir, 'board.md'), 'utf8'), /^# rerun: .*clarify/m);
});

test('a rejected role override leaves artifact baselines untouched', async () => {
  const { proj, taskDir } = writeTask([{ id: 'plan', type: 'agent', role: 'tech-lead', artifacts: ['plan.md'] }], {
    'tech-lead': { cli: 'claude', model: 'opus', enabled: true },
  });
  const before = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).artifactBaselines ?? {};
  await assert.rejects(
    runStepAsync(taskDir, 'plan', {
      cwd: proj,
      homeDir: proj,
      role: 'ghost',
      asyncRunner: async () => okRun(),
    }),
    /No CLI configured/,
  );
  const after = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).artifactBaselines ?? {};
  assert.deepEqual(after, before);
});

test('the rerun marker starts on its own line even without a trailing newline', () => {
  const home = makeTempDir('sdlc-rr2-home-');
  const proj = makeTempDir('sdlc-rr2-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 'rr2');
  initRun(taskDir, 'feature', { homeDir: home, cwd: proj });
  fs.appendFileSync(path.join(taskDir, 'board.md'), '[x] a → b: NOTE no newline');
  rerunFromStep(taskDir, 'clarify', { homeDir: home });
  assert.match(fs.readFileSync(path.join(taskDir, 'board.md'), 'utf8'), /\n# rerun: .*clarify/);
});

test('a lock refreshed by a live owner is not taken over as stale', async () => {
  const { proj, taskDir } = writeTask([{ id: 'checks', type: 'script', run: 'node -e ""' }]);
  const lock = path.join(taskDir, 'run.lock');
  fs.writeFileSync(lock, 'live-owner');
  // Fresh mtime: the contender must wait, then time out, and must never delete the live lock.
  // The wait is synchronous, so the live owner is simulated by a separate process releasing the lock.
  spawn(
    process.execPath,
    ['-e', `setTimeout(() => require('fs').rmSync(${JSON.stringify(lock)}, { force: true }), 300)`],
    {
      stdio: 'ignore',
    },
  ).unref();
  const started = Date.now();
  const res = runStepAsync(taskDir, 'checks', {
    cwd: proj,
    asyncRunner: async () => ({ status: 0, stdout: 'ok', stderr: '' }),
  });
  assert.equal((await res).status, 'done');
  assert.ok(Date.now() - started >= 250, 'waited for the live owner instead of taking over');
  assert.equal(fs.readdirSync(taskDir).filter((f) => f.includes('.stale-')).length, 0);
});

test('a superseded panel step leaves no member logs behind', async () => {
  const { proj, taskDir } = writeTask([{ id: 'review', type: 'agent', role: 'panel', panel: ['reviewer'] }], {
    reviewer: { cli: 'claude', model: 'opus', enabled: true },
  });
  const asyncRunner = async () => {
    rerunFromStep(taskDir, 'review', { homeDir: proj });
    return okRun('Status: PASS');
  };
  await assert.rejects(runStepAsync(taskDir, 'review', { cwd: proj, homeDir: proj, asyncRunner }), /superseded/);
  assert.equal(fs.existsSync(path.join(taskDir, 'review-reviewer.log')), false);
  assert.equal(fs.existsSync(path.join(taskDir, 'review-report.md')), false);
});

test('a fast panelist finishing before a reset leaves no member log behind', async () => {
  const { proj, taskDir } = writeTask([{ id: 'review', type: 'agent', role: 'panel', panel: ['reviewer', 'qa'] }], {
    reviewer: { cli: 'claude', model: 'opus', enabled: true },
    qa: { cli: 'claude', model: 'sonnet', enabled: true },
  });
  let calls = 0;
  const asyncRunner = async () => {
    calls += 1;
    if (calls === 1) return okRun('Status: PASS');
    await new Promise((r) => setTimeout(r, 50));
    rerunFromStep(taskDir, 'review', { homeDir: proj });
    return okRun('Status: PASS');
  };
  await assert.rejects(runStepAsync(taskDir, 'review', { cwd: proj, homeDir: proj, asyncRunner }), /superseded/);
  assert.deepEqual(
    fs.readdirSync(taskDir).filter((f) => f.endsWith('.log')),
    [],
  );
});

test('withRunLock recovers from a crashed claim (dead-pid token in claim-<X>-0) and acquires the lock', () => {
  const taskDir = makeTempDir('sdlc-lock-gen1-');
  const lock = path.join(taskDir, 'run.lock');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid ?? 999_999;
  const old = new Date(Date.now() - 120_000);
  fs.writeFileSync(lock, `${deadPid}-owner`);
  fs.utimesSync(lock, old, old);
  const seen = fs.statSync(lock);
  const identity = `${seen.ino}-${seen.mtimeMs}`;
  fs.writeFileSync(`${lock}.claim-${identity}-0`, `${deadPid}-crashed`);

  let acquired = false;
  withRunLock(taskDir, () => {
    acquired = true;
    assert.ok(fs.existsSync(lock));
    // All claims for the stale identity are cleaned up once takeover succeeds.
    assert.deepEqual(
      fs.readdirSync(taskDir).filter((f) => f.startsWith('run.lock.claim-') || f.endsWith('.tmp')),
      [],
    );
  });
  assert.equal(acquired, true);
  assert.equal(fs.existsSync(lock), false);
});

test('a live claim blocks takeover until the lock is removed and acquired via normal creation', () => {
  const taskDir = makeTempDir('sdlc-lock-live-claim-');
  const lock = path.join(taskDir, 'run.lock');
  const removedMarker = path.join(taskDir, 'removed.marker');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid ?? 999_999;
  const old = new Date(Date.now() - 120_000);
  fs.writeFileSync(lock, `${deadPid}-owner`);
  fs.utimesSync(lock, old, old);
  const seen = fs.statSync(lock);
  const identity = `${seen.ino}-${seen.mtimeMs}`;
  fs.writeFileSync(`${lock}.claim-${identity}-0`, `${process.pid}-x`);

  // Spawn before the blocking lockRun call; lockRun sleeps synchronously.
  spawn(
    process.execPath,
    [
      '-e',
      `setTimeout(() => { const fs = require('fs'); fs.rmSync(${JSON.stringify(lock)}, { force: true }); fs.writeFileSync(${JSON.stringify(removedMarker)}, '1'); }, 300)`,
    ],
    { stdio: 'ignore' },
  ).unref();

  const started = Date.now();
  let acquired = false;
  withRunLock(taskDir, () => {
    acquired = true;
  });
  assert.equal(acquired, true);
  assert.ok(Date.now() - started >= 250, 'waited for the lock to be removed instead of taking over');
  assert.equal(fs.existsSync(removedMarker), true, 'acquisition happened after child removed run.lock');
  assert.equal(fs.existsSync(lock), false);
});

test('an empty run.lock (age > 30s, < lease) is not taken over', () => {
  const taskDir = makeTempDir('sdlc-lock-empty-');
  const lock = path.join(taskDir, 'run.lock');
  const removedMarker = path.join(taskDir, 'removed.marker');
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);

  spawn(
    process.execPath,
    [
      '-e',
      `setTimeout(() => { const fs = require('fs'); fs.rmSync(${JSON.stringify(lock)}, { force: true }); fs.writeFileSync(${JSON.stringify(removedMarker)}, '1'); }, 300)`,
    ],
    { stdio: 'ignore' },
  ).unref();

  const started = Date.now();
  let acquired = false;
  withRunLock(taskDir, () => {
    acquired = true;
  });
  assert.equal(acquired, true);
  assert.ok(Date.now() - started >= 250, 'waited for empty run.lock to be removed instead of taking over');
  assert.equal(fs.existsSync(removedMarker), true, 'acquisition happened after child removed empty run.lock');
  assert.equal(fs.existsSync(lock), false);
});

test('an empty claim file is not treated dead after 10s', () => {
  const taskDir = makeTempDir('sdlc-lock-empty-claim-');
  const lock = path.join(taskDir, 'run.lock');
  const removedMarker = path.join(taskDir, 'removed.marker');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid ?? 999_999;
  const old = new Date(Date.now() - 120_000);
  fs.writeFileSync(lock, `${deadPid}-owner`);
  fs.utimesSync(lock, old, old);
  const seen = fs.statSync(lock);
  const identity = `${seen.ino}-${seen.mtimeMs}`;
  const claimPath = `${lock}.claim-${identity}-0`;
  fs.writeFileSync(claimPath, '');
  const claimOld = new Date(Date.now() - 60_000);
  fs.utimesSync(claimPath, claimOld, claimOld);

  spawn(
    process.execPath,
    [
      '-e',
      `setTimeout(() => { const fs = require('fs'); fs.rmSync(${JSON.stringify(lock)}, { force: true }); fs.writeFileSync(${JSON.stringify(removedMarker)}, '1'); }, 300)`,
    ],
    { stdio: 'ignore' },
  ).unref();

  const started = Date.now();
  let acquired = false;
  withRunLock(taskDir, () => {
    acquired = true;
  });
  assert.equal(acquired, true);
  assert.ok(Date.now() - started >= 250, 'waited because empty claim older than 10s stayed live until lease');
  assert.equal(fs.existsSync(removedMarker), true, 'acquisition happened after child removed run.lock');
  assert.equal(fs.existsSync(lock), false);
});

test('a truncated claim token is not treated dead after 10s', () => {
  const taskDir = makeTempDir('sdlc-lock-trunc-claim-');
  const lock = path.join(taskDir, 'run.lock');
  const removedMarker = path.join(taskDir, 'removed.marker');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid ?? 999_999;
  const old = new Date(Date.now() - 120_000);
  fs.writeFileSync(lock, `${deadPid}-owner`);
  fs.utimesSync(lock, old, old);
  const seen = fs.statSync(lock);
  const identity = `${seen.ino}-${seen.mtimeMs}`;
  const claimPath = `${lock}.claim-${identity}-0`;
  fs.writeFileSync(claimPath, String(process.pid).slice(0, -1) || '1'); // partial write: pid prefix only
  const claimOld = new Date(Date.now() - 60_000);
  fs.utimesSync(claimPath, claimOld, claimOld);

  spawn(
    process.execPath,
    [
      '-e',
      `setTimeout(() => { const fs = require('fs'); fs.rmSync(${JSON.stringify(lock)}, { force: true }); fs.writeFileSync(${JSON.stringify(removedMarker)}, '1'); }, 300)`,
    ],
    { stdio: 'ignore' },
  ).unref();

  const started = Date.now();
  let acquired = false;
  withRunLock(taskDir, () => {
    acquired = true;
  });
  assert.equal(acquired, true);
  assert.ok(Date.now() - started >= 250, 'waited because truncated claim older than 10s stayed live until lease');
  assert.equal(fs.existsSync(removedMarker), true, 'acquisition happened after child removed run.lock');
  assert.equal(fs.existsSync(lock), false);
});

test('a panel log never overwrites a step artifact of the same name', async () => {
  const { proj, taskDir } = writeTask(
    [{ id: 'review', type: 'agent', role: 'panel', panel: ['reviewer'], artifacts: ['review-reviewer.log'] }],
    { reviewer: { cli: 'claude', model: 'opus', enabled: true } },
  );
  const res = await runStepAsync(taskDir, 'review', {
    cwd: proj,
    homeDir: proj,
    asyncRunner: async () => okRun('Status: PASS'),
  });
  assert.equal(res.status, 'done');
  assert.match(fs.readFileSync(path.join(taskDir, 'review-reviewer.log'), 'utf8'), /Panel Review/);
});

test('a panel log whose name differs from an artifact only by case is kept on a case-sensitive filesystem', async () => {
  const { proj, taskDir } = writeTask(
    [{ id: 'review', type: 'agent', role: 'panel', panel: ['reviewer'], artifacts: ['Review-Reviewer.log'] }],
    { reviewer: { cli: 'claude', model: 'opus', enabled: true } },
  );
  const res = await runStepAsync(taskDir, 'review', {
    cwd: proj,
    homeDir: proj,
    asyncRunner: async () => okRun('Status: PASS'),
  });
  assert.equal(res.status, 'done');
  const files = fs.readdirSync(taskDir).filter((f) => f.toLowerCase() === 'review-reviewer.log');
  if (files.length === 1) return; // case-insensitive filesystem: the artifact is protected, nothing to compare
  assert.deepEqual(files.sort(), ['Review-Reviewer.log', 'review-reviewer.log']);
});

test('stress: 8 processes racing over one stale lock produce exact counter 160 without overlap', async () => {
  const taskDir = makeTempDir('sdlc-lock-stress-');
  const lock = path.join(taskDir, 'run.lock');
  const counterPath = path.join(taskDir, 'counter.txt');
  const markerPath = path.join(taskDir, 'inside.marker');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid ?? 999_999;
  const old = new Date(Date.now() - 120_000);
  fs.writeFileSync(lock, `${deadPid}-stale`);
  fs.utimesSync(lock, old, old);
  fs.writeFileSync(counterPath, '0');

  const startAt = Date.now() + 400;
  const engineUrl = pathToFileURL(path.join(DEFAULT_PACKAGE_ROOT, 'dist/lib/run-engine.js')).href;
  const script = [
    `import fs from 'node:fs';`,
    `import path from 'node:path';`,
    `import { withRunLock } from ${JSON.stringify(engineUrl)};`,
    `const [taskDir, counterPath, markerPath, startAtStr] = process.argv.slice(1);`,
    `const startAt = Number(startAtStr);`,
    `const sab = new Int32Array(new SharedArrayBuffer(4));`,
    `for (;;) {`,
    `  const rem = startAt - Date.now();`,
    `  if (rem <= 0) break;`,
    `  Atomics.wait(sab, 0, 0, rem);`,
    `}`,
    `for (let i = 0; i < 20; i++) {`,
    `  withRunLock(taskDir, () => {`,
    `    try {`,
    `      fs.writeFileSync(markerPath, String(process.pid), { flag: 'wx' });`,
    `    } catch (err) {`,
    `      fs.writeFileSync(path.join(taskDir, \`overlap-\${process.pid}-\${i}.fail\`), String(err));`,
    `      throw err;`,
    `    }`,
    `    try {`,
    `      const n = Number(fs.readFileSync(counterPath, 'utf8'));`,
    `      fs.writeFileSync(counterPath, String(n + 1));`,
    `    } finally {`,
    `      fs.rmSync(markerPath, { force: true });`,
    `    }`,
    `  });`,
    `}`,
  ].join('\n');

  const workers = Array.from({ length: 8 }, () => {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', script, taskDir, counterPath, markerPath, String(startAt)],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`worker exited with ${code}: ${stderr}`));
      });
    });
  });

  await Promise.all(workers);
  assert.deepEqual(
    fs.readdirSync(taskDir).filter((f) => f.endsWith('.fail')),
    [],
  );
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(Number(fs.readFileSync(counterPath, 'utf8')), 160);
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(
    fs.readdirSync(taskDir).filter((f) => f.startsWith('run.lock.claim-') || f.endsWith('.tmp')),
    [],
  );
});
