import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { runDoctor } from '../lib/doctor.js';
import { runInstall } from '../lib/installer.js';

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

test('runDoctor reports warnings on bloated/unoptimized setup and 0 warnings on clean setup', () => {
  const home = makeTempDir('sdlc-kit-doc-bad-');
  const cwd = makeTempDir('sdlc-kit-doc-proj-');
  fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/settings.json'), '{"model":"opus"}');
  for (let i = 0; i < 22; i++) {
    fs.mkdirSync(path.join(home, '.claude/skills', `s-${i}`));
  }
  fs.mkdirSync(path.join(cwd, '.git'));
  fs.mkdirSync(path.join(cwd, '.claude/rules'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude/rules/huge.md'), 'x'.repeat(20000));

  const bad = runDoctor({ homeDir: home, cwd });
  assert.ok(bad.warnCount >= 4);

  const cleanHome = makeTempDir('sdlc-kit-doc-ok-');
  const cleanCwd = makeTempDir('sdlc-kit-doc-ok-proj-');
  fs.mkdirSync(path.join(cleanCwd, '.git'));
  runInstall({ targets: ['claude'], optimize: true, homeDir: cleanHome });
  runInstall({ targets: ['project'], cwd: cleanCwd, homeDir: cleanHome });
  const ok = runDoctor({ homeDir: cleanHome, cwd: cleanCwd });
  assert.equal(ok.warnCount, 0);
});

test('doctor handles CRLF rule files and flags plugin + npx duplicate installs', () => {
  const home = makeTempDir('sdlc-kit-dup-');
  const cwd = makeTempDir('sdlc-kit-dup-cwd-');
  fs.mkdirSync(path.join(cwd, '.claude/rules'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, '.claude/rules/scoped.md'),
    `---\r\npaths:\r\n  - "src/**"\r\n---\r\n${'x'.repeat(20000)}`,
  );
  runInstall({ targets: ['claude'], homeDir: home });
  const pluginsDir = path.join(home, '.claude/plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginsDir, 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'sdlc-kit@sdlc-kit': [{}] } }),
  );
  const report = runDoctor({ homeDir: home, cwd });
  assert.ok(report.checks.some((c) => c.area === 'duplicate-install' && c.level === 'WARN'));
  assert.ok(report.checks.some((c) => c.area === 'project-rules' && c.level === 'OK'));
});

test('runDoctor checks cursor-commands, full gitignore entries, and team-config', () => {
  const home = makeTempDir('sdlc-kit-doc-extra-');
  const cwd = makeTempDir('sdlc-kit-doc-extra-cwd-');
  fs.mkdirSync(path.join(cwd, '.git'));
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.claude/HANDOFF.md\n.claude/tasks/\n');

  runInstall({ targets: ['cursor'], homeDir: home });
  const partial = runDoctor({ homeDir: home, cwd });
  assert.equal(partial.checks.find((c) => c.area === 'cursor-commands')?.level, 'OK');
  const giWarn = partial.checks.find((c) => c.area === 'project-gitignore');
  assert.equal(giWarn?.level, 'WARN');
  assert.ok(giWarn?.message.includes('CLAUDE.local.md'));

  runInstall({ targets: ['project'], cwd, homeDir: home });
  fs.mkdirSync(path.join(cwd, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, '.sdlc/team.json'),
    JSON.stringify({
      roles: {
        backend: { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        reviewer: { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
      },
    }),
  );
  const badTeam = runDoctor({ homeDir: home, cwd });
  assert.equal(badTeam.checks.find((c) => c.area === 'project-gitignore')?.level, 'OK');
  assert.equal(badTeam.checks.find((c) => c.area === 'team-config')?.level, 'WARN');

  fs.writeFileSync(path.join(cwd, '.sdlc/team.json'), '{not json');
  const invalidTeam = runDoctor({ homeDir: home, cwd });
  assert.equal(invalidTeam.checks.find((c) => c.area === 'team-config')?.level, 'WARN');

  fs.writeFileSync(
    path.join(cwd, '.sdlc/team.json'),
    JSON.stringify({
      roles: {
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', enabled: true },
        reviewer: { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
      },
    }),
  );
  const okTeam = runDoctor({ homeDir: home, cwd });
  assert.equal(okTeam.checks.find((c) => c.area === 'team-config')?.level, 'OK');

  fs.writeFileSync(
    path.join(cwd, '.sdlc/team.json'),
    JSON.stringify({ roles: { reviewer: { cli: 'amp', model: 'default', enabled: true } } }),
  );
  const ampTeam = runDoctor({ homeDir: home, cwd });
  assert.ok(ampTeam.checks.some((c) => c.level === 'WARN' && /Amp has no read-only mode/.test(c.message)));
});

test('runDoctor handles empty home and missing/corrupt claude settings.json', () => {
  const emptyHome = makeTempDir('sdlc-kit-doc-empty-');
  const cwd = makeTempDir('sdlc-kit-doc-empty-cwd-');
  const emptyReport = runDoctor({ homeDir: emptyHome, cwd });
  assert.equal(emptyReport.checks.find((c) => c.area === 'installs')?.level, 'WARN');

  fs.mkdirSync(path.join(emptyHome, '.claude'), { recursive: true });
  const noSettings = runDoctor({ homeDir: emptyHome, cwd });
  assert.equal(noSettings.checks.find((c) => c.area === 'claude-settings')?.level, 'INFO');

  fs.writeFileSync(path.join(emptyHome, '.claude', 'settings.json'), '{bad');
  const badSettings = runDoctor({ homeDir: emptyHome, cwd });
  assert.equal(badSettings.checks.find((c) => c.area === 'claude-settings')?.level, 'WARN');
});

test('runDoctor reports workspace and team-repos checks for multi-repo workspaces', () => {
  const home = makeTempDir('sdlc-kit-doc-mr-home-');
  const umbrella = makeTempDir('sdlc-kit-doc-mr-ws-');
  fs.mkdirSync(path.join(umbrella, 'api-svc', '.git'), { recursive: true });
  fs.mkdirSync(path.join(umbrella, 'web-app', '.git'), { recursive: true });
  fs.mkdirSync(path.join(umbrella, '.sdlc'), { recursive: true });

  const teamPath = path.join(umbrella, '.sdlc', 'team.json');
  fs.writeFileSync(
    teamPath,
    JSON.stringify({
      roles: {
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', repo: 'api-svc', paths: ['internal/'] },
        frontend: { cli: 'codex', model: 'gpt-6.2-sol', repo: 'missing-repo', paths: ['src/'] },
        reviewer: { cli: 'claude', model: 'claude-opus-5-5' },
      },
    }),
  );
  const warnReport = runDoctor({ homeDir: home, cwd: umbrella });
  assert.equal(warnReport.checks.find((c) => c.area === 'workspace')?.level, 'OK');
  assert.equal(warnReport.checks.find((c) => c.area === 'team-repos')?.level, 'WARN');

  fs.writeFileSync(
    teamPath,
    JSON.stringify({
      roles: {
        backend: { cli: 'agy', model: 'gemini-4-neon-medium', repo: 'api-svc', paths: ['internal/'] },
        frontend: { cli: 'codex', model: 'gpt-6.2-sol', repo: 'web-app', paths: ['src/'] },
        reviewer: { cli: 'claude', model: 'claude-opus-5-5' },
      },
    }),
  );
  const okReport = runDoctor({ homeDir: home, cwd: umbrella });
  assert.equal(okReport.checks.find((c) => c.area === 'team-repos')?.level, 'OK');
});

test('runDoctor reports team-clis missing binary warning and copilot/gemini command checks', () => {
  const home = makeTempDir('sdlc-kit-doc-clis-home-');
  const ws = makeTempDir('sdlc-kit-doc-clis-ws-');
  const binDir = makeTempDir('sdlc-kit-doc-clis-bin-');
  fs.mkdirSync(path.join(ws, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, '.sdlc', 'team.json'),
    JSON.stringify({
      roles: {
        backend: { cli: 'copilot', model: 'gpt-5.4', enabled: true, paths: ['src/'] },
        reviewer: { cli: 'claude', model: 'opus', enabled: true, paths: [] },
      },
    }),
  );

  // Empty PATH -> both missing
  const missingRes = runDoctor({ homeDir: home, cwd: ws, envPath: binDir });
  const missingCheck = missingRes.checks.find((c) => c.area === 'team-clis');
  assert.equal(missingCheck?.level, 'WARN');
  assert.ok(missingCheck?.message.includes('backend:copilot'));
  assert.ok(missingCheck?.message.includes('reviewer:claude'));

  // Create fake binaries on PATH -> OK
  fs.writeFileSync(path.join(binDir, 'copilot'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const okRes = runDoctor({ homeDir: home, cwd: ws, envPath: binDir });
  assert.equal(okRes.checks.find((c) => c.area === 'team-clis')?.level, 'OK');
});

test('doctor warns about shared reviewer models and unknown owned paths', () => {
  const home = makeTempDir('sdlc-kit-doc-team-');
  const cwd = makeTempDir('sdlc-kit-doc-team-proj-');
  fs.mkdirSync(path.join(cwd, '.sdlc'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, '.sdlc', 'team.json'),
    JSON.stringify({
      version: 1,
      roles: {
        backend: { cli: 'claude', model: 'm', paths: ['1-23'] },
        reviewer: { cli: 'claude', model: 'm', paths: [] },
      },
    }),
  );

  const { checks } = runDoctor({ homeDir: home, cwd });
  const byArea = (area: string) => checks.find((c) => c.area === area);
  assert.equal(byArea('team-config')?.level, 'WARN');
  assert.match(byArea('team-config')?.message ?? '', /--check-run treats this as an error/);
  assert.equal(byArea('team-paths')?.level, 'WARN');
  assert.match(byArea('team-paths')?.message ?? '', /backend path "1-23" does not exist/);
});

test('runDoctor treats ENABLE_TOOL_SEARCH="false" as missing and survives an unreadable rules entry', () => {
  const home = makeTempDir('sdlc-kit-doc-ts-home-');
  const cwd = makeTempDir('sdlc-kit-doc-ts-cwd-');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const env = {
    CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
    ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60',
    BASH_MAX_OUTPUT_LENGTH: '1',
    MAX_MCP_OUTPUT_TOKENS: '1',
  };
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opusplan', env }));
  // A directory named like a rule file cannot be read as a file.
  fs.mkdirSync(path.join(cwd, '.claude', 'rules', 'broken.md'), { recursive: true });
  const report = runDoctor({ homeDir: home, cwd });
  const settings = report.checks.find((c) => c.area === 'claude-settings');
  assert.equal(settings?.level, 'WARN');
  assert.match(settings?.message ?? '', /ENABLE_TOOL_SEARCH/);
});

test('runDoctor warns when a later negation re-includes a local state file', () => {
  const home = makeTempDir('sdlc-kit-doc-gi-home-');
  const cwd = makeTempDir('sdlc-kit-doc-gi-cwd-');
  fs.mkdirSync(path.join(cwd, '.git'));
  fs.writeFileSync(
    path.join(cwd, '.gitignore'),
    ['.claude/HANDOFF.md', '.claude/tasks/', 'CLAUDE.local.md', '.claude/settings.local.json', '!CLAUDE.local.md'].join(
      '\n',
    ),
  );
  const gi = runDoctor({ homeDir: home, cwd }).checks.find((c) => c.area === 'project-gitignore');
  assert.equal(gi?.level, 'WARN');
  assert.match(gi?.message ?? '', /CLAUDE\.local\.md/);
});

test('runDoctor finds a team roster in an ancestor directory', () => {
  const home = makeTempDir('sdlc-kit-doc-anc-home-');
  const root = makeTempDir('sdlc-kit-doc-anc-ws-');
  const child = path.join(root, 'pkg', 'src');
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(path.join(root, '.sdlc'), { recursive: true });
  fs.writeFileSync(path.join(root, '.sdlc', 'team.json'), '{not json');
  const report = runDoctor({ homeDir: home, cwd: child });
  assert.equal(report.checks.find((c) => c.area === 'team-config')?.level, 'WARN');
});
