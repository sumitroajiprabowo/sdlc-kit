import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';
import { auditWorkspace, formatAuditReport } from '../lib/project-audit.js';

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

test('auditWorkspace scores healthy repo as grade A and sdlc-kit itself has 0 P0 findings', () => {
  const selfReport = auditWorkspace(DEFAULT_PACKAGE_ROOT);
  assert.equal(selfReport.counts.p0, 0);
  assert.ok(selfReport.score >= 90, `expected >= 90, got ${selfReport.score}`);
  assert.equal(selfReport.grade, 'A');

  const healthy = makeTempDir('sdlc-audit-healthy-');
  fs.mkdirSync(path.join(healthy, '.github', 'workflows'), { recursive: true });
  fs.mkdirSync(path.join(healthy, 'test'), { recursive: true });
  fs.writeFileSync(path.join(healthy, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
  fs.writeFileSync(path.join(healthy, 'README.md'), '# App\n');
  fs.writeFileSync(path.join(healthy, 'AGENTS.md'), '# Concise\n');
  fs.writeFileSync(path.join(healthy, '.gitignore'), '.env\n.env.*\n.claude/tasks/\n.claude/HANDOFF.md\n');
  fs.writeFileSync(
    path.join(healthy, 'package.json'),
    JSON.stringify({ name: 'app', scripts: { lint: 'biome check', typecheck: 'tsc --noEmit', test: 'node --test' } }),
  );
  fs.writeFileSync(path.join(healthy, 'package-lock.json'), '{}');
  fs.writeFileSync(path.join(healthy, 'test', 'app.test.ts'), 'export {};\n');

  const res = auditWorkspace(healthy);
  assert.equal(res.score, 100);
  assert.equal(res.grade, 'A');
  assert.deepEqual(res.counts, { p0: 0, p1: 0, p2: 0 });
  assert.ok(formatAuditReport(res, false).includes('100/100 (A)'));
});

test('auditWorkspace catches P0 secrets/.env, P1 CI/tests/migrations/pipe-sh, and P2 bloat/latest/lockfiles', () => {
  const brownfield = makeTempDir('sdlc-audit-brown-');
  // Unignored .env + oversized AGENTS.md + package.json without lockfile/scripts
  fs.writeFileSync(path.join(brownfield, '.env'), 'DATABASE_URL=postgres://localhost/app\n');
  fs.writeFileSync(path.join(brownfield, 'AGENTS.md'), 'x'.repeat(5000));
  fs.writeFileSync(
    path.join(brownfield, 'package.json'),
    JSON.stringify({ name: 'legacy', dependencies: { react: '19.0.0' } }),
  );

  // Construct synthetic secret runtime string so repo static scanner never trips on test source
  const fakePat = `${'gh'}${'p_'}${'A'.repeat(36)}`;
  fs.mkdirSync(path.join(brownfield, 'src'), { recursive: true });
  fs.writeFileSync(path.join(brownfield, 'src', 'config.ts'), `export const t = "${fakePat}";\n`);

  // Destructive SQL migration without Expand-Contract note
  fs.mkdirSync(path.join(brownfield, 'migrations'), { recursive: true });
  fs.writeFileSync(path.join(brownfield, 'migrations', '002_drop.sql'), 'DROP TABLE users;\n');

  // Dockerfile with :latest and curl | sh
  fs.writeFileSync(
    path.join(brownfield, 'Dockerfile'),
    'FROM node:latest\nRUN curl -fsSL https://example.com/install.sh | sh\n',
  );

  const res = auditWorkspace(brownfield);
  assert.ok(res.counts.p0 >= 2, `expected >= 2 P0 findings, got ${res.counts.p0}`);
  assert.ok(res.counts.p1 >= 3, `expected >= 3 P1 findings, got ${res.counts.p1}`);
  assert.ok(res.counts.p2 >= 3, `expected >= 3 P2 findings, got ${res.counts.p2}`);
  assert.equal(res.grade, 'D');

  const formatted = formatAuditReport(res, false);
  assert.equal(formatted.includes(fakePat), false, 'secret token value must be redacted from audit output');
  assert.ok(formatted.includes('GitHub PAT pattern detected (value redacted)'));
  assert.ok(formatted.includes('DROP TABLE'));
  assert.ok(formatted.includes(':latest'));
});

test('auditWorkspace ignores DROP statements in rollback migrations', () => {
  const repo = makeTempDir('sdlc-audit-down-');
  fs.mkdirSync(path.join(repo, 'migrations', 'down'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'migrations', '002_org.down.sql'), 'ALTER TABLE nas DROP COLUMN org_id;\n');
  fs.writeFileSync(path.join(repo, 'migrations', 'down', '003.sql'), 'DROP TABLE nas;\n');
  fs.writeFileSync(path.join(repo, 'migrations', '004_drop.up.sql'), 'DROP TABLE users;\n');

  const flagged = auditWorkspace(repo)
    .repos.flatMap((r) => r.findings)
    .filter((f) => f.category === 'database')
    .map((f) => f.path);
  assert.deepEqual(flagged, ['migrations/004_drop.up.sql']);
});

test('auditWorkspace lets the umbrella .gitignore cover SDLC state for child repos', () => {
  const umbrella = makeTempDir('sdlc-audit-ignore-');
  fs.mkdirSync(path.join(umbrella, 'alpha-api', '.git'), { recursive: true });
  fs.writeFileSync(path.join(umbrella, 'alpha-api', 'go.mod'), 'module example.com/alpha\n');
  fs.mkdirSync(path.join(umbrella, 'beta-api', '.git'), { recursive: true });
  fs.writeFileSync(path.join(umbrella, 'beta-api', 'go.mod'), 'module example.com/beta\n');
  const stateFindings = () =>
    auditWorkspace(umbrella)
      .repos.flatMap((r) => r.findings)
      .filter((f) => f.message.startsWith('Missing SDLC state exclusions'));

  assert.equal(stateFindings().length, 2);
  fs.writeFileSync(path.join(umbrella, '.gitignore'), '.claude/tasks/\n.claude/HANDOFF.md\n');
  assert.equal(stateFindings().length, 0);
});

test('auditWorkspace supports multi-repo root folders, --repo filter, and CLI subprocess --json', () => {
  const umbrella = makeTempDir('sdlc-audit-multi-');
  const svcA = path.join(umbrella, 'alpha-api');
  const svcB = path.join(umbrella, 'beta-web');
  fs.mkdirSync(path.join(svcA, '.git'), { recursive: true });
  fs.mkdirSync(path.join(svcB, '.git'), { recursive: true });
  fs.writeFileSync(path.join(svcA, 'go.mod'), 'module example.com/alpha\n');
  fs.writeFileSync(path.join(svcB, 'package.json'), JSON.stringify({ name: 'beta' }));

  const multi = auditWorkspace(umbrella);
  assert.equal(multi.mode, 'multi-repo');
  assert.equal(multi.repos.length, 2);

  const filtered = auditWorkspace(umbrella, { repo: 'alpha-api' });
  assert.equal(filtered.repos.length, 1);
  assert.equal(filtered.repos[0]?.repo, 'alpha-api');

  assert.throws(() => auditWorkspace(umbrella, { repo: 'missing-svc' }), /not found/);

  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist', 'bin', 'cli.js');
  const jsonOut = JSON.parse(
    execFileSync(process.execPath, [cliPath, 'audit', umbrella, '--repo', 'beta-web', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: umbrella, USERPROFILE: umbrella },
    }),
  ) as { mode: string; repos: Array<{ repo: string }> };
  assert.equal(jsonOut.mode, 'multi-repo');
  assert.equal(jsonOut.repos[0]?.repo, 'beta-web');
});

test('auditWorkspace checks each env file against .gitignore and flags bare TRUNCATE', () => {
  const repo = makeTempDir('sdlc-audit-env-');
  fs.writeFileSync(path.join(repo, '.env'), 'A=1\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env.*\n');
  fs.mkdirSync(path.join(repo, 'migrations'));
  fs.writeFileSync(path.join(repo, 'migrations', '001_wipe.up.sql'), 'TRUNCATE users;\n');
  fs.writeFileSync(path.join(repo, 'migrations', '002_x.up.sql'), '-- not backward-compatible\nDROP TABLE t;\n');

  const findings = auditWorkspace(repo).repos.flatMap((r) => r.findings);
  assert.ok(findings.some((f) => f.severity === 'P0' && f.path === '.env'));
  const db = findings.filter((f) => f.category === 'database').map((f) => f.path);
  assert.deepEqual(db.sort(), ['migrations/001_wipe.up.sql', 'migrations/002_x.up.sql']);

  fs.writeFileSync(path.join(repo, '.gitignore'), '.env*\n');
  const after2 = auditWorkspace(repo).repos.flatMap((r) => r.findings);
  assert.ok(!after2.some((f) => f.severity === 'P0' && f.category === 'security' && f.path === '.env'));
});

test('auditWorkspace rejects a missing target directory', () => {
  assert.throws(() => auditWorkspace(path.join(os.tmpdir(), 'sdlc-kit-definitely-missing-dir')), /not a directory/);
});
