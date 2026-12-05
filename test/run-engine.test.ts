import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { checkRun } from '../lib/check-run.js';
import { parseArgs } from '../lib/installer.js';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';
import { runProcess } from '../lib/proc.js';
import {
  approveGate,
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
  routeMessagesToBoard,
  runScriptStep,
  runStepAsync,
  runUntilGate,
  setupRoleWorktree,
  verifyOwnedPaths,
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
  assert.ok(panelBrief.includes('QUESTION #1 check API contract?'));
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
