import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { runDoctor } from '../lib/doctor.js';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';
import { getRunStatus, runScriptStep } from '../lib/run-engine.js';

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

function runCli(args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv }): string {
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    cwd: opts.cwd ?? DEFAULT_PACKAGE_ROOT,
    env: opts.env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function runCliExpectFail(args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv }): {
  status: number | undefined;
  stdout: string;
  stderr: string;
} {
  try {
    const out = runCli(args, opts);
    assert.fail(`Expected CLI failure for args: ${args.join(' ')}, got stdout: ${out}`);
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { status?: number; stdout?: string; stderr?: string };
    return { status: e.status, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
  }
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

function updateRunJson(taskDir: string, mutator: (data: Record<string, unknown>) => void): Record<string, unknown> {
  const runPath = path.join(taskDir, 'run.json');
  const data = JSON.parse(fs.readFileSync(runPath, 'utf8')) as Record<string, unknown>;
  mutator(data);
  fs.writeFileSync(runPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return data;
}

test('orchestrator E2E: full feature lifecycle with real worktrees, debate, dissent, anti-cheat & send-back', () => {
  const home = makeTempDir('sdlc-e2e-home-');
  const workspace = makeTempDir('sdlc-e2e-ws-');
  const proj = path.join(workspace, 'app');
  const wtBackend = path.join(workspace, 'app-backend');
  const wtFrontend = path.join(workspace, 'app-frontend');
  const env = { ...process.env, HOME: home, USERPROFILE: home };

  fs.mkdirSync(path.join(proj, 'src/api'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'src/web'), { recursive: true });
  fs.mkdirSync(path.join(proj, '.github/workflows'), { recursive: true });
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.mkdirSync(path.join(home, '.sdlc-kit'), { recursive: true });

  fs.writeFileSync(
    path.join(proj, 'package.json'),
    JSON.stringify({
      name: 'demo-app',
      version: '1.0.0',
      scripts: { lint: 'echo lint', typecheck: 'echo typecheck', test: 'echo test' },
      dependencies: { react: '^19.0.0', express: '^5.0.0' },
    }),
  );
  fs.writeFileSync(path.join(proj, 'src/api/server.js'), 'export const api = () => "v1";\n');
  fs.writeFileSync(path.join(proj, 'src/web/app.js'), 'export const ui = () => "v1";\n');
  fs.writeFileSync(path.join(proj, '.github/workflows/ci.yml'), 'name: ci\n');
  fs.writeFileSync(path.join(proj, 'AGENTS.md'), '# Demo App\n');
  fs.writeFileSync(path.join(proj, '.gitignore'), '.claude/\n.sdlc/\n');

  // Global + project team.json (mobile disabled, separation of duties satisfied)
  fs.writeFileSync(
    path.join(home, '.sdlc-kit', 'team.json'),
    JSON.stringify({
      version: 1,
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-opus-5-5', enabled: true, paths: [] },
        backend: { cli: 'agy', model: 'gemini-4-neon-low', enabled: true, paths: ['src/api/'] },
        frontend: { cli: 'codex', model: 'gpt-6.2-sol', enabled: true, paths: ['src/web/'] },
        mobile: { cli: 'agy', model: 'gemini-4-neon-low', enabled: true, paths: ['mobile/'] },
        qa: { cli: 'opencode', model: 'opencode/deepseek-v4.1-flash-free', enabled: true, paths: ['tests/'] },
        devops: { cli: 'agy', model: 'gemini-4-neon-low', enabled: true, paths: ['.github/'] },
        security: { cli: 'claude', model: 'claude-opus-5-5', enabled: true, paths: [] },
        reviewer: { cli: 'claude', model: 'claude-opus-5-5', enabled: true, paths: [] },
      },
    }),
  );
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({ roles: { mobile: { enabled: false } } }),
  );

  git(['init', '-b', 'main'], proj);
  git(['config', 'user.email', 'e2e@example.com'], proj);
  git(['config', 'user.name', 'E2E Runner'], proj);
  git(['add', '.'], proj);
  git(['commit', '-m', 'init'], proj);

  // 1. Inspect & Doctor
  const inspect = JSON.parse(runCli(['--inspect'], { cwd: proj, env })) as {
    stacks: string[];
    profiles: string[];
    hasCi: boolean;
    commands: Record<string, string>;
  };
  assert.ok(inspect.stacks.includes('node'));
  for (const p of ['backend', 'frontend', 'infra']) {
    assert.ok(inspect.profiles.includes(p), `missing profile ${p}`);
  }
  assert.equal(inspect.hasCi, true);
  assert.equal(inspect.commands.test, 'npm test');

  const doc = runDoctor({ homeDir: home, cwd: proj });
  assert.ok(doc.checks.some((c) => c.area === 'team-config' && c.level === 'OK'));

  // 2. Init Run
  const taskDir = path.join(proj, '.claude', 'tasks', 'feat-auth');
  const initOut = runCli(['--init-run', taskDir, '--workflow', 'feature'], { cwd: proj, env });
  assert.ok(initOut.includes('Initialized feature run'));
  assert.ok(fs.existsSync(path.join(taskDir, 'board.md')));
  assert.ok(fs.existsSync(path.join(taskDir, 'contracts')));

  const status0 = runCli(['--run-status', taskDir], { cwd: proj, env });
  assert.ok(status0.includes('Ready: clarify'));
  assert.ok(status0.includes('mobile: skipped'));

  // 3. Clarify + Anti-cheat checks
  runCli(['--prepare-step', taskDir, 'clarify'], { cwd: proj, env });
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>).clarify = { status: 'done', attempts: 1 };
  });
  assert.equal(runCliExpectFail(['--check-run', taskDir], { cwd: proj, env }).status, 1);

  fs.writeFileSync(path.join(taskDir, 'plan.md'), '   \n');
  assert.equal(runCliExpectFail(['--check-run', taskDir], { cwd: proj, env }).status, 1);

  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Plan\n{{TODO}}\n');
  assert.equal(runCliExpectFail(['--check-run', taskDir], { cwd: proj, env }).status, 1);

  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Plan\nImplement auth endpoints and UI.\n');
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>).clarify = {
      status: 'done',
      attempts: 1,
      durationMs: 1200,
      tokens: { input: 500, output: 200, costUsd: 0.01 },
    };
  });
  assert.ok(runCli(['--check-run', taskDir], { cwd: proj, env }).includes('0 error(s)'));

  // 4. Design
  runCli(['--prepare-step', taskDir, 'design'], { cwd: proj, env });
  fs.writeFileSync(path.join(taskDir, 'contracts', 'api.md'), '# API Contract v1\nGET /health -> 200\n');
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>).design = { status: 'done', attempts: 1 };
  });

  // 5. Design-review (panel) with OBJECTION, DECISION, DISSENT
  fs.appendFileSync(
    path.join(taskDir, 'board.md'),
    [
      '[design] tech-lead → backend: QUESTION #1 pagination style?',
      '[design-review] backend → tech-lead: OBJECTION #1 prefer cursor pagination',
      '[design-review] tech-lead → backend: DECISION #1 keep offset for v1',
      '[design-review] backend → tech-lead: DISSENT #1 prefer cursor for scale',
    ].join('\n') + '\n',
  );
  runCli(['--prepare-step', taskDir, 'design-review'], { cwd: proj, env });
  const drBrief = fs.readFileSync(path.join(taskDir, 'design-review-brief.md'), 'utf8');
  assert.ok(drBrief.includes('QUESTION #1 pagination style?'));
  assert.ok(drBrief.includes('contracts/api.md'));
  assert.ok(drBrief.includes('Allowed TYPE:'));

  fs.writeFileSync(path.join(taskDir, 'design-review.md'), '# Design Review\nChecked API backward compatibility.\n');
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>)['design-review'] = { status: 'done', attempts: 1 };
  });

  const preGateCheck = runCli(['--check-run', taskDir], { cwd: proj, env });
  assert.ok(preGateCheck.includes('0 error(s), 0 strike(s), 1 dissent(s)'));
  assert.ok(preGateCheck.includes('[DISSENT]'));

  // 6. Gate-design (must fail without approvedBy: 'user')
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>)['gate-design'] = { status: 'done', attempts: 1 };
  });
  const badGate = runCliExpectFail(['--check-run', taskDir], { cwd: proj, env });
  assert.equal(badGate.status, 1);
  assert.ok(badGate.stdout.includes('approvedBy "user"'));

  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>)['gate-design'] = { status: 'done', attempts: 1, approvedBy: 'user' };
  });
  const afterGateStatus = runCli(['--run-status', taskDir], { cwd: proj, env });
  assert.ok(afterGateStatus.includes('Ready: backend, frontend'));

  // 7. Parallel git worktrees for backend & frontend + --check-paths enforcement
  git(['worktree', 'add', wtBackend, '-b', 'feat-backend'], proj);
  git(['worktree', 'add', wtFrontend, '-b', 'feat-frontend'], proj);

  runCli(['--prepare-step', taskDir, 'backend'], { cwd: proj, env });
  runCli(['--prepare-step', taskDir, 'frontend'], { cwd: proj, env });

  // Out-of-bounds edit caught by --check-paths
  fs.writeFileSync(path.join(wtBackend, 'src/api/server.js'), 'export const api = () => "v2";\n');
  fs.writeFileSync(path.join(wtBackend, 'src/web/leak.js'), 'export const bad = 1;\n');
  const leakCheck = runCliExpectFail(['--check-paths', wtBackend, '--role', 'backend', '--base', 'main'], {
    cwd: proj,
    env,
  });
  assert.equal(leakCheck.status, 1);
  assert.ok(leakCheck.stderr.includes('src/web/leak.js'));

  fs.unlinkSync(path.join(wtBackend, 'src/web/leak.js'));
  assert.ok(runCli(['--check-paths', wtBackend, '--role', 'backend', '--base', 'main'], { cwd: proj, env }).includes('OK'));
  git(['add', '.'], wtBackend);
  git(['commit', '-m', 'backend v2'], wtBackend);

  fs.writeFileSync(path.join(wtFrontend, 'src/web/app.js'), 'export const ui = () => "v2";\n');
  assert.ok(runCli(['--check-paths', wtFrontend, '--role', 'frontend', '--base', 'main'], { cwd: proj, env }).includes('OK'));
  git(['add', '.'], wtFrontend);
  git(['commit', '-m', 'frontend v2'], wtFrontend);

  fs.writeFileSync(path.join(taskDir, 'backend-report.md'), 'Status: DONE\nUpdated src/api/server.js\n');
  fs.writeFileSync(path.join(taskDir, 'frontend-report.md'), 'Status: DONE\nUpdated src/web/app.js\n');
  updateRunJson(taskDir, (d) => {
    const steps = d.steps as Record<string, unknown>;
    steps.backend = { status: 'done', attempts: 1, tokens: { input: 800, output: 300, costUsd: 0.02 } };
    steps.frontend = { status: 'done', attempts: 1, tokens: { input: 700, output: 250, costUsd: 0.015 } };
    d.sessions = { backend: { cli: 'agy', id: 'conv-be-1' }, frontend: { cli: 'codex', id: 'ses-fe-1' } };
  });

  // Merge worktrees into main and remove them
  git(['merge', '--no-ff', 'feat-backend', '-m', 'merge backend'], proj);
  git(['merge', '--no-ff', 'feat-frontend', '-m', 'merge frontend'], proj);
  git(['worktree', 'remove', '--force', wtBackend], proj);
  git(['worktree', 'remove', '--force', wtFrontend], proj);

  // 8. Integrate -> Checks -> Review + Security -> QA
  assert.ok(runCli(['--run-status', taskDir], { cwd: proj, env }).includes('Ready: integrate'));
  runCli(['--prepare-step', taskDir, 'integrate'], { cwd: proj, env });
  fs.writeFileSync(path.join(taskDir, 'integrate-report.md'), 'Status: DONE\nMerged backend & frontend.\n');
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>).integrate = { status: 'done', attempts: 1 };
  });

  const checksRes = runScriptStep(taskDir, 'checks', { command: 'node -e "console.log(\'checks-ok\')"', cwd: proj });
  assert.equal(checksRes.ok, true);
  assert.ok(fs.readFileSync(checksRes.logPath, 'utf8').includes('checks-ok'));
  assert.ok(runCli(['--run-status', taskDir], { cwd: proj, env }).includes('Ready: review, security'));

  updateRunJson(taskDir, (d) => {
    const steps = d.steps as Record<string, unknown>;
    steps.review = { status: 'done', attempts: 1 };
    steps.security = { status: 'done', attempts: 1 };
  });

  runCli(['--prepare-step', taskDir, 'qa'], { cwd: proj, env });
  fs.writeFileSync(path.join(taskDir, 'qa-report.md'), 'Status: DONE\nAll QA checks passed.\n');
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>).qa = { status: 'done', attempts: 1 };
  });

  // 9. Send-back from QA to backend via --rerun-from
  const rerunOut = runCli(['--rerun-from', taskDir, 'backend', '--from', 'qa', '--reason', 'edge case'], {
    cwd: proj,
    env,
  });
  assert.ok(rerunOut.includes('Reset steps:'));
  assert.ok(runCli(['--check-run', taskDir], { cwd: proj, env }).includes('0 error(s)'));

  const afterRerun = JSON.parse(fs.readFileSync(path.join(taskDir, 'run.json'), 'utf8')) as {
    steps: Record<string, { status: string; stale?: boolean }>;
    sendbacks: Array<{ from: string; to: string; reason: string }>;
  };
  assert.equal(afterRerun.steps.backend?.status, 'pending');
  assert.equal(afterRerun.steps.backend?.stale, true);
  assert.equal(afterRerun.steps.mobile?.status, 'skipped');
  assert.equal(afterRerun.sendbacks[0]?.from, 'qa');
  assert.equal(afterRerun.sendbacks[0]?.to, 'backend');

  // Re-marking backend done with stale report must fail
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>).backend = { status: 'done', attempts: 2 };
  });
  assert.equal(runCliExpectFail(['--check-run', taskDir], { cwd: proj, env }).status, 1);

  // Update artifacts & complete remaining steps
  fs.writeFileSync(path.join(taskDir, 'backend-report.md'), 'Status: DONE\nFixed edge case.\n');
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>).backend = { status: 'done', attempts: 2 };
  });
  runCli(['--prepare-step', taskDir, 'integrate'], { cwd: proj, env });
  fs.writeFileSync(path.join(taskDir, 'integrate-report.md'), 'Status: DONE\nRe-integrated.\n');
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>).integrate = { status: 'done', attempts: 2 };
  });
  assert.equal(runScriptStep(taskDir, 'checks', { command: 'node -e "console.log(\'ok2\')"', cwd: proj }).ok, true);
  updateRunJson(taskDir, (d) => {
    const steps = d.steps as Record<string, unknown>;
    steps.review = { status: 'done', attempts: 2 };
    steps.security = { status: 'done', attempts: 2 };
  });
  runCli(['--prepare-step', taskDir, 'qa'], { cwd: proj, env });
  fs.writeFileSync(path.join(taskDir, 'qa-report.md'), 'Status: DONE\nEdge case verified.\n');
  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>).qa = { status: 'done', attempts: 2 };
  });

  // 10. Release-plan + conditional knowledge (skipped with skipReason) + gate-accept
  runCli(['--prepare-step', taskDir, 'release-plan'], { cwd: proj, env });
  fs.writeFileSync(path.join(taskDir, 'release-plan.md'), '# Release Plan\nFeature flag + rollback ready.\n');
  updateRunJson(taskDir, (d) => {
    const steps = d.steps as Record<string, unknown>;
    steps['release-plan'] = { status: 'done', attempts: 1 };
    steps.knowledge = { status: 'skipped', attempts: 0, skipReason: 'No new cross-task architecture notes' };
  });

  const beforeAccept = runCli(['--run-status', taskDir], { cwd: proj, env });
  assert.ok(beforeAccept.includes('Ready: gate-accept'));
  assert.ok(beforeAccept.includes('Totals:'));

  updateRunJson(taskDir, (d) => {
    (d.steps as Record<string, unknown>)['gate-accept'] = { status: 'done', attempts: 1, approvedBy: 'user' };
  });
  assert.ok(runCli(['--check-run', taskDir], { cwd: proj, env }).includes('0 error(s)'));
  assert.ok(runCli(['--run-status', taskDir], { cwd: proj, env }).includes('Ready: (none)'));
});

