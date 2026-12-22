import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { checkRun, findSeparationViolations, isSafeRelativeArtifact, validateWorkflow } from '../lib/check-run.js';
import { readRunStateRolled, refreshRunJsonBestEffort } from '../lib/fs-utils.js';
import { parseArgs } from '../lib/installer.js';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';
import { runProcess } from '../lib/proc.js';
import {
  _runStateTestSeam,
  approveGate,
  assertTargetRepo,
  cleanRoleWorktrees,
  collectRunStats,
  extractWorkerOutput,
  getRunStatus,
  initRun,
  prepareStep,
  RunStateConflict,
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

function initCasTask(): { home: string; proj: string; taskDir: string } {
  const home = makeTempDir('sdlc-cas-home-');
  const proj = makeTempDir('sdlc-cas-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(path.join(proj, '.sdlc', 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({ version: 1, roles: { backend: { cli: 'claude', model: 'opus', enabled: true } } }),
  );
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'workflows', 't.json'),
    JSON.stringify({
      name: 't',
      steps: [
        { id: 's1', type: 'agent', role: 'backend' },
        { id: 'gate-ship', type: 'gate' },
      ],
    }),
  );
  initRun(taskDir, 't', { homeDir: home, cwd: proj });
  return { home, proj, taskDir };
}

test('run-state CAS: two writers at same rev conflict on writeRunState, and updateRunState retries so both land', () => {
  const { taskDir } = initCasTask();
  const sA = _runStateTestSeam.readRunState(taskDir);
  const sB = _runStateTestSeam.readRunState(taskDir);
  assert.equal(sA.rev, 1);
  assert.equal(sB.rev, 1);

  sA.steps.s1 = { status: 'done', attempts: 1 };
  _runStateTestSeam.writeRunState(taskDir, sA);
  assert.equal(sA.rev, 2);

  // Stale writer B targeting rev 1 -> 2 must conflict.
  sB.carriedCostUsd = 1.25;
  assert.throws(() => _runStateTestSeam.writeRunState(taskDir, sB), RunStateConflict);

  // updateRunState with a simulated race on attempt 1 retries on fresh state so both updates land.
  let racedOnce = false;
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    if (!racedOnce) {
      racedOnce = true;
      // Another writer wins rev 3 before this attempt calls writeRunState.
      const winner = _runStateTestSeam.readRunState(taskDir);
      winner.sendbacks = [{ from: 'qa', to: 's1', reason: 'winner-update' }];
      _runStateTestSeam.writeRunState(taskDir, winner);
    }
    st.carriedCostUsd = 1.25;
  });

  const finalState = _runStateTestSeam.readRunState(taskDir);
  assert.equal(finalState.rev, 4);
  assert.equal(finalState.steps.s1?.status, 'done');
  assert.equal(finalState.sendbacks?.[0]?.reason, 'winner-update');
  assert.equal(finalState.carriedCostUsd, 1.25);
});

test('run-state CAS: readRunState rolls forward and refreshes run.json after crash between marker publish and refresh', () => {
  const { taskDir } = initCasTask();
  const base = _runStateTestSeam.readRunState(taskDir);
  assert.equal(base.rev, 1);

  // Hand-create rev 2 marker as if writer crashed right after publishing run.revs/2.json before refreshing run.json.
  const rev2 = { ...base, rev: 2, carriedCostUsd: 3.5 };
  fs.writeFileSync(path.join(taskDir, 'run.revs', '2.json'), `${JSON.stringify(rev2, null, 2)}\n`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).rev, 1);

  const rolled = _runStateTestSeam.readRunState(taskDir);
  assert.equal(rolled.rev, 2);
  assert.equal(rolled.carriedCostUsd, 3.5);

  // run.json was healed on read.
  const onDisk = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  assert.equal(onDisk.rev, 2);
  assert.equal(onDisk.carriedCostUsd, 3.5);
});

test('run-state CAS: incomplete marker is never skipped; writer fails closed with clear message and no lost update', () => {
  const { taskDir } = initCasTask();
  const emptyMarker = path.join(taskDir, 'run.revs', '2.json');
  fs.writeFileSync(emptyMarker, '');

  // Read does not adopt empty marker and does not crash.
  const cur = _runStateTestSeam.readRunState(taskDir);
  assert.equal(cur.rev, 1);

  // Direct write targeting rev 2 conflicts because 2.json is reserved.
  assert.throws(() => _runStateTestSeam.writeRunState(taskDir, { ...cur }), RunStateConflict);
  assert.equal(fs.readFileSync(emptyMarker, 'utf8'), '');

  // updateRunState retries, never skips 2.json, and fails closed with a clear message.
  assert.throws(
    () =>
      _runStateTestSeam.updateRunState(
        taskDir,
        (st) => {
          st.carriedCostUsd = 7.25;
        },
        5,
      ),
    /run\.revs\/2\.json is incomplete \(a writer crashed mid-publish on a filesystem without hard links\); verify no writer is active, then remove it/,
  );
  const afterState = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterState.rev, 1);
  assert.equal(afterState.carriedCostUsd, undefined);
  assert.equal(fs.readFileSync(emptyMarker, 'utf8'), '');
  assert.equal(fs.existsSync(path.join(taskDir, 'run.revs', '3.json')), false);
});

test('run-state CAS: legacy state without slug rolls forward and safe-integer rev is enforced', () => {
  const taskDir = makeTempDir('sdlc-legacy-no-slug-');
  const legacy = {
    workflow: 'feature',
    steps: { clarify: { status: 'pending', attempts: 0 } },
  };
  fs.writeFileSync(path.join(taskDir, 'run.json'), `${JSON.stringify(legacy, null, 2)}\n`);
  fs.mkdirSync(path.join(taskDir, 'run.revs'), { recursive: true });
  const rev1 = {
    rev: 1,
    workflow: 'feature',
    steps: { clarify: { status: 'done', attempts: 1 } },
  };
  fs.writeFileSync(path.join(taskDir, 'run.revs', '1.json'), `${JSON.stringify(rev1, null, 2)}\n`);

  const rolled = _runStateTestSeam.readRunState(taskDir);
  assert.equal(rolled.rev, 1);
  assert.equal(rolled.steps.clarify?.status, 'done');
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).rev, 1);

  // Unsafe integer rev is rejected on read and write.
  const badDir = makeTempDir('sdlc-unsafe-rev-');
  fs.writeFileSync(
    path.join(badDir, 'run.json'),
    JSON.stringify({ rev: Number.MAX_SAFE_INTEGER + 1, workflow: 'feature', steps: {} }),
  );
  assert.throws(() => _runStateTestSeam.readRunState(badDir), /Invalid rev/);
  assert.throws(
    () =>
      _runStateTestSeam.writeRunState(badDir, {
        slug: 'bad',
        workflow: 'feature',
        rev: Number.MAX_SAFE_INTEGER,
        steps: {},
      }),
    /MAX_SAFE_INTEGER/,
  );
});

test('run-state CAS: delayed refresh cannot regress run.json, and reader heals a regressed run.json', () => {
  const { taskDir } = initCasTask();
  const rev1Raw = fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8');

  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.carriedCostUsd = 2;
  });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.carriedCostUsd = 3;
  });
  assert.equal(_runStateTestSeam.readRunState(taskDir).rev, 3);

  // Delayed refresh with older rev 1 must not regress run.json.
  refreshRunJsonBestEffort(taskDir, rev1Raw, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).rev, 3);

  // If run.json was regressed externally to rev 1, reading heals it back to rev 3 via intact markers.
  fs.writeFileSync(path.join(taskDir, 'run.json'), rev1Raw);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).rev, 1);
  const healed = _runStateTestSeam.readRunState(taskDir);
  assert.equal(healed.rev, 3);
  assert.equal(healed.carriedCostUsd, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).rev, 3);
});

test('run-state CAS: checkRun sees rolled-forward state even when run.json lags behind run.revs', () => {
  const { home, taskDir } = initCasTask();
  const base = _runStateTestSeam.readRunState(taskDir);
  // Hand-publish rev 2 with an unapproved done gate while run.json still has rev 1 (clean).
  const rev2 = {
    ...base,
    rev: 2,
    steps: { ...base.steps, 'gate-ship': { status: 'done', attempts: 1 } },
  };
  fs.writeFileSync(path.join(taskDir, 'run.revs', '2.json'), `${JSON.stringify(rev2, null, 2)}\n`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).rev, 1);

  const report = checkRun(taskDir, { homeDir: home });
  assert.ok(
    report.errors.some((e) => e.includes('gate "gate-ship" is done without approvedBy "user"')),
    `expected checkRun to see rolled-forward rev 2, got errors: ${JSON.stringify(report.errors)}`,
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).rev, 2);
});

test('run-state CAS: concurrent non-force initRun lets only one win and loser gets already-exists error', async () => {
  const home = makeTempDir('sdlc-init-race-home-');
  const proj = makeTempDir('sdlc-init-race-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 'race');
  fs.mkdirSync(path.join(proj, '.sdlc', 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({ version: 1, roles: { backend: { cli: 'claude', model: 'opus', enabled: true } } }),
  );
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'workflows', 't.json'),
    JSON.stringify({
      name: 't',
      steps: [
        { id: 's1', type: 'agent', role: 'backend' },
        { id: 'gate-ship', type: 'gate' },
      ],
    }),
  );

  const startAt = Date.now() + 300;
  const engineUrl = pathToFileURL(path.join(DEFAULT_PACKAGE_ROOT, 'dist/lib/run-engine.js')).href;
  const script = [
    `import { _runStateTestSeam, initRun } from ${JSON.stringify(engineUrl)};`,
    `const [taskDir, home, proj, startAtStr] = process.argv.slice(1);`,
    `_runStateTestSeam.setBypassRunLock(true);`,
    `const startAt = Number(startAtStr);`,
    `const sab = new Int32Array(new SharedArrayBuffer(4));`,
    `for (;;) { const rem = startAt - Date.now(); if (rem <= 0) break; Atomics.wait(sab, 0, 0, rem); }`,
    `try {`,
    `  initRun(taskDir, 't', { homeDir: home, cwd: proj });`,
    `  process.stdout.write('OK\\n');`,
    `} catch (err) {`,
    `  process.stdout.write('ERR:' + (err instanceof Error ? err.message : String(err)) + '\\n');`,
    `}`,
  ].join('\n');

  const outcomes = await Promise.all(
    Array.from(
      { length: 4 },
      () =>
        new Promise<string>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--input-type=module', '-e', script, taskDir, home, proj, String(startAt)],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let out = '';
          child.stdout.on('data', (c) => {
            out += String(c);
          });
          child.on('error', reject);
          child.on('exit', () => resolve(out.trim()));
        }),
    ),
  );

  const wins = outcomes.filter((o) => o === 'OK');
  const losses = outcomes.filter((o) => o.startsWith('ERR:'));
  assert.equal(wins.length, 1, `expected exactly 1 winner, got: ${JSON.stringify(outcomes)}`);
  assert.equal(losses.length, 3);
  for (const loss of losses) {
    assert.match(loss, /already exists/);
  }
  assert.equal(_runStateTestSeam.readRunState(taskDir).rev, 1);

  // Also reject non-force init when run.json is missing but run.revs/1.json exists.
  fs.rmSync(path.join(taskDir, 'run.json'));
  assert.throws(() => initRun(taskDir, 't', { homeDir: home, cwd: proj }), /already exists/);
});

test('run-state CAS: marker without run.json is readable and heals run.json', () => {
  const { home, taskDir } = initCasTask();
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.carriedCostUsd = 4.5;
  });
  // Simulate crash before run.json was created/persisted while run.revs/1.json and 2.json exist.
  fs.rmSync(path.join(taskDir, 'run.json'));
  assert.equal(fs.existsSync(path.join(taskDir, 'run.json')), false);

  const rolled = _runStateTestSeam.readRunState(taskDir);
  assert.equal(rolled.rev, 2);
  assert.equal(rolled.carriedCostUsd, 4.5);
  assert.equal(fs.existsSync(path.join(taskDir, 'run.json')), true);

  // checkRun also reads cleanly when run.json is absent.
  fs.rmSync(path.join(taskDir, 'run.json'));
  const report = checkRun(taskDir, { homeDir: home });
  assert.deepEqual(report.errors, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).rev, 2);
});

test('run-state CAS: gate board append retries on failure without rolling back approval, and skips when superseded', () => {
  const { home, taskDir } = initCasTask();
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s1 = { status: 'done', attempts: 1 };
  });

  // Case 1: persistent board write failure retries 3 times, throws a clear error naming board.md,
  // and leaves the approval committed in run.json (no destructive rollback).
  const boardPath = path.join(taskDir, 'board.md');
  const origAppend = fs.appendFileSync;
  let appendCalls = 0;
  fs.appendFileSync = (() => {
    appendCalls += 1;
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  }) as typeof fs.appendFileSync;
  try {
    assert.throws(
      () => approveGate(taskDir, 'gate-ship', { homeDir: home }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes('recorded in run.json') &&
        err.message.includes(boardPath) &&
        err.message.includes('disk full'),
    );
  } finally {
    fs.appendFileSync = origAppend;
  }
  assert.equal(appendCalls, 3);
  const afterFail = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterFail.steps['gate-ship']?.status, 'done');
  assert.equal(afterFail.steps['gate-ship']?.approvedBy, 'user');

  // Case 2: transient board write failure recovers within 3 attempts.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps['gate-ship'] = { status: 'pending', attempts: 0 };
  });
  let transientCalls = 0;
  fs.appendFileSync = ((target: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
    transientCalls += 1;
    if (transientCalls < 3) throw Object.assign(new Error('transient io'), { code: 'EIO' });
    return origAppend(target, data, options);
  }) as typeof fs.appendFileSync;
  try {
    const res = approveGate(taskDir, 'gate-ship', { homeDir: home });
    assert.equal(res.ok, true);
  } finally {
    fs.appendFileSync = origAppend;
  }
  assert.equal(transientCalls, 3);
  assert.match(fs.readFileSync(boardPath, 'utf8'), /\[gate-ship\] user → tech-lead: DECISION approved/);

  // Case 3: superseded right before board append -> DECISION line must not be appended.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s1 = { status: 'done', attempts: 1 };
    st.steps['gate-ship'] = { status: 'pending', attempts: 0 };
  });
  const boardBefore = fs.readFileSync(boardPath, 'utf8');
  _runStateTestSeam.setGateHook((stage) => {
    if (stage !== 'before-board-append') return;
    _runStateTestSeam.updateRunState(taskDir, (st) => {
      st.steps['gate-ship'] = { status: 'pending', attempts: 1 };
    });
  });
  try {
    approveGate(taskDir, 'gate-ship', { homeDir: home });
    assert.equal(fs.readFileSync(boardPath, 'utf8'), boardBefore);
  } finally {
    _runStateTestSeam.setGateHook(null);
  }
});

