import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from './fs-utils.js';
import {
  AGENT_FILES,
  ANTIGRAVITY_SKILLS_DIR,
  COMMAND_FILES,
  DEFAULT_PACKAGE_ROOT,
  LOCAL_PROMPT_NAME,
  loadManifest,
  type Manifest,
  PRE_RENAME_LOCAL_PROMPT_NAME,
  PROJECT_GITIGNORE_ENTRIES,
  readPackageVersion,
  type SettingsRecord,
  SKILL_NAMES,
  saveManifest,
  sha256,
} from './manifest.js';

export { type DoctorCheck, type DoctorResult, runDoctor } from './doctor.js';
export { AGENT_FILES, COMMAND_FILES, DEFAULT_PACKAGE_ROOT, SKILL_NAMES } from './manifest.js';

export type Target =
  'claude' | 'codex' | 'antigravity' | 'cursor' | 'opencode' | 'copilot' | 'gemini' | 'local' | 'project';
type CommandTarget = 'claude' | 'cursor' | 'opencode' | 'copilot' | 'gemini';

export interface InstallerOptions {
  targets: Target[];
  optimize: boolean;
  includeOrchestrator: boolean;
  dryRun: boolean;
  uninstall: boolean;
  doctor: boolean;
  checkRun?: string;
  inspect?: boolean;
  initRun?: string;
  workflow?: string;
  prepareStep?: { dir: string; step: string };
  runStep?: { dir: string; step: string };
  timeout?: number;
  skipRoles?: string[];
  runAll?: string;
  approveGate?: { dir: string; step: string };
  worktreeSetup?: string;
  worktreeClean?: string;
  stats?: boolean;
  baseline?: boolean;
  mcp?: boolean;
  audit?: boolean | string;
  issues?: boolean | string;
  repo?: string;
  label?: string;
  milestone?: string;
  assignee?: string;
  search?: string;
  state?: 'open' | 'closed' | 'all';
  limit?: number;
  pick?: boolean;
  rerunFrom?: { dir: string; step: string };
  from?: string;
  reason?: string;
  checkPaths?: string;
  role?: string;
  base?: string;
  runStatus?: string;
  setupTeam?: boolean;
  detectClis?: boolean;
  global?: boolean;
  noProbe?: boolean;
  refresh?: boolean;
  slashPalette?: boolean;
  app?: boolean;
  install?: boolean;
  json?: boolean;
  force: boolean;
  help: boolean;
  version: boolean;
}

export interface RunOptions {
  homeDir?: string;
  cwd?: string;
  packageRoot?: string;
  targets?: Target[];
  dryRun?: boolean;
  uninstall?: boolean;
  optimize?: boolean;
  includeOrchestrator?: boolean;
  force?: boolean;
}

export interface RunResult {
  targets: Target[];
  actions: string[];
  warnings: string[];
}

interface ClaudeSettings {
  model?: string;
  env?: Record<string, string>;
  statusLine?: { type: string; command: string };
  [key: string]: unknown;
}

interface Context {
  homeDir: string;
  packageRoot: string;
  dryRun: boolean;
  force: boolean;
  actions: string[];
  warnings: string[];
  manifest: Manifest;
  /** Set when a kept statusLine setting still points at the managed statusline script. */
  keepStatuslineScript?: boolean;
}

// Pre-0.2.0 unprefixed names; removed on install/uninstall when still unmodified.
const LEGACY_COMMAND_FILES = COMMAND_FILES.map((f) => f.replace(/^sdlc-/, ''));

// Claude Code built-in slash commands/skills our command names must never equal.
export const RESERVED_COMMAND_NAMES = [
  'clear',
  'code-review',
  'compact',
  'config',
  'help',
  'init',
  'loop',
  'review',
  'run',
  'schedule',
  'security-review',
  'ship',
  'simplify',
  'steward',
];

// Agents with a custom slash-command directory that accepts our markdown commands.
const COMMAND_DIRS: Record<CommandTarget, string[]> = {
  claude: ['.claude', 'commands'],
  cursor: ['.cursor', 'commands'],
  opencode: ['.config', 'opencode', 'commands'],
  copilot: ['.copilot', 'commands'],
  gemini: ['.gemini', 'commands'],
};

// Command dirs used by earlier releases; managed files there are migrated away.
const LEGACY_COMMAND_DIRS: Partial<Record<CommandTarget, string[]>> = {
  opencode: ['.config', 'opencode', 'command'],
};

// Codex removed custom prompts (~/.codex/prompts); commands install as explicit-only skills.
const CODEX_LEGACY_PROMPT_DIR = ['.codex', 'prompts'];
const CODEX_SKILLS_DIR = ['.codex', 'skills'];
const CODEX_EXPLICIT_POLICY = 'policy:\n  allow_implicit_invocation: false\n';

