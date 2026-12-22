import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { checkRun, findSdlcFile, loadRoster, type RosterRole } from './check-run.js';
import { buildDispatchCommand, resolveSpawnCommand } from './cli-discovery.js';
import { inspectContext } from './context-inspector.js';
import { runDoctor } from './doctor.js';
import { hasRunState } from './fs-utils.js';
import { parseArgs, runInstall } from './installer.js';
import { formatIssuesReport, scanWorkspaceIssues } from './issues-scanner.js';
import { DEFAULT_PACKAGE_ROOT, readPackageVersion } from './manifest.js';
import { runProcess } from './proc.js';
import { auditWorkspace, formatAuditReport } from './project-audit.js';
import {
  approveGate,
  collectRunStats,
  type ExpectedStepSelection,
  getRunStatus,
  initRun,
  prepareStep,
  rerunFromStep,
  runStepAsync,
  runUntilGate,
} from './run-engine.js';
import {
  detectClisWithModels,
  formatRosterTable,
  formatSlashCommandReference,
  getSlashCommands,
  runTeamSetup,
  SetupCancelledError,
  type SlashCommandEntry,
} from './team-setup.js';
import { countVisualRows, createStyle, isInteractiveTty, truncateAnsi, tuiSelect, withSpinner } from './tui.js';

export interface AppBannerInfo {
  version: string;
  cwd: string;
  workspaceMode: 'single-repo' | 'multi-repo';
  workspaceSummary: string;
  teamPath: string | null;
  activeRoles: number;
  activeRuns: string[];
}

export interface ShellPromptState {
  buffer: string;
  cursor: number;
  selectedIndex: number;
  historyIndex: number;
  /** Buffer text last set by history navigation; while unchanged, Up/Down keep walking history. */
  historyBuffer: string | null;
  dropdownOpen: boolean;
}

export interface AppShellContext {
  cwd: string;
  homeDir: string;
  packageRoot: string;
  write: (line: string) => void;
  bannerInfo: () => AppBannerInfo;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  /** Answers wizard questions from the shell's own piped input (stdin can only be read once). */
  prompt?: (question: string) => Promise<string>;
}

export interface AppShellOptions {
  cwd?: string;
  homeDir?: string;
  packageRoot?: string;
  write?: (line: string) => void;
  readLine?: () => Promise<string | null>;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
}

const APP_SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  {
    command: '/team',
    description: 'Configure multi-CLI team.json roster (/team show | /team edit <role>)',
    kind: 'cli',
    usage: '/team [-p|-g] [show|edit <role>] [--no-probe] [--dry-run] [--force]',
  },
  {
    command: '/refresh',
    description: 'Refresh detected AI CLIs, model caches, and team.json (confirms overwrite)',
    kind: 'cli',
    usage: '/refresh [-p|-g] [--force]',
  },
  {
    command: '/clis',
    description: 'Show installed terminal coding agents (12 CLIs), model counts & effort tiers',
    kind: 'cli',
    usage: '/clis',
  },
  {
    command: '/doctor',
    description: 'Run read-only health, separation-of-duties, multi-repo & token audit',
    kind: 'cli',
    usage: '/doctor',
  },
  {
    command: '/inspect',
    description: 'Inspect workspace stacks, scripts, profiles & multi-repo child repos',
    kind: 'cli',
    usage: '/inspect',
  },
  {
    command: '/audit',
    description: 'Audit existing project or multi-repo workspace SDLC readiness, security & CI/CD',
    kind: 'cli',
    usage: '/audit [repo] [--json]',
  },
  {
    command: '/issues',
    description: 'List & triage open issues across single or multi-repo workspace (/issues [pick|--repo <name>])',
    kind: 'cli',
    usage: '/issues [pick] [--repo <name>] [--label <tag>] [--search <q>] [--json]',
  },
  {
    command: '/status',
    description: 'Show active orchestration runs, DAG status, ready steps & totals',
    kind: 'cli',
    usage: '/status [slug]',
  },
  {
    command: '/start',
    description: 'Initialize a new orchestration run (/start <slug> [feature|bugfix|hotfix])',
    kind: 'cli',
    usage: '/start <slug> [feature|bugfix|hotfix]',
  },
  {
    command: '/prepare',
    description: 'Record baselines and generate step brief (/prepare <slug> <step>)',
    kind: 'cli',
    usage: '/prepare <slug> <step>',
  },
  {
    command: '/run',
    description: 'Execute a step or autonomous parallel wave until gate (/run <slug> [step|--all])',
    kind: 'cli',
    usage: '/run <slug> [step|--all]',
  },
  {
    command: '/dag',
    description: 'Render visual DAG pipeline, step statuses, dissents & cost (/dag <slug>)',
    kind: 'cli',
    usage: '/dag <slug>',
  },
  {
    command: '/board',
    description: 'View colorized inter-role board.md messages (/board <slug>)',
    kind: 'cli',
    usage: '/board <slug>',
  },
  {
    command: '/logs',
    description: 'View worker report or script log (/logs <slug> [step])',
    kind: 'cli',
    usage: '/logs <slug> [step]',
  },
  {
    command: '/stats',
    description: 'Show cumulative runs, tokens, cost & sendbacks across .claude/tasks/',
    kind: 'cli',
    usage: '/stats',
  },
  {
    command: '/init',
    description: 'One-command onboarding: install skills, scaffold project, team & doctor',
    kind: 'cli',
    usage: '/init',
  },
  {
    command: '/approve',
    description: 'Validate and approve a human gate step (/approve <slug> <step>)',
    kind: 'cli',
    usage: '/approve <slug> <step>',
  },
  {
    command: '/rerun',
    description: 'Reset a step and downstream dependents (/rerun <slug> <step> [reason])',
    kind: 'cli',
    usage: '/rerun <slug> <step> [reason]',
  },
  {
    command: '/check',
    description: 'Validate an orchestration run (/check <slug>)',
    kind: 'cli',
    usage: '/check <slug>',
  },
  {
    command: '/ask',
    description: 'Ask the configured tech-lead CLI a read-only question (/ask <prompt>)',
    kind: 'cli',
    usage: '/ask <prompt>',
  },
  {
    command: '/install',
    description: 'Install or update skills & 13 slash commands (--claude|--codex|--copilot|--gemini|--all)',
    kind: 'cli',
    usage: '/install [--claude|--codex|--antigravity|--cursor|--copilot|--gemini|--opencode|--local|--all|--project]',
  },
  {
    command: '/help',
    description: 'Show all CLI and AI workflow slash commands (English reference)',
    kind: 'cli',
    usage: '/help',
  },
  {
    command: '/clear',
    description: 'Clear screen and redraw status banner',
    kind: 'cli',
    usage: '/clear',
  },
  {
    command: '/exit',
    description: 'Exit sdlc-kit interactive mode',
    kind: 'cli',
    usage: '/exit',
  },
];