test('run-state CAS: empty-token commit is rejected after force-init makes the step valid', () => {
  const { home, proj, taskDir } = initCasTask();
  // Create a second workflow that includes a non-gate step `clarify` absent from `t`.
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'workflows', 't2.json'),
    JSON.stringify({
      name: 't2',
      steps: [
        { id: 'clarify', type: 'agent', role: 'backend' },
        { id: 'gate-ship', type: 'gate' },
      ],
    }),
  );
  // Force-init switches the task to `t2`, so `clarify` is now a valid step in state.
  initRun(taskDir, 't2', { homeDir: home, cwd: proj, force: true });

  let sideEffectRan = false;
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(
        taskDir,
        'clarify',
        '',
        (st) => {
          st.steps.clarify = { status: 'done', attempts: 1 };
        },
        () => {
          sideEffectRan = true;
        },
      ),
    /reset or superseded/,
  );
  assert.equal(sideEffectRan, false);
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.clarify?.status, 'pending');
});

test('run-state CAS: a superseded afterCommit writes nothing', () => {
  const { taskDir } = initCasTask();
  const reportPath = path.join(taskDir, 's1-report.md');
  const logPath = path.join(taskDir, 's1.log');
  const boardPath = path.join(taskDir, 'board.md');
  const boardBefore = fs.readFileSync(boardPath, 'utf8');

  const token = _runStateTestSeam.claimStep(taskDir, 's1', 60_000);
  _runStateTestSeam.setBeforeAfterCommitHook(() => {
    // Supersede s1 right after CAS commit succeeds, before afterCommit runs.
    _runStateTestSeam.updateRunState(taskDir, (st) => {
      st.steps.s1 = { status: 'pending', attempts: 1, stale: true };
    });
  });
  try {
    _runStateTestSeam.commitStep(
      taskDir,
      's1',
      token,
      (st) => {
        st.steps.s1 = { status: 'done', attempts: 1 };
      },
      () => {
        fs.writeFileSync(reportPath, 'stale report\n');
        fs.writeFileSync(logPath, 'stale log\n');
        routeMessagesToBoard(taskDir, 's1', 'backend', '- to: all | DECISION | stale\n');
      },
    );
  } finally {
    _runStateTestSeam.setBeforeAfterCommitHook(null);
  }

  assert.equal(fs.existsSync(reportPath), false);
  assert.equal(fs.existsSync(logPath), false);
  assert.equal(fs.readFileSync(boardPath, 'utf8'), boardBefore);
});

test('run-state CAS: legacy run.json without rev works and gets rev 1 on first write', () => {
  const taskDir = makeTempDir('sdlc-legacy-rev-');
  const legacy = {
    slug: 'legacy',
    workflow: 'feature',
    steps: { clarify: { status: 'pending', attempts: 0 } },
  };
  fs.writeFileSync(path.join(taskDir, 'run.json'), `${JSON.stringify(legacy, null, 2)}\n`);

  const read = _runStateTestSeam.readRunState(taskDir);
  assert.equal(read.rev, undefined);

  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.clarify = { status: 'done', attempts: 1 };
  });

  const updated = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8'));
  assert.equal(updated.rev, 1);
  assert.equal(updated.steps.clarify.status, 'done');
  assert.equal(fs.existsSync(path.join(taskDir, 'run.revs', '1.json')), true);
});

test('run-state CAS: losing commitStep (superseded claim or conflict exhausted) leaves no report, log, or board line', () => {
  const { taskDir } = initCasTask();
  const reportPath = path.join(taskDir, 's1-report.md');
  const logPath = path.join(taskDir, 's1.log');
  const boardPath = path.join(taskDir, 'board.md');
  const initialBoard = fs.readFileSync(boardPath, 'utf8');

  const sideEffects = () => {
    fs.writeFileSync(reportPath, 'Status: DONE\n');
    fs.writeFileSync(logPath, 'raw worker log\n');
    routeMessagesToBoard(taskDir, 's1', 'backend', '- to: all | DECISION | should not appear\n');
  };

  // Case 1: claim superseded before commitStep runs.
  const token1 = _runStateTestSeam.claimStep(taskDir, 's1', 60_000);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    if (st.steps.s1) st.steps.s1.claim = { id: 'other-worker', at: Date.now(), ttlMs: 60_000 };
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(
        taskDir,
        's1',
        token1,
        (st) => {
          st.steps.s1 = { status: 'done', attempts: 1 };
        },
        sideEffects,
      ),
    /reset or superseded/,
  );
  assert.equal(fs.existsSync(reportPath), false);
  assert.equal(fs.existsSync(logPath), false);
  assert.equal(fs.readFileSync(boardPath, 'utf8'), initialBoard);

  // Case 2: CAS conflict exhausted (maxAttempts = 1 with next rev already occupied).
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    delete st.steps.s1?.claim;
  });
  const token2 = _runStateTestSeam.claimStep(taskDir, 's1', 60_000);
  const curRev = _runStateTestSeam.readRunState(taskDir).rev ?? 0;
  fs.writeFileSync(path.join(taskDir, 'run.revs', `${curRev + 1}.json`), '');
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(
        taskDir,
        's1',
        token2,
        (st) => {
          st.steps.s1 = { status: 'done', attempts: 1 };
        },
        sideEffects,
        1,
      ),
    RunStateConflict,
  );
  assert.equal(fs.existsSync(reportPath), false);
  assert.equal(fs.existsSync(logPath), false);
  assert.equal(fs.readFileSync(boardPath, 'utf8'), initialBoard);
});

test('run-state CAS: old markers are retained and block stale writers with RunStateConflict', () => {
  const { home, proj, taskDir } = initCasTask();
  const staleSnapshot = _runStateTestSeam.readRunState(taskDir);
  assert.equal(staleSnapshot.rev, 1);

  // Advance to rev 4; all markers 1..4 must remain intact (never truncated).
  for (let i = 0; i < 3; i++) {
    _runStateTestSeam.updateRunState(taskDir, (st) => {
      st.carriedCostUsd = (st.carriedCostUsd ?? 0) + 1;
    });
  }
  assert.equal(_runStateTestSeam.readRunState(taskDir).rev, 4);
  for (let r = 1; r <= 4; r++) {
    const marker = path.join(taskDir, 'run.revs', `${r}.json`);
    assert.equal(fs.existsSync(marker), true);
    assert.ok(fs.statSync(marker).size > 0, `marker ${r}.json should remain intact`);
  }

  // Stale writer targeting rev 1 -> 2 hits EEXIST on the retained 2.json marker.
  assert.throws(() => _runStateTestSeam.writeRunState(taskDir, { ...staleSnapshot }), RunStateConflict);

  // initRun --force continues from max existing rev (never reuses a marker name).
  initRun(taskDir, 't', { homeDir: home, cwd: proj, force: true });
  assert.equal(_runStateTestSeam.readRunState(taskDir).rev, 5);
});

test('stress: 8 processes updating run.json via CAS with lock defeated reach exact counter 160 and markers 1..N', async () => {
  const { taskDir } = initCasTask();
  const startRev = _runStateTestSeam.readRunState(taskDir).rev ?? 0;
  assert.equal(startRev, 1);

  const startAt = Date.now() + 400;
  const engineUrl = pathToFileURL(path.join(DEFAULT_PACKAGE_ROOT, 'dist/lib/run-engine.js')).href;
  const script = [
    `import { _runStateTestSeam } from ${JSON.stringify(engineUrl)};`,
    `const [taskDir, startAtStr] = process.argv.slice(1);`,
    `_runStateTestSeam.setBypassRunLock(true);`,
    `const startAt = Number(startAtStr);`,
    `const sab = new Int32Array(new SharedArrayBuffer(4));`,
    `for (;;) {`,
    `  const rem = startAt - Date.now();`,
    `  if (rem <= 0) break;`,
    `  Atomics.wait(sab, 0, 0, rem);`,
    `}`,
    `for (let i = 0; i < 20; i++) {`,
    `  _runStateTestSeam.updateRunState(taskDir, (st) => {`,
    `    st.carriedCostUsd = (st.carriedCostUsd ?? 0) + 1;`,
    `  });`,
    `}`,
  ].join('\n');

  const workers = Array.from({ length: 8 }, () => {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, taskDir, String(startAt)], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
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

  const finalState = _runStateTestSeam.readRunState(taskDir);
  assert.equal(finalState.carriedCostUsd, 160);
  const finalRev = finalState.rev ?? 0;
  assert.equal(finalRev, startRev + 160);

  const revsDir = path.join(taskDir, 'run.revs');
  for (let r = 1; r <= finalRev; r++) {
    assert.equal(fs.existsSync(path.join(revsDir, `${r}.json`)), true, `missing revision marker ${r}.json`);
  }
  assert.deepEqual(
    fs.readdirSync(revsDir).filter((f) => f.startsWith('.tmp-')),
    [],
  );
  // Lock was bypassed throughout: run.lock was never left behind.
  assert.equal(fs.existsSync(path.join(taskDir, 'run.lock')), false);
});

test('run-state CAS: runId mismatch after force-init aborts approveGate and claimStep without touching replacement run', () => {
  const { home, proj, taskDir } = initCasTask();
  const initialRunId = _runStateTestSeam.readRunState(taskDir).runId;
  assert.ok(typeof initialRunId === 'string' && initialRunId.length > 0);

  // Replacement workflow with ready gate-ship (no s1) for both approveGate and claimStep races.
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'workflows', 't-replacement.json'),
    JSON.stringify({
      name: 't-replacement',
      steps: [{ id: 'gate-ship', type: 'gate' }],
    }),
  );

  // Make s1 done so gate-ship is ready in workflow `t`.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s1 = { status: 'done', attempts: 1 };
  });

  // Case 1: force-init races with approveGate's CAS publish -> approveGate aborts and does not approve replacement run.
  const origLink = fs.linkSync;
  let injected = false;
  _runStateTestSeam.setBypassRunLock(true);
  fs.linkSync = ((src: fs.PathLike, dest: fs.PathLike) => {
    if (!injected && String(dest).startsWith(path.join(taskDir, 'run.revs'))) {
      injected = true;
      fs.linkSync = origLink;
      initRun(taskDir, 't-replacement', { homeDir: home, cwd: proj, force: true });
    }
    return origLink(src, dest);
  }) as typeof fs.linkSync;
  try {
    assert.throws(
      () => approveGate(taskDir, 'gate-ship', { homeDir: home }),
      /run was re-initialized while the operation was in flight/,
    );
  } finally {
    fs.linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }
  const afterGateRace = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterGateRace.workflow, 't-replacement');
  assert.notEqual(afterGateRace.runId, initialRunId);
  assert.equal(afterGateRace.steps['gate-ship']?.status, 'pending');
  assert.equal(afterGateRace.steps['gate-ship']?.approvedBy, undefined);

  // Case 2: force-init races with claimStep's CAS publish -> claimStep aborts and does not recreate s1 on replacement run.
  initRun(taskDir, 't', { homeDir: home, cwd: proj, force: true });
  const runIdBeforeClaim = _runStateTestSeam.readRunState(taskDir).runId;
  injected = false;
  _runStateTestSeam.setBypassRunLock(true);
  fs.linkSync = ((src: fs.PathLike, dest: fs.PathLike) => {
    if (!injected && String(dest).startsWith(path.join(taskDir, 'run.revs'))) {
      injected = true;
      fs.linkSync = origLink;
      initRun(taskDir, 't-replacement', { homeDir: home, cwd: proj, force: true });
    }
    return origLink(src, dest);
  }) as typeof fs.linkSync;
  try {
    assert.throws(
      () => _runStateTestSeam.claimStep(taskDir, 's1', 60_000),
      /run was re-initialized while the operation was in flight/,
    );
  } finally {
    fs.linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }
  const afterClaimRace = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterClaimRace.workflow, 't-replacement');
  assert.notEqual(afterClaimRace.runId, runIdBeforeClaim);
  assert.equal('s1' in afterClaimRace.steps, false);
});

