import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { checkRun } from '../lib/check-run.js';
import {
  AGENT_FILES,
  COMMAND_FILES,
  DEFAULT_PACKAGE_ROOT,
  detectTargets,
  parseArgs,
  RESERVED_COMMAND_NAMES,
  runDoctor,
  runInstall,
  SKILL_NAMES,
} from '../lib/installer.js';

const tempDirs: string[] = [];

/** Physical line count: a trailing newline does not add an empty line. */
function physicalLines(text: string): number {
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}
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

test('parseArgs handles single targets, flags, and rejects unknown flags', () => {
  const opts = parseArgs(['--claude', '--optimize', '--no-orchestrator', '--dry-run']);
  assert.deepEqual(opts.targets, ['claude']);
  assert.equal(opts.optimize, true);
  assert.equal(opts.includeOrchestrator, false);
  assert.equal(opts.dryRun, true);

  assert.throws(() => parseArgs(['--unknown-flag']), /Unknown flag/);
});

test('detectTargets discovers existing agent dirs and falls back to antigravity', () => {
  const emptyHome = makeTempDir('sdlc-kit-empty-');
  assert.deepEqual(detectTargets(emptyHome), ['antigravity']);

  const claudeCodexHome = makeTempDir('sdlc-kit-cc-');
  fs.mkdirSync(path.join(claudeCodexHome, '.claude'));
  fs.mkdirSync(path.join(claudeCodexHome, '.codex'));
  assert.deepEqual(detectTargets(claudeCodexHome), ['claude', 'codex']);
});

test('--claude installs 2 skills + 13 commands, and --no-orchestrator skips orchestrator', () => {
  const home = makeTempDir('sdlc-kit-claude-');
  const res = runInstall({ targets: ['claude'], homeDir: home });
  assert.equal(res.warnings.length, 0);
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/references/architecture-checklist.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/references/monolith-and-microservices.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/references/clean-code.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/references/quality-gates.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/references/security-checklist.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/references/ai-security-checklist.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/references/database-hygiene.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/references/incident-response.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow/references/developer-habits.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-orchestrator/SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.claude/skills/sdlc-orchestrator/references/team-debate.md')));
  for (const cmd of COMMAND_FILES) {
    assert.ok(fs.existsSync(path.join(home, '.claude/commands', cmd)));
  }

  const home2 = makeTempDir('sdlc-kit-claude-no-orch-');
  runInstall({ targets: ['claude'], homeDir: home2, includeOrchestrator: false });
  assert.ok(fs.existsSync(path.join(home2, '.claude/skills/sdlc-workflow/SKILL.md')));
  assert.equal(fs.existsSync(path.join(home2, '.claude/skills/sdlc-orchestrator')), false);
});

test('--claude --optimize merges settings safely, preserves plugins/hooks, and creates backup', () => {
  const home = makeTempDir('sdlc-kit-opt-');
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const existing = {
    enabledPlugins: { 'gopls-lsp@claude-plugins-official': true },
    hooks: { PreToolUse: [{ matcher: 'Bash' }] },
    env: { CUSTOM_VAR: 'keep-me' },
  };
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify(existing, null, 2));

  runInstall({ targets: ['claude'], optimize: true, homeDir: home });

  assert.ok(fs.existsSync(path.join(claudeDir, 'settings.json.sdlc-kit.bak')));
  const updated = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(updated.model, 'opusplan');
  assert.equal(updated.env.CUSTOM_VAR, 'keep-me');
  assert.equal(updated.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, '1');
  assert.equal(updated.env.ENABLE_TOOL_SEARCH, 'auto:5');
  assert.deepEqual(updated.enabledPlugins, existing.enabledPlugins);
  assert.deepEqual(updated.hooks, existing.hooks);
  assert.ok(fs.existsSync(path.join(claudeDir, 'sdlc-kit-statusline.mjs')));
});

test('--codex, --antigravity, and --local install to expected paths', () => {
  const home = makeTempDir('sdlc-kit-multi-');
  runInstall({ targets: ['codex'], homeDir: home });
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow/SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow/references/architecture-checklist.md')));
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow/references/monolith-and-microservices.md')));
  // Codex lists a skill found in both dirs twice, so shared skills skip ~/.codex/skills.
  assert.equal(fs.existsSync(path.join(home, '.codex/skills/sdlc-workflow')), false);

  const homeAg = makeTempDir('sdlc-kit-ag-');
  runInstall({ targets: ['antigravity'], homeDir: homeAg });
  assert.ok(fs.existsSync(path.join(homeAg, '.agents/skills/sdlc-workflow/SKILL.md')));
  assert.ok(fs.existsSync(path.join(homeAg, '.agents/skills/sdlc-workflow/references/clean-code.md')));
  assert.ok(fs.existsSync(path.join(homeAg, '.agents/skills/sdlc-workflow/references/quality-gates.md')));
  assert.ok(fs.existsSync(path.join(homeAg, '.agents/skills/sdlc-workflow/references/security-checklist.md')));
  assert.ok(fs.existsSync(path.join(homeAg, '.agents/skills/sdlc-workflow/references/ai-security-checklist.md')));
  assert.ok(fs.existsSync(path.join(homeAg, '.agents/skills/sdlc-workflow/references/database-hygiene.md')));
  assert.ok(fs.existsSync(path.join(homeAg, '.agents/skills/sdlc-workflow/references/incident-response.md')));
  assert.ok(fs.existsSync(path.join(homeAg, '.agents/skills/sdlc-workflow/references/developer-habits.md')));
  assert.equal(fs.existsSync(path.join(homeAg, '.codex')), false);

  runInstall({ targets: ['local'], homeDir: home });
  const localPrompt = path.join(home, '.sdlc-kit/LOCAL_PROMPT.md');
  assert.ok(fs.existsSync(localPrompt));
  assert.ok(fs.statSync(localPrompt).size < 2600);
});

test('--project scaffolds missing files, preserves existing AGENTS.md, and updates .gitignore idempotently', () => {
  const cwd = makeTempDir('sdlc-kit-proj-');
  const home = makeTempDir('sdlc-kit-proj-home-');
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), '# Custom Project Agents\n');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'node_modules/\n');

  const res1 = runInstall({ targets: ['project'], cwd, homeDir: home });
  assert.ok(res1.warnings.some((w) => w.includes('AGENTS.md')));
  assert.equal(fs.readFileSync(path.join(cwd, 'AGENTS.md'), 'utf8'), '# Custom Project Agents\n');
  assert.equal(fs.readFileSync(path.join(cwd, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
  assert.ok(fs.existsSync(path.join(cwd, 'docs/INDEX.md')));
  assert.ok(fs.existsSync(path.join(cwd, 'docs/adr/TEMPLATE.md')));
  assert.ok(fs.existsSync(path.join(cwd, '.github/PULL_REQUEST_TEMPLATE.md')));

  const gi = fs.readFileSync(path.join(cwd, '.gitignore'), 'utf8');
  assert.ok(gi.includes('.claude/HANDOFF.md'));
  assert.ok(gi.includes('.claude/tasks/'));
  assert.ok(gi.includes('CLAUDE.local.md'));

  // Second run must be idempotent
  const res2 = runInstall({ targets: ['project'], cwd, homeDir: home });
  assert.equal(res2.actions.length, 0);
});

test('--dry-run writes nothing and --uninstall removes only sdlc-kit files', () => {
  const home = makeTempDir('sdlc-kit-dry-');
  const allTargets = parseArgs(['--all']).targets;
  assert.deepEqual(allTargets, ['claude', 'codex', 'antigravity', 'cursor', 'opencode', 'copilot', 'gemini', 'local']);
  runInstall({ targets: allTargets, dryRun: true, homeDir: home });
  assert.equal(fs.readdirSync(home).length, 0);

  // Install, add custom user files, then uninstall
  runInstall({ targets: ['claude'], homeDir: home });
  const customSkill = path.join(home, '.claude/skills/my-custom/SKILL.md');
  fs.mkdirSync(path.dirname(customSkill), { recursive: true });
  fs.writeFileSync(customSkill, '# keep me\n');

  runInstall({ targets: ['claude'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow')), false);
  assert.equal(fs.existsSync(path.join(home, '.claude/commands/sdlc-start.md')), false);
  assert.ok(fs.existsSync(customSkill));
});

test('public repo leakage check: zero internal/company references in shipped files', () => {
  const forbidden = ['ckt', 'sidekem', 'bukaloker', 'misindo', 'llm-wiki-mcp', 'freeradius', '/Users/'];
  const dirsToScan = ['skills', 'commands', 'agents', 'templates', 'lib', 'bin', 'assets', '.claude-plugin'];
  const rootFiles = [
    'README.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    'package.json',
  ];

  const checkFile = (file: string): void => {
    const content = fs.readFileSync(file, 'utf8');
    for (const word of forbidden) {
      assert.equal(
        content.toLowerCase().includes(word.toLowerCase()),
        false,
        `Forbidden reference "${word}" found in ${file}`,
      );
    }
  };

  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        checkFile(full);
      }
    }
  }

  for (const d of dirsToScan) {
    walk(path.join(DEFAULT_PACKAGE_ROOT, d));
  }
  for (const f of rootFiles) {
    checkFile(path.join(DEFAULT_PACKAGE_ROOT, f));
  }
});

test('CLI subprocess smoke tests (--help, --version, invalid flag)', () => {
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.ok(helpOut.includes('npx sdlc-kit'));
  assert.ok(helpOut.includes('--claude'));
  assert.ok(helpOut.includes('--check-run'));
  assert.ok(helpOut.includes('--detect-clis'));
  assert.ok(helpOut.includes('--setup-team'));

  const verOut = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' }).trim();
  assert.equal(verOut, JSON.parse(fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'package.json'), 'utf8')).version);

  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--nope'], { stdio: 'pipe' }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status !== 0,
  );
});

