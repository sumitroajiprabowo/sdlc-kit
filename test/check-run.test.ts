import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  checkRun,
  computeRoleFingerprints,
  findMissingRolePaths,
  isReadOnlyRole,
  isSafeRelativeArtifact,
  matchesWhenCondition,
  validateWorkflow,
} from '../lib/check-run.js';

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

test('checkRun supports project custom workflows and built-in workflow overrides', () => {
  const home = makeTempDir('sdlc-cr-home-');
  const proj = makeTempDir('sdlc-cr-wf-');
  const wfDir = path.join(proj, '.sdlc', 'workflows');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(wfDir, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });

  fs.writeFileSync(
    path.join(wfDir, 'custom.json'),
    JSON.stringify({
      name: 'custom',
      steps: [
        { id: 'plan', type: 'agent', role: 'tech-lead', needs: [] },
        { id: 'gate-go', type: 'gate', needs: ['plan'] },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'custom',
      steps: {
        plan: { status: 'done', attempts: 1 },
        'gate-go': { status: 'done', attempts: 1, approvedBy: 'user' },
      },
    }),
  );

  const customRes = checkRun(taskDir, { homeDir: home });
  assert.deepEqual(customRes.errors, []);

  // Override built-in "feature" workflow with project-local definition
  fs.writeFileSync(
    path.join(wfDir, 'feature.json'),
    JSON.stringify({
      name: 'feature',
      steps: [
        { id: 'solo', type: 'agent', role: 'backend', needs: [] },
        { id: 'gate-end', type: 'gate', needs: ['solo'] },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      steps: {
        solo: { status: 'done', attempts: 1 },
        'gate-end': { status: 'done', attempts: 1, approvedBy: 'user' },
      },
    }),
  );

  const overrideRes = checkRun(taskDir, { homeDir: home });
  assert.deepEqual(overrideRes.errors, []);
});

test('checkRun loads global ~/.sdlc-kit/team.json and merges project .sdlc/team.json per role', () => {
  const home = makeTempDir('sdlc-cr-global-');
  const proj = makeTempDir('sdlc-cr-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(path.join(home, '.sdlc-kit'), { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# plan\n');

  fs.writeFileSync(
    path.join(home, '.sdlc-kit', 'team.json'),
    JSON.stringify({
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true },
        frontend: { cli: 'codex', model: 'gpt-6.2-sol', enabled: true },
      },
    }),
  );
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      sessions: {
        backend: { cli: 'agy', id: 'conv-1' },
      },
      steps: {
        clarify: { status: 'done', attempts: 1 },
      },
      sendbacks: [{ from: 'design', to: 'frontend', reason: 'fix ui' }],
    }),
  );
  fs.writeFileSync(path.join(taskDir, 'board.md'), '[clarify] backend → frontend: HANDOFF ready\n');

  // Global roster alone validates board participants, sessions, and sendbacks
  const globalOnly = checkRun(taskDir, { homeDir: home });
  assert.deepEqual(globalOnly.errors, []);

  // Project .sdlc/team.json overrides only frontend without erasing global backend/tech-lead
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({
      roles: {
        frontend: { cli: 'agy', model: 'gemini-4-neon-high', enabled: true },
      },
    }),
  );
  const merged = checkRun(taskDir, { homeDir: home });
  assert.deepEqual(merged.errors, []);
});

test('checkRun enforces separation of duties, CONTRACT routing, and session roles', () => {
  const home = makeTempDir('sdlc-cr-sod-home-');
  const proj = makeTempDir('sdlc-cr-sod-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# plan\n');

  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      sessions: { ghost: { cli: 'agy', id: 's-1' } },
      steps: { clarify: { status: 'done', attempts: 1 } },
    }),
  );
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        backend: { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        frontend: { cli: 'claude', model: 'claude-opus-5-5', enabled: false },
        reviewer: { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
      },
    }),
  );
  fs.writeFileSync(path.join(taskDir, 'board.md'), '[design] backend → frontend: CONTRACT v2\n');

  const res = checkRun(taskDir, { homeDir: home });
  assert.ok(res.errors.some((e) => e.includes('separation of duties') && e.includes('backend')));
  assert.ok(res.errors.some((e) => e.includes('sdlc-kit team --role reviewer')));
  assert.equal(
    res.errors.some((e) => e.includes('frontend')),
    false,
  );
  assert.ok(res.errors.some((e) => e.includes('session "ghost" is not a roster role')));
  assert.ok(res.errors.some((e) => e.includes('CONTRACT from "backend" must be addressed to "tech-lead"')));

  // Same CONTRACT line with (strike: ...) becomes a strike, not an error
  fs.writeFileSync(path.join(taskDir, 'board.md'), '[design] backend → frontend: CONTRACT v2 (strike: rerouted)\n');
  const strikeRes = checkRun(taskDir, { homeDir: home });
  assert.equal(strikeRes.strikes.length, 1);
  assert.equal(
    strikeRes.errors.some((e) => e.includes('CONTRACT')),
    false,
  );
});