test('run-state CAS: unrelated step commit does not drop report, log, or board effects', () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 'backend', type: 'agent', role: 'backend' },
      { id: 'frontend', type: 'agent', role: 'backend' },
    ],
    { backend: { cli: 'claude', model: 'opus', enabled: true } },
  );
  const reportPath = path.join(taskDir, 'backend-report.md');
  const logPath = path.join(taskDir, 'backend.log');
  const boardPath = path.join(taskDir, 'board.md');

  const backendToken = _runStateTestSeam.claimStep(taskDir, 'backend', 60_000);
  _runStateTestSeam.setBeforeAfterCommitHook((_dir, committedStepId) => {
    if (committedStepId !== 'backend') return;
    // Unrelated step `frontend` is claimed and committed right after `backend` commits.
    const feToken = _runStateTestSeam.claimStep(taskDir, 'frontend', 60_000);
    _runStateTestSeam.commitStep(taskDir, 'frontend', feToken, (st) => {
      st.steps.frontend = { status: 'done', attempts: 1 };
    });
  });
  try {
    _runStateTestSeam.commitStep(
      taskDir,
      'backend',
      backendToken,
      (st) => {
        st.steps.backend = { status: 'done', attempts: 1 };
      },
      (isStillCurrent) => {
        if (!isStillCurrent()) return;
        fs.writeFileSync(reportPath, 'Status: DONE\n');
        if (!isStillCurrent()) return;
        fs.writeFileSync(logPath, 'backend log\n');
        if (!isStillCurrent()) return;
        routeMessagesToBoard(taskDir, 'backend', 'backend', '- to: all | DECISION | backend done\n', isStillCurrent);
      },
    );
  } finally {
    _runStateTestSeam.setBeforeAfterCommitHook(null);
  }

  assert.equal(fs.existsSync(reportPath), true);
  assert.equal(fs.existsSync(logPath), true);
  assert.match(fs.readFileSync(boardPath, 'utf8'), /DECISION backend done/);
  assert.deepEqual(checkRun(taskDir, { homeDir: proj }).errors, []);
});

test('run-state CAS: approveGate aborts on retry if prerequisite attempt changed, but retries across unrelated rev', () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 's1', type: 'agent', role: 'backend', artifacts: ['s1-report.md'] },
      { id: 's2', type: 'agent', role: 'backend' },
      { id: 'gate-review', type: 'gate', needs: ['s1'] },
    ],
    { backend: { cli: 'claude', model: 'opus', enabled: true } },
  );
  const s1Report = path.join(taskDir, 's1-report.md');
  fs.writeFileSync(s1Report, 'Status: DONE\n');
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s1 = { status: 'done', attempts: 1 };
    st.steps['gate-review'] = { status: 'pending', attempts: 0 };
  });

  // Case 1: prerequisite s1 advances to attempt 2 before approveGate's CAS publish -> must abort, not approve attempt 2.
  const origLink = fs.linkSync;
  let injected = false;
  _runStateTestSeam.setBypassRunLock(true);
  fs.linkSync = ((src: fs.PathLike, dest: fs.PathLike) => {
    if (!injected && String(dest).startsWith(path.join(taskDir, 'run.revs'))) {
      injected = true;
      fs.linkSync = origLink;
      _runStateTestSeam.updateRunState(taskDir, (st) => {
        st.steps.s1 = { status: 'done', attempts: 2 };
      });
    }
    return origLink(src, dest);
  }) as typeof fs.linkSync;
  try {
    assert.throws(
      () => approveGate(taskDir, 'gate-review', { homeDir: proj }),
      /gate or its prerequisites changed while approving; re-run the approval/,
    );
  } finally {
    fs.linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }
  const afterAbort = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterAbort.steps['gate-review']?.status, 'pending');
  assert.equal(afterAbort.steps['gate-review']?.approvedBy, undefined);

  // Case 2: unrelated step s2 advances rev during CAS conflict -> approveGate retries and succeeds, preserving s2.
  injected = false;
  _runStateTestSeam.setBypassRunLock(true);
  fs.linkSync = ((src: fs.PathLike, dest: fs.PathLike) => {
    if (!injected && String(dest).startsWith(path.join(taskDir, 'run.revs'))) {
      injected = true;
      fs.linkSync = origLink;
      _runStateTestSeam.updateRunState(taskDir, (st) => {
        st.steps.s2 = { status: 'done', attempts: 1 };
        st.carriedCostUsd = 12.5;
      });
    }
    return origLink(src, dest);
  }) as typeof fs.linkSync;
  try {
    const res = approveGate(taskDir, 'gate-review', { homeDir: proj });
    assert.equal(res.ok, true);
  } finally {
    fs.linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }
  const afterRetry = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterRetry.steps['gate-review']?.status, 'done');
  assert.equal(afterRetry.steps['gate-review']?.approvedBy, 'user');
  assert.equal(afterRetry.steps.s2?.status, 'done');
  assert.equal(afterRetry.carriedCostUsd, 12.5);
});

test('run-state CAS: rolled reader never returns a rev lower than what it observed on disk', () => {
  const { taskDir } = initCasTask();
  const base = _runStateTestSeam.readRunState(taskDir);
  assert.equal(base.rev, 1);

  // Place rev 2 marker on disk while run.json is still at rev 1.
  const rev2 = { ...base, rev: 2, carriedCostUsd: 2 };
  fs.writeFileSync(path.join(taskDir, 'run.revs', '2.json'), `${JSON.stringify(rev2, null, 2)}\n`);

  // When readRunStateRolled rolls forward to rev 2 and calls refreshRunJsonInternal (which reads run.json a 2nd time),
  // simulate a concurrent writer publishing & refreshing rev 3 right before that 2nd read.
  const runPath = path.join(taskDir, 'run.json');
  const origReadFileSync = fs.readFileSync;
  let runJsonReads = 0;
  fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === runPath) {
      runJsonReads += 1;
      if (runJsonReads === 2) {
        const rev3 = { ...base, rev: 3, carriedCostUsd: 3 };
        const rev3Raw = `${JSON.stringify(rev3, null, 2)}\n`;
        fs.writeFileSync(path.join(taskDir, 'run.revs', '3.json'), rev3Raw);
        fs.writeFileSync(runPath, rev3Raw);
      }
    }
    return (origReadFileSync as (...args: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.readFileSync;

  let observed: { rev?: number; carriedCostUsd?: number };
  try {
    observed = readRunStateRolled(taskDir);
  } finally {
    fs.readFileSync = origReadFileSync;
  }

  assert.equal(observed.rev, 3);
  assert.equal(observed.carriedCostUsd, 3);
});

test('run-state CAS: symlinked run.json is never written through on roll-forward or refresh', () => {
  const taskA = makeTempDir('sdlc-symlink-a-');
  const taskB = makeTempDir('sdlc-symlink-b-');
  const stateB = { rev: 1, runId: 'run-b', slug: 'b', workflow: 'feature', carriedCostUsd: 1, steps: {} };
  const runBPath = path.join(taskB, 'run.json');
  fs.writeFileSync(runBPath, `${JSON.stringify(stateB, null, 2)}\n`);

  // Point taskA/run.json symlink at taskB/run.json, and give taskA its own rev 2 marker.
  const runAPath = path.join(taskA, 'run.json');
  fs.symlinkSync(runBPath, runAPath);
  fs.mkdirSync(path.join(taskA, 'run.revs'), { recursive: true });
  const stateA2 = { rev: 2, runId: 'run-a', slug: 'a', workflow: 'bugfix', carriedCostUsd: 42, steps: {} };
  fs.writeFileSync(path.join(taskA, 'run.revs', '2.json'), `${JSON.stringify(stateA2, null, 2)}\n`);

  const rolledA = readRunStateRolled<{ rev?: number; carriedCostUsd?: number }>(taskA);
  assert.equal(rolledA.rev, 2);
  assert.equal(rolledA.carriedCostUsd, 42);

  // Direct refreshRunJsonBestEffort also refuses to write through the symlink.
  refreshRunJsonBestEffort(taskA, `${JSON.stringify(stateA2, null, 2)}\n`, 2);

  // taskB/run.json must remain completely untouched, and taskA/run.json remains a symlink.
  const afterB = JSON.parse(fs.readFileSync(runBPath, 'utf8'));
  assert.equal(afterB.rev, 1);
  assert.equal(afterB.runId, 'run-b');
  assert.equal(afterB.carriedCostUsd, 1);
  assert.equal(fs.lstatSync(runAPath).isSymbolicLink(), true);
});

test('run-state CAS: reserved artifact paths (including panel run.revs/5.json) are rejected at validation', () => {
  for (const bad of [
    'run.json',
    './run.json',
    'run.json/nested',
    'run.revs',
    'run.revs/5.json',
    './run.revs/5.json',
    'RUN.REVS/5.json',
    'run.lock',
    'run.lock.claim-1-2-0',
    'run.lock.tmp/file',
  ]) {
    assert.equal(isSafeRelativeArtifact(bad), false, `expected reserved path "${bad}" to be rejected`);
  }

  const errors: string[] = [];
  validateWorkflow(
    'bad-panel',
    [
      {
        id: 'review',
        type: 'agent',
        role: 'panel',
        panel: ['backend'],
        artifacts: ['run.revs/5.json'],
      },
      { id: 'gate-ship', type: 'gate', needs: ['review'] },
    ],
    errors,
  );
  assert.ok(
    errors.some((e) => e.includes('invalid artifact path "run.revs/5.json"')),
    `expected workflow validation error for run.revs/5.json, got: ${JSON.stringify(errors)}`,
  );
});

test('run-state CAS: reading at Number.MAX_SAFE_INTEGER succeeds while writing beyond it throws clearly', () => {
  const taskDir = makeTempDir('sdlc-max-safe-rev-');
  const nearMax = {
    rev: Number.MAX_SAFE_INTEGER - 1,
    slug: 'max-safe',
    workflow: 'feature',
    steps: { clarify: { status: 'pending', attempts: 0 } },
  };
  fs.writeFileSync(path.join(taskDir, 'run.json'), `${JSON.stringify(nearMax, null, 2)}\n`);

  // Writing from MAX_SAFE_INTEGER - 1 -> MAX_SAFE_INTEGER succeeds.
  _runStateTestSeam.writeRunState(taskDir, nearMax);
  assert.equal(nearMax.rev, Number.MAX_SAFE_INTEGER);

  // Reading at MAX_SAFE_INTEGER treats rev+1 as "no next marker" and returns cleanly.
  const readBack = readRunStateRolled<{ rev?: number }>(taskDir);
  assert.equal(readBack.rev, Number.MAX_SAFE_INTEGER);

  // Attempting to write beyond MAX_SAFE_INTEGER throws clearly.
  assert.throws(() => _runStateTestSeam.writeRunState(taskDir, nearMax), /MAX_SAFE_INTEGER/);
});

test('run-state CAS: regressed run.json with empty marker between rev 2 and force-init rev 4 is harmless', () => {
  const { home, proj, taskDir } = initCasTask();
  // Advance to rev 2 and save its payload to simulate a delayed rename later.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.carriedCostUsd = 2;
  });
  const rev2Payload = fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8');
  assert.equal(JSON.parse(rev2Payload).rev, 2);

  // Simulate a crashed fallback writer leaving an empty rev 3 marker.
  fs.writeFileSync(path.join(taskDir, 'run.revs', '3.json'), '');

  // Force-init publishes rev 4 with a new runId.
  initRun(taskDir, 't', { homeDir: home, cwd: proj, force: true });
  const rev4 = _runStateTestSeam.readRunState(taskDir);
  assert.equal(rev4.rev, 4);
  const rev4RunId = rev4.runId;

  // Delayed rename overwrites run.json with stale rev 2.
  fs.writeFileSync(path.join(taskDir, 'run.json'), rev2Payload);

  // Rolled reader must find complete marker 4.json, ignore regressed run.json and empty 3.json, and heal run.json.
  const observed = readRunStateRolled<{ rev?: number; runId?: string }>(taskDir);
  assert.equal(observed.rev, 4);
  assert.equal(observed.runId, rev4RunId);
  assert.equal(JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')).rev, 4);

  // Subsequent mutations must advance to rev 5 without wedging on empty 3.json.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.carriedCostUsd = 5;
  });
  const rev5 = _runStateTestSeam.readRunState(taskDir);
  assert.equal(rev5.rev, 5);
  assert.equal(rev5.runId, rev4RunId);
  assert.equal(rev5.carriedCostUsd, 5);
});

test('run-state CAS: claimStep expectedSelection rejects finished step and force-init between selection and claim', async () => {
  const { home, proj, taskDir } = initCasTask();
  const initialState = _runStateTestSeam.readRunState(taskDir);

  // Case 1: step finished by another process between selection and claim -> runStepAsync aborts without executing.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s1 = { status: 'done', attempts: 1 };
  });
  let runnerCalled = false;
  await assert.rejects(
    () =>
      runStepAsync(taskDir, 's1', {
        homeDir: home,
        expectedSelection: { status: 'pending', attempts: 0, runId: initialState.runId },
        asyncRunner: async () => {
          runnerCalled = true;
          return { status: 1, stdout: '', stderr: 'should not run', timedOut: false, aborted: false };
        },
      }),
    /step s1 is no longer pending/,
  );
  assert.equal(runnerCalled, false);
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.s1?.status, 'done');

  // Case 2: force-init between selection and claim -> runStepAsync aborts without touching replacement run.
  initRun(taskDir, 't', { homeDir: home, cwd: proj, force: true });
  const snapBeforeForce = _runStateTestSeam.readRunState(taskDir);
  initRun(taskDir, 't', { homeDir: home, cwd: proj, force: true });
  const replacementRunId = _runStateTestSeam.readRunState(taskDir).runId;

  await assert.rejects(
    () =>
      runStepAsync(taskDir, 's1', {
        homeDir: home,
        expectedSelection: { status: 'pending', attempts: 0, runId: snapBeforeForce.runId },
        asyncRunner: async () => {
          runnerCalled = true;
          return { status: 0, stdout: 'Status: DONE\n', stderr: '', timedOut: false, aborted: false };
        },
      }),
    /run was re-initialized/,
  );
  assert.equal(runnerCalled, false);
  const afterForceRace = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterForceRace.runId, replacementRunId);
  assert.equal(afterForceRace.steps.s1?.status, 'pending');
  assert.equal(afterForceRace.steps.s1?.claim, undefined);
});

