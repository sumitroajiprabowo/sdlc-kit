import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { formatIssuesReport, parseGitRemoteUrl, scanWorkspaceIssues } from '../lib/issues-scanner.js';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';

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
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseGitRemoteUrl parses SSH and HTTPS remotes for GitHub, GitHub Enterprise, and GitLab', () => {
  assert.deepEqual(parseGitRemoteUrl('git@github.com:acme/api-svc.git'), {
    provider: 'github',
    host: 'github.com',
    slug: 'acme/api-svc',
  });
  assert.deepEqual(parseGitRemoteUrl('https://github.enterprise.corp/org/web-ui/'), {
    provider: 'github',
    host: 'github.enterprise.corp',
    slug: 'org/web-ui',
  });
  assert.deepEqual(parseGitRemoteUrl('git@gitlab.com:team/sub/worker.git'), {
    provider: 'gitlab',
    host: 'gitlab.com',
    slug: 'team/sub/worker',
  });
  assert.deepEqual(parseGitRemoteUrl('https://gitlab.internal.io/ops/infra.git'), {
    provider: 'gitlab',
    host: 'gitlab.internal.io',
    slug: 'ops/infra',
  });
  assert.equal(parseGitRemoteUrl(''), null);
});

test('scanWorkspaceIssues aggregates GitHub, GitLab, and local tasks across a multi-repo root folder', () => {
  const umbrella = makeTempDir('sdlc-issues-multi-');
  const ghRepo = path.join(umbrella, 'billing-api');
  const glRepo = path.join(umbrella, 'portal-web');
  const localRepo = path.join(umbrella, 'shared-lib');

  for (const [dir, remote] of [
    [ghRepo, 'git@github.com:acme/billing-api.git'],
    [glRepo, 'https://gitlab.com/acme/portal-web.git'],
    [localRepo, ''],
  ] as const) {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
    if (remote) {
      execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir, stdio: 'pipe' });
    }
  }

  // Create a local task inside shared-lib
  const taskDir = path.join(localRepo, '.claude', 'tasks', 'refactor-dto');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Refactor DTO mappers\n');

  const report = scanWorkspaceIssues(umbrella, {
    commandRunner: (cmd, args) => {
      if (cmd === 'gh') {
        assert.ok(args.includes('acme/billing-api'));
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              number: 101,
              title: 'SEV1 production payment outage',
              state: 'OPEN',
              labels: [{ name: 'sev1' }, { name: 'p0' }],
              assignees: [{ login: 'alice' }],
              updatedAt: '2026-12-01T10:00:00Z',
              url: 'https://github.com/acme/billing-api/issues/101',
            },
            {
              number: 102,
              title: 'Architecture RFC: multi-currency ledger',
              state: 'OPEN',
              labels: [{ name: 'epic' }],
              assignees: [],
              updatedAt: '2026-12-01T09:00:00Z',
            },
          ]),
          stderr: '',
        };
      }
      if (cmd === 'glab') {
        assert.ok(args.includes('acme/portal-web'));
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              iid: 7,
              title: 'Fix broken login button crash on Safari',
              state: 'opened',
              labels: ['bug', 'size:S'],
              assignees: [{ username: 'bob' }],
              updated_at: '2026-12-01T11:00:00Z',
            },
          ]),
          stderr: '',
        };
      }
      return { status: 1, stdout: '', stderr: 'unexpected command' };
    },
  });

  assert.equal(report.mode, 'multi-repo');
  assert.equal(report.reposScanned.length, 3);
  assert.equal(report.issues.length, 4);

  // Ordered by priority: hotfix (#101) -> bugfix (#7) -> features (#102, refactor-dto)
  assert.equal(report.issues[0]?.id, '#101');
  assert.equal(report.issues[0]?.suggestedWorkflow, 'hotfix');
  assert.equal(report.issues[1]?.id, '#7');
  assert.equal(report.issues[1]?.suggestedWorkflow, 'bugfix');
  assert.equal(report.issues[1]?.suggestedSize, 'S');
  assert.equal(report.issues.find((i) => i.id === '#102')?.suggestedSize, 'L');
  assert.ok(report.issues.some((i) => i.provider === 'local' && i.id === 'refactor-dto'));

  const formatted = formatIssuesReport(report, false);
  assert.ok(formatted.includes('billing-api'));
  assert.ok(formatted.includes('[hotfix]'));
  assert.ok(formatted.includes('portal-web'));
});