test('checkRun handles malformed inputs and error branches cleanly', () => {
  const home = makeTempDir('sdlc-cr-err-home-');
  const proj = makeTempDir('sdlc-cr-err-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(taskDir, { recursive: true });

  // Missing run.json
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('file not found')));

  // Invalid JSON run.json
  fs.writeFileSync(path.join(taskDir, 'run.json'), '{bad');
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('invalid JSON')));

  // Non-object root
  fs.writeFileSync(path.join(taskDir, 'run.json'), '[]');
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('root must be a JSON object')));

  // Path traversal workflow, missing steps, bad sessions, bad sendbacks, bad board lines, bad team.json
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.sdlc', 'team.json'), '{bad');
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: '../feature',
      steps: {
        bad: 'not-an-object',
        clarify: { status: 'bogus', attempts: -1 },
      },
      sessions: 'not-an-object',
      sendbacks: ['bad-entry', { from: '', to: 123 }],
    }),
  );
  fs.writeFileSync(
    path.join(taskDir, 'board.md'),
    'not a valid board line\n[bogus-step] backend → tech-lead: HANDOFF hi\n',
  );

  const errRes = checkRun(taskDir, { homeDir: home });
  assert.ok(errRes.errors.some((e) => e.includes('team.json')));
  assert.ok(errRes.errors.some((e) => e.includes('unknown workflow')));
  assert.ok(errRes.errors.some((e) => e.includes('must be an object')));
  assert.ok(errRes.errors.some((e) => e.includes('invalid status')));

  // The engine itself writes `blocked`; check-run must accept it.
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({ workflow: '../feature', steps: { clarify: { status: 'blocked', attempts: 1 } } }),
  );
  const blockedRes = checkRun(taskDir, { homeDir: home });
  assert.ok(!blockedRes.errors.some((e) => e.includes('invalid status')));
  assert.ok(errRes.errors.some((e) => e.includes('attempts must be an integer >= 0')));
  assert.ok(errRes.errors.some((e) => e.includes('"sessions" must be an object')));
  assert.ok(errRes.errors.some((e) => e.includes('sendbacks[0] must be an object')));
  assert.ok(errRes.errors.some((e) => e.includes('sendbacks[1].from')));
  assert.ok(errRes.errors.some((e) => e.includes('invalid line format')));

  // Non-object sessions entry & missing cli/id
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      steps: {},
      sessions: {
        a: 'bad',
        b: { cli: '', id: '' },
      },
      sendbacks: 'not-an-array',
    }),
  );
  fs.rmSync(path.join(proj, '.sdlc', 'team.json'));
  const sessRes = checkRun(taskDir, { homeDir: home });
  assert.ok(sessRes.errors.some((e) => e.includes('session "a" must be an object')));
  assert.ok(sessRes.errors.some((e) => e.includes('session "b" missing non-empty "cli"')));
  assert.ok(sessRes.errors.some((e) => e.includes('session "b" missing non-empty "id"')));
  assert.ok(sessRes.errors.some((e) => e.includes('"sendbacks" must be an array')));
  assert.ok(sessRes.errors.some((e) => e.includes('unknown step "bogus-step"')));
});