test('run-state CAS: standalone prepareStep recomputes baselines on retry and aborts if step identity or runId changes', () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 's1', type: 'agent', role: 'backend', artifacts: ['out.md'] },
      { id: 's2', type: 'agent', role: 'backend' },
    ],
    { backend: { cli: 'claude', model: 'opus', enabled: true } },
  );
  const outPath = path.join(taskDir, 'out.md');
  const briefPath = path.join(taskDir, 's1-brief.md');

  // Case 1: artifact is missing on first attempt; concurrent writer creates artifact and bumps unrelated step rev.
  // Retry must recompute baseline from current disk (not reuse '__missing__').
  const origLink = fs.linkSync;
  let injected = false;
  _runStateTestSeam.setBypassRunLock(true);
  fs.linkSync = ((src: fs.PathLike, dest: fs.PathLike) => {
    if (!injected && String(dest).startsWith(path.join(taskDir, 'run.revs'))) {
      injected = true;
      fs.linkSync = origLink;
      fs.writeFileSync(outPath, 'created concurrently\n');
      _runStateTestSeam.updateRunState(taskDir, (st) => {
        st.steps.s2 = { status: 'done', attempts: 1 };
      });
    }
    return origLink(src, dest);
  }) as typeof fs.linkSync;
  let prep: { briefPath: string; baselines: Record<string, string> };
  try {
    prep = prepareStep(taskDir, 's1', { homeDir: proj });
  } finally {
    fs.linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }
  assert.notEqual(prep.baselines['out.md'], '__missing__');
  assert.equal(_runStateTestSeam.readRunState(taskDir).artifactBaselines?.s1?.['out.md'], prep.baselines['out.md']);
  fs.rmSync(briefPath, { force: true });

  // Case 2: step status/attempts changes during CAS retry -> aborts without overwriting baseline or writing brief.
  const baselineBefore = _runStateTestSeam.readRunState(taskDir).artifactBaselines?.s1?.['out.md'];
  injected = false;
  _runStateTestSeam.setBypassRunLock(true);
  fs.linkSync = ((src: fs.PathLike, dest: fs.PathLike) => {
    if (!injected && String(dest).startsWith(path.join(taskDir, 'run.revs'))) {
      injected = true;
      fs.linkSync = origLink;
      fs.writeFileSync(outPath, 'newer artifact\n');
      _runStateTestSeam.updateRunState(taskDir, (st) => {
        st.steps.s1 = { status: 'done', attempts: 1 };
        st.artifactBaselines ??= {};
        st.artifactBaselines.s1 = { 'out.md': 'preserved-baseline' };
      });
    }
    return origLink(src, dest);
  }) as typeof fs.linkSync;
  try {
    assert.throws(() => prepareStep(taskDir, 's1', { homeDir: proj }), /changed while preparing/);
  } finally {
    fs.linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }
  assert.notEqual(baselineBefore, 'preserved-baseline');
  assert.equal(_runStateTestSeam.readRunState(taskDir).artifactBaselines?.s1?.['out.md'], 'preserved-baseline');
  assert.equal(fs.existsSync(briefPath), false);

  // Case 3: force-init happens after baseline commit and before brief publication -> aborts without writing brief.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s1 = { status: 'pending', attempts: 0 };
  });
  const origWrite = fs.writeFileSync;
  const origExists = fs.existsSync;
  let reinitInjected = false;
  fs.existsSync = ((p: fs.PathLike) => {
    if (!reinitInjected && String(p) === path.join(taskDir, 'board.md')) {
      reinitInjected = true;
      fs.existsSync = origExists;
      initRun(taskDir, 't', { homeDir: proj, cwd: proj, force: true });
    }
    return origExists(p);
  }) as typeof fs.existsSync;
  try {
    assert.throws(() => prepareStep(taskDir, 's1', { homeDir: proj }), /run was re-initialized/);
  } finally {
    fs.existsSync = origExists;
    fs.writeFileSync = origWrite;
  }
  assert.equal(fs.existsSync(briefPath), false);
});

test('run-state CAS: unreadable marker (chmod 000) propagates EACCES instead of incomplete-marker message', (t) => {
  if (process.platform === 'win32') {
    t.skip('chmod 000 does not restrict reads on Windows');
    return;
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('chmod 000 is readable as root');
    return;
  }
  const { taskDir } = initCasTask();
  const base = _runStateTestSeam.readRunState(taskDir);
  const rev2Path = path.join(taskDir, 'run.revs', '2.json');
  fs.writeFileSync(rev2Path, `${JSON.stringify({ ...base, rev: 2 }, null, 2)}\n`);
  fs.chmodSync(rev2Path, 0o000);
  try {
    assert.throws(
      () => readRunStateRolled(taskDir),
      (err: unknown) =>
        err instanceof Error && (err as NodeJS.ErrnoException).code === 'EACCES' && !err.message.includes('incomplete'),
    );
    assert.throws(
      () =>
        _runStateTestSeam.updateRunState(
          taskDir,
          (st) => {
            st.carriedCostUsd = 9;
          },
          3,
        ),
      (err: unknown) =>
        err instanceof Error && (err as NodeJS.ErrnoException).code === 'EACCES' && !err.message.includes('incomplete'),
    );
  } finally {
    fs.chmodSync(rev2Path, 0o644);
  }
});

test('run-state CAS: approveGate aborts on retry when a transitive ancestor changes through a skipped step or gate', () => {
  // Case 1: script -> skipped agent -> gate
  const { proj, taskDir } = writeTask(
    [
      { id: 's1', type: 'script', run: 'true' },
      { id: 'mid', type: 'agent', role: 'frontend', needs: ['s1'] },
      { id: 'g', type: 'gate', needs: ['mid'] },
    ],
    {
      backend: { cli: 'claude', model: 'opus', enabled: true },
      frontend: { cli: 'claude', model: 'sonnet', enabled: false },
    },
  );
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s1 = { status: 'done', attempts: 1 };
    st.steps.mid = { status: 'skipped', attempts: 0 };
    st.steps.g = { status: 'pending', attempts: 0 };
  });

  const origLink = fs.linkSync;
  let injected = false;
  _runStateTestSeam.setBypassRunLock(true);
  fs.linkSync = ((src: fs.PathLike, dest: fs.PathLike) => {
    if (!injected && String(dest).startsWith(path.join(taskDir, 'run.revs'))) {
      injected = true;
      fs.linkSync = origLink;
      _runStateTestSeam.updateRunState(taskDir, (st) => {
        st.steps.s1 = { status: 'done', attempts: 2 };
      });
    }
    return origLink(src, dest);
  }) as typeof fs.linkSync;
  try {
    assert.throws(() => approveGate(taskDir, 'g', { homeDir: proj }), /changed while approving/);
  } finally {
    fs.linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.g?.status, 'pending');

  // Case 2: script -> intermediate gate -> final gate
  const { proj: proj2, taskDir: taskDir2 } = writeTask(
    [
      { id: 's1', type: 'script', run: 'true' },
      { id: 'g1', type: 'gate', needs: ['s1'] },
      { id: 'g2', type: 'gate', needs: ['g1'] },
    ],
    { backend: { cli: 'claude', model: 'opus', enabled: true } },
  );
  _runStateTestSeam.updateRunState(taskDir2, (st) => {
    st.steps.s1 = { status: 'done', attempts: 1 };
    st.steps.g1 = { status: 'done', attempts: 1, approvedBy: 'user' };
    st.steps.g2 = { status: 'pending', attempts: 0 };
  });

  injected = false;
  _runStateTestSeam.setBypassRunLock(true);
  fs.linkSync = ((src: fs.PathLike, dest: fs.PathLike) => {
    if (!injected && String(dest).startsWith(path.join(taskDir2, 'run.revs'))) {
      injected = true;
      fs.linkSync = origLink;
      _runStateTestSeam.updateRunState(taskDir2, (st) => {
        st.steps.s1 = { status: 'done', attempts: 2 };
      });
    }
    return origLink(src, dest);
  }) as typeof fs.linkSync;
  try {
    assert.throws(() => approveGate(taskDir2, 'g2', { homeDir: proj2 }), /changed while approving/);
  } finally {
    fs.linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }
  assert.equal(_runStateTestSeam.readRunState(taskDir2).steps.g2?.status, 'pending');
});

test('run-state CAS: approveGate rejects invalid post-approval states without publishing any revision', () => {
  // Case 1: when-route mismatch rejected
  {
    const { proj, taskDir } = writeTask(
      [
        { id: 's', type: 'script', run: 'true' },
        { id: 'g', type: 'gate', needs: ['s'], when: { step: 's', route: 'ship' } },
      ],
      { backend: { cli: 'claude', model: 'opus', enabled: true } },
    );
    _runStateTestSeam.updateRunState(taskDir, (st) => {
      st.steps.s = { status: 'done', attempts: 1, route: 'hold' };
      st.steps.g = { status: 'pending', attempts: 0 };
    });
    const revBefore = _runStateTestSeam.readRunState(taskDir).rev;
    const res = approveGate(taskDir, 'g', { homeDir: proj });
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes('"when" condition did not match')),
      `expected when mismatch error, got: ${JSON.stringify(res.errors)}`,
    );
    const after = _runStateTestSeam.readRunState(taskDir);
    assert.equal(after.rev, revBefore);
    assert.equal(after.steps.g?.status, 'pending');
  }

  // Case 2: any_success with a pending prerequisite rejected
  {
    const { proj, taskDir } = writeTask(
      [
        { id: 's1', type: 'script', run: 'true' },
        { id: 's2', type: 'script', run: 'true' },
        { id: 'g', type: 'gate', needs: ['s1', 's2'], join: 'any_success' },
      ],
      { backend: { cli: 'claude', model: 'opus', enabled: true } },
    );
    _runStateTestSeam.updateRunState(taskDir, (st) => {
      st.steps.s1 = { status: 'done', attempts: 1 };
      st.steps.s2 = { status: 'pending', attempts: 0 };
      st.steps.g = { status: 'pending', attempts: 0 };
    });
    const revBefore = _runStateTestSeam.readRunState(taskDir).rev;
    const res = approveGate(taskDir, 'g', { homeDir: proj });
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes('needed step "s2" is "pending"')),
      `expected pending prerequisite error, got: ${JSON.stringify(res.errors)}`,
    );
    const after = _runStateTestSeam.readRunState(taskDir);
    assert.equal(after.rev, revBefore);
    assert.equal(after.steps.g?.status, 'pending');
  }

  // Case 3: missing required artifact on gate rejected
  {
    const { proj, taskDir } = writeTask(
      [
        { id: 's', type: 'script', run: 'true' },
        { id: 'g', type: 'gate', needs: ['s'], artifacts: ['approval-notes.md'] },
      ],
      { backend: { cli: 'claude', model: 'opus', enabled: true } },
    );
    _runStateTestSeam.updateRunState(taskDir, (st) => {
      st.steps.s = { status: 'done', attempts: 1 };
      st.steps.g = { status: 'pending', attempts: 0 };
    });
    const revBefore = _runStateTestSeam.readRunState(taskDir).rev;
    const res = approveGate(taskDir, 'g', { homeDir: proj });
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes('missing artifact "approval-notes.md"')),
      `expected missing artifact error, got: ${JSON.stringify(res.errors)}`,
    );
    const after = _runStateTestSeam.readRunState(taskDir);
    assert.equal(after.rev, revBefore);
    assert.equal(after.steps.g?.status, 'pending');
  }
});

test('run-state CAS: releaseClaim after successful commitStep publishes no extra revision', () => {
  const { taskDir } = initCasTask();
  const token = _runStateTestSeam.claimStep(taskDir, 's1', 60_000);
  _runStateTestSeam.commitStep(taskDir, 's1', token, (st) => {
    st.steps.s1 = { status: 'done', attempts: 1 };
  });
  const revAfterCommit = _runStateTestSeam.readRunState(taskDir).rev;
  const markersAfterCommit = fs.readdirSync(path.join(taskDir, 'run.revs')).sort();

  _runStateTestSeam.releaseClaim(taskDir, 's1', token);

  assert.equal(_runStateTestSeam.readRunState(taskDir).rev, revAfterCommit);
  assert.deepEqual(fs.readdirSync(path.join(taskDir, 'run.revs')).sort(), markersAfterCommit);

  // When a claim is still present, releaseClaim clears it and advances rev by 1.
  const token2 = _runStateTestSeam.claimStep(taskDir, 's2', 60_000);
  const revAfterClaim2 = _runStateTestSeam.readRunState(taskDir).rev as number;
  _runStateTestSeam.releaseClaim(taskDir, 's2', token2);
  const afterRelease2 = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterRelease2.rev, revAfterClaim2 + 1);
  assert.equal(afterRelease2.steps.s2?.claim, undefined);
});

test('run-state CAS: roster with role repo "." runs a wave without validation errors', async () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 's', type: 'script', run: 'true' },
      { id: 'g', type: 'gate', needs: ['s'] },
    ],
    {
      backend: { cli: 'claude', model: 'opus', enabled: true, repo: '.' },
    },
  );
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s = { status: 'pending', attempts: 0 };
    st.steps.g = { status: 'pending', attempts: 0 };
  });

  const wave = await runNextWave(taskDir, {
    homeDir: proj,
    cwd: proj,
    asyncRunner: async () => ({ status: 0, stdout: '', stderr: '', timedOut: false, aborted: false }),
  });
  assert.deepEqual(wave.errors ?? [], []);
  assert.notEqual(wave.status, 'failed');
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.s?.status, 'done');
});