test('scanWorkspaceIssues handles tracker CLI failure gracefully and CLI issues --json works', () => {
  const repo = makeTempDir('sdlc-issues-single-');
  execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], { cwd: repo, stdio: 'pipe' });

  const warnReport = scanWorkspaceIssues(repo, {
    commandRunner: () => ({ status: 1, stdout: '', stderr: 'gh: not logged into any GitHub hosts' }),
  });
  assert.equal(warnReport.mode, 'single-repo');
  assert.ok(warnReport.reposScanned[0]?.warning?.includes('not logged into'));

  // CLI subprocess smoke on a local-only repo with a local task
  const localOnly = makeTempDir('sdlc-issues-cli-');
  execFileSync('git', ['init'], { cwd: localOnly, stdio: 'pipe' });
  const taskDir = path.join(localOnly, '.claude', 'tasks', 'fix- typo');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Fix header alignment\n');

  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist', 'bin', 'cli.js');
  const parsed = JSON.parse(
    execFileSync(process.execPath, [cliPath, 'issues', localOnly, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: localOnly, USERPROFILE: localOnly },
    }),
  ) as { mode: string; issues: Array<{ title: string }> };
  assert.equal(parsed.mode, 'single-repo');
  assert.equal(parsed.issues[0]?.title, 'Fix header alignment');
});

test('parseGitRemoteUrl handles ssh ports and only trusts provider hosts', () => {
  assert.equal(parseGitRemoteUrl('ssh://git@gitlab.example.com:2222/team/app.git')?.slug, 'team/app');
  assert.equal(parseGitRemoteUrl('ssh://git@gitlab.example.com:2222/team/app.git')?.host, 'gitlab.example.com');
  assert.equal(parseGitRemoteUrl('https://evilgitlab.attacker.io/a/b')?.provider, 'other');
  assert.equal(parseGitRemoteUrl('https://attacker.io/github/b')?.provider, 'other');
  assert.equal(parseGitRemoteUrl('https://gitlab.com/a/b')?.provider, 'gitlab');
});

test('scanWorkspaceIssues strips terminal control sequences from local task headings', () => {
  const root = makeTempDir('sdlc-issues-ansi-');
  execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' });
  const taskDir = path.join(root, '.claude', 'tasks', 'evil');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# Clean \x1b[31mred\x1b[0m \x1b]0;pwned\x07title\n');
  const report = scanWorkspaceIssues(root, {});
  const item = report.issues.find((i) => i.title.includes('title'));
  assert.ok(item);
  assert.equal(item.title, 'Clean red title');
  assert.ok(!formatIssuesReport(report, false).includes('\x1b'));
});

test('scanWorkspaceIssues skips symlinked and FIFO run.json without following or blocking', () => {
  const root = makeTempDir('sdlc-issues-plain-');
  execFileSync('git', ['init'], { cwd: root, stdio: 'pipe' });

  const outside = makeTempDir('sdlc-issues-outside-');
  const outsideRun = path.join(outside, 'secret-run.json');
  fs.writeFileSync(
    outsideRun,
    JSON.stringify({ rev: 1, workflow: 'hotfix', steps: { s1: { status: 'done', attempts: 1 } } }),
  );

  // Symlinked run.json must not be followed (even if run.revs/1.json exists).
  const symlinkTask = path.join(root, '.claude', 'tasks', 'symlink-task');
  fs.mkdirSync(path.join(symlinkTask, 'run.revs'), { recursive: true });
  fs.symlinkSync(outsideRun, path.join(symlinkTask, 'run.json'));
  fs.writeFileSync(path.join(symlinkTask, 'plan.md'), '# Symlink task\n');

  // FIFO run.json must not be opened (would block forever with no writer).
  if (process.platform !== 'win32') {
    const fifoTask = path.join(root, '.claude', 'tasks', 'fifo-task');
    fs.mkdirSync(fifoTask, { recursive: true });
    execFileSync('mkfifo', [path.join(fifoTask, 'run.json')], { stdio: 'pipe' });
    fs.writeFileSync(path.join(fifoTask, 'plan.md'), '# FIFO task\n');
  }

  const report = scanWorkspaceIssues(root, { state: 'all' });
  const symItem = report.issues.find((i) => i.title === 'Symlink task');
  assert.ok(symItem);
  // Since symlinked run.json was skipped, workflow stays default 'feature' and state stays 'open'.
  assert.equal(symItem.suggestedWorkflow, 'feature');
  assert.equal(symItem.state, 'open');

  if (process.platform !== 'win32') {
    const fifoItem = report.issues.find((i) => i.title === 'FIFO task');
    assert.ok(fifoItem);
    assert.equal(fifoItem.suggestedWorkflow, 'feature');
    assert.equal(fifoItem.state, 'open');
  }
});