test('agentskills.io and command frontmatter compliance', () => {
  const skillsDir = path.join(DEFAULT_PACKAGE_ROOT, 'skills');
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(skillsDir, entry.name, 'SKILL.md');
    assert.ok(fs.existsSync(skillPath), `Missing SKILL.md in ${entry.name}`);
    const content = fs.readFileSync(skillPath, 'utf8');
    const lineCount = physicalLines(content);
    assert.ok(lineCount <= 100, `${entry.name}/SKILL.md has ${lineCount} lines (>100)`);

    const match = content.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(match, `Missing YAML frontmatter in ${entry.name}/SKILL.md`);
    const fm: Record<string, string> = {};
    for (const line of (match[1] ?? '').split('\n')) {
      const idx = line.indexOf(':');
      if (idx !== -1) {
        fm[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }

    assert.equal(fm.name, entry.name, `name must match folder ${entry.name}`);
    assert.match(fm.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(fm.name.length <= 64);
    assert.ok(fm.license, `Missing license in ${entry.name}/SKILL.md`);

    const rawDesc = fm.description || '';
    const isQuoted = rawDesc.startsWith('"') && rawDesc.endsWith('"');
    const desc = isQuoted ? rawDesc.slice(1, -1) : rawDesc;
    if (!isQuoted) {
      assert.equal(desc.includes(': '), false, `Unquoted ': ' in ${entry.name} description`);
    }
    assert.ok(desc.length >= 1 && desc.length <= 1024);
    assert.equal(/[<>]/.test(desc), false, `Angle brackets disallowed in ${entry.name} description`);
    assert.ok(desc.includes('Use when'), `Description in ${entry.name} must include 'Use when' trigger`);
  }

  const cmdDir = path.join(DEFAULT_PACKAGE_ROOT, 'commands');
  for (const file of fs.readdirSync(cmdDir)) {
    if (!file.endsWith('.md')) continue;
    const content = fs.readFileSync(path.join(cmdDir, file), 'utf8');
    const match = content.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(match, `Missing YAML frontmatter in commands/${file}`);
    const descLine = (match[1] ?? '').split('\n').find((l) => l.startsWith('description:'));
    assert.ok(descLine, `Missing description in commands/${file}`);
    const rawDesc = descLine.slice('description:'.length).trim();
    assert.ok(
      rawDesc.startsWith('"') && rawDesc.endsWith('"'),
      `Description in commands/${file} must be double-quoted`,
    );
    assert.equal(/[<>]/.test(rawDesc), false, `Angle brackets disallowed in commands/${file} description`);
  }
});

test('repeated --claude --optimize preserves original .bak file', () => {
  const home = makeTempDir('sdlc-kit-bak-');
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const original = '{"theme":"light"}\n';
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), original);

  runInstall({ targets: ['claude'], optimize: true, homeDir: home });
  const bakPath = path.join(claudeDir, 'settings.json.sdlc-kit.bak');
  assert.equal(fs.readFileSync(bakPath, 'utf8'), original);

  // Second run must NOT overwrite original backup
  runInstall({ targets: ['claude'], optimize: true, homeDir: home });
  assert.equal(fs.readFileSync(bakPath, 'utf8'), original);
});

test('--cursor and --opencode install, detect, and uninstall cleanly', () => {
  const home = makeTempDir('sdlc-kit-cur-oc-');
  fs.mkdirSync(path.join(home, '.cursor'));
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  assert.deepEqual(detectTargets(home), ['cursor', 'opencode']);

  runInstall({ targets: ['cursor', 'opencode'], homeDir: home });
  assert.ok(fs.existsSync(path.join(home, '.cursor/skills/sdlc-workflow/SKILL.md')));
  // OpenCode also reads ~/.agents/skills, so shared skills are not copied into its own dir.
  assert.equal(fs.existsSync(path.join(home, '.config/opencode/skills/sdlc-workflow')), false);
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow/SKILL.md')));
  assert.equal(runDoctor({ homeDir: home, cwd: home }).checks.find((c) => c.area === 'opencode-commands')?.level, 'OK');

  runInstall({ targets: ['cursor', 'opencode'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(path.join(home, '.cursor/skills/sdlc-workflow')), false);
  assert.equal(fs.existsSync(path.join(home, '.config/opencode/skills/sdlc-workflow')), false);
});

test('--project preserves pre-existing CLAUDE.md without overwriting', () => {
  const cwd = makeTempDir('sdlc-kit-claudemd-');
  const home = makeTempDir('sdlc-kit-claudemd-home-');
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), '# Existing CLAUDE\n');
  runInstall({ targets: ['project'], cwd, homeDir: home });
  assert.equal(fs.readFileSync(path.join(cwd, 'CLAUDE.md'), 'utf8'), '# Existing CLAUDE\n');
});

test('installed statusline runs with plain node (no bash or jq) and handles bad input', () => {
  const home = makeTempDir('sdlc-kit-statusline-');
  runInstall({ targets: ['claude'], optimize: true, homeDir: home });
  const script = path.join(home, '.claude', 'sdlc-kit-statusline.mjs');
  const run = (input: string): string => execFileSync(process.execPath, [script], { input, encoding: 'utf8' });

  const out = run(
    JSON.stringify({
      context_window: { used_percentage: 74.6 },
      model: { display_name: 'Sonnet' },
      workspace: { current_dir: path.join(os.homedir(), 'demo') },
    }),
  );
  assert.ok(out.includes('ctx 74% (/sdlc-handoff)'));
  assert.ok(out.includes('Sonnet'));
  assert.ok(out.includes('~'));
  assert.equal(out.includes('$'), false);
  assert.doesNotThrow(() => run('null'));
  assert.doesNotThrow(() => run('[1]'));
  assert.ok(run(JSON.stringify({ context_window: { used_percentage: 90 } })).includes('/sdlc-handoff & /clear!'));

  const withMetrics = run(
    JSON.stringify({
      cost: { total_cost_usd: 0.42 },
      context_window: { used_percentage: 75, total_input_tokens: 120000, total_output_tokens: 8000 },
    }),
  );
  assert.ok(withMetrics.includes('$0.42'));
  assert.ok(withMetrics.includes('in 120k'));
  assert.ok(withMetrics.includes('out 8k'));
  assert.ok(withMetrics.includes('/sdlc-handoff'));

  assert.doesNotThrow(() => run('not json'));
  assert.doesNotThrow(() => run(''));

  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf8'));
  assert.equal(settings.statusLine.command, `node "${script}"`);
});

test('commands include size routing, spec approval gate, and stage resume state', () => {
  const readCmd = (name: string): string => fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'commands', name), 'utf8');

  assert.ok(readCmd('sdlc-spec.md').includes('Gate'));
  const start = readCmd('sdlc-start.md');
  assert.ok(start.includes('Size'));
  assert.ok(start.includes('**S**') && start.includes('**M**') && start.includes('**L**'));
  assert.ok(readCmd('sdlc-handoff.md').includes('Stage:'));
});