test('run-state CAS: per-step ver aborts approve->reset ABA on gate back to pending/1', () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 's', type: 'script', run: 'true' },
      { id: 'g', type: 'gate', needs: ['s'] },
    ],
    { backend: { cli: 'claude', model: 'opus', enabled: true } },
  );
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s = { status: 'done', attempts: 1 };
    st.steps.g = { status: 'pending', attempts: 0 };
  });
  // First approve and reset gate so g is pending/1 (stale: true).
  assert.equal(approveGate(taskDir, 'g', { homeDir: proj }).ok, true);
  rerunFromStep(taskDir, 'g', { homeDir: proj, reason: 'initial send-back' });
  const before = _runStateTestSeam.readRunState(taskDir);
  assert.equal(before.steps.g?.status, 'pending');
  assert.equal(before.steps.g?.attempts, 1);
  const verBefore = before.steps.g?.ver as number;
  assert.ok(verBefore >= 1);

  _runStateTestSeam.setBypassRunLock(true);
  const origLink = fs.linkSync;
  let injected = false;
  try {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = ((a: fs.PathLike, b: fs.PathLike) => {
      if (!injected && String(b).includes(`${path.sep}run.revs${path.sep}`)) {
        injected = true;
        // Restore linkSync before running B's approve + reset so B publishes cleanly.
        (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = origLink;
        assert.equal(approveGate(taskDir, 'g', { homeDir: proj }).ok, true);
        rerunFromStep(taskDir, 'g', { homeDir: proj, reason: 'superseding send-back' });
      }
      return origLink(a, b);
    }) as typeof fs.linkSync;

    assert.throws(
      () => approveGate(taskDir, 'g', { homeDir: proj }),
      /gate or its prerequisites changed while approving/,
    );
  } finally {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }

  const after = _runStateTestSeam.readRunState(taskDir);
  assert.equal(after.steps.g?.status, 'pending');
  assert.equal(after.steps.g?.attempts, 1);
  assert.ok((after.steps.g?.ver as number) > verBefore);
});

test('run-state CAS: re-claiming a prerequisite (same status/attempts) aborts stale gate approval', () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 's', type: 'script', run: 'true' },
      { id: 'g', type: 'gate', needs: ['s'] },
    ],
    { backend: { cli: 'claude', model: 'opus', enabled: true } },
  );
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s = { status: 'done', attempts: 1 };
    st.steps.g = { status: 'pending', attempts: 0 };
  });

  _runStateTestSeam.setBypassRunLock(true);
  const origLink = fs.linkSync;
  let injected = false;
  try {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = ((a: fs.PathLike, b: fs.PathLike) => {
      if (!injected && String(b).includes(`${path.sep}run.revs${path.sep}`)) {
        injected = true;
        (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = origLink;
        // Re-claim prerequisite s without changing its status/attempts.
        _runStateTestSeam.claimStep(taskDir, 's', 60_000);
      }
      return origLink(a, b);
    }) as typeof fs.linkSync;

    assert.throws(
      () => approveGate(taskDir, 'g', { homeDir: proj }),
      /gate or its prerequisites changed while approving/,
    );
  } finally {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }

  const after = _runStateTestSeam.readRunState(taskDir);
  assert.equal(after.steps.g?.status, 'pending');
  assert.ok(after.steps.s?.claim);
});

test('run-state CAS: standalone prepareStep does not overwrite an active worker baseline', () => {
  const { proj, taskDir } = writeTask([{ id: 'work', type: 'agent', role: 'backend', artifacts: ['out.md'] }], {
    backend: { cli: 'claude', model: 'opus', enabled: true },
  });

  _runStateTestSeam.setBypassRunLock(true);
  const origLink = fs.linkSync;
  let injected = false;
  try {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = ((a: fs.PathLike, b: fs.PathLike) => {
      if (!injected && String(b).includes(`${path.sep}run.revs${path.sep}`)) {
        injected = true;
        (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = origLink;
        // Active worker claims step, records baseline (__missing__), and writes artifact.
        const token = _runStateTestSeam.claimStep(taskDir, 'work', 60_000);
        prepareStep(taskDir, 'work', { homeDir: proj, claimToken: token });
        fs.writeFileSync(path.join(taskDir, 'out.md'), '# worker output\n');
      }
      return origLink(a, b);
    }) as typeof fs.linkSync;

    assert.throws(() => prepareStep(taskDir, 'work', { homeDir: proj }), /already running|changed while preparing/);
  } finally {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }

  const after = _runStateTestSeam.readRunState(taskDir);
  assert.equal(after.artifactBaselines?.work?.['out.md'], '__missing__');
});

test('run-state CAS: runUntilGate (--run-all) aborts when runId changes between waves', async () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 's1', type: 'script', run: 'true' },
      { id: 's2', type: 'script', run: 'true', needs: ['s1'] },
      { id: 'g', type: 'gate', needs: ['s2'] },
    ],
    { backend: { cli: 'claude', model: 'opus', enabled: true } },
  );
  initRun(taskDir, 't', { homeDir: proj, cwd: proj, force: true });

  const executed: string[] = [];
  let reinitialized = false;
  _runStateTestSeam.setBeforeAfterCommitHook((dir, stepId) => {
    if (stepId === 's1' && !reinitialized) {
      reinitialized = true;
      initRun(dir, 't', { homeDir: proj, cwd: proj, force: true });
    }
  });

  try {
    await assert.rejects(
      () =>
        runUntilGate(taskDir, {
          homeDir: proj,
          cwd: proj,
          asyncRunner: async () => {
            executed.push('cmd');
            return { status: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
          },
        }),
      /re-initialized/,
    );
  } finally {
    _runStateTestSeam.setBeforeAfterCommitHook(null);
  }

  // Only wave 1's s1 ran; wave 2 aborted instead of executing in the replacement run epoch.
  assert.equal(executed.length, 1);
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.s1?.status, 'pending');
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.s2?.status, 'pending');
});

test('run-state CAS: symlinked or non-directory run.revs is rejected in reader and writer paths', () => {
  const { taskDir: taskA } = initCasTask();
  const { taskDir: taskB } = initCasTask();
  // Bump taskB to a higher revision so symlink adoption would otherwise pull B's state into A.
  _runStateTestSeam.updateRunState(taskB, (st) => {
    st.carriedCostUsd = 99;
  });
  const revBBefore = _runStateTestSeam.readRunState(taskB).rev;
  const markersBBefore = fs.readdirSync(path.join(taskB, 'run.revs')).sort();

  // Replace taskA/run.revs with a symlink to taskB/run.revs.
  fs.rmSync(path.join(taskA, 'run.revs'), { recursive: true, force: true });
  fs.symlinkSync(path.join(taskB, 'run.revs'), path.join(taskA, 'run.revs'), 'dir');

  assert.throws(() => readRunStateRolled(taskA), /symlink/);
  assert.throws(() => _runStateTestSeam.readRunState(taskA), /symlink/);
  assert.throws(
    () =>
      _runStateTestSeam.writeRunState(taskA, {
        rev: 1,
        runId: 'a',
        slug: 'a',
        workflow: 'feature',
        steps: {},
      }),
    /symlink/,
  );

  // taskB's revision history must be completely untouched.
  assert.equal(_runStateTestSeam.readRunState(taskB).rev, revBBefore);
  assert.deepEqual(fs.readdirSync(path.join(taskB, 'run.revs')).sort(), markersBBefore);

  // Replace taskA/run.revs with a regular file -> rejected as not a directory.
  fs.rmSync(path.join(taskA, 'run.revs'), { force: true });
  fs.writeFileSync(path.join(taskA, 'run.revs'), 'not-a-dir');
  assert.throws(() => readRunStateRolled(taskA), /not a directory/);
  assert.throws(
    () =>
      _runStateTestSeam.writeRunState(taskA, {
        rev: 1,
        runId: 'a',
        slug: 'a',
        workflow: 'feature',
        steps: {},
      }),
    /not a directory/,
  );
});

test('run-state CAS: initRun --force leaves previous run untouched when contracts is a regular file', () => {
  const { home, taskDir } = initCasTask();
  const before = _runStateTestSeam.readRunState(taskDir);
  const boardPath = path.join(taskDir, 'board.md');
  fs.writeFileSync(boardPath, '# Task Board\n[s1] backend → all: HANDOFF original\n');

  // Occupy contracts with a regular file so mkdirSync(contracts) fails.
  const contractsPath = path.join(taskDir, 'contracts');
  fs.rmSync(contractsPath, { recursive: true, force: true });
  fs.writeFileSync(contractsPath, 'blocking-file');

  assert.throws(() => initRun(taskDir, 'feature', { homeDir: home, force: true }));

  const after = _runStateTestSeam.readRunState(taskDir);
  assert.equal(after.runId, before.runId);
  assert.equal(after.rev, before.rev);
  assert.ok(fs.readFileSync(boardPath, 'utf8').includes('HANDOFF original'));
});

test('run-state CAS: revision markers inherit restrictive 0600 run.json mode', () => {
  if (process.platform === 'win32') return;
  const { taskDir } = initCasTask();
  const runPath = path.join(taskDir, 'run.json');
  fs.chmodSync(runPath, 0o600);

  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.carriedCostUsd = 1.25;
  });
  const rev1 = _runStateTestSeam.readRunState(taskDir).rev as number;
  assert.equal(fs.statSync(runPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(taskDir, 'run.revs', `${rev1}.json`)).mode & 0o777, 0o600);

  // Also verify the non-hardlink fallback (openSync + fchmodSync) preserves 0600.
  const origLink = fs.linkSync;
  try {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = (() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    }) as typeof fs.linkSync;
    _runStateTestSeam.updateRunState(taskDir, (st) => {
      st.carriedCostUsd = 2.5;
    });
  } finally {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = origLink;
  }
  const rev2 = _runStateTestSeam.readRunState(taskDir).rev as number;
  assert.equal(fs.statSync(runPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(taskDir, 'run.revs', `${rev2}.json`)).mode & 0o777, 0o600);
});

test('run-state CAS: rolled reader ignores symlinked run.json and honors plain run.json edits at equal rev', () => {
  const { home: homeA, taskDir: taskA } = initCasTask();
  const { home: homeB, taskDir: taskB } = initCasTask();

  // Point A/run.json at B/run.json (both at rev 1).
  fs.rmSync(path.join(taskA, 'run.json'));
  fs.symlinkSync(path.join(taskB, 'run.json'), path.join(taskA, 'run.json'));

  // Commit sendbacks independently in A (rev 2) and B (rev 2).
  rerunFromStep(taskA, 's1', { homeDir: homeA, reason: 'A changed' });
  rerunFromStep(taskB, 's1', { homeDir: homeB, reason: 'B changed' });

  // Reading A must ignore the symlinked run.json (which points to B's rev 2) and return A's marker 2.
  const stateA = readRunStateRolled<{ rev?: number; sendbacks?: Array<{ reason: string }> }>(taskA);
  assert.deepEqual(
    stateA.sendbacks?.map((s) => s.reason),
    ['A changed'],
  );

  // Subsequent mutation in A must preserve A's sendback and never adopt B's.
  rerunFromStep(taskA, 's1', { homeDir: homeA, reason: 'A changed again' });
  const stateA2 = _runStateTestSeam.readRunState(taskA);
  assert.deepEqual(
    stateA2.sendbacks?.map((s) => s.reason),
    ['A changed', 'A changed again'],
  );

  // Regular plain run.json with equal rev to run.revs/<rev>.json: manual edit in run.json must survive.
  const revB = _runStateTestSeam.readRunState(taskB).rev as number;
  const edited = JSON.parse(fs.readFileSync(path.join(taskB, 'run.json'), 'utf8'));
  edited.steps.s1 = { ...edited.steps.s1, route: 'manual-route', skipReason: 'manual-note' };
  edited.rev = revB;
  fs.writeFileSync(path.join(taskB, 'run.json'), JSON.stringify(edited));
  const rolledB = readRunStateRolled<{
    rev?: number;
    steps: Record<string, { route?: string; skipReason?: string }>;
  }>(taskB);
  assert.equal(rolledB.steps.s1?.route, 'manual-route');
  assert.equal(rolledB.steps.s1?.skipReason, 'manual-note');

  // Unreadable/corrupt plain run.json fails closed rather than silently falling back to a marker.
  fs.writeFileSync(path.join(taskB, 'run.json'), '{corrupt json');
  assert.throws(() => readRunStateRolled(taskB), /Invalid JSON/);

  // Absent (ENOENT) run.json falls back to the highest complete marker.
  fs.rmSync(path.join(taskB, 'run.json'));
  const recoveredB = readRunStateRolled<{ rev?: number; sendbacks?: Array<{ reason: string }> }>(taskB);
  assert.equal(recoveredB.rev, revB);
  assert.deepEqual(
    recoveredB.sendbacks?.map((s) => s.reason),
    ['B changed'],
  );
});