function skillFromCommand(markdown: string, name: string, sigil: '$' | '/', extraFront: string): string {
  const text = markdown.replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const front = m?.[1] ?? '';
  const body = m?.[2] ?? text;
  const description = front.match(/^description:\s*(.+)$/m)?.[1] ?? `"${name}"`;
  let converted = body.replace(/`\$ARGUMENTS`/g, "the user's request").replace(/\$ARGUMENTS/g, "the user's request");
  if (sigil === '$') converted = converted.replace(/(^|[\s`(])\/(sdlc-[a-z-]+)/g, '$1$$$2');
  return (
    `---\nname: ${name}\ndescription: ${description}\n${extraFront}---\n\n` +
    `Invoked explicitly as \`${sigil}${name}\`; the user's request is the text after it.\n\n` +
    converted.replace(/^\n+/, '')
  );
}

/** Convert a slash-command markdown file into a Codex SKILL.md invoked as `$<name>`. */
export function codexSkillFromCommand(markdown: string, name: string): string {
  return skillFromCommand(markdown, name, '$', '');
}

/** Convert a slash-command markdown file into an Antigravity SKILL.md invoked as `/<name>`. */
export function antigravitySkillFromCommand(markdown: string, name: string): string {
  return skillFromCommand(markdown, name, '/', 'disable-model-invocation: true\n');
}

/** Convert a slash-command markdown file into a Gemini CLI custom command (TOML, `{{args}}`). */
export function geminiCommandFromCommand(markdown: string, name: string): string {
  const text = markdown.replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const front = m?.[1] ?? '';
  const body = m?.[2] ?? text;
  const raw = front.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? name;
  const description = raw.replace(/^(["'])([\s\S]*)\1$/, '$2');
  const prompt = body
    .replace(/^\n+/, '')
    .replace(/`\$ARGUMENTS`|\$ARGUMENTS/g, '{{args}}')
    .replace(/\\/g, '\\\\')
    .replace(/"""/g, '""\\"');
  return `description = ${JSON.stringify(description)}\nprompt = """\n${prompt}"""\n`;
}

const CLAUDE_OPTIMIZE_ENV: Record<string, string> = {
  CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet',
  CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
  ENABLE_TOOL_SEARCH: 'auto:5',
  CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '70',
  BASH_MAX_OUTPUT_LENGTH: '15000',
  MAX_MCP_OUTPUT_TOKENS: '10000',
};

// Pre-TypeScript installs used a bash statusline; uninstall must still clean it up.
const LEGACY_STATUSLINE_FILE = 'statusline-command.sh';
const LEGACY_STATUSLINE_COMMAND = 'bash ~/.claude/statusline-command.sh';
const STATUSLINE_FILE = 'sdlc-kit-statusline.mjs';
// 0.1.0 shipped under the name agent-sdlc; installs made then are migrated on the next run.
const PRE_RENAME_STATUSLINE_FILE = 'agent-sdlc-statusline.mjs';

function statuslineCommand(homeDir: string, file: string = STATUSLINE_FILE): string {
  return `node "${path.join(homeDir, '.claude', file)}"`;
}

/**
 * Parse CLI arguments into installer options.
 */
export function parseArgs(argv: string[]): InstallerOptions {
  const targets = new Set<Target>();
  let optimize = false;
  let includeOrchestrator = true;
  let dryRun = false;
  let uninstall = false;
  let doctor = false;
  let checkRun: string | undefined;
  let inspect: boolean | undefined;
  let initRun: string | undefined;
  let workflow: string | undefined;
  let prepareStep: { dir: string; step: string } | undefined;
  let runStep: { dir: string; step: string } | undefined;
  let runAll: string | undefined;
  let approveGate: { dir: string; step: string } | undefined;
  let worktreeSetup: string | undefined;
  let worktreeClean: string | undefined;
  let stats: boolean | undefined;
  let baseline: boolean | undefined;
  let mcp: boolean | undefined;
  let audit: boolean | string | undefined;
  let issues: boolean | string | undefined;
  let repo: string | undefined;
  let label: string | undefined;
  let milestone: string | undefined;
  let assignee: string | undefined;
  let search: string | undefined;
  let state: 'open' | 'closed' | 'all' | undefined;
  let limit: number | undefined;
  let pick: boolean | undefined;
  let rerunFrom: { dir: string; step: string } | undefined;
  let from: string | undefined;
  let reason: string | undefined;
  let checkPaths: string | undefined;
  let role: string | undefined;
  let timeout: number | undefined;
  let skipRoles: string[] | undefined;
  let base: string | undefined;
  let runStatus: string | undefined;
  let setupTeam: boolean | undefined;
  let detectClis: boolean | undefined;
  let global: boolean | undefined;
  let noProbe: boolean | undefined;
  let refresh: boolean | undefined;
  let slashPalette: boolean | undefined;
  let app: boolean | undefined;
  let install: boolean | undefined;
  let json: boolean | undefined;
  let force = false;
  let help = false;
  let version = false;

  let i = 0;
  const takeValue = (flag: string): string => {
    const val = argv[++i];
    if (!val || /^-{1,2}[A-Za-z][A-Za-z0-9-]*$/.test(val)) {
      throw new Error(`${flag} requires a value`);
    }
    return val;
  };

  for (i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--claude':
        targets.add('claude');
        break;
      case '--codex':
        targets.add('codex');
        break;
      case '--antigravity':
        targets.add('antigravity');
        break;
      case '--cursor':
        targets.add('cursor');
        break;
      case '--opencode':
        targets.add('opencode');
        break;
      case '--copilot':
        targets.add('copilot');
        break;
      case '--gemini':
        targets.add('gemini');
        break;
      case '--local':
        targets.add('local');
        break;
      case '--project':
      case '-p':
        targets.add('project');
        break;
      case 'team':
      case '/team':
      case '--setup-team':
        setupTeam = true;
        break;
      case 'refresh':
      case '/refresh':
      case '--refresh':
        setupTeam = true;
        refresh = true;
        break;
      case 'clis':
      case '/clis':
      case '--detect-clis':
        detectClis = true;
        break;
      case 'doctor':
      case '/doctor':
      case '--doctor':
        doctor = true;
        break;
      case 'inspect':
      case '/inspect':
      case '--inspect':
        inspect = true;
        break;
      case '/':
      case 'commands':
      case '/commands':
      case '/help':
        slashPalette = true;
        break;
      case 'app':
      case 'shell':
      case '--app':
        app = true;
        break;
      case 'install':
      case '--install':
        install = true;
        break;
      case '--global':
      case '-g':
        global = true;
        break;
      case '--all':
        targets.add('claude');
        targets.add('codex');
        targets.add('antigravity');
        targets.add('cursor');
        targets.add('opencode');
        targets.add('copilot');
        targets.add('gemini');
        targets.add('local');
        break;
      case '--optimize':
        optimize = true;
        break;
      case '--no-orchestrator':
        includeOrchestrator = false;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--uninstall':
        uninstall = true;
        break;
      case '--check-run': {
        const dir = argv[++i];
        if (!dir || dir.startsWith('--')) {
          throw new Error('--check-run requires a task directory');
        }
        checkRun = dir;
        break;
      }
      case '--init-run':
        initRun = takeValue('--init-run');
        break;
      case '--workflow':
        workflow = takeValue('--workflow');
        break;
      case '--prepare-step':
        prepareStep = { dir: takeValue('--prepare-step'), step: takeValue('--prepare-step <dir> <step>') };
        break;
      case '--run-step':
        runStep = { dir: takeValue('--run-step'), step: takeValue('--run-step <dir> <step>') };
        break;
      case '--run-all':
        runAll = takeValue('--run-all');
        break;
      case '--approve-gate':
        approveGate = { dir: takeValue('--approve-gate'), step: takeValue('--approve-gate <dir> <step>') };
        break;
      case '--worktree-setup':
        worktreeSetup = takeValue('--worktree-setup');
        break;
      case '--worktree-clean':
        worktreeClean = takeValue('--worktree-clean');
        break;
      case 'stats':
      case '/stats':
      case '--stats':
        stats = true;
        break;
      case 'baseline':
      case '--baseline':
        baseline = true;
        break;
      case 'mcp':
      case '--mcp':
        mcp = true;
        break;
      case 'audit':
      case '/audit':
      case '--audit': {
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          audit = next;
          i += 1;
        } else {
          audit = true;
        }
        break;
      }
      case 'issues':
      case '/issues':
      case '--issues': {
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          issues = next;
          i += 1;
        } else {
          issues = true;
        }
        break;
      }
      case '--repo':
        repo = takeValue('--repo');
        break;
      case '--label':
        label = takeValue('--label');
        break;
      case '--milestone':
        milestone = takeValue('--milestone');
        break;
      case '--assignee':
        assignee = takeValue('--assignee');
        break;
      case '--search':
        search = takeValue('--search');
        break;
      case '--state': {
        const s = takeValue('--state').toLowerCase();
        if (s !== 'open' && s !== 'closed' && s !== 'all') {
          throw new Error('--state must be open, closed, or all');
        }
        state = s;
        break;
      }
      case '--limit': {
        const rawLimit = takeValue('--limit');
        const n = /^\d+$/.test(rawLimit) ? Number.parseInt(rawLimit, 10) : Number.NaN;
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error('--limit must be a positive integer');
        }
        limit = n;
        break;
      }
      case '--pick':
        pick = true;
        break;
      case '--json':
        json = true;
        break;
      case '--rerun-from':
        rerunFrom = { dir: takeValue('--rerun-from'), step: takeValue('--rerun-from <dir> <step>') };
        break;
      case '--from':
        from = takeValue('--from');
        break;
      case '--reason':
        reason = takeValue('--reason');
        break;
      case '--check-paths':
        checkPaths = takeValue('--check-paths');
        break;
      case '--role':
        role = takeValue('--role');
        break;
      case '--skip-role': {
        const names = takeValue('--skip-role')
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean);
        if (names.length === 0) throw new Error('--skip-role requires a comma-separated list of roles');
        skipRoles = names;
        break;
      }
      case '--timeout': {
        const n = Number(takeValue('--timeout'));
        if (!Number.isInteger(n) || n < 1 || n > 3600) {
          throw new Error('--timeout must be an integer number of seconds between 1 and 3600');
        }
        timeout = n;
        break;
      }
      case '--base':
        base = takeValue('--base');
        break;
      case '--run-status':
        runStatus = takeValue('--run-status');
        break;
      case '--no-probe':
        noProbe = true;
        break;
      case '--force':
        force = true;
        break;
      case '-h':
      case '--help':
        help = true;
        break;
      case '-v':
      case '--version':
        version = true;
        break;
      default:
        throw new Error(`Unknown flag: ${arg}. Run with --help to see valid options.`);
    }
  }

  const primaries: Array<[string, boolean]> = [
    ['--check-run', checkRun !== undefined],
    ['--inspect', inspect !== undefined],
    ['--init-run', initRun !== undefined],
    ['--prepare-step', prepareStep !== undefined],
    ['--run-step', runStep !== undefined],
    ['--run-all', runAll !== undefined],
    ['--approve-gate', approveGate !== undefined],
    ['--worktree-setup', worktreeSetup !== undefined],
    ['--worktree-clean', worktreeClean !== undefined],
    ['--rerun-from', rerunFrom !== undefined],
    ['--check-paths', checkPaths !== undefined],
    ['--run-status', runStatus !== undefined],
    ['--setup-team', setupTeam !== undefined],
    ['--doctor', doctor],
  ];
  const chosen = primaries.filter(([, on]) => on).map(([name]) => name);
  if (chosen.length > 1) {
    throw new Error(`Conflicting actions: ${chosen.join(', ')}. Run one at a time.`);
  }
  const dryRunUnsupported = [
    '--init-run',
    '--run-step',
    '--run-all',
    '--approve-gate',
    '--worktree-setup',
    '--worktree-clean',
    '--rerun-from',
    '--prepare-step',
  ].find((f) => chosen[0] === f);
  if (dryRun && dryRunUnsupported) {
    throw new Error(`--dry-run is not supported with ${dryRunUnsupported}`);
  }
  if (global && targets.has('project') && setupTeam !== undefined) {
    throw new Error('Choose either -g/--global or -p/--project, not both');
  }

  if (workflow !== undefined && initRun === undefined) {
    throw new Error('--workflow requires --init-run <dir>');
  }
  if (from !== undefined && rerunFrom === undefined) {
    throw new Error('--from requires --rerun-from <dir> <step>');
  }
  if (reason !== undefined && rerunFrom === undefined && approveGate === undefined) {
    throw new Error('--reason requires --rerun-from <dir> <step> or --approve-gate <dir> <step>');
  }
  if (
    role !== undefined &&
    checkPaths === undefined &&
    worktreeSetup === undefined &&
    worktreeClean === undefined &&
    runStep === undefined &&
    setupTeam === undefined
  ) {
    throw new Error('--role requires --check-paths, --worktree-setup, --worktree-clean, --run-step, or --setup-team');
  }
  if (skipRoles !== undefined && initRun === undefined) {
    throw new Error('--skip-role requires --init-run <dir>');
  }
  if (timeout !== undefined && runStep === undefined && runAll === undefined) {
    throw new Error('--timeout requires --run-step <dir> <step> or --run-all <dir>');
  }
  if (base !== undefined && checkPaths === undefined && worktreeSetup === undefined) {
    throw new Error('--base requires --check-paths <wt> or --worktree-setup <dir>');
  }
  if (
    repo !== undefined &&
    audit === undefined &&
    issues === undefined &&
    initRun === undefined &&
    worktreeSetup === undefined &&
    worktreeClean === undefined &&
    checkPaths === undefined
  ) {
    throw new Error('--repo requires audit, issues, --init-run, --worktree-setup, --worktree-clean or --check-paths');
  }
  if (
    (label !== undefined ||
      milestone !== undefined ||
      assignee !== undefined ||
      search !== undefined ||
      state !== undefined ||
      limit !== undefined ||
      pick !== undefined) &&
    issues === undefined
  ) {
    throw new Error('--label, --milestone, --assignee, --search, --state, --limit, and --pick require issues');
  }

  return {
    targets: [...targets],
    optimize,
    includeOrchestrator,
    dryRun,
    uninstall,
    doctor,
    ...(checkRun !== undefined ? { checkRun } : {}),
    ...(inspect !== undefined ? { inspect } : {}),
    ...(initRun !== undefined ? { initRun } : {}),
    ...(workflow !== undefined ? { workflow } : {}),
    ...(prepareStep !== undefined ? { prepareStep } : {}),
    ...(runStep !== undefined ? { runStep } : {}),
    ...(runAll !== undefined ? { runAll } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(skipRoles !== undefined ? { skipRoles } : {}),
    ...(approveGate !== undefined ? { approveGate } : {}),
    ...(worktreeSetup !== undefined ? { worktreeSetup } : {}),
    ...(worktreeClean !== undefined ? { worktreeClean } : {}),
    ...(stats !== undefined ? { stats } : {}),
    ...(baseline !== undefined ? { baseline } : {}),
    ...(mcp !== undefined ? { mcp } : {}),
    ...(audit !== undefined ? { audit } : {}),
    ...(issues !== undefined ? { issues } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(milestone !== undefined ? { milestone } : {}),
    ...(assignee !== undefined ? { assignee } : {}),
    ...(search !== undefined ? { search } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(pick !== undefined ? { pick } : {}),
    ...(rerunFrom !== undefined ? { rerunFrom } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(checkPaths !== undefined ? { checkPaths } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(base !== undefined ? { base } : {}),
    ...(runStatus !== undefined ? { runStatus } : {}),
    ...(setupTeam !== undefined ? { setupTeam } : {}),
    ...(detectClis !== undefined ? { detectClis } : {}),
    ...(global !== undefined ? { global } : {}),
    ...(noProbe !== undefined ? { noProbe } : {}),
    ...(refresh !== undefined ? { refresh } : {}),
    ...(slashPalette !== undefined ? { slashPalette } : {}),
    ...(app !== undefined ? { app } : {}),
    ...(install !== undefined ? { install } : {}),
    ...(json !== undefined ? { json } : {}),
    force,
    help,
    version,
  };
}

/**
 * Auto-detect installed AI agent directories under homeDir.
 * Falls back to ['antigravity'] (~/.agents/skills) when none are found.
 */
// ~/.agents is shared: a Codex/OpenCode install creates ~/.agents/skills with only our skills,
// which must not make detection believe Antigravity is present.
function hasForeignAgentsDir(homeDir: string): boolean {
  const dir = path.join(homeDir, '.agents');
  if (!fs.existsSync(dir)) return false;
  const kit = new Set<string>(SKILL_NAMES);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return true;
  }
  return entries.some((entry) => {
    if (entry !== 'skills') return true;
    try {
      return fs.readdirSync(path.join(dir, 'skills')).some((n) => !kit.has(n));
    } catch {
      return true;
    }
  });
}

export function detectTargets(homeDir: string = os.homedir()): Target[] {
  const detected: Target[] = [];
  if (fs.existsSync(path.join(homeDir, '.claude'))) detected.push('claude');
  if (fs.existsSync(path.join(homeDir, '.codex'))) detected.push('codex');
  if (hasForeignAgentsDir(homeDir) || fs.existsSync(path.join(homeDir, '.gemini'))) {
    detected.push('antigravity');
  }
  if (
    fs.existsSync(path.join(homeDir, '.gemini', 'commands')) ||
    fs.existsSync(path.join(homeDir, '.gemini', 'GEMINI.md'))
  ) {
    detected.push('gemini');
  }
  if (fs.existsSync(path.join(homeDir, '.cursor'))) detected.push('cursor');
  if (fs.existsSync(path.join(homeDir, '.config', 'opencode'))) detected.push('opencode');
  if (fs.existsSync(path.join(homeDir, '.copilot'))) detected.push('copilot');
  return detected.length > 0 ? detected : ['antigravity'];
}

/** Describe why `dst` cannot be written (a file where a directory is needed, or the reverse). */
function destinationConflict(dst: string): string | null {
  let dir = path.dirname(dst);
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(dir)) {
      return fs.statSync(dir).isDirectory() ? destinationEntryConflict(dst) : `${dir} is not a directory`;
    }
    dir = path.dirname(dir);
  }
  return destinationEntryConflict(dst);
}

function destinationEntryConflict(dst: string): string | null {
  return fs.existsSync(dst) && fs.statSync(dst).isDirectory() ? `${dst} is a directory` : null;
}

/** Copy a managed file unless it exists with content we did not write (unless --force). */
function installManagedFile(ctx: Context, src: string, dst: string): boolean {
  const conflict = destinationConflict(dst);
  if (conflict) {
    ctx.warnings.push(`Skipped ${dst}: ${conflict}`);
    return false;
  }
  const srcHash = sha256(src);
  if (fs.existsSync(dst)) {
    const cur = sha256(dst);
    if (cur !== srcHash && cur !== ctx.manifest.files[dst] && !ctx.force) {
      ctx.warnings.push(`Skipped ${dst}: exists and was not installed by sdlc-kit (use --force to overwrite)`);
      return false;
    }
  }
  copyFileAction(src, dst, ctx.dryRun, ctx.actions);
  ctx.manifest.files[dst] = srcHash;
  return true;
}

/** Write generated content to a managed file, with the same ownership rules as installManagedFile. */
function installManagedContent(ctx: Context, content: string, dst: string): boolean {
  const conflict = destinationConflict(dst);
  if (conflict) {
    ctx.warnings.push(`Skipped ${dst}: ${conflict}`);
    return false;
  }
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  if (fs.existsSync(dst)) {
    const cur = sha256(dst);
    if (cur !== hash && cur !== ctx.manifest.files[dst] && !ctx.force) {
      ctx.warnings.push(`Skipped ${dst}: exists and was not installed by sdlc-kit (use --force to overwrite)`);
      return false;
    }
  }
  if (!ctx.dryRun) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, content, 'utf8');
  }
  ctx.actions.push(`${ctx.dryRun ? '[dry-run] ' : ''}install ${dst}`);
  ctx.manifest.files[dst] = hash;
  return true;
}

/** Remove a managed file only if it is still exactly what we installed. */
function uninstallManagedFile(ctx: Context, src: string | null, dst: string): void {
  if (!fs.existsSync(dst)) {
    delete ctx.manifest.files[dst];
    return;
  }
  const cur = sha256(dst);
  if (cur === ctx.manifest.files[dst] || (src && cur === sha256(src)) || ctx.force) {
    removePathAction(dst, ctx.dryRun, ctx.actions);
    delete ctx.manifest.files[dst];
  } else {
    ctx.warnings.push(`Kept ${dst}: modified since install (use --force to remove)`);
  }
}

// Remove a file we installed under an old name. Never touches files absent from the
// manifest (user-owned), and ignores --force so a same-named user command is safe.
function removeLegacyManagedFile(ctx: Context, dst: string): void {
  const recorded = ctx.manifest.files[dst];
  if (recorded === undefined) return;
  if (!fs.existsSync(dst)) {
    delete ctx.manifest.files[dst];
  } else if (sha256(dst) === recorded) {
    removePathAction(dst, ctx.dryRun, ctx.actions);
    delete ctx.manifest.files[dst];
  } else {
    ctx.warnings.push(`Kept ${dst}: modified since install (old command name; remove manually)`);
  }
}

function listFiles(dir: string, base: string = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

function removeEmptyDirs(dir: string, dryRun: boolean): void {
  if (dryRun || !fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirs(path.join(dir, entry.name), dryRun);
  }
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

function copyFileAction(src: string, dst: string, dryRun: boolean, actions: string[]): void {
  if (!dryRun) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  actions.push(`${dryRun ? '[dry-run] ' : ''}install ${dst}`);
}

function removePathAction(targetPath: string, dryRun: boolean, actions: string[]): void {
  if (!fs.existsSync(targetPath)) return;
  if (!dryRun) {
    fs.rmSync(targetPath, { recursive: true, force: true });
  }
  actions.push(`${dryRun ? '[dry-run] ' : ''}remove ${targetPath}`);
}

function installSkillsToDir(ctx: Context, skillsRoot: string, skillNames: string[]): void {
  for (const name of skillNames) {
    const srcDir = path.join(ctx.packageRoot, 'skills', name);
    const dstDir = path.join(skillsRoot, name);
    const current = new Set<string>();
    for (const rel of listFiles(srcDir)) {
      const dst = path.join(dstDir, rel);
      current.add(dst);
      installManagedFile(ctx, path.join(srcDir, rel), dst);
    }
    // Prune files from older versions that we installed and the user never edited.
    for (const [file, hash] of Object.entries(ctx.manifest.files)) {
      if (!file.startsWith(dstDir + path.sep) || current.has(file)) continue;
      if (!fs.existsSync(file)) {
        delete ctx.manifest.files[file];
      } else if (sha256(file) === hash) {
        removePathAction(file, ctx.dryRun, ctx.actions);
        delete ctx.manifest.files[file];
      }
    }
  }
}

function uninstallSkillsFromDir(ctx: Context, skillsRoot: string): void {
  for (const name of SKILL_NAMES) {
    const srcDir = path.join(ctx.packageRoot, 'skills', name);
    const dstDir = path.join(skillsRoot, name);
    for (const rel of listFiles(srcDir)) {
      uninstallManagedFile(ctx, path.join(srcDir, rel), path.join(dstDir, rel));
    }
    for (const file of Object.keys(ctx.manifest.files)) {
      if (file.startsWith(dstDir + path.sep)) uninstallManagedFile(ctx, null, file);
    }
    removeEmptyDirs(dstDir, ctx.dryRun);
  }
}

// Migration cleanup of old kit copies must never act on --force: a same-named user file
// (for example an orchestrator skill the user keeps) is not ours to delete.
function migrateSkillsAway(ctx: Context, skillsRoot: string): void {
  const force = ctx.force;
  ctx.force = false;
  try {
    uninstallSkillsFromDir(ctx, skillsRoot);
  } finally {
    ctx.force = force;
  }
}

function applyClaudeOptimize(ctx: Context): void {
  const claudeDir = path.join(ctx.homeDir, '.claude');
  const settingsPath = path.join(claudeDir, 'settings.json');
  const backupPath = path.join(claudeDir, 'settings.json.sdlc-kit.bak');
  const preRenameBackupPath = path.join(claudeDir, 'settings.json.agent-sdlc.bak');
  const statuslineSrc = path.join(ctx.packageRoot, 'dist', 'lib', 'statusline.js');
  const statuslineDst = path.join(claudeDir, STATUSLINE_FILE);
  const { dryRun, actions, warnings } = ctx;

  let settings: ClaudeSettings = {};
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    try {
      settings = JSON.parse(raw) as ClaudeSettings;
    } catch {
      warnings.push(`Skipped --optimize on ${settingsPath}: existing file is not valid JSON.`);
      return;
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      warnings.push(`Skipped --optimize on ${settingsPath}: existing file is not a JSON object.`);
      return;
    }
    if (!fs.existsSync(backupPath) && !fs.existsSync(preRenameBackupPath)) {
      if (!dryRun) {
        fs.writeFileSync(backupPath, raw, 'utf8');
      }
      actions.push(`${dryRun ? '[dry-run] ' : ''}backup ${backupPath}`);
    }
  }

  // Record only what we add, so --uninstall can revert exactly that and nothing else.
  const rec: SettingsRecord = ctx.manifest.settings ?? { model: false, env: [], statusLine: false };

  if (settings.model === undefined) {
    settings.model = 'opusplan';
    rec.model = true;
  } else if (settings.model !== 'opusplan' && !rec.model) {
    warnings.push(`Kept existing model "${settings.model}" (opusplan recommended; set it manually to opt in).`);
  }

  if (!settings.env) {
    settings.env = {};
  }
  const env: Record<string, string> = settings.env;
  for (const [key, value] of Object.entries(CLAUDE_OPTIMIZE_ENV)) {
    if (env[key] === undefined) {
      env[key] = value;
      if (!rec.env.includes(key)) rec.env.push(key);
    }
  }

  const statuslineInstalled = installManagedFile(ctx, statuslineSrc, statuslineDst);
  uninstallManagedFile(ctx, null, path.join(claudeDir, PRE_RENAME_STATUSLINE_FILE));
  if (
    statuslineInstalled &&
    rec.statusLine &&
    settings.statusLine?.command === statuslineCommand(ctx.homeDir, PRE_RENAME_STATUSLINE_FILE)
  ) {
    settings.statusLine.command = statuslineCommand(ctx.homeDir);
  }
  if (!settings.statusLine && statuslineInstalled) {
    settings.statusLine = {
      type: 'command',
      command: statuslineCommand(ctx.homeDir),
    };
    rec.statusLine = true;
  }

  ctx.manifest.settings = rec;
  if (!dryRun) {
    fs.mkdirSync(claudeDir, { recursive: true });
    writeFileAtomic(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  }
  actions.push(`${dryRun ? '[dry-run] ' : ''}optimize ${settingsPath}`);
}

/** Undo only the settings keys that --optimize added and the user has not changed since. */
function revertClaudeOptimize(ctx: Context): void {
  const rec = ctx.manifest.settings;
  if (!rec) return;
  const settingsPath = path.join(ctx.homeDir, '.claude', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    let settings: ClaudeSettings;
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as ClaudeSettings;
    } catch {
      ctx.warnings.push(`Could not revert --optimize in ${settingsPath}: not valid JSON.`);
      return;
    }
    if (rec.model && settings.model === 'opusplan') delete settings.model;
    for (const key of rec.env) {
      if (settings.env && settings.env[key] === CLAUDE_OPTIMIZE_ENV[key]) delete settings.env[key];
    }
    if (settings.env && Object.keys(settings.env).length === 0) delete settings.env;
    const slCommand = settings.statusLine?.command;
    const slExtraKeys = Object.keys(settings.statusLine ?? {}).filter((k) => k !== 'type' && k !== 'command');
    if (rec.statusLine && slExtraKeys.length > 0) {
      ctx.warnings.push(`Kept statusLine in ${settingsPath}: it has user-added keys (${slExtraKeys.join(', ')}).`);
      ctx.keepStatuslineScript = true;
    } else if (
      rec.statusLine &&
      (slCommand === statuslineCommand(ctx.homeDir) ||
        slCommand === statuslineCommand(ctx.homeDir, PRE_RENAME_STATUSLINE_FILE) ||
        slCommand === LEGACY_STATUSLINE_COMMAND)
    ) {
      delete settings.statusLine;
    }
    if (!ctx.dryRun) {
      writeFileAtomic(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    }
    ctx.actions.push(`${ctx.dryRun ? '[dry-run] ' : ''}revert optimize ${settingsPath}`);
    for (const suffix of ['sdlc-kit', 'agent-sdlc']) {
      const backup = `${settingsPath}.${suffix}.bak`;
      if (fs.existsSync(backup)) ctx.warnings.push(`Left ${backup} in place (original pre-optimize copy).`);
    }
  }
  ctx.manifest.settings = null;
}

function scaffoldProject(
  cwd: string,
  packageRoot: string,
  dryRun: boolean,
  actions: string[],
  warnings: string[],
): void {
  const projectTemplateDir = path.join(packageRoot, 'templates', 'project');
  const mappings: Array<[string, string]> = [
    ['docs/INDEX.md', 'docs/INDEX.md'],
    ['docs/adr/TEMPLATE.md', 'docs/adr/TEMPLATE.md'],
    ['docs/plans/.gitkeep', 'docs/plans/.gitkeep'],
    ['.github/PULL_REQUEST_TEMPLATE.md', '.github/PULL_REQUEST_TEMPLATE.md'],
    ['AGENTS.md', 'AGENTS.md'],
    ['CLAUDE.md', 'CLAUDE.md'],
  ];

  for (const [relSrc, relDst] of mappings) {
    const src = path.join(projectTemplateDir, relSrc);
    const dst = path.join(cwd, relDst);
    if (fs.existsSync(dst)) {
      warnings.push(`Skipped existing ${relDst}`);
      continue;
    }
    copyFileAction(src, dst, dryRun, actions);
  }

  const gitignorePath = path.join(cwd, '.gitignore');
  const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = PROJECT_GITIGNORE_ENTRIES.filter((entry) => !lines.has(entry));

  if (missing.length > 0) {
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    const block = `${prefix}${missing.join('\n')}\n`;
    if (!dryRun) {
      fs.writeFileSync(gitignorePath, existing + block, 'utf8');
    }
    actions.push(`${dryRun ? '[dry-run] ' : ''}update ${gitignorePath} (+${missing.length} entries)`);
  }
}

const SHARED_SKILL_TARGETS = ['codex', 'antigravity', 'opencode', 'copilot', 'gemini'] as const;

function isSharedSkillTargetInstalled(
  homeDir: string,
  target: (typeof SHARED_SKILL_TARGETS)[number],
  manifest: Manifest,
): boolean {
  // Only kit-recorded files count; a user's own same-named command must not pin shared skills.
  const owned = (file: string): boolean => fs.existsSync(file) && manifest.files[file] !== undefined;
  const name = (f: string): string => f.replace(/\.md$/, '');
  if (target === 'codex') {
    return COMMAND_FILES.some((f) => owned(path.join(homeDir, ...CODEX_SKILLS_DIR, name(f), 'SKILL.md')));
  }
  if (target === 'antigravity') {
    return COMMAND_FILES.some((f) => owned(path.join(homeDir, ...ANTIGRAVITY_SKILLS_DIR, name(f), 'SKILL.md')));
  }
  if (target === 'gemini') {
    return COMMAND_FILES.some((f) => owned(path.join(homeDir, ...COMMAND_DIRS.gemini, `${name(f)}.toml`)));
  }
  const dir = target === 'copilot' ? COMMAND_DIRS.copilot : COMMAND_DIRS.opencode;
  return COMMAND_FILES.some((f) => owned(path.join(homeDir, ...dir, f)));
}

/**
 * Execute install or uninstall across requested targets.
 */
export function runInstall(options: RunOptions = {}): RunResult {
  const homeDir = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  const packageRoot = options.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const dryRun = Boolean(options.dryRun);
  const uninstall = Boolean(options.uninstall);
  const optimize = Boolean(options.optimize);
  const includeOrchestrator = options.includeOrchestrator ?? true;

  const targets: Target[] = options.targets && options.targets.length > 0 ? options.targets : detectTargets(homeDir);
  // A bare uninstall must also remove a local-prompt install, which detection cannot see.
  if (
    uninstall &&
    !(options.targets && options.targets.length > 0) &&
    !targets.includes('local') &&
    fs.existsSync(path.join(homeDir, LOCAL_PROMPT_NAME))
  ) {
    targets.push('local');
  }

  const skillNames = includeOrchestrator ? SKILL_NAMES : ['sdlc-workflow'];
  const ctx: Context = {
    homeDir,
    packageRoot,
    dryRun,
    force: Boolean(options.force),
    actions: [],
    warnings: [],
    manifest: loadManifest(homeDir),
  };
  const { actions, warnings } = ctx;
  const seenSkillDirs = new Set<string>();

  if (optimize && !uninstall && !targets.includes('claude')) {
    warnings.push('--optimize only applies to --claude (ignored).');
  }

  const sharedSkillsDir = path.join(homeDir, '.agents', 'skills');
  const addSkillsOnce = (dir: string): void => {
    if (seenSkillDirs.has(dir)) return;
    seenSkillDirs.add(dir);
    if (uninstall) {
      if (dir === sharedSkillsDir) {
        const remaining = SHARED_SKILL_TARGETS.filter(
          (t) => !targets.includes(t) && isSharedSkillTargetInstalled(homeDir, t, ctx.manifest),
        );
        if (remaining.length > 0) {
          warnings.push(`Kept ${dir}: still used by ${remaining.join(', ')}`);
          return;
        }
      }
      uninstallSkillsFromDir(ctx, dir);
    } else {
      installSkillsToDir(ctx, dir, skillNames);
    }
  };

  const syncCommands = (target: CommandTarget): void => {
    const cmdDir = path.join(homeDir, ...COMMAND_DIRS[target]);
    for (const old of LEGACY_COMMAND_FILES) {
      removeLegacyManagedFile(ctx, path.join(cmdDir, old));
    }
    const legacyDir = LEGACY_COMMAND_DIRS[target];
    if (legacyDir) {
      for (const old of [...LEGACY_COMMAND_FILES, ...COMMAND_FILES]) {
        removeLegacyManagedFile(ctx, path.join(homeDir, ...legacyDir, old));
      }
    }
    for (const cmd of COMMAND_FILES) {
      const src = path.join(packageRoot, 'commands', cmd);
      const dst = path.join(cmdDir, cmd);
      if (uninstall) {
        uninstallManagedFile(ctx, src, dst);
      } else {
        installManagedFile(ctx, src, dst);
      }
    }
  };

  const syncGeminiCommands = (): void => {
    const cmdDir = path.join(homeDir, ...COMMAND_DIRS.gemini);
    for (const cmd of COMMAND_FILES) {
      // 0.17.0 and earlier wrote markdown, which Gemini CLI never loads; migrate it away.
      removeLegacyManagedFile(ctx, path.join(cmdDir, cmd));
      const name = cmd.replace(/\.md$/, '');
      const dst = path.join(cmdDir, `${name}.toml`);
      if (uninstall) {
        uninstallManagedFile(ctx, null, dst);
      } else {
        const src = fs.readFileSync(path.join(packageRoot, 'commands', cmd), 'utf8');
        installManagedContent(ctx, geminiCommandFromCommand(src, name), dst);
      }
    }
  };

  const syncAgents = (): void => {
    const agentDir = path.join(homeDir, '.claude', 'agents');
    for (const agent of AGENT_FILES) {
      const src = path.join(packageRoot, 'agents', agent);
      const dst = path.join(agentDir, agent);
      if (uninstall) {
        uninstallManagedFile(ctx, src, dst);
      } else {
        installManagedFile(ctx, src, dst);
      }
    }
  };

  const syncCodexCommands = (): void => {
    const promptDir = path.join(homeDir, ...CODEX_LEGACY_PROMPT_DIR);
    for (const cmd of COMMAND_FILES) {
      removeLegacyManagedFile(ctx, path.join(promptDir, cmd));
    }
    syncCommandSkills(CODEX_SKILLS_DIR, (src, name) => [
      ['SKILL.md', codexSkillFromCommand(src, name)],
      [path.join('agents', 'openai.yaml'), CODEX_EXPLICIT_POLICY],
    ]);
  };

  const syncCommandSkills = (
    skillsDir: string[],
    render: (src: string, name: string) => Array<[string, string]>,
  ): void => {
    for (const cmd of COMMAND_FILES) {
      const name = cmd.replace(/\.md$/, '');
      const dir = path.join(homeDir, ...skillsDir, name);
      const src = fs.readFileSync(path.join(packageRoot, 'commands', cmd), 'utf8');
      const files = render(src, name);
      for (const [rel, content] of files) {
        const dst = path.join(dir, rel);
        if (uninstall) {
          uninstallManagedFile(ctx, null, dst);
        } else if (!installManagedContent(ctx, content, dst) && rel === 'SKILL.md') {
          // A user-owned SKILL.md stays untouched; do not attach our policy file to it.
          break;
        }
      }
      if (uninstall) removeEmptyDirs(dir, ctx.dryRun);
    }
  };

  for (const target of targets) {
    if (target === 'claude') {
      addSkillsOnce(path.join(homeDir, '.claude', 'skills'));
      syncCommands('claude');
      syncAgents();
      if (uninstall) {
        revertClaudeOptimize(ctx);
        if (ctx.keepStatuslineScript) {
          ctx.warnings.push(`Kept ${STATUSLINE_FILE}: the preserved statusLine setting still runs it.`);
        } else {
          uninstallManagedFile(
            ctx,
            path.join(packageRoot, 'dist', 'lib', 'statusline.js'),
            path.join(homeDir, '.claude', STATUSLINE_FILE),
          );
          uninstallManagedFile(ctx, null, path.join(homeDir, '.claude', PRE_RENAME_STATUSLINE_FILE));
          uninstallManagedFile(ctx, null, path.join(homeDir, '.claude', LEGACY_STATUSLINE_FILE));
        }
      } else if (optimize) {
        applyClaudeOptimize(ctx);
      }
    } else if (target === 'codex') {
      // Codex reads both ~/.codex/skills and ~/.agents/skills and lists a name found in
      // both twice, so shared skills live only in ~/.agents/skills (0.3.0 copies removed).
      migrateSkillsAway(ctx, path.join(homeDir, ...CODEX_SKILLS_DIR));
      addSkillsOnce(path.join(homeDir, '.agents', 'skills'));
      syncCodexCommands();
    } else if (target === 'antigravity') {
      addSkillsOnce(path.join(homeDir, '.agents', 'skills'));
      syncCommandSkills(ANTIGRAVITY_SKILLS_DIR, (src, name) => [['SKILL.md', antigravitySkillFromCommand(src, name)]]);
    } else if (target === 'cursor') {
      addSkillsOnce(path.join(homeDir, '.cursor', 'skills'));
      syncCommands('cursor');
    } else if (target === 'opencode') {
      // OpenCode also reads ~/.agents/skills; a copy in its own skills dir only duplicates
      // the same IDs, so shared skills live in ~/.agents/skills (0.4.0 copies removed).
      migrateSkillsAway(ctx, path.join(homeDir, '.config', 'opencode', 'skills'));
      addSkillsOnce(path.join(homeDir, '.agents', 'skills'));
      syncCommands('opencode');
    } else if (target === 'copilot') {
      addSkillsOnce(path.join(homeDir, '.agents', 'skills'));
      syncCommands('copilot');
    } else if (target === 'gemini') {
      addSkillsOnce(path.join(homeDir, '.agents', 'skills'));
      syncGeminiCommands();
    } else if (target === 'local') {
      const src = path.join(packageRoot, 'templates', 'local', 'LOCAL_PROMPT.md');
      const dst = path.join(homeDir, LOCAL_PROMPT_NAME);
      const preRenameDst = path.join(homeDir, PRE_RENAME_LOCAL_PROMPT_NAME);
      if (uninstall) {
        uninstallManagedFile(ctx, src, dst);
      } else {
        installManagedFile(ctx, src, dst);
      }
      uninstallManagedFile(ctx, src, preRenameDst);
    } else if (target === 'project') {
      if (uninstall) {
        warnings.push('--uninstall ignores --project to avoid deleting repository files.');
      } else {
        scaffoldProject(cwd, packageRoot, dryRun, actions, warnings);
      }
    }
  }

  saveManifest(homeDir, ctx.manifest, readPackageVersion(packageRoot), dryRun);
  return { targets, actions, warnings: [...new Set(warnings)] };
}