test('CLI subprocess --doctor smoke test', () => {
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const home = makeTempDir('sdlc-kit-doctor-smoke-');
  const out = execFileSync(process.execPath, [cliPath, '--doctor'], {
    encoding: 'utf8',
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.ok(out.includes('sdlc-kit --doctor'));
  assert.ok(out.includes('Summary:'));
});

test('CLI subprocess baseline --json reports up-front vs full tokens', () => {
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const out = JSON.parse(execFileSync(process.execPath, [cliPath, 'baseline', '--json'], { encoding: 'utf8' }));
  assert.deepEqual(Object.keys(out).sort(), ['alwaysTokens', 'files', 'fullTokens', 'ratio']);
  assert.ok(out.alwaysTokens > 0 && out.alwaysTokens < out.fullTokens);
});

test('install never clobbers a user-owned command; --force overrides', () => {
  const home = makeTempDir('sdlc-kit-noclobber-');
  const review = path.join(home, '.claude/commands/sdlc-review.md');
  fs.mkdirSync(path.dirname(review), { recursive: true });
  fs.writeFileSync(review, 'my own review command\n');

  const res = runInstall({ targets: ['claude'], homeDir: home });
  assert.equal(fs.readFileSync(review, 'utf8'), 'my own review command\n');
  assert.ok(res.warnings.some((w) => w.includes('sdlc-review.md') && w.includes('--force')));

  runInstall({ targets: ['claude'], homeDir: home, force: true });
  assert.notEqual(fs.readFileSync(review, 'utf8'), 'my own review command\n');
});

test('command names are sdlc- prefixed and never equal a reserved built-in', () => {
  for (const file of COMMAND_FILES) {
    assert.ok(file.startsWith('sdlc-'), `${file} must start with sdlc-`);
    const name = file.replace(/\.md$/, '');
    assert.equal(RESERVED_COMMAND_NAMES.includes(name), false, `${name} clashes with a built-in`);
  }
});

test('upgrade removes unmodified pre-0.2.0 command names but keeps edited or user-owned ones', () => {
  const home = makeTempDir('sdlc-kit-migrate-');
  const cmdDir = path.join(home, '.claude/commands');
  runInstall({ targets: ['claude'], homeDir: home });

  // Simulate a 0.1.x install: old names registered in the manifest.
  const manifestPath = path.join(home, '.sdlc-kit/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const oldFiles: Array<[string, string]> = [
    ['ship.md', 'old ship\n'],
    ['qa.md', 'old qa\n'],
  ];
  for (const [oldName, content] of oldFiles) {
    const dst = path.join(cmdDir, oldName);
    fs.writeFileSync(dst, content);
    manifest.files[dst] = crypto.createHash('sha256').update(content).digest('hex');
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  fs.appendFileSync(path.join(cmdDir, 'qa.md'), 'my edit\n');
  fs.writeFileSync(path.join(cmdDir, 'review.md'), 'user-owned review\n'); // not in manifest

  const res = runInstall({ targets: ['claude'], homeDir: home, force: true });

  assert.equal(fs.existsSync(path.join(cmdDir, 'ship.md')), false);
  assert.ok(fs.existsSync(path.join(cmdDir, 'sdlc-ship.md')));
  assert.ok(fs.existsSync(path.join(cmdDir, 'qa.md')), 'edited old file is kept');
  assert.ok(res.warnings.some((w) => w.includes('qa.md') && w.includes('modified')));
  assert.equal(fs.readFileSync(path.join(cmdDir, 'review.md'), 'utf8'), 'user-owned review\n');
});

test('uninstall keeps files modified after install and removes the manifest when done', () => {
  const home = makeTempDir('sdlc-kit-uninst-');
  runInstall({ targets: ['claude', 'local'], homeDir: home });
  assert.ok(fs.existsSync(path.join(home, '.sdlc-kit/manifest.json')));

  const edited = path.join(home, '.claude/commands/sdlc-ship.md');
  fs.appendFileSync(edited, '\n# my tweak\n');
  const res = runInstall({ targets: ['claude', 'local'], uninstall: true, homeDir: home });

  assert.ok(fs.existsSync(edited));
  assert.ok(res.warnings.some((w) => w.includes('sdlc-ship.md') && w.includes('modified')));
  assert.equal(fs.existsSync(path.join(home, '.claude/commands/sdlc-start.md')), false);
  assert.equal(fs.existsSync(path.join(home, '.claude/skills/sdlc-workflow')), false);
  assert.equal(fs.existsSync(path.join(home, '.sdlc-kit/LOCAL_PROMPT.md')), false);
});

test('uninstall removes legacy (pre-manifest) installs only when content matches the package', () => {
  const home = makeTempDir('sdlc-kit-legacy-');
  runInstall({ targets: ['claude'], homeDir: home });
  fs.rmSync(path.join(home, '.sdlc-kit'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/commands/sdlc-qa.md'), 'user rewrote this\n');

  runInstall({ targets: ['claude'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(path.join(home, '.claude/commands/sdlc-adr.md')), false);
  assert.ok(fs.existsSync(path.join(home, '.claude/commands/sdlc-qa.md')));
});

test('--optimize keeps user model/env and --uninstall reverts only what it added', () => {
  const home = makeTempDir('sdlc-kit-revert-');
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsPath = path.join(claudeDir, 'settings.json');
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({ model: 'opus', env: { BASH_MAX_OUTPUT_LENGTH: '99999', KEEP: '1' }, theme: 'dark' }),
  );

  const res = runInstall({ targets: ['claude'], optimize: true, homeDir: home });
  const optimized = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(optimized.model, 'opus');
  assert.equal(optimized.env.BASH_MAX_OUTPUT_LENGTH, '99999');
  assert.equal(optimized.env.ENABLE_TOOL_SEARCH, 'auto:5');
  assert.ok(res.warnings.some((w) => w.includes('Kept existing model')));

  runInstall({ targets: ['claude'], uninstall: true, homeDir: home });
  const reverted = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(reverted, { model: 'opus', env: { BASH_MAX_OUTPUT_LENGTH: '99999', KEEP: '1' }, theme: 'dark' });
  assert.equal(fs.existsSync(path.join(claudeDir, 'statusline-command.sh')), false);
});

test('upgrade prunes stale unmodified files and doctor flags an outdated install', () => {
  const home = makeTempDir('sdlc-kit-upgrade-');
  runInstall({ targets: ['claude'], homeDir: home });
  const stale = path.join(home, '.claude/skills/sdlc-workflow/references/old-removed.md');
  fs.writeFileSync(stale, 'from an older version\n');
  const manifestPath = path.join(home, '.sdlc-kit/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  manifest.files[stale] = crypto.createHash('sha256').update('from an older version\n').digest('hex');
  manifest.version = '0.0.1';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));

  const cwd = makeTempDir('sdlc-kit-upgrade-cwd-');
  const before = runDoctor({ homeDir: home, cwd });
  assert.ok(before.checks.some((c) => c.area === 'version' && c.level === 'WARN'));

  runInstall({ targets: ['claude'], homeDir: home });
  assert.equal(fs.existsSync(stale), false);
  const after = runDoctor({ homeDir: home, cwd });
  assert.ok(after.checks.some((c) => c.area === 'version' && c.level === 'OK'));
});

test('--dry-run with existing manifest does not modify it', () => {
  const home = makeTempDir('sdlc-kit-dry-manifest-');
  runInstall({ targets: ['claude'], homeDir: home });
  const manifestPath = path.join(home, '.sdlc-kit/manifest.json');
  const before = fs.readFileSync(manifestPath, 'utf8');
  runInstall({ targets: ['claude'], uninstall: true, dryRun: true, homeDir: home });
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), before);
  assert.ok(fs.existsSync(path.join(home, '.claude/commands/sdlc-start.md')));
});

test('--cursor and --opencode also install and uninstall the 13 slash commands', () => {
  const home = makeTempDir('sdlc-kit-cmds-');
  runInstall({ targets: ['cursor', 'opencode'], homeDir: home });
  for (const cmd of COMMAND_FILES) {
    assert.ok(fs.existsSync(path.join(home, '.cursor/commands', cmd)));
    assert.ok(fs.existsSync(path.join(home, '.config/opencode/commands', cmd)));
  }
  runInstall({ targets: ['cursor', 'opencode'], uninstall: true, homeDir: home });
  for (const cmd of COMMAND_FILES) {
    assert.equal(fs.existsSync(path.join(home, '.cursor/commands', cmd)), false);
    assert.equal(fs.existsSync(path.join(home, '.config/opencode/commands', cmd)), false);
  }
});

test('--opencode upgrade moves 0.4.0 commands and skill copies, keeps edited files', () => {
  const home = makeTempDir('sdlc-kit-oc-up-');
  const oldCmdDir = path.join(home, '.config/opencode/command');
  const dupSkill = path.join(home, '.config/opencode/skills/sdlc-workflow/SKILL.md');
  fs.mkdirSync(oldCmdDir, { recursive: true });
  fs.mkdirSync(path.dirname(dupSkill), { recursive: true });
  const files: Record<string, string> = {};
  const hash = (p: string): string => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  for (const cmd of COMMAND_FILES) {
    fs.copyFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'commands', cmd), path.join(oldCmdDir, cmd));
    files[path.join(oldCmdDir, cmd)] = hash(path.join(oldCmdDir, cmd));
  }
  fs.copyFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'skills/sdlc-workflow/SKILL.md'), dupSkill);
  files[dupSkill] = hash(dupSkill);
  fs.appendFileSync(path.join(oldCmdDir, 'sdlc-qa.md'), '\nmy edit\n');
  fs.mkdirSync(path.join(home, '.sdlc-kit'));
  fs.writeFileSync(
    path.join(home, '.sdlc-kit/manifest.json'),
    JSON.stringify({ version: '0.4.0', files, settings: {} }),
  );

  const result = runInstall({ targets: ['opencode'], homeDir: home });
  assert.equal(fs.existsSync(path.join(oldCmdDir, 'sdlc-start.md')), false);
  assert.ok(fs.existsSync(path.join(oldCmdDir, 'sdlc-qa.md')), 'edited command must be kept');
  assert.ok(result.warnings.some((w) => w.includes('sdlc-qa.md')));
  assert.equal(fs.existsSync(dupSkill), false);
  assert.ok(fs.existsSync(path.join(home, '.config/opencode/commands/sdlc-start.md')));
});