test('run-state CAS: rerun-from on a pending gate bumps ver and aborts in-flight approval', () => {
  const { proj, taskDir } = writeTask([
    { id: 'a', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a'] },
  ]);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  const verBefore = _runStateTestSeam.readRunState(taskDir).steps.g?.ver ?? 0;

  // Simulate an in-flight approval colliding with a concurrent rerun-from targeting the pending gate itself.
  _runStateTestSeam.setBypassRunLock(true);
  let injected = false;
  const origLink = fs.linkSync;
  try {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = ((src: fs.PathLike, dst: fs.PathLike) => {
      if (!injected && String(dst).endsWith('.json') && String(dst).includes('run.revs')) {
        injected = true;
        // Concurrent rerun-from on the pending gate (serialized status/attempts unchanged: pending/0).
        (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = origLink;
        rerunFromStep(taskDir, 'g', { homeDir: proj, reason: 'send back gate' });
      }
      return origLink(src, dst);
    }) as typeof fs.linkSync;

    assert.throws(() => approveGate(taskDir, 'g', { homeDir: proj }), /changed while approving/);
  } finally {
    (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = origLink;
    _runStateTestSeam.setBypassRunLock(false);
  }

  const after = _runStateTestSeam.readRunState(taskDir);
  assert.equal(after.steps.g?.status, 'pending');
  assert.equal(after.steps.g?.approvedBy, undefined);
  assert.ok((after.steps.g?.ver ?? 0) > verBefore, 'rerun-from on pending gate must bump ver');
});

test('run-state CAS: standalone prepareStep rejects live claims and invalidates expired claims', async () => {
  const { proj, taskDir } = writeTask([{ id: 'work', type: 'agent', role: 'backend', artifacts: ['out.md'] }], {
    backend: { cli: 'claude', model: 'opus', enabled: true, paths: [] },
  });

  let releaseWorker!: () => void;
  const workerBlocked = new Promise<void>((resolve) => {
    releaseWorker = resolve;
  });
  let workerStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    workerStarted = resolve;
  });

  const workerPromise = runStepAsync(taskDir, 'work', {
    cwd: proj,
    homeDir: proj,
    force: true,
    timeoutMs: 5000,
    asyncRunner: async () => {
      fs.writeFileSync(path.join(taskDir, 'out.md'), '# Artifact produced by worker\n');
      workerStarted();
      await workerBlocked;
      return { status: 0, stdout: 'Status: DONE\n', stderr: '' };
    },
  });

  await startedPromise;
  // Live claim must be refused with clear message.
  assert.throws(() => prepareStep(taskDir, 'work', { homeDir: proj }), /step has an active claim/);

  // Expire the claim on disk via CAS update, then run standalone prepareStep.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    if (st.steps.work?.claim) {
      st.steps.work.claim.at = Date.now() - st.steps.work.claim.ttlMs - 10_000;
    }
  });
  prepareStep(taskDir, 'work', { homeDir: proj });
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.work?.claim, undefined);

  // When the suspended worker resumes, its commit must be rejected as superseded.
  releaseWorker();
  await assert.rejects(workerPromise, /reset or superseded/);
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.work?.status, 'pending');
});

test('run-state CAS: symlinked step log targeting run.revs/4.json is refused and never wedges publication', async () => {
  const { proj, taskDir } = writeTask([
    { id: 'a', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a'] },
  ]);
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const rev4Path = path.join(taskDir, 'run.revs', '4.json');
  const logPath = path.join(taskDir, 'a.log');
  fs.symlinkSync(rev4Path, logPath);

  const stderrChunks: string[] = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (chunk: string | Uint8Array) => boolean }).write = (
    chunk: string | Uint8Array,
  ) => {
    stderrChunks.push(String(chunk));
    return true;
  };
  try {
    const res = await runStepAsync(taskDir, 'a', {
      cwd: proj,
      homeDir: proj,
      asyncRunner: async () => ({ status: 0, stdout: 'hello from script\n', stderr: '' }),
    });
    assert.equal(res.ok, true);
  } finally {
    process.stderr.write = origStderrWrite;
  }

  assert.equal(fs.existsSync(rev4Path), false, 'run.revs/4.json must not be created through symlinked a.log');
  assert.ok(stderrChunks.some((c) => /refusing to write|symlink/i.test(c)));

  // Subsequent CAS publication (rev 4) must succeed cleanly without encountering a corrupt marker.
  const gateRes = approveGate(taskDir, 'g', { homeDir: proj });
  assert.equal(gateRes.ok, true);
  assert.equal(_runStateTestSeam.readRunState(taskDir).rev, 4);
});

test('run-state CAS: any_success wave does not self-invalidate when sibling prerequisite is claimed in same wave', async () => {
  const { proj, taskDir } = writeTask([
    { id: 'a', type: 'script', run: 'true' },
    { id: 'c', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['c'] },
    { id: 'j', type: 'script', run: 'true', join: 'any_success', needs: ['a', 'b'] },
    { id: 'g', type: 'gate', needs: ['j'] },
  ]);
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const runner = async () => ({ status: 0, stdout: 'ok\n', stderr: '' });

  const wave1 = await runNextWave(taskDir, { cwd: proj, homeDir: proj, asyncRunner: runner });
  assert.equal(wave1.status, 'progressed');
  assert.deepEqual(
    getRunStatus(taskDir, { homeDir: proj })
      .readySteps.filter((id) => id !== 'gate-ship')
      .sort(),
    ['b', 'j'],
  );

  // Wave 2 runs b and j together; claiming b must not make j's selection stale.
  const wave2 = await runNextWave(taskDir, { cwd: proj, homeDir: proj, asyncRunner: runner });
  assert.equal(wave2.status, 'progressed');
  const st = _runStateTestSeam.readRunState(taskDir);
  assert.equal(st.steps.b?.status, 'done');
  assert.equal(st.steps.j?.status, 'done');
});

test('run-state CAS: panel artifact sub/report.md creates missing parent dir and post-commit write failure rolls back to failed', async () => {
  const { proj, taskDir } = writeTask(
    [{ id: 'review', type: 'agent', role: 'panel', panel: ['backend'], artifacts: ['sub/report.md'] }],
    { backend: { cli: 'claude', model: 'opus', enabled: true, paths: [] } },
  );

  // Part A: sub/ does not exist yet -> ensureSafeReportDir creates it before commitStep publishes done.
  const okRes = await runStepAsync(taskDir, 'review', {
    cwd: proj,
    homeDir: proj,
    force: true,
    asyncRunner: async () => ({ status: 0, stdout: 'Status: DONE\n- looks good\n', stderr: '' }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(fs.existsSync(path.join(taskDir, 'sub', 'report.md')), true);
  assert.deepEqual(checkRun(taskDir, { homeDir: proj }).errors, []);

  // Part B: if report write still fails after commitStep, follow-up CAS commit marks step failed and rethrows.
  rerunFromStep(taskDir, 'review', { homeDir: proj, reason: 'test write failure' });
  const origRename = fs.renameSync;
  _runStateTestSeam.setBeforeAfterCommitHook(() => {
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((src: fs.PathLike, dst: fs.PathLike) => {
      if (String(dst).endsWith(path.join('sub', 'report.md'))) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return origRename(src, dst);
    }) as typeof fs.renameSync;
  });
  try {
    await assert.rejects(
      runStepAsync(taskDir, 'review', {
        cwd: proj,
        homeDir: proj,
        force: true,
        asyncRunner: async () => ({ status: 0, stdout: 'Status: DONE\n- second pass\n', stderr: '' }),
      }),
      /ENOSPC/,
    );
  } finally {
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = origRename;
    _runStateTestSeam.setBeforeAfterCommitHook(null);
  }
  const afterFail = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterFail.steps.review?.status, 'failed');
  assert.match(afterFail.steps.review?.error ?? '', /ENOSPC/);
});

test('run-state CAS: ver overflow throws before publishing and keeps run valid for checkRun', () => {
  const { proj, taskDir } = writeTask([
    { id: 'a', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a'] },
  ]);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
    st.steps.g = { status: 'pending', attempts: 0, ver: Number.MAX_SAFE_INTEGER };
  });
  // MAX_SAFE_INTEGER is a valid safe integer >= 0 in checkRun.
  assert.deepEqual(checkRun(taskDir, { homeDir: proj }).errors, []);
  const revBefore = _runStateTestSeam.readRunState(taskDir).rev;

  // Bumping ver past MAX_SAFE_INTEGER during approveGate or rerunFromStep must throw before publishing.
  assert.throws(() => approveGate(taskDir, 'g', { homeDir: proj }), /MAX_SAFE_INTEGER/);
  assert.throws(() => rerunFromStep(taskDir, 'g', { homeDir: proj }), /MAX_SAFE_INTEGER/);

  const after = _runStateTestSeam.readRunState(taskDir);
  assert.equal(after.rev, revBefore);
  assert.equal(after.steps.g?.ver, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(checkRun(taskDir, { homeDir: proj }).errors, []);
});

test('run-state CAS: gate approved between done commit and failing log write does not produce an invalid run', async () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 'a', type: 'script', run: 'true' },
      { id: 'g', type: 'gate', needs: ['a'] },
    ],
    { 'tech-lead': { cli: 'claude', model: 'opus', enabled: true } },
  );
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const logPath = path.join(taskDir, 'a.log');
  const origRename = fs.renameSync;
  const stderrChunks: string[] = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  _runStateTestSeam.setBypassRunLock(true);
  _runStateTestSeam.setBeforeAfterCommitHook((_dir, stepId) => {
    if (stepId !== 'a') return;
    const gateRes = approveGate(taskDir, 'g', { homeDir: proj });
    assert.equal(gateRes.ok, true);
    fs.renameSync = ((src: fs.PathLike, dst: fs.PathLike) => {
      if (String(dst) === logPath) {
        throw Object.assign(new Error('EIO: simulated log rename failure'), { code: 'EIO' });
      }
      return origRename(src, dst);
    }) as typeof fs.renameSync;
  });
  (process.stderr as unknown as { write: (chunk: string | Uint8Array) => boolean }).write = (
    chunk: string | Uint8Array,
  ) => {
    stderrChunks.push(String(chunk));
    return true;
  };

  try {
    await assert.rejects(
      runStepAsync(taskDir, 'a', {
        cwd: proj,
        homeDir: proj,
        asyncRunner: async () => ({ status: 0, stdout: 'ok\n', stderr: '' }),
      }),
      /EIO/,
    );
  } finally {
    fs.renameSync = origRename;
    process.stderr.write = origStderrWrite;
    _runStateTestSeam.setBeforeAfterCommitHook(null);
    _runStateTestSeam.setBypassRunLock(false);
  }

  const st = getRunStatus(taskDir, { homeDir: proj });
  assert.deepEqual(st.errors, []);
  assert.equal(st.steps.a?.status, 'done');
  assert.equal(st.steps.g?.status, 'done');
  assert.ok(stderrChunks.some((c) => /dependent step has already progressed/i.test(c)));
});

test('run-state CAS: symlinked brief and board pointing at run.revs/<next>.json are not written through and CAS commits continue', () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 'a', type: 'script', run: 'true' },
      { id: 'g', type: 'gate', needs: ['a'] },
    ],
    { 'tech-lead': { cli: 'claude', model: 'opus', enabled: true } },
  );
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const revBefore = _runStateTestSeam.readRunState(taskDir).rev as number;
  assert.equal(typeof revBefore, 'number');
  // prepareStep itself commits revBefore + 1 (baselines), so the next marker after prepareStep is revBefore + 2.
  const nextMarker = path.join(taskDir, 'run.revs', `${revBefore + 2}.json`);
  const briefPath = path.join(taskDir, 'a-brief.md');
  fs.symlinkSync(nextMarker, briefPath);

  // prepareStep refuses to write through symlinked brief and throws before touching nextMarker.
  assert.throws(() => prepareStep(taskDir, 'a', { homeDir: proj }), /Refusing to write|symlink/i);
  assert.equal(fs.existsSync(nextMarker), false, 'next revision marker must not be written through symlinked brief');

  // Subsequent CAS commits continue cleanly.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });

  // Also verify symlinked board.md pointing at the next marker is never written through by approveGate or rerunFromStep.
  const revAfterDone = _runStateTestSeam.readRunState(taskDir).rev as number;
  const boardNextMarker = path.join(taskDir, 'run.revs', `${revAfterDone + 2}.json`);
  const boardPath = path.join(taskDir, 'board.md');
  fs.rmSync(boardPath, { force: true });
  fs.symlinkSync(boardNextMarker, boardPath);

  const gateRes = approveGate(taskDir, 'g', { homeDir: proj });
  assert.equal(gateRes.ok, true);
  assert.equal(fs.existsSync(boardNextMarker), false, 'next marker must not be written through symlinked board.md');

  // Next CAS commit (rerunFromStep) succeeds cleanly on that marker revision.
  const rerun = rerunFromStep(taskDir, 'g', { homeDir: proj, reason: 'verify board symlink safety' });
  assert.deepEqual(rerun.resetSteps, ['g']);
  assert.equal(_runStateTestSeam.readRunState(taskDir).rev, revAfterDone + 2);
});

test('run-state CAS: manual edit of run.json at equal rev is honored for conditional routing', () => {
  const { proj, taskDir } = writeTask([
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'], when: { step: 'a', route: 'x' } },
    { id: 'g', type: 'gate', needs: ['a'] },
  ]);
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  const revAtDone = _runStateTestSeam.readRunState(taskDir).rev as number;

  // Manually edit run.json without bumping rev (equal to run.revs/<revAtDone>.json).
  const runPath = path.join(taskDir, 'run.json');
  const raw = JSON.parse(fs.readFileSync(runPath, 'utf8'));
  assert.equal(raw.rev, revAtDone);
  raw.steps.a.route = 'x';
  fs.writeFileSync(runPath, `${JSON.stringify(raw, null, 2)}\n`);

  const status = getRunStatus(taskDir, { homeDir: proj });
  assert.ok(status.readySteps.includes('b'), `expected "b" to be ready, got ${JSON.stringify(status.readySteps)}`);
  assert.deepEqual(status.errors, []);
});

