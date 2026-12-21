import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findMissingRolePaths,
  findSdlcFile,
  findSeparationViolations,
  isSafeRelativeArtifact,
  READ_ONLY_ROLES,
  type RosterRole,
} from './check-run.js';
import { detectSystemClis, findExecutableInPath, getCliSpec, isKnownCliId } from './cli-discovery.js';
import { inspectContext } from './context-inspector.js';
import {
  AGENT_FILES,
  ANTIGRAVITY_SKILLS_DIR,
  COMMAND_FILES,
  DEFAULT_PACKAGE_ROOT,
  LOCAL_PROMPT_NAME,
  loadManifest,
  PRE_RENAME_LOCAL_PROMPT_NAME,
  PROJECT_GITIGNORE_ENTRIES,
  readPackageVersion,
} from './manifest.js';

export interface DoctorCheck {
  level: 'OK' | 'WARN' | 'INFO';
  area: string;
  message: string;
}

export interface DoctorResult {
  checks: DoctorCheck[];
  okCount: number;
  warnCount: number;
}

/**
 * Run a read-only health and token-efficiency audit across global and current-project configs.
 */
function isKitCodexSkill(file: string): boolean {
  try {
    return fs.readFileSync(file, 'utf8').includes('Invoked explicitly as');
  } catch {
    return false;
  }
}