test('checkRun closes skipped, attempts, artifacts, and lead-alias loopholes', () => {
  const home = makeTempDir('sdlc-cr-loop-home-');
  const proj = makeTempDir('sdlc-cr-loop-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });

  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true },
        mobile: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: false },
        security: { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
      },
    }),
  );

  // Skipping gate, script, enabled role, or panel with enabled member -> errors
  // Done with attempts: 0 or missing artifact -> errors
  // Disabled role mobile skipped -> allowed
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      steps: {
        clarify: { status: 'done', attempts: 0 },
        design: { status: 'done', attempts: 1 },
        'design-review': { status: 'skipped', attempts: 0 },
        'gate-design': { status: 'skipped', attempts: 0 },
        mobile: { status: 'skipped', attempts: 0 },
        checks: { status: 'skipped', attempts: 0 },
        security: { status: 'skipped', attempts: 0 },
      },
    }),
  );
  fs.writeFileSync(path.join(taskDir, 'board.md'), '[design] backend → lead: QUESTION #1 hi\n');

  const res = checkRun(taskDir, { homeDir: home });
  assert.ok(res.errors.some((e) => e.includes('clarify') && e.includes('attempts 0')));
  assert.ok(res.errors.some((e) => e.includes('clarify') && e.includes('missing artifact "plan.md"')));
  assert.ok(res.errors.some((e) => e.includes('design') && e.includes('missing artifact "contracts/api.md"')));
  assert.ok(res.errors.some((e) => e.includes('design-review') && e.includes('panelist(s) are enabled')));
  assert.ok(res.errors.some((e) => e.includes('gate-design') && e.includes('cannot be skipped')));
  assert.ok(res.errors.some((e) => e.includes('checks') && e.includes('cannot be skipped')));
  assert.ok(res.errors.some((e) => e.includes('security') && e.includes('cannot be skipped')));
  assert.equal(
    res.errors.some((e) => e.includes('"mobile"')),
    false,
  );
  assert.ok(res.errors.some((e) => e.includes('unknown recipient "lead"')));

  // Unnormalized lead marked as strike -> 0 errors, 1 strike
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      steps: { mobile: { status: 'skipped', attempts: 0 } },
    }),
  );
  fs.writeFileSync(
    path.join(taskDir, 'board.md'),
    '[design] backend → lead: QUESTION #1 hi (strike: alias normalized)\n' +
      '[gate-design] backend → tech-lead: DISSENT #2 keep v1\n',
  );
  const strikeDissent = checkRun(taskDir, { homeDir: home });
  assert.deepEqual(strikeDissent.errors, []);
  assert.equal(strikeDissent.strikes.length, 1);
  assert.equal(strikeDissent.dissents.length, 1);
  assert.ok(strikeDissent.dissents[0]?.includes('DISSENT #2'));
});

test('checkRun validates custom workflow structure and DAG', () => {
  const home = makeTempDir('sdlc-cr-dag-home-');
  const proj = makeTempDir('sdlc-cr-dag-proj-');
  const wfDir = path.join(proj, '.sdlc', 'workflows');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(wfDir, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });

  fs.writeFileSync(
    path.join(wfDir, 'broken.json'),
    JSON.stringify({
      name: 'broken',
      steps: [
        { id: 'a', type: 'bogus', needs: ['b'], artifacts: ['../escape.md'], on_fail: 'missing' },
        { id: 'b', type: 'agent', role: '', needs: ['a', 'unknown'] },
        { id: 'c', type: 'script', run: '', needs: [] },
      ],
    }),
  );
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify({ workflow: 'broken', steps: {} }));

  const res = checkRun(taskDir, { homeDir: home });
  assert.ok(res.errors.some((e) => e.includes('must include at least one gate step')));
  assert.ok(res.errors.some((e) => e.includes('invalid type "bogus"')));
  assert.ok(res.errors.some((e) => e.includes('invalid artifact path')));
  assert.ok(res.errors.some((e) => e.includes('unknown on_fail')));
  assert.ok(res.errors.some((e) => e.includes('non-empty role')));
  assert.ok(res.errors.some((e) => e.includes('unknown needs "unknown"')));
  assert.ok(res.errors.some((e) => e.includes('non-empty run')));
  assert.ok(res.errors.some((e) => e.includes('cycle detected')));
});