test('run-state CAS: dangling report symlink does not leave step done with a missing artifact', async () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 'a', type: 'agent', role: 'panel', panel: ['backend'], artifacts: ['out.md'] },
      { id: 'g', type: 'gate', needs: ['a'] },
    ],
    { backend: { cli: 'claude', model: 'opus', enabled: true, paths: [] } },
  );
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  // Pre-existing dangling symlink at the required report/artifact path.
  fs.symlinkSync(path.join(taskDir, 'absent.md'), path.join(taskDir, 'out.md'));

  await assert.rejects(
    runStepAsync(taskDir, 'a', {
      cwd: proj,
      homeDir: proj,
      force: true,
      asyncRunner: async () => ({ status: 0, stdout: 'Status: DONE\n- ok\n', stderr: '' }),
    }),
    /symlink|Refusing to write/i,
  );

  const st = getRunStatus(taskDir, { homeDir: proj });
  assert.notEqual(st.steps.a?.status, 'done');
  assert.deepEqual(st.errors, []);

  // Also verify: if a dangling symlink is placed AFTER staging and BEFORE publish(), compensating CAS marks step failed.
  fs.rmSync(path.join(taskDir, 'out.md'), { force: true });
  _runStateTestSeam.setBeforeAfterCommitHook((_dir, stepId) => {
    if (stepId === 'a') {
      fs.symlinkSync(path.join(taskDir, 'absent-late.md'), path.join(taskDir, 'out.md'));
    }
  });
  try {
    await assert.rejects(
      runStepAsync(taskDir, 'a', {
        cwd: proj,
        homeDir: proj,
        force: true,
        asyncRunner: async () => ({ status: 0, stdout: 'Status: DONE\n- ok\n', stderr: '' }),
      }),
      /Refusing to publish required report/i,
    );
  } finally {
    _runStateTestSeam.setBeforeAfterCommitHook(null);
  }

  const stLate = getRunStatus(taskDir, { homeDir: proj });
  assert.equal(stLate.steps.a?.status, 'failed');
  assert.deepEqual(stLate.errors, []);
});

test('run-state CAS: transient run.json read error retries and preserves equal-rev manual edit; persistent error fails closed', () => {
  const { proj, taskDir } = writeTask([
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'], when: { step: 'a', route: 'left' } },
  ]);
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  const revAtDone = _runStateTestSeam.readRunState(taskDir).rev as number;
  const runPath = path.join(taskDir, 'run.json');
  const edited = JSON.parse(fs.readFileSync(runPath, 'utf8'));
  edited.steps.a.route = 'left';
  fs.writeFileSync(runPath, `${JSON.stringify(edited, null, 2)}\n`);

  // Inject a transient EIO on the first read of run.json: retry must succeed and preserve the manual edit.
  const origReadFile = fs.readFileSync;
  let runReads = 0;
  fs.readFileSync = ((p: fs.PathOrFileDescriptor, opts?: unknown) => {
    if (typeof p === 'string' && p === runPath) {
      runReads += 1;
      if (runReads === 1) throw Object.assign(new Error('transient EIO'), { code: 'EIO' });
    }
    return origReadFile(p, opts as Parameters<typeof fs.readFileSync>[1]);
  }) as typeof fs.readFileSync;
  let rolled: { rev?: number; steps: Record<string, { route?: string; status: string }> };
  try {
    rolled = readRunStateRolled(taskDir);
  } finally {
    fs.readFileSync = origReadFile;
  }
  assert.equal(runReads, 2);
  assert.equal(rolled.rev, revAtDone);
  assert.equal(
    rolled.steps.a?.route,
    'left',
    'transient read failure must not fall back to marker and drop manual edit',
  );

  // Next CAS commit must be based on the rolled state that includes the manual edit.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.b = { status: 'done', attempts: 1 };
  });
  const afterCas = _runStateTestSeam.readRunState(taskDir);
  assert.equal(afterCas.steps.a?.route, 'left');
  assert.equal(afterCas.steps.b?.status, 'done');

  // Persistent EIO on plain run.json must fail closed (throw) rather than silently falling back to the marker.
  fs.readFileSync = ((p: fs.PathOrFileDescriptor, opts?: unknown) => {
    if (typeof p === 'string' && p === runPath) {
      throw Object.assign(new Error('persistent EIO'), { code: 'EIO' });
    }
    return origReadFile(p, opts as Parameters<typeof fs.readFileSync>[1]);
  }) as typeof fs.readFileSync;
  try {
    assert.throws(() => readRunStateRolled(taskDir), /persistent EIO/);
  } finally {
    fs.readFileSync = origReadFile;
  }
});

test('run-state CAS: isStillCurrent() read failure propagates and compensates instead of silently skipping report', async () => {
  const { proj, taskDir } = writeTask(
    [
      { id: 'review', type: 'agent', role: 'panel', panel: ['backend'], artifacts: ['report.md'] },
      { id: 'g', type: 'gate', needs: ['review'] },
    ],
    { backend: { cli: 'claude', model: 'opus', enabled: true, paths: [] } },
  );
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });

  const origReaddir = fs.readdirSync;
  _runStateTestSeam.setBeforeAfterCommitHook((_dir, stepId) => {
    if (stepId !== 'review') return;
    // Inject a single read failure during isStillCurrent() right after commitStep publishes `done`.
    (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = (() => {
      fs.readdirSync = origReaddir;
      throw Object.assign(new Error('isStillCurrent EIO'), { code: 'EIO' });
    }) as typeof fs.readdirSync;
  });
  try {
    await assert.rejects(
      runStepAsync(taskDir, 'review', {
        cwd: proj,
        homeDir: proj,
        force: true,
        asyncRunner: async () => ({ status: 0, stdout: 'Status: DONE\n- ok\n', stderr: '' }),
      }),
      /isStillCurrent EIO/,
    );
  } finally {
    fs.readdirSync = origReaddir;
    _runStateTestSeam.setBeforeAfterCommitHook(null);
  }

  // Compensating CAS must have marked review failed (not left done with a missing required report).
  const st = getRunStatus(taskDir, { homeDir: proj });
  assert.equal(st.steps.review?.status, 'failed');
  assert.match(st.steps.review?.error ?? '', /isStillCurrent EIO/);
  assert.equal(fs.existsSync(path.join(taskDir, 'report.md')), false);
});

test('run-state CAS: interleaved board appends both survive and symlinked board is refused', () => {
  const { proj, taskDir } = writeTask([{ id: 'a', type: 'script', run: 'true' }]);
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const boardPath = path.join(taskDir, 'board.md');

  // Interleaved append on existing board.md: outer fence triggers inner append before outer writes.
  let innerCount = 0;
  const outerCount = routeMessagesToBoard(taskDir, 'a', 'backend', '- to: all | HANDOFF | outer-msg', () => {
    innerCount = routeMessagesToBoard(taskDir, 'b', 'frontend', '- to: all | HANDOFF | inner-msg', () => true);
    return true;
  });
  assert.equal(innerCount, 1);
  assert.equal(outerCount, 1);
  const boardText = fs.readFileSync(boardPath, 'utf8');
  assert.match(boardText, /HANDOFF inner-msg/);
  assert.match(boardText, /HANDOFF outer-msg/);

  // Interleaved append when board.md does not exist yet: header written once, both entries survive.
  fs.rmSync(boardPath);
  const outerCreate = routeMessagesToBoard(taskDir, 'a', 'backend', '- to: all | HANDOFF | first-create', () => {
    routeMessagesToBoard(taskDir, 'b', 'frontend', '- to: all | HANDOFF | second-create', () => true);
    return true;
  });
  assert.equal(outerCreate, 1);
  const createdBoard = fs.readFileSync(boardPath, 'utf8');
  assert.equal(createdBoard.match(/^# Task Board$/gm)?.length, 1);
  assert.match(createdBoard, /HANDOFF first-create/);
  assert.match(createdBoard, /HANDOFF second-create/);

  // Symlinked board.md pointing outside taskDir is refused without modifying the target.
  const outside = path.join(proj, 'outside-secret.txt');
  fs.writeFileSync(outside, 'SECRET-CONTENT\n');
  fs.rmSync(boardPath);
  fs.symlinkSync(outside, boardPath);
  const refusedCount = routeMessagesToBoard(taskDir, 'a', 'backend', '- to: all | HANDOFF | should-not-write');
  assert.equal(refusedCount, 0);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'SECRET-CONTENT\n');
});

test('run-state CAS: symlinked brief pointing at secret file is refused on prepare and never used as worker prompt', async () => {
  const { proj, taskDir } = writeTask([{ id: 'a', type: 'agent', role: 'backend', artifacts: ['out.md'] }], {
    backend: { cli: 'claude', model: 'opus', enabled: true, paths: [] },
  });
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });

  const secretPath = path.join(proj, 'top-secret.txt');
  fs.writeFileSync(secretPath, 'TOP_SECRET_TOKEN_12345\n');
  const briefPath = path.join(taskDir, 'a-brief.md');
  fs.symlinkSync(secretPath, briefPath);

  // prepareStep must throw and leave secret untouched.
  assert.throws(() => prepareStep(taskDir, 'a', { homeDir: proj }), /Refusing to write|symlink/i);
  assert.equal(fs.readFileSync(secretPath, 'utf8'), 'TOP_SECRET_TOKEN_12345\n');

  // runStepAsync (default prepare: true) must reject and never invoke the worker.
  let invoked = false;
  await assert.rejects(
    runStepAsync(taskDir, 'a', {
      cwd: proj,
      homeDir: proj,
      force: true,
      asyncRunner: async () => {
        invoked = true;
        return { status: 0, stdout: 'Status: DONE\n', stderr: '' };
      },
    }),
    /Refusing to write|symlink/i,
  );
  assert.equal(invoked, false);

  // runStepAsync with prepare: false must also refuse to read the symlinked brief as the worker prompt.
  await assert.rejects(
    runStepAsync(taskDir, 'a', {
      cwd: proj,
      homeDir: proj,
      force: true,
      prepare: false,
      asyncRunner: async () => {
        invoked = true;
        return { status: 0, stdout: 'Status: DONE\n', stderr: '' };
      },
    }),
    /Refusing to read|symlink/i,
  );
  assert.equal(invoked, false);
  assert.equal(fs.readFileSync(secretPath, 'utf8'), 'TOP_SECRET_TOKEN_12345\n');
});

test('--force init recovers a malformed run.json', () => {
  const home = makeTempDir('sdlc-re-mal-home-');
  const proj = makeTempDir('sdlc-re-mal-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 'mal');
  initRun(taskDir, 'hotfix', { homeDir: home, cwd: proj });
  fs.writeFileSync(path.join(taskDir, 'run.json'), '{not json');
  assert.doesNotThrow(() => initRun(taskDir, 'hotfix', { homeDir: home, cwd: proj, force: true }));
  assert.equal(readRunStateRolled(taskDir)?.workflow, 'hotfix');
});

test('a panel report replacement keeps the restrictive mode of the existing file', async () => {
  if (process.platform === 'win32') return;
  const { proj, taskDir } = writeTask(
    [{ id: 'review', type: 'agent', role: 'panel', panel: ['QA'], artifacts: ['review.md'] }],
    { QA: { cli: 'claude', model: 'opus', enabled: true } },
  );
  const artifact = path.join(taskDir, 'review.md');
  fs.writeFileSync(artifact, 'old\n', { mode: 0o600 });
  fs.chmodSync(artifact, 0o600);
  const res = await runStepAsync(taskDir, 'review', {
    cwd: proj,
    homeDir: proj,
    asyncRunner: async () => okRun('Status: PASS'),
  });
  assert.equal(res.status, 'done');
  assert.equal(fs.statSync(artifact).mode & 0o777, 0o600);
});

test('fencing: an expired claim cannot publish failed after the dependent gate was approved', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId });
  assert.ok(token);
  // Another worker finished a; the original claim expired and the gate was then approved.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    const a = st.steps.a as { status: string; attempts: number; claim?: { at: number } };
    a.status = 'done';
    a.attempts = 1;
    if (a.claim) a.claim.at = Date.now() - 1_000_000;
  });
  const approval = approveGate(taskDir, 'g', { homeDir: proj });
  assert.equal(approval.ok, true, approval.errors.join('; '));

  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'a', token, (st) => {
        (st.steps.a as { status: string }).status = 'failed';
      }),
    /reset or superseded/,
  );
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.a?.status, 'done');
});

test('fencing: a direct claim selected as pending is rejected after another worker completed the step', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const st0 = _runStateTestSeam.readRunState(taskDir);
  const sel = { runId: st0.runId, ver: st0.steps.a?.ver, status: st0.steps.a?.status, attempts: st0.steps.a?.attempts };
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    const a = st.steps.a as { status: string; attempts: number };
    a.status = 'done';
    a.attempts = 1;
  });
  assert.throws(() => _runStateTestSeam.claimStep(taskDir, 'a', 60_000, sel), /no longer|changed since/);
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.a?.status, 'done');
});

test('fencing: any_success gate readiness ignores a skipped branch upstream while the real branch is retried', () => {
  const steps = [
    { id: 'u', type: 'script', run: 'true' },
    { id: 'a', type: 'script', run: 'true', needs: ['u'] },
    { id: 'b', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', join: 'any_success', needs: ['a', 'b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.u = { status: 'done', attempts: 1 };
    st.steps.a = { status: 'skipped', attempts: 0 };
    st.steps.b = { status: 'done', attempts: 1, claim: { id: 'live', at: Date.now(), ttlMs: 600_000 } };
  });
  const res = approveGate(taskDir, 'g', { homeDir: proj });
  assert.equal(res.ok, false);
  assert.match(res.errors.join(' '), /waiting for b/);
});

test('fencing: gate readiness sees a live retry of a transitive ancestor', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'] },
    { id: 'g', type: 'gate', needs: ['b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 2, claim: { id: 'live', at: Date.now(), ttlMs: 600_000 } };
    st.steps.b = { status: 'done', attempts: 1 };
  });
  const blocked = approveGate(taskDir, 'g', { homeDir: proj });
  assert.equal(blocked.ok, false);
  assert.match(blocked.errors.join(' '), /waiting for a/);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    delete (st.steps.a as { claim?: unknown }).claim;
  });
  assert.equal(approveGate(taskDir, 'g', { homeDir: proj }).ok, true);
});