test('--antigravity installs the 13 commands as explicit-only global skills', () => {
  const home = makeTempDir('sdlc-kit-ag-cmd-');
  runInstall({ targets: ['antigravity'], homeDir: home });
  for (const cmd of COMMAND_FILES) {
    const name = cmd.replace(/\.md$/, '');
    const skill = fs.readFileSync(path.join(home, '.gemini/config/skills', name, 'SKILL.md'), 'utf8');
    const fm = skill.split('---')[1] ?? '';
    assert.match(fm, new RegExp(`^name: ${name}$`, 'm'));
    assert.match(fm, /^description: ".+"$/m);
    assert.match(fm, /^disable-model-invocation: true$/m);
    assert.ok(!skill.includes('$ARGUMENTS'), `${name} still references $ARGUMENTS`);
  }
  assert.equal(fs.existsSync(path.join(home, '.gemini/config/skills/sdlc-workflow')), false);
  assert.equal(
    runDoctor({ homeDir: home, cwd: home }).checks.find((c) => c.area === 'antigravity-commands')?.level,
    'OK',
  );

  runInstall({ targets: ['antigravity'], uninstall: true, homeDir: home });
  assert.deepEqual(fs.readdirSync(path.join(home, '.gemini/config/skills')), []);
});

test('versions stay in sync across package.json, plugin.json, and CHANGELOG', () => {
  const read = (rel: string): string => fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, rel), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  const plugin = JSON.parse(read('.claude-plugin/plugin.json'));
  assert.equal(plugin.version, pkg.version);
  assert.match(read('CHANGELOG.md'), new RegExp(`^## \\[${pkg.version.replaceAll('.', '\\.')}\\]`, 'm'));
  assert.equal(pkg.engines.node, '>=20.0.0');
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
});

test('every test file is listed in the npm test script and AGENTS.md', () => {
  const read = (rel: string): string => fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, rel), 'utf8');
  const script: string = JSON.parse(read('package.json')).scripts.test;
  const agents = read('AGENTS.md');
  const names = fs
    .readdirSync(path.join(DEFAULT_PACKAGE_ROOT, 'test'))
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => f.slice(0, -'.test.ts'.length));
  for (const name of names) {
    assert.ok(script.includes(`dist/test/${name}.test.js`), `${name} is missing from scripts.test`);
    assert.ok(agents.includes(`\`${name}\``), `${name} is missing from AGENTS.md`);
  }
});

test('token budget: slim frontmatter descriptions and short commands', () => {
  const root = DEFAULT_PACKAGE_ROOT;
  for (const skill of ['sdlc-workflow', 'sdlc-orchestrator']) {
    const body = fs.readFileSync(path.join(root, 'skills', skill, 'SKILL.md'), 'utf8');
    const desc = body.match(/^description:\s*"(.*)"\s*$/m)?.[1] ?? '';
    assert.ok(desc.length <= 400, `${skill} description is ${desc.length} chars`);
  }
  for (const cmd of COMMAND_FILES) {
    const lines = physicalLines(fs.readFileSync(path.join(root, 'commands', cmd), 'utf8'));
    assert.ok(lines <= 30, `${cmd} has ${lines} lines`);
  }
});

test('uninstall cleans up a legacy bash statusline from an older install', () => {
  const home = makeTempDir('sdlc-kit-legacy-sl-');
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const legacy = path.join(claudeDir, 'statusline-command.sh');
  fs.writeFileSync(legacy, '#!/usr/bin/env bash\necho old\n');
  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({ statusLine: { type: 'command', command: 'bash ~/.claude/statusline-command.sh' } }),
  );
  const manifestPath = path.join(home, '.sdlc-kit', 'manifest.json');
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      version: '0.1.0',
      files: { [legacy]: crypto.createHash('sha256').update(fs.readFileSync(legacy)).digest('hex') },
      settings: { model: false, env: [], statusLine: true },
    }),
  );

  runInstall({ targets: ['claude'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(legacy), false);
  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(settings.statusLine, undefined);
});