test('checkRun validates conditional when/route, join any_success, and conditional knowledge step', () => {
  const home = makeTempDir('sdlc-cr-cond-home-');
  const proj = makeTempDir('sdlc-cr-cond-proj-');
  const wfDir = path.join(proj, '.sdlc', 'workflows');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(wfDir, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });

  fs.writeFileSync(
    path.join(wfDir, 'routed.json'),
    JSON.stringify({
      name: 'routed',
      steps: [
        { id: 'triage', type: 'agent', role: 'tech-lead', needs: [] },
        { id: 'fast', type: 'agent', role: 'backend', needs: ['triage'], when: { step: 'triage', route: 'small' } },
        { id: 'full', type: 'agent', role: 'backend', needs: ['triage'], when: { step: 'triage', route: 'large' } },
        {
          id: 'knowledge',
          type: 'agent',
          role: 'tech-lead',
          needs: ['fast', 'full'],
          join: 'any_success',
          conditional: true,
          artifacts: ['knowledge-report.md'],
        },
        { id: 'gate-end', type: 'gate', needs: ['knowledge'] },
      ],
    }),
  );

  // Selected route = small -> fast is done, full is skipped, knowledge skipped with skipReason -> PASS
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'routed',
      steps: {
        triage: { status: 'done', attempts: 1, route: 'small' },
        fast: { status: 'done', attempts: 1 },
        full: { status: 'skipped', attempts: 0 },
        knowledge: { status: 'skipped', attempts: 0, skipReason: 'No new cross-task knowledge' },
        'gate-end': { status: 'done', attempts: 1, approvedBy: 'user' },
      },
    }),
  );
  assert.deepEqual(checkRun(taskDir, { homeDir: home }).errors, []);

  // Conditional knowledge skipped WITHOUT skipReason -> ERROR
  // Mismatched route full marked done -> ERROR
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'routed',
      steps: {
        triage: { status: 'done', attempts: 1, route: 'small' },
        fast: { status: 'skipped', attempts: 0 },
        full: { status: 'done', attempts: 1 },
        knowledge: { status: 'skipped', attempts: 0 },
      },
    }),
  );
  const badRes = checkRun(taskDir, { homeDir: home });
  assert.ok(badRes.errors.some((e) => e.includes('full') && e.includes('when')));
  assert.ok(badRes.errors.some((e) => e.includes('knowledge') && e.includes('skipReason')));

  // join: any_success fails when all upstream branches are skipped
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'routed',
      steps: {
        triage: { status: 'done', attempts: 1, route: 'other' },
        fast: { status: 'skipped', attempts: 0 },
        full: { status: 'skipped', attempts: 0 },
        knowledge: { status: 'done', attempts: 1 },
      },
    }),
  );
  fs.writeFileSync(path.join(taskDir, 'knowledge-report.md'), '# Knowledge\nLearned X.\n');
  assert.ok(
    checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('knowledge') && e.includes('any_success')),
  );
});

test('checkRun validates invalid when/join definitions in custom workflows', () => {
  const home = makeTempDir('sdlc-cr-badcond-home-');
  const proj = makeTempDir('sdlc-cr-badcond-proj-');
  const wfDir = path.join(proj, '.sdlc', 'workflows');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(wfDir, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });

  fs.writeFileSync(
    path.join(wfDir, 'badcond.json'),
    JSON.stringify({
      name: 'badcond',
      steps: [
        { id: 'a', type: 'agent', role: 'backend', needs: [] },
        { id: 'b', type: 'agent', role: 'backend', needs: [], when: { step: 'a', route: '' }, join: 'bogus' },
        { id: 'gate-end', type: 'gate', needs: ['b'] },
      ],
    }),
  );
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify({ workflow: 'badcond', steps: {} }));

  const res = checkRun(taskDir, { homeDir: home });
  assert.ok(res.errors.some((e) => e.includes('invalid join')));
  assert.ok(res.errors.some((e) => e.includes('must be listed in needs')));
  assert.ok(res.errors.some((e) => e.includes('invalid "when.route"')));
});