test('orchestrator E2E: hotfix workflow and custom routed when/join workflow', () => {
  const home = makeTempDir('sdlc-e2e-hf-home-');
  const proj = makeTempDir('sdlc-e2e-hf-proj-');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  fs.mkdirSync(path.join(proj, '.sdlc', 'workflows'), { recursive: true });

  // Part A: built-in hotfix workflow
  const hfDir = path.join(proj, '.claude', 'tasks', 'hf-1');
  runCli(['--init-run', hfDir, '--workflow', 'hotfix'], { cwd: proj, env });
  runCli(['--prepare-step', hfDir, 'reproduce'], { cwd: proj, env });
  fs.writeFileSync(path.join(hfDir, 'reproduce-report.md'), 'Status: DONE\nReproduced bug.\n');
  updateRunJson(hfDir, (d) => {
    (d.steps as Record<string, unknown>).reproduce = { status: 'done', attempts: 1 };
  });

  runCli(['--prepare-step', hfDir, 'fix'], { cwd: proj, env });
  fs.writeFileSync(path.join(hfDir, 'fix-report.md'), 'Status: DONE\nFixed bug.\n');
  updateRunJson(hfDir, (d) => {
    (d.steps as Record<string, unknown>).fix = { status: 'done', attempts: 1 };
  });

  assert.equal(runScriptStep(hfDir, 'checks', { command: 'node -e "process.exit(0)"', cwd: proj }).ok, true);
  updateRunJson(hfDir, (d) => {
    const steps = d.steps as Record<string, unknown>;
    steps.review = { status: 'done', attempts: 1 };
    steps.security = { status: 'done', attempts: 1 };
    steps['gate-accept'] = { status: 'done', attempts: 1, approvedBy: 'user' };
  });
  assert.ok(runCli(['--check-run', hfDir], { cwd: proj, env }).includes('0 error(s)'));

  // Part B: custom routed workflow with when/route + join: any_success
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'workflows', 'routed.json'),
    JSON.stringify({
      name: 'routed',
      steps: [
        { id: 'triage', type: 'agent', role: 'tech-lead', needs: [] },
        { id: 'fast', type: 'agent', role: 'backend', needs: ['triage'], when: { step: 'triage', route: 'small' } },
        { id: 'full', type: 'agent', role: 'backend', needs: ['triage'], when: { step: 'triage', route: 'large' } },
        { id: 'ship', type: 'agent', role: 'devops', needs: ['fast', 'full'], join: 'any_success' },
        { id: 'gate-end', type: 'gate', needs: ['ship'] },
      ],
    }),
  );

  const rtDir = path.join(proj, '.claude', 'tasks', 'rt-1');
  runCli(['--init-run', rtDir, '--workflow', 'routed'], { cwd: proj, env });
  updateRunJson(rtDir, (d) => {
    (d.steps as Record<string, unknown>).triage = { status: 'done', attempts: 1, route: 'small' };
  });
  assert.deepEqual(getRunStatus(rtDir, { homeDir: home }).readySteps, ['fast']);

  updateRunJson(rtDir, (d) => {
    const steps = d.steps as Record<string, unknown>;
    steps.fast = { status: 'done', attempts: 1 };
    steps.full = { status: 'skipped', attempts: 0 };
  });
  assert.deepEqual(getRunStatus(rtDir, { homeDir: home }).readySteps, ['ship']);

  updateRunJson(rtDir, (d) => {
    const steps = d.steps as Record<string, unknown>;
    steps.ship = { status: 'done', attempts: 1 };
    steps['gate-end'] = { status: 'done', attempts: 1, approvedBy: 'user' };
  });
  assert.ok(runCli(['--check-run', rtDir], { cwd: proj, env }).includes('0 error(s)'));
});