test('a 0.1.0 install under the agent-sdlc names is migrated, then uninstalls cleanly', () => {
  const home = makeTempDir('sdlc-kit-migrate-');
  const claudeDir = path.join(home, '.claude');
  const oldDir = path.join(home, '.agent-sdlc');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(oldDir, { recursive: true });
  const sha = (f: string): string => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

  const oldStatusline = path.join(claudeDir, 'agent-sdlc-statusline.mjs');
  const oldPrompt = path.join(oldDir, 'LOCAL_PROMPT.md');
  const oldBackup = path.join(claudeDir, 'settings.json.agent-sdlc.bak');
  fs.writeFileSync(oldStatusline, '// old statusline\n');
  fs.writeFileSync(oldPrompt, 'old prompt\n');
  fs.writeFileSync(oldBackup, '{}\n');
  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({ statusLine: { type: 'command', command: `node "${oldStatusline}"` } }),
  );
  fs.writeFileSync(
    path.join(oldDir, 'manifest.json'),
    JSON.stringify({
      version: '0.1.0',
      files: { [oldStatusline]: sha(oldStatusline), [oldPrompt]: sha(oldPrompt) },
      settings: { model: false, env: [], statusLine: true },
    }),
  );

  runInstall({ targets: ['claude', 'local'], optimize: true, homeDir: home });

  assert.ok(fs.existsSync(path.join(home, '.sdlc-kit', 'manifest.json')));
  assert.equal(fs.existsSync(oldDir), false);
  assert.ok(fs.existsSync(path.join(home, '.sdlc-kit', 'LOCAL_PROMPT.md')));
  const newStatusline = path.join(claudeDir, 'sdlc-kit-statusline.mjs');
  assert.ok(fs.existsSync(newStatusline));
  assert.equal(fs.existsSync(oldStatusline), false);
  assert.ok(fs.existsSync(oldBackup));
  assert.equal(fs.existsSync(path.join(claudeDir, 'settings.json.sdlc-kit.bak')), false);
  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(settings.statusLine.command, `node "${newStatusline}"`);

  runInstall({ targets: ['claude', 'local'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(newStatusline), false);
  assert.equal(fs.existsSync(path.join(home, '.sdlc-kit')), false);
  const after = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(after.statusLine, undefined);
});

test('--claude installs the reviewer/tester subagents, keeps edited ones on uninstall', () => {
  const home = makeTempDir('sdlc-kit-agents-');
  runInstall({ targets: ['claude'], homeDir: home });
  for (const f of AGENT_FILES) {
    assert.ok(fs.existsSync(path.join(home, '.claude/agents', f)));
  }
  fs.writeFileSync(path.join(home, '.claude/agents/sdlc-tester.md'), 'user rewrote this\n');
  runInstall({ targets: ['claude'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(path.join(home, '.claude/agents/sdlc-reviewer.md')), false);
  assert.ok(fs.existsSync(path.join(home, '.claude/agents/sdlc-tester.md')));
});

test('subagents have quoted frontmatter and stay under 30 lines', () => {
  for (const f of AGENT_FILES) {
    const content = fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'agents', f), 'utf8');
    const match = content.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(match, `Missing frontmatter in agents/${f}`);
    const fm = match[1] ?? '';
    assert.ok(fm.includes(`name: ${f.replace(/\.md$/, '')}`), `name mismatch in agents/${f}`);
    assert.match(fm, /^description: ".*"$/m);
    assert.match(fm, /^tools: /m);
    assert.ok(physicalLines(content) <= 30, `agents/${f} exceeds 30 lines`);
  }
});

test('--codex installs the 13 commands as explicit-only Codex skills', () => {
  const home = makeTempDir('sdlc-kit-codex-');
  runInstall({ targets: ['codex'], homeDir: home });
  for (const cmd of COMMAND_FILES) {
    const name = cmd.replace(/\.md$/, '');
    const skill = fs.readFileSync(path.join(home, '.codex/skills', name, 'SKILL.md'), 'utf8');
    const fm = skill.split('---')[1] ?? '';
    assert.match(fm, new RegExp(`^name: ${name}$`, 'm'));
    assert.match(fm, /^description: ".+"$/m);
    assert.ok(!skill.includes('$ARGUMENTS'), `${name} still references $ARGUMENTS`);
    assert.ok(!/(^|[\s`(])\/sdlc-/.test(skill), `${name} still references /sdlc- slash commands`);
    const policy = fs.readFileSync(path.join(home, '.codex/skills', name, 'agents/openai.yaml'), 'utf8');
    assert.match(policy, /allow_implicit_invocation: false/);
  }
  assert.equal(fs.existsSync(path.join(home, '.codex/prompts')), false);
  assert.equal(runDoctor({ homeDir: home, cwd: home }).checks.find((c) => c.area === 'codex-commands')?.level, 'OK');

  runInstall({ targets: ['codex'], uninstall: true, homeDir: home });
  assert.deepEqual(fs.readdirSync(path.join(home, '.codex/skills')), []);
});

test('--codex upgrade removes 0.3.0 prompts and duplicate skills, keeps edited files', () => {
  const home = makeTempDir('sdlc-kit-codex-up-');
  const promptDir = path.join(home, '.codex/prompts');
  const dupSkill = path.join(home, '.codex/skills/sdlc-workflow/SKILL.md');
  fs.mkdirSync(promptDir, { recursive: true });
  fs.mkdirSync(path.dirname(dupSkill), { recursive: true });
  const files: Record<string, string> = {};
  for (const cmd of COMMAND_FILES) {
    const src = path.join(DEFAULT_PACKAGE_ROOT, 'commands', cmd);
    fs.copyFileSync(src, path.join(promptDir, cmd));
    files[path.join(promptDir, cmd)] = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
  }
  fs.copyFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'skills/sdlc-workflow/SKILL.md'), dupSkill);
  fs.appendFileSync(path.join(promptDir, 'sdlc-qa.md'), '\nmy edit\n');
  fs.mkdirSync(path.join(home, '.sdlc-kit'));
  fs.writeFileSync(
    path.join(home, '.sdlc-kit/manifest.json'),
    JSON.stringify({ version: '0.3.0', files, settings: {} }),
  );

  const result = runInstall({ targets: ['codex'], homeDir: home });
  assert.equal(fs.existsSync(path.join(promptDir, 'sdlc-start.md')), false);
  assert.ok(fs.existsSync(path.join(promptDir, 'sdlc-qa.md')), 'edited prompt must be kept');
  assert.ok(result.warnings.some((w) => w.includes('sdlc-qa.md')));
  assert.equal(fs.existsSync(dupSkill), false);
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow/SKILL.md')));
});

test('review and qa commands loop back to Stage: IMPLEMENT on failure', () => {
  for (const f of ['sdlc-review.md', 'sdlc-qa.md']) {
    const c = fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'commands', f), 'utf8');
    assert.ok(c.includes('Stage: IMPLEMENT'), `${f} must set Stage: IMPLEMENT on failure`);
  }
});

test('commands taking arguments ask instead of guessing when input is missing', () => {
  const read = (f: string) => fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'commands', f), 'utf8');
  for (const f of ['sdlc-start.md', 'sdlc-spec.md', 'sdlc-adr.md']) {
    assert.match(read(f), /If no (task|feature|decision) was given, ask .* and stop\./, `${f} must guard empty input`);
  }
  const start = read('sdlc-start.md');
  assert.ok(start.includes('not a git repository, stop'), 'sdlc-start must stop outside a git repo');
  assert.ok(start.includes('`sdlc-workflow` skill'), 'sdlc-start must point to the sdlc-workflow skill');
});

test('sdlc-start-orchestration command and team-dispatch reference are complete and safe', () => {
  const cmd = fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'commands', 'sdlc-start-orchestration.md'), 'utf8');
  assert.ok(physicalLines(cmd) <= 30, 'sdlc-start-orchestration.md must be <= 30 lines');
  assert.ok(cmd.includes('~/.sdlc-kit/team.json'));
  assert.ok(cmd.includes('.sdlc/team.json'));
  assert.ok(cmd.includes('resume'));
  assert.ok(cmd.includes('team-protocol.md'));
  assert.ok(cmd.includes('probe'), 'sdlc-start-orchestration.md must probe chosen models');
  const rosterLine = cmd.split('\n').find((line) => line.includes('active roster table')) ?? '';
  assert.ok(
    rosterLine.includes('shares'),
    'sdlc-start-orchestration.md roster step must warn when roles share a CLI+model',
  );

  const refsDir = path.join(DEFAULT_PACKAGE_ROOT, 'skills', 'sdlc-orchestrator', 'references');
  const ref = fs.readFileSync(path.join(refsDir, 'team-dispatch.md'), 'utf8');
  assert.ok(physicalLines(ref) <= 90, 'team-dispatch.md must be <= 90 lines');
  for (const snippet of [
    'claude -p',
    'codex exec',
    'agy --model',
    'copilot --model',
    'opencode run',
    '--permission-mode plan',
    '-s read-only',
    '--mode plan',
    '--agent plan',
    'Worker Sandbox Rules',
    'Inline context',
    'Edit-only',
    'read-only inspection',
    'no shell',
    'do not call any tool',
    'Empty means FAIL',
    'Model probe',
    'usage-limit',
    'mobile',
    '--resume',
    'session_id',
    '"devops"',
    'never pipe raw JSON',
    'git diff --name-only',
    '--conversation',
    'exec resume',
    'sandbox_mode',
    '--session',
    'sessionID',
    'resume flag',
    'resume: false',
    '--effort',
    '`Status:` to open the final report block',
  ]) {
    assert.ok(ref.includes(snippet), `team-dispatch.md missing "${snippet}"`);
  }
  assert.equal(ref.includes('gpt-astra'), false, 'team-dispatch.md must not include gpt-astra');
  assert.ok(
    /agy --model M --mode accept-edits --dangerously-skip-permissions -p "/.test(ref),
    'team-dispatch.md must pass -p last with prompt for agy',
  );

  const protocol = fs.readFileSync(path.join(refsDir, 'team-protocol.md'), 'utf8');
  assert.ok(physicalLines(protocol) <= 120, 'team-protocol.md must be <= 120 lines');
  for (const snippet of [
    'board.md',
    'contracts/',
    'run.json',
    'QUESTION',
    'send back',
    'owner',
    'Separation of duties',
    'untrusted',
    'contracts/api.md',
    'Normalize messages',
    'longest matching prefix',
    '.log',
    'flaky',
    'skipped',
    'Multi-owner',
    'Downstream owner',
    'Disputed finding',
    'Contract drift',
    'OBJECTION',
    'DISSENT',
    'team-debate.md',
    'only the user approves',
    '"sessions"',
    'reuses the role sessions',
  ]) {
    assert.ok(protocol.includes(snippet), `team-protocol.md missing "${snippet}"`);
  }

  const debatePath = path.join(refsDir, 'team-debate.md');
  assert.ok(fs.existsSync(debatePath), 'team-debate.md must exist');
  const debate = fs.readFileSync(debatePath, 'utf8');
  assert.ok(physicalLines(debate) <= 60, 'team-debate.md must be <= 60 lines');
  for (const snippet of [
    'Design Review',
    'panel',
    'Max 2 rounds',
    'DISSENT',
    'strike',
    'Allowed TYPE: QUESTION | ANSWER | HANDOFF | CONTRACT | BLOCKED | DECISION | OBJECTION | DISSENT',
    'backward compatibility',
    'Peer Messages',
    'verbatim',
    'Lead Limits',
    'never approves a gate',
    'may not skip',
    'Status: <VALUE>',
    'Live Threads',
    'answer only',
  ]) {
    assert.ok(debate.includes(snippet), `team-debate.md missing "${snippet}"`);
  }
  assert.equal(debate.includes('BLOCKER |'), false, 'team-debate.md must not include BLOCKER |');
  assert.equal(debate.includes('<slug>-<role>'), false, 'team-debate.md must not include <slug>-<role>');

  interface WorkflowStep {
    id: string;
    type: string;
    role?: string;
    panel?: string[];
    needs?: string[];
    on_fail?: string;
  }
  interface WorkflowDef {
    name: string;
    steps: WorkflowStep[];
  }
  const allowedTypes = new Set(['agent', 'script', 'gate']);
  const workflowTexts: Array<[string, string]> = [];
  const workflows = new Map<string, WorkflowDef>();
  for (const wfFile of ['feature.json', 'bugfix.json', 'hotfix.json']) {
    const raw = fs.readFileSync(path.join(refsDir, 'workflows', wfFile), 'utf8');
    workflowTexts.push([wfFile, raw]);
    const wf = JSON.parse(raw) as WorkflowDef;
    workflows.set(wfFile, wf);
    const byId = new Map(wf.steps.map((s) => [s.id, s]));
    assert.ok(
      wf.steps.some((s) => s.type === 'gate'),
      `${wfFile} must include at least one gate step`,
    );
    for (const step of wf.steps) {
      assert.ok(allowedTypes.has(step.type), `${wfFile} step "${step.id}" has invalid type "${step.type}"`);
      if (step.type === 'agent') {
        assert.ok(
          typeof step.role === 'string' && step.role.length > 0,
          `${wfFile} agent step "${step.id}" must have a non-empty role`,
        );
      }
      for (const dep of step.needs ?? []) {
        assert.ok(byId.has(dep), `${wfFile} step "${step.id}" references unknown needs "${dep}"`);
      }
      if (step.on_fail !== undefined) {
        assert.ok(
          step.on_fail === 'owner' || byId.has(step.on_fail),
          `${wfFile} step "${step.id}" references unknown on_fail "${step.on_fail}"`,
        );
      }
    }
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visit = (id: string): void => {
      assert.equal(visiting.has(id), false, `${wfFile} has a cycle involving "${id}"`);
      if (visited.has(id)) return;
      visiting.add(id);
      for (const dep of byId.get(id)?.needs ?? []) {
        visit(dep);
      }
      visiting.delete(id);
      visited.add(id);
    };
    for (const step of wf.steps) {
      visit(step.id);
    }
  }

  const feature = workflows.get('feature.json');
  assert.ok(feature);
  const featureById = new Map(feature.steps.map((s) => [s.id, s]));
  for (const requiredId of ['integrate', 'checks', 'release-plan']) {
    assert.ok(featureById.has(requiredId), `feature.json missing step "${requiredId}"`);
  }
  assert.ok(featureById.get('review')?.needs?.includes('checks'), 'feature.json review must depend on checks');
  assert.ok(featureById.get('security')?.needs?.includes('checks'), 'feature.json security must depend on checks');
  assert.ok(featureById.get('qa')?.needs?.includes('review'), 'feature.json qa must depend on review');
  assert.ok(featureById.get('qa')?.needs?.includes('security'), 'feature.json qa must depend on security');
  assert.ok(
    feature.steps.some((s) => s.role === 'devops'),
    'feature.json must include a devops step',
  );
  assert.equal(featureById.get('mobile')?.role, 'mobile', 'feature.json must have step mobile with role mobile');
  for (const dep of ['backend', 'frontend', 'mobile']) {
    assert.ok(featureById.get('integrate')?.needs?.includes(dep), `feature.json integrate must depend on ${dep}`);
  }
  const designReview = featureById.get('design-review');
  assert.ok(designReview, 'feature.json must have step design-review');
  assert.equal(designReview.role, 'panel', 'feature.json design-review must have role "panel"');
  for (const member of ['backend', 'frontend', 'mobile', 'qa']) {
    assert.ok(designReview.panel?.includes(member), `feature.json design-review panel must include ${member}`);
  }
  assert.deepEqual(designReview.needs, ['design'], 'feature.json design-review needs must be ["design"]');
  assert.ok(
    featureById.get('gate-design')?.needs?.includes('design-review'),
    'feature.json gate-design must depend on design-review',
  );
  const bugfix = workflows.get('bugfix.json');
  assert.ok(bugfix);
  const bugfixById = new Map(bugfix.steps.map((s) => [s.id, s]));
  assert.equal(bugfixById.get('fix')?.role, 'owner', 'bugfix.json fix step must have role "owner"');

  const forbiddenFlags = /dangerously|--yolo|bypassPermissions/;
  assert.equal(forbiddenFlags.test(cmd), false, 'sdlc-start-orchestration.md must not include permission-bypass flags');
  assert.equal(
    forbiddenFlags.test(ref.replaceAll('--dangerously-skip-permissions', '')),
    false,
    'team-dispatch.md must not include permission-bypass flags',
  );
  assert.equal(forbiddenFlags.test(protocol), false, 'team-protocol.md must not include permission-bypass flags');
  for (const [wfFile, raw] of workflowTexts) {
    assert.equal(forbiddenFlags.test(raw), false, `${wfFile} must not include permission-bypass flags`);
  }
});

test('checkRun validates run.json, gates, needs, and board lines', () => {
  const proj = makeTempDir('sdlc-kit-check-run-');
  fs.mkdirSync(path.join(proj, '.sdlc'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.sdlc', 'team.json'), JSON.stringify({ roles: { 'tech-lead': {}, backend: {} } }));
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(path.join(taskDir, 'contracts'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# plan\n');
  fs.writeFileSync(path.join(taskDir, 'contracts', 'api.md'), '# api\n');
  fs.writeFileSync(path.join(taskDir, 'design-review.md'), '# review\n');

  const writeRun = (data: Record<string, unknown>): void => {
    fs.writeFileSync(path.join(taskDir, 'run.json'), JSON.stringify(data, null, 2));
  };
  const writeBoard = (text: string): void => {
    fs.writeFileSync(path.join(taskDir, 'board.md'), text);
  };

  const validRun = (): Record<string, unknown> => ({
    slug: 't',
    workflow: 'feature',
    sessions: { 'tech-lead': { cli: 'claude', id: 'sess-1' } },
    steps: {
      clarify: { status: 'done', attempts: 1 },
      design: { status: 'done', attempts: 1 },
      'design-review': { status: 'done', attempts: 1 },
      'gate-design': { status: 'done', attempts: 1, approvedBy: 'user' },
    },
    sendbacks: [{ from: 'design-review', to: 'tech-lead', reason: 'clarify schema' }],
  });

  writeRun(validRun());
  writeBoard(
    '# Task board\n\n[design] tech-lead → all: CONTRACT v1\n[live-thread] backend → tech-lead: ANSWER #1 ok\n',
  );
  const ok = checkRun(taskDir, { homeDir: proj });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.strikes, []);

  // gate-design done without approvedBy
  const noApprove = validRun();
  (noApprove.steps as Record<string, Record<string, unknown>>)['gate-design'] = { status: 'done', attempts: 1 };
  writeRun(noApprove);
  const gateRes = checkRun(taskDir, { homeDir: proj });
  assert.ok(gateRes.errors.some((e) => e.includes('approvedBy')));

  // step done whose need is pending
  const unmetNeed = validRun();
  (unmetNeed.steps as Record<string, Record<string, unknown>>)['design-review'] = { status: 'pending', attempts: 0 };
  writeRun(unmetNeed);
  assert.ok(checkRun(taskDir, { homeDir: proj }).errors.length > 0);

  // unknown step id in run.json
  const unknownStep = validRun();
  (unknownStep.steps as Record<string, Record<string, unknown>>)['bogus-step'] = { status: 'pending', attempts: 0 };
  writeRun(unknownStep);
  assert.ok(checkRun(taskDir, { homeDir: proj }).errors.length > 0);

  // board line with TYPE BLOCKER -> error; same line with (strike: <reason>) -> strike, no error
  writeRun(validRun());
  writeBoard('[design] tech-lead → all: BLOCKER missing spec\n');
  const blockerRes = checkRun(taskDir, { homeDir: proj });
  assert.equal(blockerRes.errors.length, 1);
  assert.equal(blockerRes.strikes.length, 0);

  writeBoard('[design] tech-lead → all: BLOCKER missing spec (strike: unknown TYPE)\n');
  const strikeRes = checkRun(taskDir, { homeDir: proj });
  assert.equal(strikeRes.errors.length, 0);
  assert.equal(strikeRes.strikes.length, 1);

  // valid normalized line marked with strike -> 0 errors and 1 strike
  writeBoard('[design-review] backend → tech-lead: QUESTION #5 regression tests (strike: recipient normalized)\n');
  const normalizedStrikeRes = checkRun(taskDir, { homeDir: proj });
  assert.equal(normalizedStrikeRes.errors.length, 0);
  assert.equal(normalizedStrikeRes.strikes.length, 1);

  // valid line containing plain words "1 strike" (no marker) -> 0 errors, 0 strikes
  writeBoard('[gate-design] tech-lead → user: DECISION approved with 1 strike (#mobile-5)\n');
  const plainStrikeRes = checkRun(taskDir, { homeDir: proj });
  assert.equal(plainStrikeRes.errors.length, 0);
  assert.equal(plainStrikeRes.strikes.length, 0);

  // unknown recipient qa -> error
  writeBoard('[design] tech-lead → qa: HANDOFF ready\n');
  const qaRes = checkRun(taskDir, { homeDir: proj });
  assert.equal(qaRes.errors.length, 1);
  assert.ok(qaRes.errors.some((e) => e.includes('qa')));
});

test('CLI --check-run exits 0 on a valid run and 1 on errors; parseArgs requires a dir', () => {
  assert.throws(() => parseArgs(['--check-run']), /--check-run requires a task directory/);
  assert.throws(() => parseArgs(['--check-run', '--doctor']), /--check-run requires a task directory/);
  assert.equal(parseArgs(['--check-run', 'some/dir']).checkRun, 'some/dir');

  const proj = makeTempDir('sdlc-kit-cli-check-');
  const taskDir = path.join(proj, '.claude', 'tasks', 't');
  fs.mkdirSync(path.join(taskDir, 'contracts'), { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# plan\n');
  fs.writeFileSync(path.join(taskDir, 'contracts', 'api.md'), '# api\n');
  fs.writeFileSync(path.join(taskDir, 'design-review.md'), '# review\n');
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      steps: {
        clarify: { status: 'done', attempts: 1 },
        design: { status: 'done', attempts: 1 },
        'design-review': { status: 'done', attempts: 1 },
        'gate-design': { status: 'done', attempts: 1, approvedBy: 'user' },
      },
    }),
  );

  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const env = { ...process.env, HOME: proj, USERPROFILE: proj };
  const out = execFileSync(process.execPath, [cliPath, '--check-run', taskDir], { encoding: 'utf8', env });
  assert.ok(out.includes('sdlc-kit --check-run'));
  assert.ok(out.includes('Summary: 0 error(s), 0 strike(s), 0 dissent(s)'));

  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({
      workflow: 'feature',
      steps: {
        clarify: { status: 'done', attempts: 1 },
        design: { status: 'done', attempts: 1 },
        'design-review': { status: 'done', attempts: 1 },
        'gate-design': { status: 'done', attempts: 1 },
      },
    }),
  );
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, '--check-run', taskDir], { stdio: 'pipe', env }),
    (err: NodeJS.ErrnoException & { status?: number }) => err.status === 1,
  );
});

test('shared ~/.agents/skills/ is kept while another target still uses it', () => {
  const home = makeTempDir('sdlc-kit-shared-');
  runInstall({ targets: ['codex', 'opencode'], homeDir: home });
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow/SKILL.md')));

  const res1 = runInstall({ targets: ['opencode'], uninstall: true, homeDir: home });
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow/SKILL.md')));
  assert.ok(res1.warnings.some((w) => w.includes('still used by codex')));

  runInstall({ targets: ['codex'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow')), false);
});

test('--optimize without --claude warns and detectTargets discovers ~/.gemini', () => {
  const home = makeTempDir('sdlc-kit-gemini-');
  fs.mkdirSync(path.join(home, '.gemini'));
  assert.deepEqual(detectTargets(home), ['antigravity']);

  const res = runInstall({ targets: ['codex'], optimize: true, homeDir: home });
  assert.ok(res.warnings.some((w) => w.includes('--optimize only applies to --claude')));
});

test('plugin.json registers agents, demo.svg is under 15KB, and invalid settings.json warns safely', () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, '.claude-plugin/plugin.json'), 'utf8'));
  assert.equal(plugin.agents, './agents');

  for (const svg of [
    'demo.svg',
    'app-cli-demo.svg',
    'orchestrator-demo.svg',
    'logo-concept-a.svg',
    'logo-concept-b.svg',
    'logo-concept-c.svg',
    'logo-symbol.svg',
    'logo-light.svg',
    'logo-dark.svg',
  ]) {
    const svgPath = path.join(DEFAULT_PACKAGE_ROOT, 'assets', svg);
    const size = fs.statSync(svgPath).size;
    assert.ok(size > 0 && size < 15360, `assets/${svg} is ${size} bytes`);
    const content = fs.readFileSync(svgPath, 'utf8');
    assert.equal(/<script\b/i.test(content), false, `assets/${svg} must not contain <script>`);
    if (svg.startsWith('logo-')) {
      assert.equal(/<text\b/i.test(content), false, `assets/${svg} must not contain live <text>`);
    } else {
      assert.ok(content.includes('prefers-reduced-motion'), `assets/${svg} must respect prefers-reduced-motion`);
      assert.equal(/[✔⏸]/.test(content), false, `assets/${svg} must not use fragile dingbat glyphs`);
    }
  }

  const home = makeTempDir('sdlc-kit-bad-json-');
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), '{bad json');

  const optRes = runInstall({ targets: ['claude'], optimize: true, homeDir: home });
  assert.ok(optRes.warnings.some((w) => w.includes('not valid JSON')));

  // Simulate manifest.settings recorded previously, then uninstall with invalid settings.json
  const manifestPath = path.join(home, '.sdlc-kit/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.settings = { model: true, env: [], statusLine: false };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));

  const uninstRes = runInstall({ targets: ['claude'], uninstall: true, homeDir: home });
  assert.ok(uninstRes.warnings.some((w) => w.includes('not valid JSON')));
});

test('secret scan: zero leaked credentials or private keys in repo files', () => {
  const patterns: Array<[string, RegExp]> = [
    ['private key header', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
    ['GitHub PAT', /\bghp_[A-Za-z0-9]{36}\b/],
    ['API secret key', /\bsk-[A-Za-z0-9_-]{20,}\b/],
    ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
    ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ];
  const dirsToScan = ['skills', 'commands', 'agents', 'templates', 'lib', 'bin', 'assets', '.claude-plugin', '.github'];
  const rootFiles = [
    'README.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    'package.json',
  ];

  const scanFile = (file: string): void => {
    const content = fs.readFileSync(file, 'utf8');
    for (const [label, re] of patterns) {
      assert.equal(re.test(content), false, `Potential ${label} found in ${file}`);
    }
  };
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else scanFile(full);
    }
  };

  for (const d of dirsToScan) walk(path.join(DEFAULT_PACKAGE_ROOT, d));
  for (const f of rootFiles) scanFile(path.join(DEFAULT_PACKAGE_ROOT, f));
});

test('CLI subprocess --dry-run --all, warning output, and --check-run strikes/errors', () => {
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist/bin/cli.js');
  const home = makeTempDir('sdlc-cli-sub-');
  const env = { ...process.env, HOME: home, USERPROFILE: home };

  const dryOut = execFileSync(process.execPath, [cliPath, '--dry-run', '--all'], { encoding: 'utf8', env });
  assert.ok(dryOut.includes('sdlc-kit (Install) targets:'));
  assert.ok(dryOut.includes('[dry-run] install'));

  const warnOut = execFileSync(process.execPath, [cliPath, '--codex', '--optimize', '--dry-run'], {
    encoding: 'utf8',
    env,
  });
  assert.ok(warnOut.includes('! --optimize only applies to --claude'));

  const taskDir = path.join(home, '.claude', 'tasks', 't');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'plan.md'), '# plan\n');
  fs.writeFileSync(
    path.join(taskDir, 'run.json'),
    JSON.stringify({ workflow: 'feature', steps: { clarify: { status: 'done', attempts: 1 } } }),
  );
  fs.writeFileSync(
    path.join(taskDir, 'board.md'),
    '[clarify] tech-lead → all: BLOCKER missing (strike: unknown TYPE)\n' +
      '[clarify] backend → tech-lead: DISSENT #1 keep REST\n',
  );
  const strikeOut = execFileSync(process.execPath, [cliPath, '--check-run', taskDir], { encoding: 'utf8', env });
  assert.ok(strikeOut.includes('[STRIKE]'));
  assert.ok(strikeOut.includes('[DISSENT]'));
  assert.ok(strikeOut.includes('Summary: 0 error(s), 1 strike(s), 1 dissent(s)'));

  const jsonCheck = JSON.parse(
    execFileSync(process.execPath, [cliPath, '--check-run', taskDir, '--json'], { encoding: 'utf8', env }),
  );
  assert.equal(jsonCheck.errors.length, 0);
  assert.equal(jsonCheck.strikes.length, 1);
  assert.equal(jsonCheck.dissents.length, 1);

  const jsonDoc = JSON.parse(
    execFileSync(process.execPath, [cliPath, '--doctor', '--json'], { encoding: 'utf8', env }),
  );
  assert.ok(Array.isArray(jsonDoc.checks));
});

test('--copilot and --gemini install and uninstall skills & commands cleanly', () => {
  const home = makeTempDir('sdlc-kit-cop-gem-');
  runInstall({ targets: ['copilot', 'gemini'], homeDir: home });
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow/SKILL.md')));
  assert.ok(fs.existsSync(path.join(home, '.copilot/commands/sdlc-start.md')));
  assert.ok(fs.existsSync(path.join(home, '.gemini/commands/sdlc-start.toml')));
  assert.equal(runDoctor({ homeDir: home, cwd: home }).checks.find((c) => c.area === 'copilot-commands')?.level, 'OK');
  assert.equal(runDoctor({ homeDir: home, cwd: home }).checks.find((c) => c.area === 'gemini-commands')?.level, 'OK');

  runInstall({ targets: ['copilot', 'gemini'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(path.join(home, '.copilot/commands/sdlc-start.md')), false);
  assert.equal(fs.existsSync(path.join(home, '.gemini/commands/sdlc-start.toml')), false);
});

test('--optimize does not activate an unmanaged statusline script and ignores non-object settings', () => {
  const home = makeTempDir('sdlc-kit-sl-');
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'sdlc-kit-statusline.mjs'), '// user script\n');
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), '{"theme":"light"}\n');
  runInstall({ targets: ['claude'], optimize: true, homeDir: home });
  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(settings.statusLine, undefined);

  const home2 = makeTempDir('sdlc-kit-arr-');
  fs.mkdirSync(path.join(home2, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home2, '.claude', 'settings.json'), '[]\n');
  runInstall({ targets: ['claude'], optimize: true, homeDir: home2 });
  assert.equal(fs.readFileSync(path.join(home2, '.claude', 'settings.json'), 'utf8'), '[]\n');
});

test('bare uninstall also removes a local-only install', () => {
  const home = makeTempDir('sdlc-kit-local-bare-');
  runInstall({ targets: ['local'], homeDir: home });
  const prompt = path.join(home, '.sdlc-kit', 'LOCAL_PROMPT.md');
  assert.ok(fs.existsSync(prompt));
  runInstall({ uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(prompt), false);
});

test('manifest lists equal the shipped files on disk', () => {
  const root = DEFAULT_PACKAGE_ROOT;
  const listDir = (d: string) => fs.readdirSync(path.join(root, d)).sort();
  assert.deepEqual(
    listDir('commands').filter((f) => f.endsWith('.md')),
    [...COMMAND_FILES].sort(),
  );
  assert.deepEqual(
    listDir('agents').filter((f) => f.endsWith('.md')),
    [...AGENT_FILES].sort(),
  );
  const skills = listDir('skills').filter((d) => fs.existsSync(path.join(root, 'skills', d, 'SKILL.md')));
  assert.deepEqual(skills, [...SKILL_NAMES].sort());
});

test('gemini commands are TOML with {{args}} and old kit-owned markdown is migrated away', () => {
  const home = makeTempDir('sdlc-kit-gem-toml-');
  const dir = path.join(home, '.gemini/commands');
  fs.mkdirSync(dir, { recursive: true });
  runInstall({ targets: ['gemini'], homeDir: home });
  const toml = fs.readFileSync(path.join(dir, 'sdlc-start.toml'), 'utf8');
  assert.match(toml, /^description = ".+"\nprompt = """\n/);
  assert.ok(toml.includes('{{args}}'));
  assert.ok(!toml.includes('$ARGUMENTS'));
  assert.ok(toml.trimEnd().endsWith('"""'));

  // Simulate a 0.17.0 install: a recorded markdown command.
  const legacy = path.join(dir, 'sdlc-start.md');
  fs.writeFileSync(legacy, 'old');
  const manifestPath = path.join(home, '.sdlc-kit', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files[legacy] = crypto.createHash('sha256').update('old').digest('hex');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  runInstall({ targets: ['gemini'], homeDir: home });
  assert.equal(fs.existsSync(legacy), false);
  assert.ok(fs.existsSync(path.join(dir, 'sdlc-start.toml')));
});

test('detectTargets ignores a kit-created ~/.agents and a preserved user Codex skill gets no policy file', () => {
  const home = makeTempDir('sdlc-kit-b13-');
  fs.mkdirSync(path.join(home, '.codex'));
  runInstall({ targets: ['codex'], homeDir: home });
  assert.deepEqual(detectTargets(home), ['codex']);
  fs.mkdirSync(path.join(home, '.agents/other'), { recursive: true });
  assert.ok(detectTargets(home).includes('antigravity'));

  const home2 = makeTempDir('sdlc-kit-b14-');
  const own = path.join(home2, '.codex/skills/sdlc-start');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), 'mine');
  runInstall({ targets: ['codex'], homeDir: home2 });
  assert.equal(fs.readFileSync(path.join(own, 'SKILL.md'), 'utf8'), 'mine');
  assert.equal(fs.existsSync(path.join(own, 'agents', 'openai.yaml')), false);
  const codex = runDoctor({ homeDir: home2, cwd: home2 }).checks.find((c) => c.area === 'codex-commands');
  assert.match(codex?.message ?? '', /^12\//);
});

test('install and dry-run report a destination whose parent is a regular file', () => {
  const home = makeTempDir('sdlc-kit-b15-');
  fs.writeFileSync(path.join(home, '.claude'), 'not a dir');
  for (const dryRun of [true, false]) {
    const res = runInstall({ targets: ['claude'], homeDir: home, dryRun });
    assert.ok(res.warnings.some((w) => /is not a directory/.test(w)));
  }
});

test('uninstall removes shared skills when only a user-owned command of another provider remains', () => {
  const home = makeTempDir('sdlc-kit-bl2-');
  runInstall({ targets: ['codex', 'gemini'], homeDir: home });
  const own = path.join(home, '.gemini/commands/sdlc-start.toml');
  runInstall({ targets: ['codex'], uninstall: true, homeDir: home });
  assert.ok(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow')), 'gemini still needs shared skills');
  runInstall({ targets: ['gemini'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(own), false);
  assert.equal(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow')), false);

  runInstall({ targets: ['codex'], homeDir: home });
  const foreign = path.join(home, '.copilot/commands/sdlc-start.md');
  fs.mkdirSync(path.dirname(foreign), { recursive: true });
  fs.writeFileSync(foreign, 'user command');
  runInstall({ targets: ['codex'], uninstall: true, homeDir: home });
  assert.equal(fs.existsSync(path.join(home, '.agents/skills/sdlc-workflow')), false);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'user command');
});

test('--force install does not delete a user-owned skill in a legacy migration directory', () => {
  const home = makeTempDir('sdlc-kit-bm5-');
  const own = path.join(home, '.codex/skills/sdlc-orchestrator/SKILL.md');
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, 'my orchestrator');
  runInstall({ targets: ['codex'], homeDir: home, force: true, includeOrchestrator: false });
  assert.equal(fs.readFileSync(own, 'utf8'), 'my orchestrator');
});

test('uninstall keeps the statusline script a preserved statusLine still runs; migration never activates a foreign script', () => {
  const home = makeTempDir('sdlc-kit-sl2-');
  const claudeDir = path.join(home, '.claude');
  runInstall({ targets: ['claude'], optimize: true, homeDir: home });
  const script = path.join(claudeDir, 'sdlc-kit-statusline.mjs');
  const settingsPath = path.join(claudeDir, 'settings.json');
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  settings.statusLine.padding = 2;
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  const res = runInstall({ targets: ['claude'], uninstall: true, homeDir: home });
  assert.ok(fs.existsSync(script));
  assert.ok(res.warnings.some((w) => /Kept sdlc-kit-statusline\.mjs/.test(w)));

  const home2 = makeTempDir('sdlc-kit-sl3-');
  const dir2 = path.join(home2, '.claude');
  fs.mkdirSync(dir2, { recursive: true });
  const foreign = path.join(dir2, 'sdlc-kit-statusline.mjs');
  fs.writeFileSync(foreign, '// user script\n');
  const old = path.join(dir2, 'agent-sdlc-statusline.mjs');
  fs.writeFileSync(old, '// old\n');
  fs.writeFileSync(
    path.join(dir2, 'settings.json'),
    JSON.stringify({ statusLine: { type: 'command', command: `node "${old}"` } }),
  );
  fs.mkdirSync(path.join(home2, '.sdlc-kit'), { recursive: true });
  fs.writeFileSync(
    path.join(home2, '.sdlc-kit', 'manifest.json'),
    JSON.stringify({ version: '0.1.0', files: {}, settings: { model: false, env: [], statusLine: true } }),
  );
  runInstall({ targets: ['claude'], optimize: true, homeDir: home2 });
  const after = JSON.parse(fs.readFileSync(path.join(dir2, 'settings.json'), 'utf8'));
  assert.equal(after.statusLine.command, `node "${old}"`);
  assert.equal(fs.readFileSync(foreign, 'utf8'), '// user script\n');
});