test('checkRun allows sendbacks.from="user", rejects to="user", and catches newly added role drift', () => {
  const home = makeTempDir('sdlc-cr-sb-home-');
  const proj = makeTempDir('sdlc-cr-sb-proj-');
  const sdlcDir = path.join(proj, '.sdlc');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(sdlcDir, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });

  const teamPath = path.join(sdlcDir, 'team.json');
  fs.writeFileSync(
    teamPath,
    JSON.stringify({
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true, paths: ['src/api/'] },
      },
    }),
  );

  const initialFp = computeRoleFingerprints(
    new Map([
      ['tech-lead', { cli: 'claude', model: 'claude-opus-5-5', enabled: true }],
      ['backend', { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true, paths: ['src/api/'] }],
    ]),
  );

  // sendbacks.from="user" passes checkRun
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      roleFingerprints: initialFp,
      steps: { clarify: { status: 'pending', attempts: 0 } },
      sendbacks: [{ from: 'user', to: 'clarify', reason: 'retry' }],
    }),
  );
  assert.deepEqual(checkRun(taskDir, { homeDir: home }).errors, []);

  // sendbacks.to="user" is still rejected
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      roleFingerprints: initialFp,
      steps: { clarify: { status: 'pending', attempts: 0 } },
      sendbacks: [{ from: 'clarify', to: 'user', reason: 'invalid target' }],
    }),
  );
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('sendbacks[0].to "user"')));

  // Adding a brand-new role to team.json triggers role drift
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      roleFingerprints: initialFp,
      steps: { clarify: { status: 'pending', attempts: 0 } },
    }),
  );
  fs.writeFileSync(
    teamPath,
    JSON.stringify({
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true, paths: ['src/api/'] },
        qa: { cli: 'codex', model: 'gpt-6.2-sol', enabled: true },
      },
    }),
  );
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('role "qa" config drifted')));
});

test('checkRun validates role.repo safety and detects role.repo drift in roleFingerprints', () => {
  const home = makeTempDir('sdlc-cr-repo-home-');
  const proj = makeTempDir('sdlc-cr-repo-proj-');
  const sdlcDir = path.join(proj, '.sdlc');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(sdlcDir, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });

  const teamPath = path.join(sdlcDir, 'team.json');
  fs.writeFileSync(
    teamPath,
    JSON.stringify({
      roles: {
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', repo: '../escape', paths: ['src/'] },
      },
    }),
  );
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify({ workflow: 'feature', steps: {} }));
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('invalid repo')));

  const fp = computeRoleFingerprints(
    new Map([['backend', { cli: 'agy', model: 'gemini-4-neon-medium', repo: 'billgate-svc', paths: ['internal/'] }]]),
  );
  fs.writeFileSync(
    teamPath,
    JSON.stringify({
      roles: {
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', repo: 'accounting-svc', paths: ['internal/'] },
      },
    }),
  );
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({ workflow: 'feature', roleFingerprints: fp, steps: {} }),
  );
  assert.ok(checkRun(taskDir, { homeDir: home }).errors.some((e) => e.includes('role "backend" config drifted')));
});

test('computeRoleFingerprints tracks effort when set and preserves hash when absent', () => {
  const withoutEffort = new Map([['backend', { cli: 'claude', model: 'opus', paths: ['src/'] }]]);
  const withHigh = new Map([['backend', { cli: 'claude', model: 'opus', effort: 'high', paths: ['src/'] }]]);
  const withMax = new Map([['backend', { cli: 'claude', model: 'opus', effort: 'max', paths: ['src/'] }]]);

  const fpBase = computeRoleFingerprints(withoutEffort);
  const fpHigh = computeRoleFingerprints(withHigh);
  const fpMax = computeRoleFingerprints(withMax);

  assert.notEqual(fpBase.backend, fpHigh.backend);
  assert.notEqual(fpHigh.backend, fpMax.backend);
});

test('validateWorkflow accepts a valid graph and reports structural errors', () => {
  const ok: string[] = [];
  const byId = validateWorkflow(
    'ok',
    [
      { id: 'build', type: 'script', run: 'npm test' },
      { id: 'accept', type: 'gate', needs: ['build'] },
    ],
    ok,
  );
  assert.deepEqual(ok, []);
  assert.deepEqual([...byId.keys()], ['build', 'accept']);

  const errors: string[] = [];
  validateWorkflow(
    'bad',
    [
      { id: 'a', type: 'script', run: 'x', needs: ['b'] },
      { id: 'a', type: 'script', run: 'x' },
      { id: 'b', type: 'bogus' as 'script', needs: ['a', 'ghost'] },
    ],
    errors,
  );
  const report = errors.join('\n');
  for (const expected of ['duplicate step "a"', 'at least one gate', 'invalid type "bogus"', 'unknown needs "ghost"']) {
    assert.ok(report.includes(expected), `missing "${expected}" in:\n${report}`);
  }
  assert.ok(report.includes('cycle detected'));
});