const COMMANDS_WITH_ARGS = new Set([
  '/start',
  '/prepare',
  '/run',
  '/dag',
  '/board',
  '/logs',
  '/approve',
  '/rerun',
  '/check',
  '/ask',
  '/install',
  '/status',
  '/team',
  '/refresh',
  '/audit',
  '/issues',
]);

/**
 * Return built-in app slash commands plus all installed `/sdlc-*` workflow slash commands.
 */
export function getAppSlashCommands(packageRoot: string = DEFAULT_PACKAGE_ROOT): SlashCommandEntry[] {
  const workflowEntries = getSlashCommands(packageRoot).filter((c) => c.kind === 'workflow');
  return [...APP_SLASH_COMMANDS, ...workflowEntries];
}

/**
 * Filter slash commands when the prompt buffer starts with `/` (no space yet).
 * Prefix matches appear before substring matches.
 */
export function filterAppCommands(commands: SlashCommandEntry[], buffer: string): SlashCommandEntry[] {
  if (!buffer.startsWith('/') || buffer.includes(' ')) return [];
  const q = buffer.toLowerCase();
  if (q === '/') return [...commands];
  const term = q.slice(1);

  const prefix: SlashCommandEntry[] = [];
  const contains: SlashCommandEntry[] = [];
  for (const cmd of commands) {
    const name = cmd.command.toLowerCase();
    if (name.startsWith(q)) {
      prefix.push(cmd);
    } else if (name.includes(term) || cmd.description.toLowerCase().includes(term)) {
      contains.push(cmd);
    }
  }
  return [...prefix, ...contains];
}

/**
 * Gather live workspace, team.json, and active run metadata for the status banner.
 */
export function collectBannerInfo(
  cwd: string,
  homeDir: string = os.homedir(),
  packageRoot: string = DEFAULT_PACKAGE_ROOT,
): AppBannerInfo {
  const version = readPackageVersion(packageRoot);
  const ctx = inspectContext(cwd);
  const workspaceSummary =
    ctx.mode === 'multi-repo' && ctx.repos
      ? `${ctx.repos.length} child repos (${ctx.stacks.join(', ') || 'mixed'})`
      : ctx.stacks.join(', ') || 'generic';

  const projectTeam = findSdlcFile(cwd, ['team.json']);
  const globalTeam = path.join(homeDir, '.sdlc-kit', 'team.json');
  const teamPath = projectTeam ?? (fs.existsSync(globalTeam) ? globalTeam : null);
  const roster = loadRoster(cwd, homeDir, [], undefined, cwd);
  let activeRoles = 0;
  if (roster) {
    for (const cfg of roster.values()) {
      if (cfg.enabled !== false) activeRoles++;
    }
  }

  const tasksDir = path.join(cwd, '.claude', 'tasks');
  const activeRuns: string[] = [];
  if (fs.existsSync(tasksDir)) {
    try {
      for (const entry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
        if (entry.isDirectory() && hasRunState(path.join(tasksDir, entry.name))) {
          activeRuns.push(entry.name);
        }
      }
    } catch {
      // ignore unreadable tasks dir
    }
  }

  return {
    version,
    cwd,
    workspaceMode: ctx.mode,
    workspaceSummary,
    teamPath,
    activeRoles,
    activeRuns: activeRuns.sort(),
  };
}

function clampText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, Math.max(0, maxLen));
  return `${text.slice(0, maxLen - 1)}…`;
}

/**
 * Render the startup status box for the interactive app shell, clamped cleanly to `maxWidth`.
 */
export function renderAppBanner(info: AppBannerInfo, color = false, maxWidth = 120): string {
  const st = createStyle(color);
  const folder = path.basename(info.cwd) || info.cwd;
  const teamLabel = info.teamPath
    ? `${info.teamPath} (${info.activeRoles} active roles)`
    : '(not configured — run /team)';
  const runsLabel =
    info.activeRuns.length > 0 ? `${info.activeRuns.length} active (${info.activeRuns.join(', ')})` : '0 active';

  const safeMax = Math.max(50, maxWidth);
  const innerMax = safeMax - 4;
  const line0 = clampText(`◆ sdlc-kit v${info.version} — Multi-CLI SDLC Cockpit`, innerMax);
  const wsText = clampText(`${info.workspaceMode} · ${info.workspaceSummary} (${folder})`, Math.max(12, innerMax - 12));
  const teamText = clampText(teamLabel, Math.max(12, innerMax - 12));
  const runsText = clampText(runsLabel, Math.max(12, innerMax - 12));

  const rawLines = [line0, `Workspace : ${wsText}`, `Team      : ${teamText}`, `Runs      : ${runsText}`];
  const width = Math.min(safeMax, Math.max(50, ...rawLines.map((l) => l.length + 4)));
  const top = `╭${'─'.repeat(width)}╮`;
  const bottom = `╰${'─'.repeat(width)}╯`;

  const padLine = (plain: string, styled: string): string => {
    const pad = Math.max(0, width - 2 - plain.length);
    return `│ ${styled}${' '.repeat(pad)} │`;
  };

  const body = [
    padLine(
      rawLines[0] ?? '',
      `${st.cyan('◆')} ${st.bold(`sdlc-kit v${info.version}`)} ${st.dim('— Multi-CLI SDLC Cockpit')}`,
    ),
    padLine(rawLines[1] ?? '', `${st.dim('Workspace :')} ${wsText}`),
    padLine(rawLines[2] ?? '', `${st.dim('Team      :')} ${info.teamPath ? teamText : st.yellow(teamText)}`),
    padLine(rawLines[3] ?? '', `${st.dim('Runs      :')} ${runsText}`),
  ];

  return [st.dim(top), ...body, st.dim(bottom)].join('\n');
}