test('fencing: an expired worker cannot overwrite done with failed under a done non-gate dependent', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'] },
    { id: 'g', type: 'gate', needs: ['b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    Object.assign(st.steps.a as object, { status: 'done', attempts: 2 });
    st.steps.b = { status: 'done', attempts: 1 };
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'a', token, (st) => {
        (st.steps.a as { status: string }).status = 'failed';
      }),
    /dependent already progressed/,
  );
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.a?.status, 'done');
});

test('fencing: a join any_success whose branches are all skipped stays unmet', () => {
  const steps = [
    { id: 'u', type: 'script', run: 'true' },
    { id: 'a', type: 'script', run: 'true', needs: ['u'] },
    { id: 'b', type: 'script', run: 'true', needs: ['u'] },
    { id: 'g', type: 'gate', join: 'any_success', needs: ['a', 'b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.u = { status: 'done', attempts: 1 };
    st.steps.a = { status: 'skipped', attempts: 0 };
    st.steps.b = { status: 'skipped', attempts: 0 };
  });
  const res = approveGate(taskDir, 'g', { homeDir: proj });
  assert.equal(res.ok, false);
});

test('fencing: a partial expectedSelection is completed from the state read before claiming', async () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const runId = _runStateTestSeam.readRunState(taskDir).runId as string;
  const res = await runStepAsync(taskDir, 'a', {
    cwd: proj,
    homeDir: proj,
    expectedSelection: { runId },
    asyncRunner: async () => ({ status: 0, stdout: 'ok\n', stderr: '' }),
  });
  assert.equal(res.status, 'done');
});

test('fencing: re-running a done step whose dependents progressed is refused before any side effect', async () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'] },
    { id: 'g', type: 'gate', needs: ['b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
    st.steps.b = { status: 'done', attempts: 1 };
  });
  await assert.rejects(
    runStepAsync(taskDir, 'a', {
      cwd: proj,
      homeDir: proj,
      force: true,
      asyncRunner: async () => ({ status: 0, stdout: 'ok\n', stderr: '' }),
    }),
    /rerun-from a/,
  );
  assert.equal(_runStateTestSeam.readRunState(taskDir).steps.a?.attempts, 1);
});

test('fencing: an any_success gate ignores a live retry on a skipped branch upstream', () => {
  const steps = [
    { id: 'u', type: 'script', run: 'true' },
    { id: 'a', type: 'agent', role: 'backend', needs: ['u'] },
    { id: 'b', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', join: 'any_success', needs: ['a', 'b'] },
  ];
  const { proj, taskDir } = writeTask(steps, { backend: { cli: 'claude', model: 'opus', enabled: false } });
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.u = { status: 'done', attempts: 1, claim: { id: 'live', at: Date.now(), ttlMs: 600_000 } };
    st.steps.a = { status: 'skipped', attempts: 0 };
    st.steps.b = { status: 'done', attempts: 1 };
  });
  const res = approveGate(taskDir, 'g', { homeDir: proj });
  assert.equal(res.ok, true, res.errors.join('; '));
});

test('fencing: a retry cannot commit over a dependent that is claimed in flight', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'] },
    { id: 'g', type: 'gate', needs: ['b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    Object.assign(st.steps.a as object, { status: 'done', attempts: 2 });
    st.steps.b = { status: 'pending', attempts: 0, claim: { id: 'bb', at: Date.now(), ttlMs: 600_000 } };
  });
  // a was already done when this stale retry resumes; b is in flight on a's earlier result.
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'a', token, (st) => {
        Object.assign(st.steps.a as object, { status: 'done', attempts: 3 });
      }),
    /dependent already progressed/,
  );
});

test('fencing: a worker cannot publish done after a prerequisite it built on was redone', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'] },
    { id: 'g', type: 'gate', needs: ['b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'b', 60_000, { runId }, byId);
  // a is redone (attempt 2) while b's original worker was still running on attempt 1's result.
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    (st.steps.a as { attempts: number }).attempts = 2;
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'b', token, (st) => {
        Object.assign(st.steps.b as object, { status: 'done', attempts: 1 });
      }),
    /prerequisite was redone: a/,
  );
});

test('fencing: claiming a done step whose dependent gate was approved is refused atomically', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  assert.equal(approveGate(taskDir, 'g', { homeDir: proj }).ok, true);
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  assert.throws(() => _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId }, byId), /rerun-from a/);
});

test('fencing: a stale worker cannot publish failed after a prerequisite was redone', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'] },
    { id: 'g', type: 'gate', needs: ['b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'b', 60_000, { runId }, byId);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    (st.steps.a as { attempts: number }).attempts = 2;
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'b', token, (st) => {
        Object.assign(st.steps.b as object, { status: 'failed', attempts: 1 });
      }),
    /prerequisite was redone: a/,
  );
});

test('fencing: retrying u under a skipped branch is allowed when another any_success branch is done', () => {
  const steps = [
    { id: 'u', type: 'script', run: 'true' },
    { id: 'a', type: 'agent', role: 'off', needs: ['u'] },
    { id: 'b', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a', 'b'], join: 'any_success' },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.u = { status: 'done', attempts: 1 };
    st.steps.a = { status: 'skipped', attempts: 0 };
    st.steps.b = { status: 'done', attempts: 1 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  assert.doesNotThrow(() => _runStateTestSeam.claimStep(taskDir, 'u', 60_000, { runId }, byId));
});

test('fencing: a retry through nested skipped any_success joins still sees the done dependent', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'agent', role: 'off', needs: ['a'] },
    { id: 'c', type: 'agent', role: 'off', needs: ['b'], join: 'any_success' },
    { id: 'd', type: 'script', run: 'true', needs: ['c'] },
    { id: 'g', type: 'gate', needs: ['d'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
    st.steps.b = { status: 'skipped', attempts: 0 };
    st.steps.c = { status: 'skipped', attempts: 0 };
    st.steps.d = { status: 'done', attempts: 1 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  assert.throws(() => _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId }, byId), /rerun-from a/);
});

test('fencing: a skipped any_success join does not hide the done dependent behind it', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'agent', role: 'off', needs: ['a'] },
    { id: 'x', type: 'script', run: 'true' },
    { id: 'j', type: 'agent', role: 'off', needs: ['b', 'x'], join: 'any_success' },
    { id: 'd', type: 'script', run: 'true', needs: ['j'] },
    { id: 'g', type: 'gate', needs: ['d'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
    st.steps.b = { status: 'skipped', attempts: 0 };
    st.steps.x = { status: 'done', attempts: 1 };
    st.steps.j = { status: 'skipped', attempts: 0 };
    st.steps.d = { status: 'done', attempts: 1 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  assert.throws(() => _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId }, byId), /rerun-from a/);
});

test('fencing: a worker cannot publish done after a skipped prerequisite it looked through was executed', () => {
  const steps = [
    { id: 'a', type: 'agent', role: 'off' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'] },
    { id: 'g', type: 'gate', needs: ['b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'skipped', attempts: 0 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'b', 60_000, { runId }, byId);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'b', token, (st) => {
        Object.assign(st.steps.b as object, { status: 'done', attempts: 1 });
      }),
    /prerequisite was redone: a/,
  );
});

test('fencing: a chain of skipped prerequisites is fenced, and a skipped join does not mask a live retry', () => {
  const steps = [
    { id: 'a', type: 'agent', role: 'off' },
    { id: 'b', type: 'agent', role: 'off', needs: ['a'] },
    { id: 'c', type: 'script', run: 'true', needs: ['b'] },
    { id: 'g', type: 'gate', needs: ['c'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'skipped', attempts: 0 };
    st.steps.b = { status: 'skipped', attempts: 0 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'c', 60_000, { runId }, byId);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'c', token, (st) => {
        Object.assign(st.steps.c as object, { status: 'done', attempts: 1 });
      }),
    /prerequisite was redone: a/,
  );
});

test('fencing: an expired retry of done A cannot overwrite it after a dependent consumed it and failed', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'] },
    { id: 'g', type: 'gate', needs: ['b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId }, byId);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.b = { status: 'failed', attempts: 1 };
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'a', token, (st) => {
        Object.assign(st.steps.a as object, { status: 'done', attempts: 2 });
      }),
    /dependent already progressed: b/,
  );
});

test('fencing: a live retry of a skipped branch under a skipped any_success join blocks gate approval', () => {
  const steps = [
    { id: 'a', type: 'agent', role: 'off' },
    { id: 'b', type: 'agent', role: 'off', needs: ['a'] },
    { id: 'x', type: 'script', run: 'true' },
    { id: 'j', type: 'agent', role: 'off', needs: ['b', 'x'], join: 'any_success' },
    { id: 'g', type: 'gate', needs: ['j'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'skipped', attempts: 0, claim: { id: 'live', at: Date.now(), ttlMs: 60_000 } };
    st.steps.b = { status: 'skipped', attempts: 0 };
    st.steps.x = { status: 'done', attempts: 1 };
    st.steps.j = { status: 'skipped', attempts: 0 };
  });
  assert.equal(approveGate(taskDir, 'g', { homeDir: proj }).ok, false);
});

test('fencing: an expired role-override run of a skipped step cannot commit after its dependent failed', () => {
  const steps = [
    { id: 'a', type: 'agent', role: 'off' },
    { id: 'b', type: 'script', run: 'true', needs: ['a'] },
    { id: 'g', type: 'gate', needs: ['b'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'skipped', attempts: 0 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId }, byId);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.b = { status: 'failed', attempts: 1 };
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'a', token, (st) => {
        Object.assign(st.steps.a as object, { status: 'done', attempts: 1 });
      }),
    /dependent already progressed: b/,
  );
});

test('fencing: a live retry beneath a when step blocks an any_success gate even when another branch is done', () => {
  const steps = [
    { id: 'u', type: 'script', run: 'true' },
    { id: 'a', type: 'script', run: 'true', needs: ['u'] },
    { id: 'b', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a', 'b'], join: 'any_success', when: { step: 'a', route: 'x' } },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.u = { status: 'done', attempts: 1, claim: { id: 'live', at: Date.now(), ttlMs: 60_000 } };
    st.steps.a = { status: 'done', attempts: 1 };
    st.steps.b = { status: 'done', attempts: 1 };
  });
  assert.equal(approveGate(taskDir, 'g', { homeDir: proj }).ok, false);
});

test('fencing: an any_success join satisfied only later does not hide that it consumed the retried step', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'b', type: 'script', run: 'true' },
    { id: 'j', type: 'script', run: 'true', needs: ['a', 'b'], join: 'any_success' },
    { id: 'g', type: 'gate', needs: ['j'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'done', attempts: 1 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId }, byId);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.j = { status: 'failed', attempts: 1 };
    st.steps.b = { status: 'done', attempts: 1 };
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'a', token, (st) => {
        Object.assign(st.steps.a as object, { status: 'done', attempts: 2 });
      }),
    /dependent already progressed: j/,
  );
});

test('fencing: a dependent that ran during the retry fails the commit closed, even below a join satisfied elsewhere', () => {
  const steps = [
    { id: 'u', type: 'script', run: 'true' },
    { id: 'a', type: 'agent', role: 'off', needs: ['u'] },
    { id: 'b', type: 'script', run: 'true' },
    { id: 'j', type: 'script', run: 'true', needs: ['a', 'b'], join: 'any_success' },
    { id: 'd', type: 'script', run: 'true', needs: ['j'] },
    { id: 'g', type: 'gate', needs: ['d'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.u = { status: 'done', attempts: 1 };
    st.steps.a = { status: 'skipped', attempts: 0 };
    st.steps.b = { status: 'done', attempts: 1 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'u', 60_000, { runId }, byId);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.j = { status: 'done', attempts: 1 };
    st.steps.d = { status: 'done', attempts: 1 };
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'u', token, (st) => {
        Object.assign(st.steps.u as object, { status: 'done', attempts: 2 });
      }),
    /dependent already progressed/,
  );
});

test('fencing: re-approving a gate during a retry discards the stale commit', () => {
  const steps = [
    { id: 'a', type: 'script', run: 'true' },
    { id: 'g', type: 'gate', needs: ['a'] },
  ];
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.a = { status: 'skipped', attempts: 0 };
  });
  const byId = new Map(steps.map((s) => [s.id, s])) as never;
  const runId = _runStateTestSeam.readRunState(taskDir).runId;
  const token = _runStateTestSeam.claimStep(taskDir, 'a', 60_000, { runId }, byId);
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.g = { status: 'done', attempts: 0, approvedBy: 'user' };
  });
  assert.throws(
    () =>
      _runStateTestSeam.commitStep(taskDir, 'a', token, (st) => {
        Object.assign(st.steps.a as object, { status: 'failed', attempts: 1 });
      }),
    /dependent already progressed: g/,
  );
});

test('retryingAncestors stays fast on a long linear chain of when links', () => {
  const steps: Array<Record<string, unknown>> = [{ id: 's0', type: 'script', run: 'true' }];
  for (let i = 1; i <= 40; i++) {
    steps.push({
      id: `s${i}`,
      type: 'script',
      run: 'true',
      needs: [`s${i - 1}`],
      when: { step: `s${i - 1}`, route: 'x' },
    });
  }
  steps.push({ id: 'g', type: 'gate', needs: ['s40'] });
  const { proj, taskDir } = writeTask(steps);
  fs.writeFileSync(path.join(proj, '.sdlc', 'workflows', 't.json'), JSON.stringify({ name: 't', steps }));
  initRun(taskDir, 't', { cwd: proj, homeDir: proj, force: true });
  _runStateTestSeam.updateRunState(taskDir, (st) => {
    st.steps.s0 = { status: 'done', attempts: 1, claim: { id: 'live', at: Date.now(), ttlMs: 60_000 } };
  });
  const t0 = Date.now();
  approveGate(taskDir, 'g', { homeDir: proj });
  assert.ok(Date.now() - t0 < 3000);
});