test('matchesWhenCondition requires a done source step with a matching route', () => {
  const step = { id: 'next', type: 'agent' as const, when: { step: 'triage', route: ['api', 'web'] } };
  assert.equal(matchesWhenCondition({ id: 'plain', type: 'gate' }, {}), true);
  assert.equal(matchesWhenCondition(step, {}), false);
  assert.equal(matchesWhenCondition(step, { triage: { status: 'pending', route: 'api' } }), false);
  assert.equal(matchesWhenCondition(step, { triage: { status: 'done', route: 'db' } }), false);
  assert.equal(matchesWhenCondition(step, { triage: { status: 'done', route: 'web' } }), true);
  assert.equal(matchesWhenCondition(step, { triage: { status: 'done', route: ['db', 'api'] } }), true);
});

test('isSafeRelativeArtifact rejects absolute, drive and traversal paths', () => {
  for (const bad of ['', '  ', '/etc/passwd', '\\\\server\\x', 'C:foo', 'c:\\x', '../x', 'a/../../x', 5]) {
    assert.equal(isSafeRelativeArtifact(bad), false, String(bad));
  }
  for (const good of ['plan.md', 'contracts/api.md', 'a..b/c.md']) {
    assert.equal(isSafeRelativeArtifact(good), true, good);
  }
});

test('isReadOnlyRole covers reviewer and security only', () => {
  assert.equal(isReadOnlyRole('reviewer'), true);
  assert.equal(isReadOnlyRole('security'), true);
  assert.equal(isReadOnlyRole('tech-lead'), false);
  assert.equal(isReadOnlyRole('backend'), false);
});

test('findMissingRolePaths flags unknown owned paths but not role defaults', () => {
  const proj = makeTempDir('sdlc-cr-paths-');
  fs.mkdirSync(path.join(proj, 'api-svc', 'internal'), { recursive: true });
  const roster = new Map([
    ['backend', { paths: ['1-23'] }],
    ['frontend', { repo: 'api-svc', paths: ['internal/', 'web/'] }],
    ['qa', { paths: ['test/', 'tests/'] }],
    ['devops', { paths: ['deploy/', '../outside'] }],
    ['mobile', { enabled: false, paths: ['nope/'] }],
    ['reviewer', { paths: ['nope/'] }],
    ['custom', { repo: 'missing-repo', paths: ['src/'] }],
  ]);
  assert.deepEqual(findMissingRolePaths(roster, proj), [
    'backend path "1-23" does not exist',
    'frontend path "web/" does not exist in api-svc',
    'devops path "../outside" does not exist',
  ]);
});

test('checkRun accepts owner as a board recipient', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-owner-rcpt-'));
  after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.sdlc', 'team.json'),
    JSON.stringify({ version: 1, roles: { backend: { cli: 'codex', model: 'm1' } } }),
  );
  const taskDir = path.join(home, '.claude', 'tasks', 't');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify({ slug: 't', workflow: 'bugfix', steps: {} }));
  fs.writeFileSync(path.join(taskDir, 'board.md'), '[review] backend → owner: HANDOFF done\n');

  const res = checkRun(taskDir, { homeDir: home });

  assert.equal(
    res.errors.some((e) => e.includes('unknown recipient "owner"')),
    false,
  );
});