function renderDropdownLines(
  matches: SlashCommandEntry[],
  selectedIndex: number,
  maxVisible: number,
  color: boolean,
  maxCols?: number,
): string[] {
  const st = createStyle(color);
  if (matches.length === 0) {
    const empty = [st.dim('  (no matching slash commands — Esc to clear)')];
    return maxCols !== undefined ? empty.map((l) => truncateAnsi(l, Math.max(10, maxCols))) : empty;
  }
  const safeIdx = Math.max(0, Math.min(selectedIndex, matches.length - 1));
  const offset =
    matches.length <= maxVisible
      ? 0
      : Math.max(0, Math.min(safeIdx - Math.floor(maxVisible / 2), matches.length - maxVisible));
  const end = Math.min(matches.length, offset + maxVisible);
  const pad = Math.max(...matches.map((m) => m.command.length), 12) + 2;

  const lines: string[] = [];
  if (offset > 0) lines.push(st.dim(`  ↑ ${offset} more`));
  for (let i = offset; i < end; i++) {
    const item = matches[i];
    if (!item) continue;
    const active = i === safeIdx;
    const ptr = active ? st.cyan(st.bold('❯')) : ' ';
    const cmdText = active ? st.cyan(st.bold(item.command.padEnd(pad))) : item.command.padEnd(pad);
    lines.push(`${ptr} ${cmdText}${st.dim(item.description)}`);
  }
  const rem = matches.length - end;
  if (rem > 0) lines.push(st.dim(`  ↓ ${rem} more`));
  return maxCols !== undefined ? lines.map((l) => truncateAnsi(l, Math.max(10, maxCols))) : lines;
}

/**
 * Interactive raw-mode prompt with live `/` autocomplete dropdown, Tab completion, and command history.
 */
export async function readInteractiveLine(opts: {
  prompt: string;
  commands: SlashCommandEntry[];
  history: string[];
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  maxVisible?: number;
}): Promise<string | null> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const maxVisible = opts.maxVisible ?? 8;
  const color = Boolean(output.isTTY);
  const st = createStyle(color);

  const state: ShellPromptState = {
    buffer: '',
    cursor: 0,
    selectedIndex: 0,
    historyIndex: opts.history.length,
    historyBuffer: null,
    dropdownOpen: false,
  };

  readline.emitKeypressEvents(input);
  const prevRaw = input.isRaw;
  if (typeof input.setRawMode === 'function') {
    input.setRawMode(true);
  }
  input.resume();

  let dropdownLines = 0;
  const clearDropdown = (): void => {
    if (dropdownLines > 0) {
      output.write(`\x1b[1B\r\x1b[J\x1b[1A`);
      dropdownLines = 0;
    }
  };

  const draw = (): void => {
    const matches = filterAppCommands(opts.commands, state.buffer);
    state.dropdownOpen = state.buffer.startsWith('/') && !state.buffer.includes(' ');
    state.cursor = Math.max(0, Math.min(state.cursor, state.buffer.length));
    if (matches.length > 0) {
      state.selectedIndex = Math.max(0, Math.min(state.selectedIndex, matches.length - 1));
    } else {
      state.selectedIndex = 0;
    }

    clearDropdown();
    output.write(`\r\x1b[2K${st.cyan(opts.prompt)}${state.buffer}`);

    if (state.dropdownOpen) {
      const cols = Math.max(20, output.columns ?? 80);
      const rendered = renderDropdownLines(matches, state.selectedIndex, maxVisible, color, cols - 1);
      dropdownLines = countVisualRows(rendered, cols);
      output.write(`\n${rendered.join('\n')}`);
      output.write(`\x1b[${dropdownLines}A`);
    }
    output.write(`\r\x1b[${opts.prompt.length + state.cursor}C`);
  };

  draw();

  return await new Promise<string | null>((resolve) => {
    const cleanup = (): void => {
      input.removeListener('keypress', onKeypress);
      input.removeListener('end', onEnd);
      input.removeListener('close', onEnd);
      if (typeof input.setRawMode === 'function') {
        input.setRawMode(Boolean(prevRaw));
      }
      input.pause();
    };

    // Input stream ended while prompting: restore the terminal and report EOF.
    const onEnd = (): void => {
      commit(null);
    };

    const commit = (line: string | null): void => {
      clearDropdown();
      output.write('\r\n');
      cleanup();
      resolve(line);
    };

    const onKeypress = (str: string | undefined, key: readline.Key): void => {
      if (key?.ctrl && key.name === 'd') {
        commit(null);
        return;
      }
      if (key?.ctrl && key.name === 'c') {
        if (state.buffer.length > 0) {
          state.buffer = '';
          state.cursor = 0;
          state.selectedIndex = 0;
          draw();
        } else {
          commit(null);
        }
        return;
      }

      const matches = filterAppCommands(opts.commands, state.buffer);

      if (key?.name === 'return' || key?.name === 'enter') {
        if (state.dropdownOpen && matches.length > 0) {
          const picked = matches[state.selectedIndex];
          if (picked && state.buffer !== picked.command) {
            commit(picked.command);
            return;
          }
        }
        commit(state.buffer);
        return;
      }

      if (key?.name === 'tab') {
        if (state.dropdownOpen && matches.length > 0) {
          const picked = matches[state.selectedIndex];
          if (picked) {
            state.buffer = COMMANDS_WITH_ARGS.has(picked.command) ? `${picked.command} ` : picked.command;
            state.cursor = state.buffer.length;
            state.selectedIndex = 0;
            draw();
          }
        }
        return;
      }

      if (key?.name === 'escape') {
        if (state.buffer.length > 0) {
          state.buffer = '';
          state.cursor = 0;
          state.selectedIndex = 0;
          draw();
        }
        return;
      }

      if (key?.name === 'left') {
        if (state.cursor > 0) {
          state.cursor -= 1;
          draw();
        }
        return;
      }

      if (key?.name === 'right') {
        if (state.cursor < state.buffer.length) {
          state.cursor += 1;
          draw();
        }
        return;
      }

      if (key?.name === 'home' || (key?.ctrl && key.name === 'a')) {
        if (state.cursor !== 0) {
          state.cursor = 0;
          draw();
        }
        return;
      }

      if (key?.name === 'end' || (key?.ctrl && key.name === 'e')) {
        if (state.cursor !== state.buffer.length) {
          state.cursor = state.buffer.length;
          draw();
        }
        return;
      }

      if (key?.ctrl && key.name === 'u') {
        if (state.cursor > 0) {
          state.buffer = state.buffer.slice(state.cursor);
          state.cursor = 0;
          state.selectedIndex = 0;
          draw();
        }
        return;
      }

      if (key?.ctrl && key.name === 'w') {
        if (state.cursor > 0) {
          const before = state.buffer.slice(0, state.cursor).replace(/\S+\s*$/, '');
          state.buffer = before + state.buffer.slice(state.cursor);
          state.cursor = before.length;
          state.selectedIndex = 0;
          draw();
        }
        return;
      }

      const browsingHistory = state.historyBuffer !== null && state.buffer === state.historyBuffer;
      if (key?.name === 'up') {
        if (state.dropdownOpen && matches.length > 0 && !browsingHistory) {
          state.selectedIndex = (state.selectedIndex - 1 + matches.length) % matches.length;
        } else if (opts.history.length > 0) {
          state.historyIndex = Math.max(0, state.historyIndex - 1);
          state.buffer = opts.history[state.historyIndex] ?? '';
          state.historyBuffer = state.buffer;
          state.cursor = state.buffer.length;
        }
        draw();
        return;
      }

      if (key?.name === 'down') {
        if (state.dropdownOpen && matches.length > 0 && !browsingHistory) {
          state.selectedIndex = (state.selectedIndex + 1) % matches.length;
        } else if (opts.history.length > 0) {
          state.historyIndex = Math.min(opts.history.length, state.historyIndex + 1);
          state.buffer = opts.history[state.historyIndex] ?? '';
          state.historyBuffer = state.buffer;
          state.cursor = state.buffer.length;
        }
        draw();
        return;
      }

      if (key?.name === 'backspace') {
        if (state.cursor > 0) {
          // Step back one code point so an emoji's surrogate pair is never split.
          const before = state.buffer.charCodeAt(state.cursor - 1);
          const high = state.cursor > 1 ? state.buffer.charCodeAt(state.cursor - 2) : 0;
          const pair = before >= 0xdc00 && before <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1;
          state.buffer = state.buffer.slice(0, state.cursor - pair) + state.buffer.slice(state.cursor);
          state.cursor -= pair;
          state.selectedIndex = 0;
          draw();
        }
        return;
      }

      if (key?.name === 'delete') {
        if (state.cursor < state.buffer.length) {
          state.buffer = state.buffer.slice(0, state.cursor) + state.buffer.slice(state.cursor + 1);
          state.selectedIndex = 0;
          draw();
        }
        return;
      }

      if (str && !key?.ctrl && !key?.meta) {
        const clean = str.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
        if (clean.length > 0) {
          state.buffer = state.buffer.slice(0, state.cursor) + clean + state.buffer.slice(state.cursor);
          state.cursor += clean.length;
          state.selectedIndex = 0;
          draw();
        }
      }
    };

    input.on('keypress', onKeypress);
    input.on('end', onEnd);
    input.on('close', onEnd);
  });
}