export function runDoctor(
  options: { homeDir?: string; cwd?: string; packageRoot?: string; envPath?: string } = {},
): DoctorResult {
  const homeDir = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  const checks: DoctorCheck[] = [];

  const add = (level: DoctorCheck['level'], area: string, message: string): void => {
    checks.push({ level, area, message });
  };

  const locations: Array<[string, string]> = [
    ['claude', path.join(homeDir, '.claude/skills/sdlc-workflow/SKILL.md')],
    ['codex', path.join(homeDir, '.codex/skills/sdlc-start/SKILL.md')],
    ['codex', path.join(homeDir, '.codex/skills/sdlc-workflow/SKILL.md')],
    ['antigravity', path.join(homeDir, '.agents/skills/sdlc-workflow/SKILL.md')],
    ['cursor', path.join(homeDir, '.cursor/skills/sdlc-workflow/SKILL.md')],
    ['antigravity', path.join(homeDir, '.gemini/config/skills/sdlc-start/SKILL.md')],
    ['gemini', path.join(homeDir, '.gemini/commands/sdlc-start.toml')],
    ['copilot', path.join(homeDir, '.copilot/commands/sdlc-start.md')],
    ['opencode', path.join(homeDir, '.config/opencode/commands/sdlc-start.md')],
    ['opencode', path.join(homeDir, '.config/opencode/skills/sdlc-workflow/SKILL.md')],
    ['local', path.join(homeDir, LOCAL_PROMPT_NAME)],
    ['local', path.join(homeDir, PRE_RENAME_LOCAL_PROMPT_NAME)],
  ];
  const installed = [...new Set(locations.filter(([, p]) => fs.existsSync(p)).map(([name]) => name))];
  if (installed.length > 0) {
    add('OK', 'installs', `Installed for: ${installed.join(', ')}`);
  } else {
    add('WARN', 'installs', 'No sdlc-kit targets installed yet. Run npx sdlc-kit.');
  }

  const manifest = loadManifest(homeDir);
  if (manifest.version) {
    const current = readPackageVersion(options.packageRoot ?? DEFAULT_PACKAGE_ROOT);
    if (manifest.version === current) {
      add('OK', 'version', `Installed files match package version ${current}`);
    } else {
      add(
        'WARN',
        'version',
        `Installed v${manifest.version} but package is v${current}. Re-run the installer to upgrade.`,
      );
    }
  }

  const claudeDir = path.join(homeDir, '.claude');
  const pluginsFile = path.join(claudeDir, 'plugins', 'installed_plugins.json');
  if (fs.existsSync(pluginsFile)) {
    let pluginInstalled = false;
    try {
      pluginInstalled = Object.keys(JSON.parse(fs.readFileSync(pluginsFile, 'utf8')).plugins ?? {}).some(
        (k) => k.startsWith('sdlc-kit@') || k.startsWith('agent-sdlc@'),
      );
    } catch {
      // unreadable plugin registry: skip the duplicate check
    }
    if (pluginInstalled && fs.existsSync(path.join(claudeDir, 'skills', 'sdlc-workflow'))) {
      add(
        'WARN',
        'duplicate-install',
        'sdlc-kit is installed as a Claude plugin AND via npx; skills load twice. Uninstall one (npx sdlc-kit --claude --uninstall).',
      );
    }
  }
  const codexDir = path.join(homeDir, '.codex');
  if (fs.existsSync(codexDir)) {
    const codexCount = COMMAND_FILES.filter((f) =>
      isKitCodexSkill(path.join(codexDir, 'skills', f.replace(/\.md$/, ''), 'SKILL.md')),
    ).length;
    add(
      codexCount === COMMAND_FILES.length ? 'OK' : 'WARN',
      'codex-commands',
      `${codexCount}/${COMMAND_FILES.length} command skills installed in ~/.codex/skills/ (run as $sdlc-start)`,
    );
  }
  const agSkillsDir = path.join(homeDir, ...ANTIGRAVITY_SKILLS_DIR);
  if (fs.existsSync(agSkillsDir)) {
    const agCount = COMMAND_FILES.filter((f) =>
      fs.existsSync(path.join(agSkillsDir, f.replace(/\.md$/, ''), 'SKILL.md')),
    ).length;
    add(
      agCount === COMMAND_FILES.length ? 'OK' : 'WARN',
      'antigravity-commands',
      `${agCount}/${COMMAND_FILES.length} command skills installed in ~/.gemini/config/skills/ (run as /sdlc-start)`,
    );
  }
  const ocDir = path.join(homeDir, '.config', 'opencode');
  if (fs.existsSync(ocDir)) {
    const ocCount = COMMAND_FILES.filter((f) => fs.existsSync(path.join(ocDir, 'commands', f))).length;
    add(
      ocCount === COMMAND_FILES.length ? 'OK' : 'WARN',
      'opencode-commands',
      `${ocCount}/${COMMAND_FILES.length} commands installed in ~/.config/opencode/commands/`,
    );
  }
  const cursorDir = path.join(homeDir, '.cursor');
  if (fs.existsSync(cursorDir)) {
    const cursorCount = COMMAND_FILES.filter((f) => fs.existsSync(path.join(cursorDir, 'commands', f))).length;
    add(
      cursorCount === COMMAND_FILES.length ? 'OK' : 'WARN',
      'cursor-commands',
      `${cursorCount}/${COMMAND_FILES.length} commands installed in ~/.cursor/commands/`,
    );
  }
  const copilotCmdDir = path.join(homeDir, '.copilot', 'commands');
  if (fs.existsSync(copilotCmdDir)) {
    const copilotCount = COMMAND_FILES.filter((f) => fs.existsSync(path.join(copilotCmdDir, f))).length;
    add(
      copilotCount === COMMAND_FILES.length ? 'OK' : 'WARN',
      'copilot-commands',
      `${copilotCount}/${COMMAND_FILES.length} commands installed in ~/.copilot/commands/`,
    );
  }
  const geminiCmdDir = path.join(homeDir, '.gemini', 'commands');
  if (fs.existsSync(geminiCmdDir)) {
    const geminiCount = COMMAND_FILES.filter((f) =>
      fs.existsSync(path.join(geminiCmdDir, f.replace(/\.md$/, '.toml'))),
    ).length;
    add(
      geminiCount === COMMAND_FILES.length ? 'OK' : 'WARN',
      'gemini-commands',
      `${geminiCount}/${COMMAND_FILES.length} commands installed in ~/.gemini/commands/`,
    );
  }

  if (fs.existsSync(claudeDir)) {
    const cmdCount = COMMAND_FILES.filter((f) => fs.existsSync(path.join(claudeDir, 'commands', f))).length;
    add(
      cmdCount === COMMAND_FILES.length ? 'OK' : 'WARN',
      'claude-commands',
      `${cmdCount}/${COMMAND_FILES.length} slash commands installed in ~/.claude/commands/`,
    );
    const agentCount = AGENT_FILES.filter((f) => fs.existsSync(path.join(claudeDir, 'agents', f))).length;
    add(
      agentCount === AGENT_FILES.length ? 'OK' : 'WARN',
      'claude-agents',
      `${agentCount}/${AGENT_FILES.length} subagents installed in ~/.claude/agents/`,
    );

    const skillsDir = path.join(claudeDir, 'skills');
    if (fs.existsSync(skillsDir)) {
      const skillEntries = fs.readdirSync(skillsDir).filter((e) => e !== 'synced');
      if (skillEntries.length > 20) {
        add(
          'WARN',
          'claude-skills',
          `${skillEntries.length} global skills in ~/.claude/skills/ (>20 increases baseline token overhead)`,
        );
      } else {
        add('OK', 'claude-skills', `${skillEntries.length} global skills in ~/.claude/skills/ (lean)`);
      }
    }

    const settingsPath = path.join(claudeDir, 'settings.json');
    if (fs.existsSync(settingsPath)) {
      try {
        const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        const missing = [];
        if (s.model !== 'opusplan') missing.push('model=opusplan');
        const env = s.env || {};
        for (const k of [
          'CLAUDE_CODE_DISABLE_1M_CONTEXT',
          'ENABLE_TOOL_SEARCH',
          'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
          'BASH_MAX_OUTPUT_LENGTH',
          'MAX_MCP_OUTPUT_TOKENS',
        ]) {
          const v = env[k];
          if (!v || (k === 'ENABLE_TOOL_SEARCH' && String(v).toLowerCase() === 'false')) missing.push(k);
        }
        if (missing.length > 0) {
          add('WARN', 'claude-settings', `Missing token guardrails (${missing.join(', ')}). Run --claude --optimize.`);
        } else {
          add('OK', 'claude-settings', 'All token guardrails active (opusplan, 200k cap, tool search, auto-compact)');
        }
      } catch {
        add('WARN', 'claude-settings', '~/.claude/settings.json is not valid JSON');
      }
    } else {
      add('INFO', 'claude-settings', 'No ~/.claude/settings.json found');
    }
  }

  const rulesDir = path.join(cwd, '.claude', 'rules');
  if (fs.existsSync(rulesDir)) {
    let uncondCount = 0;
    let uncondBytes = 0;
    for (const file of fs.readdirSync(rulesDir)) {
      if (!file.endsWith('.md')) continue;
      let content: string;
      try {
        content = fs.readFileSync(path.join(rulesDir, file), 'utf8');
      } catch {
        continue;
      }
      const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (!m?.[1]?.includes('paths:')) {
        uncondCount += 1;
        uncondBytes += Buffer.byteLength(content, 'utf8');
      }
    }
    if (uncondBytes > 16384) {
      add(
        'WARN',
        'project-rules',
        `${uncondCount} unconditional rule(s) in .claude/rules/ (~${Math.round(uncondBytes / 4)} tokens/turn). Add YAML paths: scoping.`,
      );
    } else {
      add(
        'OK',
        'project-rules',
        `.claude/rules/ baseline is lean (${uncondCount} unconditional, ~${Math.round(uncondBytes / 4)} tokens)`,
      );
    }
  }

  if (fs.existsSync(path.join(cwd, '.git'))) {
    const giPath = path.join(cwd, '.gitignore');
    const gi = fs.existsSync(giPath) ? fs.readFileSync(giPath, 'utf8') : '';
    const giLines = gi.split(/\r?\n/).map((l) => l.trim());
    // Later lines win: an entry only counts when no subsequent `!entry` re-includes it.
    const effective = (e: string): boolean => {
      let ignored = false;
      for (const l of giLines) {
        if (l === e) ignored = true;
        else if (l === `!${e}`) ignored = false;
      }
      return ignored;
    };
    const missing = PROJECT_GITIGNORE_ENTRIES.filter((e) => !effective(e));
    if (missing.length > 0) {
      add('WARN', 'project-gitignore', `.gitignore is missing ${missing.join(', ')} (run --project to add safely)`);
    } else {
      add('OK', 'project-gitignore', '.gitignore excludes local Claude/SDLC state files');
    }
  }

  const teamPaths = [
    path.join(homeDir, '.sdlc-kit', 'team.json'),
    findSdlcFile(cwd, ['team.json']) ?? path.join(cwd, '.sdlc', 'team.json'),
  ]
    .filter((p, i, all) => all.indexOf(p) === i)
    .filter((p) => fs.existsSync(p));
  if (teamPaths.length > 0) {
    const mergedRoster = new Map<string, RosterRole>();
    let teamParseError = false;
    for (const tp of teamPaths) {
      try {
        const parsed = JSON.parse(fs.readFileSync(tp, 'utf8')) as { roles?: Record<string, RosterRole> };
        if (parsed && typeof parsed === 'object' && parsed.roles && typeof parsed.roles === 'object') {
          for (const [role, cfg] of Object.entries(parsed.roles)) {
            mergedRoster.set(role, { ...(mergedRoster.get(role) ?? {}), ...(cfg ?? {}) });
          }
        }
      } catch {
        add('WARN', 'team-config', `Invalid JSON in ${tp}`);
        teamParseError = true;
      }
    }
    if (!teamParseError) {
      const violations = findSeparationViolations(mergedRoster);
      if (violations.length > 0) {
        add('WARN', 'team-config', `${violations.join('; ')} (--check-run treats this as an error)`);
      } else {
        add('OK', 'team-config', 'Team roster passes separation-of-duties check');
      }
      const missingPaths = findMissingRolePaths(mergedRoster, cwd);
      if (missingPaths.length > 0) {
        add('WARN', 'team-paths', missingPaths.join('; '));
      }
      const ampReadOnly = READ_ONLY_ROLES.filter((role) => {
        const cfg = mergedRoster.get(role);
        return cfg?.cli === 'amp' && cfg.enabled !== false;
      });
      if (ampReadOnly.length > 0) {
        add('WARN', 'team-config', `Amp has no read-only mode; reassign: ${ampReadOnly.join(', ')}`);
      }
      const repoRoles = [...mergedRoster.entries()].filter(
        ([, cfg]) => cfg.enabled !== false && cfg.repo !== undefined,
      );
      if (repoRoles.length > 0) {
        const badRepos = repoRoles
          .filter(([, cfg]) => !isSafeRelativeArtifact(cfg.repo) || !fs.existsSync(path.join(cwd, cfg.repo, '.git')))
          .map(([role, cfg]) => `${role} (${String(cfg.repo)})`);
        if (badRepos.length > 0) {
          add('WARN', 'team-repos', `Missing or non-git role repo(s): ${badRepos.join(', ')}`);
        } else {
          add('OK', 'team-repos', `All ${repoRoles.length} configured role repo(s) exist`);
        }
      }

      const cliRoles = [...mergedRoster.entries()].filter(
        ([, cfg]) => cfg.enabled !== false && typeof cfg.cli === 'string' && cfg.cli.trim().length > 0,
      );
      if (cliRoles.length > 0) {
        const detected = new Map(
          detectSystemClis({ ...(options.envPath !== undefined ? { envPath: options.envPath } : {}) }).map((c) => [
            c.id,
            c.available,
          ]),
        );
        const missingClis: string[] = [];
        for (const [role, cfg] of cliRoles) {
          const cliName = String(cfg.cli).trim();
          const ok = isKnownCliId(cliName)
            ? Boolean(detected.get(cliName))
            : Boolean(findExecutableInPath(cliName, options.envPath));
          if (!ok) {
            const bin = isKnownCliId(cliName) ? getCliSpec(cliName).binary : cliName;
            missingClis.push(`${role}:${bin}`);
          }
        }
        if (missingClis.length > 0) {
          add('WARN', 'team-clis', `Missing CLI binary on PATH for role(s): ${missingClis.join(', ')}`);
        } else {
          add('OK', 'team-clis', `All ${cliRoles.length} configured role CLI(s) are installed on PATH`);
        }
      }
    }
  }

  const ctx = inspectContext(cwd);
  if (ctx.mode === 'multi-repo' && ctx.repos) {
    add('OK', 'workspace', `Multi-repo workspace detected (${ctx.repos.length} child git repo(s))`);
  }

  const okCount = checks.filter((c) => c.level === 'OK').length;
  const warnCount = checks.filter((c) => c.level === 'WARN').length;
  return { checks, okCount, warnCount };
}