test('checkRun invalidates a report when two strikes are recorded for the same step and sender', () => {
  const home = makeTempDir('sdlc-cr-strikes-home-');
  const proj = makeTempDir('sdlc-cr-strikes-proj-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.sdlc', 'team.json'),
    JSON.stringify({
      version: 1,
      roles: {
        'tech-lead': { cli: 'claude', model: 'm0', enabled: true },
        backend: { cli: 'codex', model: 'm1', enabled: true },
        frontend: { cli: 'agy', model: 'm2', enabled: true },
      },
    }),
  );
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify({ slug: 't', workflow: 'feature', steps: {} }));

  // Two strikes in the same report (same step + sender) must produce a validation error
  fs.writeFileSync(
    path.join(taskDir, 'board.md'),
    '[design] backend → all: BLOCKER missing spec (strike: unknown TYPE)\n' +
      '[design] backend → frontend: CONTRACT v2 (strike: rerouted)\n',
  );
  const sameReport = checkRun(taskDir, { homeDir: home });
  assert.equal(sameReport.strikes.length, 2);
  assert.ok(
    sameReport.errors.some((e) => /strike|invalid/i.test(e)),
    `expected report invalidation error for 2 strikes in one report, got: ${JSON.stringify(sameReport.errors)}`,
  );

  // A rerun marker starts a new attempt: one strike before and one after is not two strikes in one report
  fs.writeFileSync(
    path.join(taskDir, 'board.md'),
    '[design] backend → all: BLOCKER missing spec (strike: unknown TYPE)\n' +
      '# rerun: design\n' +
      '[design] backend → frontend: CONTRACT v2 (strike: rerouted)\n',
  );
  const afterRerun = checkRun(taskDir, { homeDir: home });
  assert.equal(
    afterRerun.errors.some((e) => /invalid after 2 strikes/.test(e)),
    false,
  );

  // Two strikes, then a rerun marker: the earlier invalidation no longer blocks the rerun
  fs.writeFileSync(
    path.join(taskDir, 'board.md'),
    '[design] backend → all: BLOCKER missing spec (strike: unknown TYPE)\n' +
      '[design] backend → frontend: CONTRACT v2 (strike: rerouted)\n' +
      '# rerun: design\n',
  );
  assert.equal(
    checkRun(taskDir, { homeDir: home }).errors.some((e) => /invalid after 2 strikes/.test(e)),
    false,
  );

  // Two strikes across different reports (different senders) remain warnings/strikes without invalidating either report
  fs.writeFileSync(
    path.join(taskDir, 'board.md'),
    '[design] backend → all: BLOCKER missing spec (strike: unknown TYPE)\n' +
      '[design] frontend → all: BLOCKER missing spec (strike: unknown TYPE)\n',
  );
  const splitReports = checkRun(taskDir, { homeDir: home });
  assert.equal(splitReports.strikes.length, 2);
  assert.deepEqual(splitReports.errors, []);
});

test('checkRun rejects reserved step ids and never lets a gate be skipped', () => {
  const home = makeTempDir('sdlc-cr-gate-home-');
  const proj = makeTempDir('sdlc-cr-gate-proj-');
  const wfDir = path.join(proj, '.sdlc', 'workflows');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(wfDir, { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });

  fs.writeFileSync(
    path.join(wfDir, 'proto.json'),
    JSON.stringify({
      name: 'proto',
      steps: [
        { id: 'plan', type: 'agent', role: 'tech-lead', needs: [] },
        { id: '__proto__', type: 'gate', needs: ['plan'] },
      ],
    }),
  );
  fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify({ workflow: 'proto', steps: {} }));
  const protoRes = checkRun(taskDir, { homeDir: home });
  assert.ok(
    protoRes.errors.some((e) => /reserved step id/.test(e)),
    JSON.stringify(protoRes.errors),
  );

  fs.writeFileSync(
    path.join(wfDir, 'condgate.json'),
    JSON.stringify({
      name: 'condgate',
      steps: [
        { id: 'plan', type: 'agent', role: 'tech-lead', needs: [] },
        { id: 'gate-go', type: 'gate', needs: ['plan'], conditional: true },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'condgate',
      steps: {
        plan: { status: 'done', attempts: 1 },
        'gate-go': { status: 'skipped', skipReason: 'not needed' },
      },
    }),
  );
  const skipRes = checkRun(taskDir, { homeDir: home });
  assert.ok(
    skipRes.errors.some((e) => /gate step "gate-go" cannot be skipped/.test(e)),
    JSON.stringify(skipRes.errors),
  );
});

test('validateWorkflow rejects traversal step ids and tolerates null steps', () => {
  const errors: string[] = [];
  validateWorkflow('x', [{ id: '../outside', type: 'gate' }, null as never, { id: 'ok', type: 'gate' }], errors);
  assert.ok(errors.some((e) => /invalid step id/.test(e)));
  assert.ok(errors.some((e) => /missing non-empty "id"/.test(e)));
});