function resolveTaskDir(cwd: string, slugOrPath: string): string {
  if (slugOrPath.includes('/') || slugOrPath.includes('\\')) {
    return path.resolve(cwd, slugOrPath);
  }
  return path.join(cwd, '.claude', 'tasks', slugOrPath);
}

/** Split a command line on whitespace, keeping "double" and 'single' quoted text together. */
export function tokenizeArgs(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null = re.exec(line);
  while (m !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? '');
    m = re.exec(line);
  }
  return out;
}

/** Lines the shell prints when a command did not succeed; used to report a failing non-interactive session. */
const FAILURE_LINE =
  /^\s*(Error:|\[ERROR\]|Setup cancelled|Unknown command|Task directory not found|No (board\.md|log or report)|\[(FAILED|BLOCKED[A-Z-]*)\])/;

/**
 * Execute a single slash command or user input inside the interactive app shell.
 */
export async function executeShellCommand(rawLine: string, ctx: AppShellContext): Promise<'continue' | 'exit'> {
  const line = rawLine.trim();
  if (!line) return 'continue';

  if (!line.startsWith('/')) {
    ctx.write('Tip: Type / to open slash commands, /start <slug> to begin a run, or /ask <prompt> to query tech-lead.');
    return 'continue';
  }

  const parts = tokenizeArgs(line);
  const cmd = (parts[0] ?? '').toLowerCase();
  const args = parts.slice(1);

  if (cmd === '/exit' || cmd === '/quit') {
    return 'exit';
  }

  if (cmd === '/clear') {
    if (ctx.output?.isTTY) {
      ctx.output.write('\x1b[2J\x1b[H');
    }
    const maxW = Math.min(96, Math.max(50, (ctx.output?.columns ?? 80) - 2));
    ctx.write(renderAppBanner(ctx.bannerInfo(), Boolean(ctx.output?.isTTY), maxW));
    return 'continue';
  }

  if (cmd === '/help') {
    ctx.write(formatSlashCommandReference(getAppSlashCommands(ctx.packageRoot)).trimEnd());
    return 'continue';
  }

  if (cmd === '/clis') {
    const clis = detectClisWithModels({ homeDir: ctx.homeDir });
    const installed = clis.filter((c) => c.available);
    const missing = clis.filter((c) => !c.available);
    ctx.write('Detected AI CLIs:');
    for (const c of installed) {
      ctx.write(`  [OK] ${c.id.padEnd(9)} ${c.label.padEnd(20)} models: ${c.modelOptions.length} (${c.binaryPath})`);
    }
    if (missing.length > 0) {
      ctx.write(`  Not installed: ${missing.map((c) => c.id).join(', ')}`);
    }
    return 'continue';
  }

  if (cmd === '/doctor') {
    const report = runDoctor({ cwd: ctx.cwd, homeDir: ctx.homeDir, packageRoot: ctx.packageRoot });
    ctx.write('sdlc-kit --doctor');
    for (const c of report.checks) {
      ctx.write(`  [${c.level}] ${c.area}: ${c.message}`);
    }
    ctx.write(`Summary: ${report.okCount} ok, ${report.warnCount} warning(s)`);
    return 'continue';
  }

  if (cmd === '/inspect') {
    const summary = inspectContext(ctx.cwd);
    ctx.write(`Mode: ${summary.mode} | Stacks: ${summary.stacks.join(', ') || 'none'}`);
    if (summary.mode === 'multi-repo' && summary.repos) {
      ctx.write(`Child repos (${summary.repos.length}):`);
      for (const r of summary.repos) {
        ctx.write(`  - ${r.path.padEnd(22)} [${r.stacks.join(', ') || 'infra'}]`);
      }
    } else {
      ctx.write(`Scripts: ${JSON.stringify(summary.commands)}`);
    }
    return 'continue';
  }

  if (cmd === '/audit') {
    try {
      const wantJson = args.includes('--json');
      const repoIdx = args.indexOf('--repo');
      const repoArg = repoIdx !== -1 ? args[repoIdx + 1] : args.find((a) => !a.startsWith('-'));
      const report = auditWorkspace(ctx.cwd, { ...(repoArg ? { repo: repoArg } : {}) });
      if (wantJson) {
        ctx.write(JSON.stringify(report, null, 2));
      } else {
        ctx.write(formatAuditReport(report, Boolean(ctx.output?.isTTY)));
      }
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'continue';
  }

  if (cmd === '/issues') {
    try {
      const wantJson = args.includes('--json');
      const wantPick = args.includes('pick') || args.includes('--pick');
      const takeFlag = (flag: string): string | undefined => {
        const idx = args.indexOf(flag);
        return idx !== -1 ? args[idx + 1] : undefined;
      };
      const repoOpt = takeFlag('--repo');
      const labelOpt = takeFlag('--label');
      const milestoneOpt = takeFlag('--milestone');
      const searchOpt = takeFlag('--search');
      const stateRaw = takeFlag('--state');
      const stateOpt = stateRaw === 'closed' || stateRaw === 'all' ? stateRaw : 'open';

      const report = scanWorkspaceIssues(ctx.cwd, {
        state: stateOpt,
        ...(repoOpt ? { repo: repoOpt } : {}),
        ...(labelOpt ? { label: labelOpt } : {}),
        ...(milestoneOpt ? { milestone: milestoneOpt } : {}),
        ...(searchOpt ? { search: searchOpt } : {}),
      });

      if (wantJson) {
        ctx.write(JSON.stringify(report, null, 2));
        return 'continue';
      }

      ctx.write(formatIssuesReport(report, Boolean(ctx.output?.isTTY)));

      if (wantPick && report.issues.length > 0 && isInteractiveTty(ctx.input, ctx.output)) {
        const pickedKey = await tuiSelect({
          title: 'Select issue to initialize run',
          options: report.issues.map((item, idx) => ({
            label: `${item.repo} ${item.id} — ${item.title}`,
            value: String(idx),
            hint: `[${item.suggestedWorkflow} · ${item.suggestedSize}]`,
          })),
          ...(ctx.input ? { input: ctx.input } : {}),
          ...(ctx.output ? { output: ctx.output } : {}),
        });
        const chosen = report.issues[Number.parseInt(pickedKey, 10)];
        if (chosen) {
          const cleanId = chosen.id.replace(/^#/, 'issue-').replace(/[^a-zA-Z0-9_-]/g, '-');
          const slug = report.mode === 'multi-repo' ? `${chosen.repo}-${cleanId}` : cleanId;
          const taskDir = resolveTaskDir(ctx.cwd, slug);
          const initRes = initRun(taskDir, chosen.suggestedWorkflow, {
            cwd: ctx.cwd,
            homeDir: ctx.homeDir,
            packageRoot: ctx.packageRoot,
          });
          ctx.write(`Initialized ${initRes.workflow} run "${slug}" at ${initRes.runPath}. Next: /run ${slug} --all`);
        }
      }
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        ctx.write('Issue selection cancelled.');
      } else {
        ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return 'continue';
  }

  if (cmd === '/team' || cmd === '/refresh') {
    if (cmd === '/team' && args[0] === 'show') {
      const errors: string[] = [];
      const roster = loadRoster(ctx.cwd, ctx.homeDir, errors, undefined, ctx.cwd);
      if (errors.length > 0) {
        ctx.write(`Error: ${errors.join('; ')}`);
        return 'continue';
      }
      if (!roster || roster.size === 0) {
        ctx.write('No team.json configured yet. Run /team to set up your roster.');
        return 'continue';
      }
      const rolesObj: Record<string, RosterRole> = {};
      for (const [k, v] of roster.entries()) rolesObj[k] = v;
      ctx.write(formatRosterTable(rolesObj));
      return 'continue';
    }

    try {
      let editRole: string | undefined;
      let flagArgs = args;
      if (cmd === '/team' && args[0] === 'edit') {
        if (!args[1]) {
          ctx.write('Usage: /team edit <role> [-p|-g] [--no-probe] [--force]');
          return 'continue';
        }
        editRole = args[1];
        flagArgs = args.slice(2);
      }
      const parsed = parseArgs(flagArgs);
      const scope = parsed.global ? 'global' : parsed.targets.includes('project') ? 'project' : undefined;
      await runTeamSetup({
        cwd: ctx.cwd,
        homeDir: ctx.homeDir,
        ...(scope ? { scope } : {}),
        ...(editRole ? { role: editRole } : {}),
        probe: !parsed.noProbe,
        dryRun: parsed.dryRun,
        force: parsed.force,
        refresh: cmd === '/refresh',
        write: ctx.write,
        ...(ctx.prompt ? { prompt: ctx.prompt } : {}),
      });
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        ctx.write('Setup cancelled.');
      } else {
        ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return 'continue';
  }

  if (cmd === '/status') {
    const slug = args[0];
    if (!slug) {
      const info = ctx.bannerInfo();
      if (info.activeRuns.length === 0) {
        ctx.write('No active runs in .claude/tasks/. Start one with: /start <slug> [feature|bugfix|hotfix]');
      } else {
        ctx.write(`Active runs (${info.activeRuns.length}):`);
        for (const r of info.activeRuns) ctx.write(`  - ${r} (run: /status ${r})`);
      }
      return 'continue';
    }
    try {
      const status = getRunStatus(resolveTaskDir(ctx.cwd, slug), {
        packageRoot: ctx.packageRoot,
        homeDir: ctx.homeDir,
      });
      ctx.write(`Workflow: ${status.workflow}`);
      for (const [id, st] of Object.entries(status.steps)) {
        ctx.write(`  - ${id}: ${st.status} [attempts=${st.attempts}]`);
      }
      ctx.write(`Ready: ${status.readySteps.length > 0 ? status.readySteps.join(', ') : '(none)'}`);
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'continue';
  }

  if (cmd === '/start') {
    const slug = args[0];
    if (!slug) {
      ctx.write('Usage: /start <slug> [feature|bugfix|hotfix]');
      return 'continue';
    }
    const workflow = args[1] ?? 'feature';
    try {
      const res = initRun(resolveTaskDir(ctx.cwd, slug), workflow, {
        packageRoot: ctx.packageRoot,
        homeDir: ctx.homeDir,
        cwd: ctx.cwd,
      });
      ctx.write(`Initialized ${res.workflow} run at ${res.runPath} (${Object.keys(res.steps).length} steps)`);
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'continue';
  }

  if (cmd === '/prepare') {
    const slug = args[0];
    const step = args[1];
    if (!slug || !step) {
      ctx.write('Usage: /prepare <slug> <step>');
      return 'continue';
    }
    try {
      const res = prepareStep(resolveTaskDir(ctx.cwd, slug), step, {
        packageRoot: ctx.packageRoot,
        homeDir: ctx.homeDir,
      });
      ctx.write(`Prepared ${step} -> ${res.briefPath}`);
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'continue';
  }

  if (cmd === '/run') {
    const slug = args[0];
    if (!slug) {
      ctx.write('Usage: /run <slug> [step|--all]');
      return 'continue';
    }
    const taskDir = resolveTaskDir(ctx.cwd, slug);
    const ac = new AbortController();
    const onSigint = (): void => ac.abort();
    process.on('SIGINT', onSigint);
    try {
      if (args[1] === '--all') {
        const res = await withSpinner(
          `Running autonomous DAG waves for ${slug}`,
          () =>
            runUntilGate(taskDir, {
              packageRoot: ctx.packageRoot,
              homeDir: ctx.homeDir,
              cwd: ctx.cwd,
              signal: ac.signal,
            }),
          { ...(ctx.input ? { input: ctx.input } : {}), ...(ctx.output ? { output: ctx.output } : {}) },
        );
        ctx.write(
          `[${res.status.toUpperCase()}] ${res.waves} wave(s), ${res.results.length} step(s), $${res.totals.costUsd.toFixed(4)}`,
        );
        if (res.gateSteps.length > 0) {
          ctx.write(
            `Waiting human gate(s): ${res.gateSteps.join(', ')} (approve with: /approve ${slug} ${res.gateSteps[0]})`,
          );
        }
        for (const d of res.dissents) ctx.write(`  [DISSENT] ${d}`);
        return 'continue';
      }

      let step = args[1];
      const st = getRunStatus(taskDir, { packageRoot: ctx.packageRoot, homeDir: ctx.homeDir });
      if (!step) {
        step = st.readySteps[0];
        if (!step) {
          ctx.write(`No ready steps for "${slug}". Run /status ${slug} or /dag ${slug} to inspect.`);
          return 'continue';
        }
      }
      const snapStep = st.steps[step];
      const expectedSelection: ExpectedStepSelection = {
        runId: st.runId,
        ...(snapStep
          ? {
              ver: snapStep.ver,
              status: snapStep.status,
              attempts: snapStep.attempts,
            }
          : {}),
      };
      const res = await withSpinner(
        `Running ${slug}/${step}`,
        () =>
          runStepAsync(taskDir, step, {
            packageRoot: ctx.packageRoot,
            homeDir: ctx.homeDir,
            cwd: ctx.cwd,
            signal: ac.signal,
            expectedSelection,
          }),
        { ...(ctx.input ? { input: ctx.input } : {}), ...(ctx.output ? { output: ctx.output } : {}) },
      );
      ctx.write(`[${res.status.toUpperCase()}] ${res.stepId} (${res.durationMs}ms)`);
      if (res.reportPath) ctx.write(`Report: ${res.reportPath}`);
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
    return 'continue';
  }

  if (cmd === '/dag') {
    const slug = args[0];
    if (!slug) {
      ctx.write('Usage: /dag <slug>');
      return 'continue';
    }
    try {
      const status = getRunStatus(resolveTaskDir(ctx.cwd, slug), {
        packageRoot: ctx.packageRoot,
        homeDir: ctx.homeDir,
      });
      const st = createStyle(Boolean(ctx.output?.isTTY));
      const entries = Object.entries(status.steps);
      const settled = entries.filter(([, s]) => s.status === 'done' || s.status === 'skipped').length;
      const readySet = new Set(status.readySteps);
      ctx.write(
        `DAG: ${slug} (${status.workflow}) — ${settled}/${entries.length} settled · $${status.totals.costUsd.toFixed(4)}`,
      );
      for (const [id, info] of entries) {
        const badge =
          info.status === 'done'
            ? st.green('[DONE] ')
            : info.status === 'failed'
              ? st.red('[FAIL] ')
              : info.status === 'skipped'
                ? st.dim('[SKIP] ')
                : readySet.has(id)
                  ? st.cyan('[READY]')
                  : st.yellow('[PEND] ');
        const extra = info.approvedBy ? ` (approvedBy:${info.approvedBy})` : '';
        ctx.write(`  ${badge} ${id.padEnd(16)} attempts=${info.attempts}${extra}`);
      }
      if (status.dissents.length > 0) {
        for (const d of status.dissents) ctx.write(`  ${st.yellow('[DISSENT]')} ${d}`);
      }
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'continue';
  }

  if (cmd === '/board') {
    const slug = args[0];
    if (!slug) {
      ctx.write('Usage: /board <slug>');
      return 'continue';
    }
    const boardPath = path.join(resolveTaskDir(ctx.cwd, slug), 'board.md');
    if (!fs.existsSync(boardPath)) {
      ctx.write(`No board.md found for "${slug}".`);
      return 'continue';
    }
    const st = createStyle(Boolean(ctx.output?.isTTY));
    for (const line of fs.readFileSync(boardPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.includes('DISSENT') || line.includes('OBJECTION')) ctx.write(st.yellow(line));
      else if (line.includes('DECISION') || line.includes('CONTRACT')) ctx.write(st.green(line));
      else ctx.write(line);
    }
    return 'continue';
  }

  if (cmd === '/logs') {
    const slug = args[0];
    if (!slug) {
      ctx.write('Usage: /logs <slug> [step]');
      return 'continue';
    }
    const taskDir = resolveTaskDir(ctx.cwd, slug);
    if (!fs.existsSync(taskDir)) {
      ctx.write(`Task directory not found: ${taskDir}`);
      return 'continue';
    }
    const step = args[1];
    if (!step) {
      const files = fs
        .readdirSync(taskDir)
        .filter((f) => f.endsWith('-report.md') || f.endsWith('.log'))
        .sort();
      ctx.write(files.length > 0 ? `Available logs/reports:\n  ${files.join('\n  ')}` : 'No logs or reports yet.');
      return 'continue';
    }
    const candidates = [
      path.join(taskDir, `${step}-report.md`),
      path.join(taskDir, `${step}.log`),
      path.join(taskDir, `${step}.md`),
    ];
    const target = candidates.find((p) => fs.existsSync(p));
    if (!target) {
      ctx.write(`No log or report found for step "${step}".`);
      return 'continue';
    }
    const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/).slice(-60);
    ctx.write(`=== ${path.basename(target)} ===`);
    for (const l of lines) ctx.write(l);
    return 'continue';
  }

  if (cmd === '/stats') {
    const stats = collectRunStats(ctx.cwd);
    ctx.write(
      `SDLC Stats: ${stats.totalRuns} run(s) (${stats.completedRuns} completed) · ${stats.totalInputTokens + stats.totalOutputTokens} tokens · $${stats.totalCostUsd.toFixed(4)} · ${stats.totalSendbacks} sendback(s)`,
    );
    for (const r of stats.runs) {
      ctx.write(
        `  - ${r.slug.padEnd(20)} [${r.workflow}] ${r.doneSteps}/${r.totalSteps} steps · $${r.costUsd.toFixed(4)}`,
      );
    }
    return 'continue';
  }

  if (cmd === '/init') {
    ctx.write('Step 1/3: Installing sdlc-kit skills & commands for detected agents...');
    const installRes = runInstall({
      homeDir: ctx.homeDir,
      cwd: ctx.cwd,
      packageRoot: ctx.packageRoot,
      targets: ['project'],
    });
    for (const a of installRes.actions) ctx.write(`  - ${a}`);
    const globalRes = runInstall({ homeDir: ctx.homeDir, cwd: ctx.cwd, packageRoot: ctx.packageRoot });
    for (const a of globalRes.actions) ctx.write(`  - ${a}`);

    ctx.write('\nStep 2/3: Launching team setup...');
    try {
      await runTeamSetup({ cwd: ctx.cwd, homeDir: ctx.homeDir, write: ctx.write });
    } catch (err) {
      if (err instanceof SetupCancelledError) ctx.write('Team setup skipped.');
      else ctx.write(`Team setup error: ${err instanceof Error ? err.message : String(err)}`);
    }

    ctx.write('\nStep 3/3: Running sdlc-kit --doctor...');
    const doc = runDoctor({ cwd: ctx.cwd, homeDir: ctx.homeDir, packageRoot: ctx.packageRoot });
    ctx.write(`Summary: ${doc.okCount} ok, ${doc.warnCount} warning(s)`);
    return 'continue';
  }

  if (cmd === '/approve') {
    const slug = args[0];
    const step = args[1];
    if (!slug || !step) {
      ctx.write('Usage: /approve <slug> <step>');
      return 'continue';
    }
    try {
      const res = approveGate(resolveTaskDir(ctx.cwd, slug), step, {
        packageRoot: ctx.packageRoot,
        homeDir: ctx.homeDir,
      });
      if (!res.ok) {
        for (const err of res.errors) ctx.write(`  [ERROR] ${err}`);
        ctx.write(`Gate "${step}" NOT approved — fix validation errors first.`);
      } else {
        for (const d of res.dissents) ctx.write(`  [DISSENT] ${d}`);
        ctx.write(`[OK] Gate "${step}" approved by user.`);
      }
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'continue';
  }

  if (cmd === '/rerun') {
    const slug = args[0];
    const step = args[1];
    if (!slug || !step) {
      ctx.write('Usage: /rerun <slug> <step> [reason]');
      return 'continue';
    }
    const reason = args.slice(2).join(' ') || undefined;
    try {
      const res = rerunFromStep(resolveTaskDir(ctx.cwd, slug), step, {
        packageRoot: ctx.packageRoot,
        homeDir: ctx.homeDir,
        ...(reason ? { reason } : {}),
      });
      ctx.write(`Reset steps: ${res.resetSteps.join(', ')}`);
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'continue';
  }

  if (cmd === '/ask') {
    const promptText = args.join(' ').trim();
    if (!promptText) {
      ctx.write('Usage: /ask <prompt>');
      return 'continue';
    }
    const roster = loadRoster(ctx.cwd, ctx.homeDir, [], undefined, ctx.cwd);
    const lead = roster?.get('tech-lead');
    if (!lead?.cli || lead.enabled === false) {
      ctx.write('No enabled tech-lead CLI configured. Run /team first.');
      return 'continue';
    }
    let spec: ReturnType<typeof buildDispatchCommand>;
    try {
      spec = buildDispatchCommand({
        cli: lead.cli,
        ...(lead.model ? { model: lead.model } : {}),
        ...(lead.effort ? { effort: lead.effort } : {}),
        mode: 'read-only',
        prompt: promptText,
        jsonOutput: false,
      });
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
      return 'continue';
    }
    const ac = new AbortController();
    const onSigint = (): void => ac.abort();
    process.on('SIGINT', onSigint);
    try {
      const out = await withSpinner(
        `Asking ${lead.cli} (${lead.model ?? 'default'})`,
        () => {
          const resolved = resolveSpawnCommand(spec.command, spec.args, spec.env);
          return runProcess(resolved.command, resolved.args, {
            cwd: ctx.cwd,
            ...(spec.env ? { env: spec.env } : {}),
            ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
            timeoutMs: 60_000,
            signal: ac.signal,
          });
        },
        { ...(ctx.input ? { input: ctx.input } : {}), ...(ctx.output ? { output: ctx.output } : {}) },
      );
      ctx.write(out.output.trim() || `(no output, exit=${out.status ?? 1})`);
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
    return 'continue';
  }

  if (cmd === '/check') {
    const slug = args[0];
    if (!slug) {
      ctx.write('Usage: /check <slug>');
      return 'continue';
    }
    const report = checkRun(resolveTaskDir(ctx.cwd, slug), {
      packageRoot: ctx.packageRoot,
      homeDir: ctx.homeDir,
    });
    for (const err of report.errors) ctx.write(`  [ERROR] ${err}`);
    for (const warning of report.warnings) ctx.write(`  [WARN] ${warning}`);
    for (const strike of report.strikes) ctx.write(`  [STRIKE] ${strike}`);
    for (const dissent of report.dissents) ctx.write(`  [DISSENT] ${dissent}`);
    ctx.write(
      `Summary: ${report.errors.length} error(s), ${report.strikes.length} strike(s), ${report.dissents.length} dissent(s)${report.warnings.length > 0 ? `, ${report.warnings.length} warning(s)` : ''}`,
    );
    return 'continue';
  }

  if (cmd === '/install') {
    try {
      const parsed = parseArgs(args);
      if (parsed.help || parsed.version) {
        ctx.write('Usage: /install [--claude|--codex|--antigravity|--all|--local|--project] [--dry-run] [--uninstall]');
        return 'continue';
      }
      const res = runInstall({
        homeDir: ctx.homeDir,
        cwd: ctx.cwd,
        packageRoot: ctx.packageRoot,
        targets: parsed.targets,
        dryRun: parsed.dryRun,
        uninstall: parsed.uninstall,
        optimize: parsed.optimize,
        includeOrchestrator: parsed.includeOrchestrator,
        force: parsed.force,
      });
      ctx.write(`sdlc-kit (Install) targets: ${res.targets.join(', ')}`);
      for (const action of res.actions) ctx.write(`  - ${action}`);
      for (const warn of res.warnings) ctx.write(`  ! ${warn}`);
    } catch (err) {
      ctx.write(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 'continue';
  }

  const wf = getAppSlashCommands(ctx.packageRoot).find((c) => c.kind === 'workflow' && c.command === cmd);
  if (wf) {
    ctx.write(`${wf.command} — ${wf.description}`);
    if (wf.usage) ctx.write(`Usage: ${wf.usage}`);
    return 'continue';
  }

  ctx.write(`Unknown command "${cmd}". Type /help or / to see available commands.`);
  return 'continue';
}

/**
 * Launch the interactive `sdlc-kit` CLI cockpit (banner + live `/` slash command prompt).
 * Resolves to the exit code: 1 when a non-interactive (piped) session ran a failing command, else 0.
 */
export async function runAppShell(opts: AppShellOptions = {}): Promise<number> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const homeDir = opts.homeDir ?? os.homedir();
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const baseWrite = opts.write ?? ((line: string) => console.log(line));
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const commands = getAppSlashCommands(packageRoot);
  let sessionFailed = false;
  const write = (line: string): void => {
    if (FAILURE_LINE.test(line)) sessionFailed = true;
    baseWrite(line);
  };

  const ctx: AppShellContext = {
    cwd,
    homeDir,
    packageRoot,
    write,
    bannerInfo: () => collectBannerInfo(cwd, homeDir, packageRoot),
    input,
    output,
  };
  const interactive = isInteractiveTty(input, output);

  const maxW = Math.min(96, Math.max(50, (output.columns ?? 80) - 2));
  write(renderAppBanner(ctx.bannerInfo(), Boolean(output.isTTY), maxW));
  write('Type / for slash commands, /help for reference, or /exit to quit.\n');

  const historyPath = path.join(homeDir, '.sdlc-kit', 'history');
  const history: string[] = [];
  try {
    if (fs.existsSync(historyPath)) {
      const saved = fs
        .readFileSync(historyPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      history.push(...saved.slice(-200));
    }
  } catch {
    // ignore unreadable history
  }
  const newHistory: string[] = [];
  let pipedLines: string[] | undefined;

  const nextLine =
    opts.readLine ??
    (async (): Promise<string | null> => {
      if (isInteractiveTty(input, output)) {
        return readInteractiveLine({
          prompt: 'sdlc-kit › ',
          commands,
          history,
          input,
          output,
        });
      }
      if (!pipedLines) {
        let raw = '';
        try {
          raw = fs.readFileSync(0, 'utf8');
        } catch {
          raw = '';
        }
        pipedLines = raw.split(/\r?\n/);
      }
      if (pipedLines.length === 0) return null;
      const item = pipedLines.shift();
      return item === undefined ? null : item;
    });

  if (!interactive) {
    ctx.prompt = async (question: string): Promise<string> => {
      const answer = await nextLine();
      if (answer === null) throw new SetupCancelledError();
      baseWrite(`${question}${answer}`);
      return answer;
    };
  }

  while (true) {
    const raw = await nextLine();
    if (raw === null) break;
    const trimmed = raw.trim();
    // Only slash commands are remembered; free-text prompts may contain secrets.
    // `/ask` keeps only the command name: its argument is free text.
    const remembered = /^\/ask(\s|$)/i.test(trimmed) ? '/ask' : trimmed;
    if (trimmed.startsWith('/') && history[history.length - 1] !== remembered) {
      history.push(remembered);
      newHistory.push(remembered);
      if (history.length > 200) history.shift();
    }
    const action = await executeShellCommand(raw, ctx);
    if (action === 'exit') break;
  }

  try {
    if (newHistory.length > 0) {
      // Merge with what other sessions saved meanwhile instead of overwriting it.
      let onDisk: string[] = [];
      try {
        onDisk = fs
          .readFileSync(historyPath, 'utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
      } catch {
        // no history yet
      }
      const merged = [...onDisk, ...newHistory].filter((l, i, all) => all[i - 1] !== l);
      fs.mkdirSync(path.dirname(historyPath), { recursive: true });
      fs.writeFileSync(historyPath, `${merged.slice(-200).join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(historyPath, 0o600);
    }
  } catch {
    // ignore history write errors on read-only homes
  }

  write('Goodbye!');
  return sessionFailed && !interactive ? 1 : 0;
}
