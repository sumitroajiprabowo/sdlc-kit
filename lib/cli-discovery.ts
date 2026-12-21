import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from './proc.js';

export type CliId =
  | 'claude'
  | 'codex'
  | 'agy'
  | 'copilot'
  | 'opencode'
  | 'gemini'
  | 'aider'
  | 'goose'
  | 'cline'
  | 'roo'
  | 'plandex'
  | 'amp';
export type EffortMode = 'flag' | 'suffix' | 'none';

export interface CliSpec {
  id: CliId;
  label: string;
  binary: string;
  curatedModels: string[];
  resumeFlag: string;
}

export const CLI_SPECS: readonly CliSpec[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    binary: 'claude',
    curatedModels: ['opus', 'sonnet', 'haiku'],
    resumeFlag: '--resume',
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    binary: 'codex',
    curatedModels: ['gpt-5.4', 'gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5.4-mini', 'o3'],
    resumeFlag: 'resume',
  },
  {
    id: 'agy',
    label: 'Antigravity',
    binary: 'agy',
    curatedModels: [
      'claude-opus-5-5-high',
      'claude-sonnet-5-5-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-medium',
      'gemini-4-hydrogen-medium',
    ],
    resumeFlag: '--conversation',
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    binary: 'copilot',
    curatedModels: ['claude-sonnet-4.6', 'claude-opus-4.7', 'gpt-5.5', 'gpt-5.4', 'gpt-5.3-codex', 'gpt-5.4-mini'],
    resumeFlag: '--resume',
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    binary: 'opencode',
    curatedModels: ['opencode/deepseek-v4.1-flash-free', 'opencode/mimo-v2.6-flash-free', 'opencode/big-pickle'],
    resumeFlag: '--session',
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    binary: 'gemini',
    curatedModels: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'auto'],
    resumeFlag: '--resume',
  },
  {
    id: 'aider',
    label: 'Aider',
    binary: 'aider',
    curatedModels: ['claude-sonnet-4-6', 'gpt-5.4', 'gemini/gemini-2.5-pro', 'ollama/qwen2.5-coder'],
    resumeFlag: '--restore-chat-history',
  },
  {
    id: 'goose',
    label: 'Goose',
    binary: 'goose',
    curatedModels: ['claude-sonnet-4-6', 'gpt-5.4', 'gemini-2.5-pro'],
    resumeFlag: '--resume',
  },
  {
    id: 'cline',
    label: 'Cline CLI',
    binary: 'cline',
    curatedModels: ['claude-sonnet-4-6', 'claude-opus-4-6', 'gpt-5.4', 'gemini-2.5-pro'],
    resumeFlag: '--resume',
  },
  {
    id: 'roo',
    label: 'Roo Code CLI',
    binary: 'roo',
    curatedModels: ['claude-sonnet-4-6', 'gpt-5.4', 'gemini-2.5-pro'],
    resumeFlag: '--resume',
  },
  {
    id: 'plandex',
    label: 'Plandex',
    binary: 'plandex',
    curatedModels: ['daily-driver', 'reasoning', 'strong', 'fast', 'oss'],
    resumeFlag: 'continue',
  },
  {
    id: 'amp',
    label: 'Amp (Sourcegraph)',
    binary: 'amp',
    curatedModels: ['smart', 'rush', 'deep'],
    resumeFlag: 'threads',
  },
];

export interface DetectedCli {
  id: CliId;
  label: string;
  binary: string;
  available: boolean;
  binaryPath: string | null;
}

export interface ModelOption {
  id: string;
  label?: string;
  efforts: string[];
  defaultEffort?: string;
  effortMode: EffortMode;
}

export interface DiscoveredModels {
  models: string[];
  modelOptions: ModelOption[];
  source: 'cli' | 'cache' | 'curated+config' | 'curated';
}

export interface DetectedCliWithModels extends DetectedCli {
  models: string[];
  modelOptions: ModelOption[];
  modelSource: DiscoveredModels['source'] | null;
}

export interface ProbeResult {
  cli: CliId;
  model: string;
  effort?: string;
  ok: boolean;
  resumeSupported: boolean;
  output: string;
}

export interface DispatchCommandSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

const CANONICAL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export const AGY_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;

export function isKnownCliId(id: string): id is CliId {
  return CLI_SPECS.some((c) => c.id === id);
}

export function getCliSpec(cliId: CliId): CliSpec {
  const spec = CLI_SPECS.find((c) => c.id === cliId);
  if (!spec) throw new Error(`Unknown CLI: ${cliId}`);
  return spec;
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Resolve a binary name against PATH without invoking a shell.
 */
export function findExecutableInPath(
  binary: string,
  envPath: string = process.env.PATH ?? process.env.Path ?? '',
  platform: NodeJS.Platform = process.platform,
  pathExt: string = process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
): string | null {
  if (!envPath) return null;
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  const exts =
    platform === 'win32'
      ? [
          ...dedupe(
            pathExt
              .split(';')
              .filter(Boolean)
              .flatMap((e) => [e, e.toLowerCase()]),
          ),
          '',
        ]
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${binary}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (platform !== 'win32') {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // not present or not executable
      }
    }
  }
  return null;
}

/**
 * Detect which supported AI CLIs are installed on the current system PATH.
 */
export function detectSystemClis(
  opts: { envPath?: string; platform?: NodeJS.Platform; pathExt?: string } = {},
): DetectedCli[] {
  return CLI_SPECS.map((spec) => {
    const binaryPath = findExecutableInPath(spec.binary, opts.envPath, opts.platform, opts.pathExt);
    return {
      id: spec.id,
      label: spec.label,
      binary: spec.binary,
      available: binaryPath !== null,
      binaryPath,
    };
  });
}

/** Parse raw model IDs from `agy models` stdout. */
export function parseAgyModels(stdout: string): string[] {
  const models: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^fetching\b/i.test(line) || /^available\b/i.test(line)) continue;
    const token = line.split(/\s+/)[0];
    if (token && /^[a-z0-9][a-z0-9._:-]*$/i.test(token)) {
      models.push(token);
    }
  }
  return dedupe(models);
}

/** Group Antigravity model IDs by base family and collect exact suffix effort tiers. */
export function groupAgyModels(rawModels: string[]): ModelOption[] {
  const order: string[] = [];
  const groups = new Map<string, Set<string>>();

  for (const raw of rawModels) {
    const match = raw.match(AGY_SUFFIX_RE);
    const base = match ? raw.slice(0, match.index) : raw;
    if (!groups.has(base)) {
      groups.set(base, new Set());
      order.push(base);
    }
    if (match?.[1]) {
      groups.get(base)?.add(match[1]);
    }
  }

  return order.map((base) => {
    const tiers = groups.get(base) ?? new Set<string>();
    const efforts = CANONICAL_EFFORTS.filter((e) => tiers.has(e));
    if (efforts.length === 0) {
      return { id: base, efforts: [], effortMode: 'none' };
    }
    const defaultEffort = efforts.includes('medium') ? 'medium' : efforts[0];
    return {
      id: base,
      efforts: [...efforts],
      ...(defaultEffort ? { defaultEffort } : {}),
      effortMode: 'suffix',
    };
  });
}

/** Parse model IDs from `copilot help config` stdout under the `model` key. */
export function parseCopilotModels(stdout: string): string[] {
  const lines = stdout.split(/\r?\n/);
  let inModelSection = false;
  const models: string[] = [];

  for (const raw of lines) {
    if (!inModelSection) {
      if (/^\s*`model`:/i.test(raw)) {
        inModelSection = true;
      }
      continue;
    }
    if (/^\s*`[a-z0-9_.-]+`:/i.test(raw)) break;
    const match = raw.match(/^\s*-\s+"([^"]+)"/);
    if (match?.[1]) {
      models.push(match[1]);
    } else if (models.length > 0 && raw.trim() === '') {
      break;
    }
  }
  return dedupe(models);
}

/** Read default model from `~/.copilot/settings.json` (or `config.json`), ignoring line comments. */
export function readCopilotDefaultModel(homeDir: string = os.homedir()): string | null {
  for (const rel of ['settings.json', 'config.json']) {
    const file = path.join(homeDir, '.copilot', rel);
    if (!fs.existsSync(file)) continue;
    try {
      const cleaned = fs
        .readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith('//'))
        .join('\n');
      const parsed = JSON.parse(cleaned) as { model?: unknown };
      if (typeof parsed.model === 'string' && parsed.model.trim()) {
        return parsed.model.trim();
      }
    } catch {
      // unreadable or invalid JSON
    }
  }
  return null;
}

/** Parse `--effort` choices from `copilot --help` stdout. */
export function parseCopilotHelpEfforts(stdout: string): string[] {
  const match = stdout.match(/--effort[\s\S]{0,200}choices:\s*([^)]+)\)/i);
  if (match?.[1]) {
    const items = [...match[1].matchAll(/"([a-z0-9-]+)"/gi)].map((m) => m[1] ?? '').filter(Boolean);
    if (items.length > 0) return dedupe(items);
  }
  return ['low', 'medium', 'high', 'xhigh'];
}

/** Parse `--effort` choices from `claude --help` stdout. */
export function parseClaudeHelpEfforts(stdout: string): string[] {
  const match = stdout.match(/--effort\s+<level>[\s\S]{0,200}\(([^)]+)\)/i);
  if (match?.[1]) {
    const items = match[1]
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => (CANONICAL_EFFORTS as readonly string[]).includes(s));
    if (items.length > 0) return dedupe(items);
  }
  return ['low', 'medium', 'high', 'xhigh', 'max'];
}

/** Parse provider/model IDs from `opencode models` stdout. */
export function parseOpencodeModels(stdout: string): string[] {
  const models: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^[a-z0-9._-]+\/[a-z0-9._:-]+$/i.test(line)) {
      models.push(line);
    }
  }
  return dedupe(models);
}

/** Parse `- <model>` entries from `aider --list-models ""` stdout. */
export function parseAiderModels(stdout: string): string[] {
  const models: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const match = raw.match(/^\s*-\s+([a-z0-9._:/-]+)\s*$/i);
    if (match?.[1]) {
      models.push(match[1]);
      if (models.length >= 30) break;
    }
  }
  return dedupe(models);
}

/** Read default model from `~/.gemini/settings.json` (`model` string or `model.name`). */
export function readGeminiDefaultModel(homeDir: string = os.homedir()): string | null {
  try {
    const raw = fs.readFileSync(path.join(homeDir, '.gemini', 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw) as { model?: unknown };
    if (typeof parsed.model === 'string' && parsed.model.trim()) return parsed.model.trim();
    if (parsed.model && typeof parsed.model === 'object') {
      const name = (parsed.model as { name?: unknown }).name;
      if (typeof name === 'string' && name.trim()) return name.trim();
    }
  } catch {
    // missing or invalid ~/.gemini/settings.json
  }
  return null;
}

/** Read `GOOSE_MODEL:` from `~/.config/goose/config.yaml`. */
export function readGooseDefaultModel(homeDir: string = os.homedir()): string | null {
  try {
    const raw = fs.readFileSync(path.join(homeDir, '.config', 'goose', 'config.yaml'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^GOOSE_MODEL\s*:\s*["']?([^"'\s#]+)["']?/);
      if (match?.[1]) return match[1].trim();
    }
  } catch {
    // missing or unreadable goose config.yaml
  }
  return null;
}

/** Read concrete default model from `~/.claude/settings.json`, ignoring `opusplan`. */
export function readClaudeDefaultModel(homeDir: string = os.homedir()): string | null {
  try {
    const raw = fs.readFileSync(path.join(homeDir, '.claude', 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw) as { model?: unknown };
    if (typeof parsed.model === 'string') {
      const m = parsed.model.trim();
      if (m && m !== 'opusplan') return m;
    }
  } catch {
    // missing or invalid settings.json
  }
  return null;
}

/** Read top-level `model = "..."` from `~/.codex/config.toml`. */
export function readCodexDefaultModel(homeDir: string = os.homedir()): string | null {
  try {
    const raw = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) break;
      const match = trimmed.match(/^model\s*=\s*["']([^"']+)["']/);
      if (match?.[1]) return match[1].trim();
    }
  } catch {
    // missing or unreadable config.toml
  }
  return null;
}

export function claudeOptionForModel(id: string, cliEfforts: string[], label?: string): ModelOption {
  if (/fable/i.test(id)) {
    return {
      id,
      ...(label ? { label } : {}),
      efforts: ['max'],
      defaultEffort: 'max',
      effortMode: 'flag',
    };
  }
  if (/haiku/i.test(id)) {
    return {
      id,
      ...(label ? { label } : {}),
      efforts: [],
      effortMode: 'none',
    };
  }
  const defaultEffort = cliEfforts.includes('high') ? 'high' : cliEfforts[0];
  return {
    id,
    ...(label ? { label } : {}),
    efforts: [...cliEfforts],
    ...(defaultEffort ? { defaultEffort } : {}),
    effortMode: 'flag',
  };
}

/**
 * Read available Claude Code models (including Fable/Opus/Sonnet/Haiku) from local `~/.claude.json` caches.
 */
export function readClaudeLocalModels(
  homeDir: string = os.homedir(),
  cliEfforts: string[] = ['low', 'medium', 'high', 'xhigh', 'max'],
): DiscoveredModels {
  const labels = new Map<string, string>();
  const discoveredIds: string[] = [];

  const defaultModel = readClaudeDefaultModel(homeDir);
  if (defaultModel) discoveredIds.push(defaultModel);

  let foundCache = false;
  for (const rel of ['.claude.json', path.join('.claude', '.claude.json')]) {
    const file = path.join(homeDir, rel);
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        additionalModelOptionsCache?: Array<{ value?: unknown; label?: unknown }>;
        additionalModelCostsCache?: Record<string, unknown>;
      };
      if (Array.isArray(parsed.additionalModelOptionsCache)) {
        for (const item of parsed.additionalModelOptionsCache) {
          if (typeof item?.value !== 'string') continue;
          const cleanId = item.value.replace(/\[[^\]]+\]$/, '').trim();
          if (!cleanId) continue;
          foundCache = true;
          discoveredIds.push(cleanId);
          if (typeof item.label === 'string' && item.label.trim()) {
            labels.set(cleanId, item.label.trim());
          }
        }
      }
      if (parsed.additionalModelCostsCache && typeof parsed.additionalModelCostsCache === 'object') {
        const keys = Object.keys(parsed.additionalModelCostsCache).sort().reverse();
        if (keys.length > 0) foundCache = true;
        discoveredIds.push(...keys);
      }
    } catch {
      // ignore unreadable cache
    }
  }

  const baseAliases = CLI_SPECS.find((s) => s.id === 'claude')?.curatedModels ?? ['opus', 'sonnet', 'haiku'];
  const models = dedupe([...discoveredIds, ...baseAliases]);
  const modelOptions = models.map((id) => claudeOptionForModel(id, cliEfforts, labels.get(id)));
  const source: DiscoveredModels['source'] = foundCache ? 'cache' : defaultModel ? 'curated+config' : 'curated';

  return { models, modelOptions, source };
}

/**
 * Read visible Codex CLI models and exact supported reasoning levels from `~/.codex/models_cache.json`.
 */
export function readCodexModelsCache(homeDir: string = os.homedir()): DiscoveredModels {
  const cachePath = path.join(homeDir, '.codex', 'models_cache.json');
  const defaultModel = readCodexDefaultModel(homeDir);

  if (fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
        models?: Array<{
          slug?: unknown;
          display_name?: unknown;
          visibility?: unknown;
          default_reasoning_level?: unknown;
          supported_reasoning_levels?: Array<string | { effort?: unknown }>;
        }>;
      };
      if (Array.isArray(parsed.models)) {
        const options: ModelOption[] = [];
        for (const entry of parsed.models) {
          if (entry?.visibility === 'hide') continue;
          if (typeof entry?.slug !== 'string' || !entry.slug.trim()) continue;
          const id = entry.slug.trim();
          const rawLevels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [];
          const efforts = dedupe(
            rawLevels
              .map((lvl) => (typeof lvl === 'string' ? lvl : typeof lvl?.effort === 'string' ? lvl.effort : ''))
              .filter(Boolean),
          );
          const defEffort =
            typeof entry.default_reasoning_level === 'string' ? entry.default_reasoning_level.trim() : efforts[0];
          const label =
            typeof entry.display_name === 'string' && entry.display_name.trim() !== id
              ? entry.display_name.trim()
              : undefined;
          options.push({
            id,
            ...(label ? { label } : {}),
            efforts,
            ...(defEffort ? { defaultEffort: defEffort } : {}),
            effortMode: efforts.length > 0 ? 'flag' : 'none',
          });
        }
        if (options.length > 0) {
          if (defaultModel && !options.some((o) => o.id === defaultModel)) {
            options.unshift({
              id: defaultModel,
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'medium',
              effortMode: 'flag',
            });
          } else if (defaultModel) {
            const idx = options.findIndex((o) => o.id === defaultModel);
            if (idx > 0) {
              const [pinned] = options.splice(idx, 1);
              if (pinned) options.unshift(pinned);
            }
          }
          return {
            models: options.map((o) => o.id),
            modelOptions: options,
            source: 'cache',
          };
        }
      }
    } catch {
      // fall through to curated
    }
  }

  const base = CLI_SPECS.find((s) => s.id === 'codex')?.curatedModels ?? [];
  const models = defaultModel ? dedupe([defaultModel, ...base]) : [...base];
  return {
    models,
    modelOptions: models.map((id) => ({
      id,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      effortMode: 'flag',
    })),
    source: defaultModel ? 'curated+config' : 'curated',
  };
}

export function copilotOptionForModel(id: string, cliEfforts: string[]): ModelOption {
  if (/haiku|gpt-4\.1/i.test(id)) {
    return { id, efforts: [], effortMode: 'none' };
  }
  const defaultEffort = cliEfforts.includes('high') ? 'high' : cliEfforts[0];
  return {
    id,
    efforts: [...cliEfforts],
    ...(defaultEffort ? { defaultEffort } : {}),
    effortMode: 'flag',
  };
}

const CMD_META = /[()%!^"<>&|]/g;

/**
 * Escape one argument for a `.cmd`/`.bat` shim run through `cmd.exe`. cmd.exe has no `\"` escape,
 * so quote for the target program (MSVCRT rules), then caret-escape every metacharacter, twice,
 * because shims re-parse their arguments when forwarding `%*`. cmd cannot carry newlines.
 */
function quoteArgForCmd(arg: string): string {
  const quoted = `"${arg
    .replace(/\r?\n/g, ' ')
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')}"`;
  return quoted.replace(CMD_META, '^$&').replace(CMD_META, '^$&');
}

/**
 * Resolve a command and args for `spawn`/`spawnSync`, wrapping Windows `.cmd`/`.bat` shims
 * via `cmd.exe /d /s /c` with `windowsVerbatimArguments: true` to avoid `EINVAL` and `DEP0190`.
 */
export function resolveSpawnCommand(
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform !== 'win32') return { command, args };
  const hasSep = command.includes('/') || command.includes('\\') || path.isAbsolute(command);
  const envPath = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? '';
  const resolved = hasSep ? command : (findExecutableInPath(command, envPath, 'win32') ?? command);
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const comspec = env?.ComSpec ?? env?.COMSPEC ?? process.env.ComSpec ?? 'cmd.exe';
    const cmdLine = [`"${resolved}"`, ...args.map(quoteArgForCmd)].join(' ');
    return { command: comspec, args: ['/d', '/s', '/c', `"${cmdLine}"`], windowsVerbatimArguments: true };
  }
  return { command: resolved, args };
}

function runSubprocessText(
  command: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): { status: number | null; text: string } {
  const resolved = resolveSpawnCommand(command, args, env);
  const res = spawnSync(resolved.command, resolved.args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    ...(env ? { env } : {}),
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const text = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
  // A timed-out or failed spawn reports an error with a null/0 status; never treat it as success.
  return { status: res.error ? null : res.status, text };
}

async function runSubprocessTextAsync(
  command: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<{ status: number | null; text: string }> {
  const resolved = resolveSpawnCommand(command, args, env);
  const res = await runProcess(resolved.command, resolved.args, {
    timeoutMs,
    ...(env ? { env } : {}),
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return { status: res.status, text: res.output.trim() };
}

/**
 * Discover selectable models and per-model effort options for a given CLI.
 */
export function discoverModelsForCli(
  cliId: CliId,
  opts: { homeDir?: string; timeoutMs?: number; binaryPath?: string } = {},
): DiscoveredModels {
  const spec = getCliSpec(cliId);
  const cmd = opts.binaryPath ?? spec.binary;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const homeDir = opts.homeDir ?? os.homedir();

  if (cliId === 'agy') {
    const res = runSubprocessText(cmd, ['models'], timeoutMs);
    const parsed = res.status === 0 ? parseAgyModels(res.text) : [];
    const raw = parsed.length > 0 ? parsed : [...spec.curatedModels];
    const modelOptions = groupAgyModels(raw);
    return {
      models: modelOptions.map((o) => o.id),
      modelOptions,
      source: parsed.length > 0 ? 'cli' : 'curated',
    };
  }

  if (cliId === 'copilot') {
    const cfgRes = runSubprocessText(cmd, ['help', 'config'], timeoutMs);
    const helpRes = runSubprocessText(cmd, ['--help'], timeoutMs);
    const cliEfforts =
      helpRes.status === 0 ? parseCopilotHelpEfforts(helpRes.text) : ['low', 'medium', 'high', 'xhigh'];
    const parsed = cfgRes.status === 0 ? parseCopilotModels(cfgRes.text) : [];
    const baseModels = parsed.length > 0 ? parsed : [...spec.curatedModels];
    const copilotDefault = readCopilotDefaultModel(homeDir);
    const models =
      copilotDefault && baseModels.includes(copilotDefault)
        ? [copilotDefault, ...baseModels.filter((m) => m !== copilotDefault)]
        : baseModels;
    return {
      models,
      modelOptions: models.map((id) => copilotOptionForModel(id, cliEfforts)),
      source: parsed.length > 0 ? 'cli' : 'curated',
    };
  }

  if (cliId === 'opencode') {
    const res = runSubprocessText(cmd, ['models'], timeoutMs);
    const parsed = res.status === 0 ? parseOpencodeModels(res.text) : [];
    const models = parsed.length > 0 ? parsed : [...spec.curatedModels];
    return {
      models,
      modelOptions: models.map((id) => ({ id, efforts: [], effortMode: 'none' })),
      source: parsed.length > 0 ? 'cli' : 'curated',
    };
  }

  if (cliId === 'claude') {
    const helpRes = runSubprocessText(cmd, ['--help'], timeoutMs);
    const cliEfforts =
      helpRes.status === 0 ? parseClaudeHelpEfforts(helpRes.text) : ['low', 'medium', 'high', 'xhigh', 'max'];
    return readClaudeLocalModels(homeDir, cliEfforts);
  }

  if (cliId === 'codex') {
    return readCodexModelsCache(homeDir);
  }

  if (cliId === 'aider') {
    const res = runSubprocessText(cmd, ['--list-models', ''], Math.min(timeoutMs, 5000));
    const parsed = res.status === 0 ? parseAiderModels(res.text) : [];
    const models = parsed.length > 0 ? parsed : [...spec.curatedModels];
    return {
      models,
      modelOptions: models.map((id) => ({ id, efforts: [], effortMode: 'none' })),
      source: parsed.length > 0 ? 'cli' : 'curated',
    };
  }

  if (cliId === 'gemini') {
    const defModel = readGeminiDefaultModel(homeDir);
    const models = defModel ? dedupe([defModel, ...spec.curatedModels]) : [...spec.curatedModels];
    return {
      models,
      modelOptions: models.map((id) => ({ id, efforts: [], effortMode: 'none' })),
      source: defModel ? 'curated+config' : 'curated',
    };
  }

  if (cliId === 'goose') {
    const defModel = readGooseDefaultModel(homeDir);
    const models = defModel ? dedupe([defModel, ...spec.curatedModels]) : [...spec.curatedModels];
    return {
      models,
      modelOptions: models.map((id) => ({ id, efforts: [], effortMode: 'none' })),
      source: defModel ? 'curated+config' : 'curated',
    };
  }

  return {
    models: [...spec.curatedModels],
    modelOptions: spec.curatedModels.map((id) => ({ id, efforts: [], effortMode: 'none' })),
    source: 'curated',
  };
}

interface CliDiscoveryCache {
  updatedAt: number;
  homeDir: string;
  binarySignature: string;
  clis: DetectedCliWithModels[];
}

function readCliCache(
  cachePath: string,
  homeDir: string,
  binarySignature: string,
  ttlMs: number,
): DetectedCliWithModels[] | null {
  if (!fs.existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as CliDiscoveryCache;
    if (
      parsed &&
      typeof parsed.updatedAt === 'number' &&
      Date.now() - parsed.updatedAt <= ttlMs &&
      parsed.homeDir === homeDir &&
      parsed.binarySignature === binarySignature &&
      Array.isArray(parsed.clis)
    ) {
      return parsed.clis;
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function writeCliCache(
  cachePath: string,
  homeDir: string,
  binarySignature: string,
  clis: DetectedCliWithModels[],
): void {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const payload: CliDiscoveryCache = { updatedAt: Date.now(), homeDir, binarySignature, clis };
    fs.writeFileSync(cachePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  } catch {
    // ignore cache write errors on read-only homes
  }
}

/**
 * Detect installed CLIs and resolve available models and effort levels for each installed CLI.
 * When `useCache: true` and `!refresh`, reuses `~/.sdlc-kit/cli-cache.json` within `cacheTtlMs` (default 10m).
 */
export function detectClisWithModels(
  opts: {
    envPath?: string;
    platform?: NodeJS.Platform;
    pathExt?: string;
    homeDir?: string;
    timeoutMs?: number;
    useCache?: boolean;
    refresh?: boolean;
    cacheTtlMs?: number;
  } = {},
): DetectedCliWithModels[] {
  const detected = detectSystemClis(opts);
  const homeDir = opts.homeDir ?? os.homedir();
  const cachePath = path.join(homeDir, '.sdlc-kit', 'cli-cache.json');
  const binarySignature = detected.map((c) => `${c.id}:${c.binaryPath ?? ''}`).join('|');

  if (opts.useCache && !opts.refresh) {
    const cached = readCliCache(cachePath, homeDir, binarySignature, opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    if (cached) return cached;
  }

  const results = detected.map((cli) => {
    if (!cli.available) {
      return { ...cli, models: [], modelOptions: [], modelSource: null };
    }
    const discovered = discoverModelsForCli(cli.id, {
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(cli.binaryPath ? { binaryPath: cli.binaryPath } : {}),
    });
    return {
      ...cli,
      models: discovered.models,
      modelOptions: discovered.modelOptions,
      modelSource: discovered.source,
    };
  });

  if (opts.useCache) {
    writeCliCache(cachePath, homeDir, binarySignature, results);
  }
  return results;
}

/**
 * Build the read-only PONG probe command and arguments for a CLI+model(+effort) tuple.
 */
export function buildProbeCommand(cliId: CliId, model: string, effort?: string): { command: string; args: string[] } {
  const prompt = 'Reply with exactly PONG';
  switch (cliId) {
    case 'claude':
      return {
        command: 'claude',
        args: ['-p', '--model', model, ...(effort ? ['--effort', effort] : []), '--permission-mode', 'plan', prompt],
      };
    case 'codex':
      return {
        command: 'codex',
        args: [
          'exec',
          '-m',
          model,
          ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
          '-s',
          'read-only',
          prompt,
        ],
      };
    case 'agy':
      return { command: 'agy', args: ['--model', model, '--mode', 'plan', '-p', prompt] };
    case 'copilot':
      return {
        command: 'copilot',
        args: ['--model', model, ...(effort ? ['--effort', effort] : []), '--mode', 'plan', '-s', '-p', prompt],
      };
    case 'opencode':
      return { command: 'opencode', args: ['run', '-m', model, '--agent', 'plan', prompt] };
    case 'gemini':
      return { command: 'gemini', args: ['-m', model, '-p', prompt] };
    case 'aider':
      return {
        command: 'aider',
        args: ['--model', model, '--chat-mode', 'ask', '--no-auto-commits', '--no-git', '--message', prompt],
      };
    case 'goose':
      return { command: 'goose', args: ['run', '--no-session', '--text', prompt] };
    case 'cline':
      return { command: 'cline', args: ['--mode', 'plan', '-m', model, '-p', prompt] };
    case 'roo':
      return { command: 'roo', args: ['--mode', 'architect', '-p', prompt] };
    case 'plandex':
      return { command: 'plandex', args: ['chat', prompt] };
    case 'amp':
      return { command: 'amp', args: ['-x', prompt] };
  }
}

/**
 * Build a headless dispatch command (write or read-only, optional resume/effort) for any of the 12 CLIs or a custom CLI.
 * Never disables all permission checks; write mode only pre-approves edits where the CLI supports it.
 * Throws for read-only Amp, which has no read-only mode.
 */
export function buildDispatchCommand(opts: {
  cli: string;
  model?: string;
  effort?: string;
  mode: 'write' | 'read-only';
  prompt: string;
  sessionId?: string;
  jsonOutput?: boolean;
}): DispatchCommandSpec {
  const { cli, model, effort, mode, prompt, sessionId } = opts;
  const json = opts.jsonOutput ?? true;

  switch (cli) {
    case 'claude': {
      const args = ['-p'];
      if (sessionId) args.push('--resume', sessionId);
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      args.push('--permission-mode', mode === 'read-only' ? 'plan' : 'acceptEdits');
      if (json) args.push('--output-format', 'json');
      args.push(prompt);
      return { command: 'claude', args };
    }
    case 'codex': {
      const args = sessionId ? ['exec', 'resume', sessionId] : ['exec'];
      if (model) args.push('-m', model);
      if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
      if (sessionId) {
        args.push('-c', `sandbox_mode="${mode === 'read-only' ? 'read-only' : 'workspace-write'}"`);
      } else {
        args.push('-s', mode === 'read-only' ? 'read-only' : 'workspace-write');
      }
      // workspace-write blocks all sockets by default, so a write role (qa, frontend) cannot run
      // test suites that bind localhost. Read-only roles keep the default and get no network.
      if (mode !== 'read-only') args.push('-c', 'sandbox_workspace_write.network_access=true');
      if (json) args.push('--json');
      args.push(prompt);
      return { command: 'codex', args };
    }
    case 'agy': {
      const args: string[] = [];
      if (sessionId) args.push('--conversation', sessionId);
      if (model) args.push('--model', model);
      args.push('--mode', mode === 'read-only' ? 'plan' : 'accept-edits');
      // Headless accept-edits denies every shell command (even allowlisted ones)
      // because nothing can answer the review prompt; auto-approve for write roles only.
      if (mode !== 'read-only') args.push('--dangerously-skip-permissions');
      if (json) args.push('--output-format', 'json');
      args.push('-p', prompt);
      return { command: 'agy', args };
    }
    case 'copilot': {
      const args: string[] = [];
      if (sessionId) args.push(`--resume=${sessionId}`);
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      if (mode === 'read-only') args.push('--mode', 'plan');
      else args.push('--allow-tool=write');
      if (json) args.push('--output-format', 'json');
      args.push('-s', '-p', prompt);
      return { command: 'copilot', args };
    }
    case 'opencode': {
      const args = ['run'];
      if (model) args.push('-m', model);
      if (sessionId) args.push('--session', sessionId);
      if (mode === 'read-only') args.push('--agent', 'plan');
      if (json) args.push('--format', 'json');
      args.push(prompt);
      return { command: 'opencode', args };
    }
    case 'gemini': {
      // Headless runs deny anything that still needs approval; `plan` is avoided because it exits into YOLO.
      const args = ['--approval-mode', mode === 'read-only' ? 'default' : 'auto_edit'];
      if (sessionId) args.push('--resume', sessionId);
      if (model) args.push('-m', model);
      if (json) args.push('--output-format', 'json');
      args.push('-p', prompt);
      return { command: 'gemini', args };
    }
    case 'aider': {
      const args: string[] = [];
      if (model) args.push('--model', model);
      if (mode === 'read-only') args.push('--chat-mode', 'ask', '--no-auto-commits');
      else args.push('--yes');
      if (sessionId) args.push('--restore-chat-history');
      args.push('--message', prompt);
      return { command: 'aider', args };
    }
    case 'goose': {
      const args = ['run'];
      // `--resume` is a boolean switch; the session is selected separately.
      if (sessionId) args.push('--resume', '--session-id', sessionId);
      else args.push('--no-session');
      args.push('--text', prompt);
      // Always pin the mode so a read-only role never inherits a permissive GOOSE_MODE from the environment.
      const env = {
        ...process.env,
        GOOSE_MODE: mode === 'read-only' ? 'chat' : 'auto',
        ...(model ? { GOOSE_MODEL: model } : {}),
      };
      return { command: 'goose', args, env };
    }
    case 'cline': {
      const args = ['--mode', mode === 'read-only' ? 'plan' : 'act'];
      if (model) args.push('-m', model);
      if (sessionId) args.push('--resume', sessionId);
      args.push('-p', prompt);
      return { command: 'cline', args };
    }
    case 'roo': {
      const args = ['--mode', mode === 'read-only' ? 'architect' : 'code'];
      if (sessionId) args.push('--resume', sessionId);
      args.push('-p', prompt);
      return { command: 'roo', args };
    }
    case 'plandex': {
      return {
        command: 'plandex',
        args: sessionId ? ['continue', prompt] : [mode === 'read-only' ? 'chat' : 'tell', prompt],
      };
    }
    case 'amp': {
      if (mode === 'read-only') {
        throw new Error('Amp has no read-only mode; assign this read-only role to another CLI');
      }
      return {
        command: 'amp',
        args: sessionId ? ['threads', 'continue', sessionId, '-x', prompt] : ['-x', prompt],
      };
    }
    default:
      if (!path.isAbsolute(cli) && /[\\/]/.test(cli)) {
        throw new Error(`Custom CLI "${cli}" must be a command on PATH or an absolute path, not a relative path`);
      }
      return { command: cli, args: [prompt] };
  }
}

/**
 * Check whether the installed CLI supports its documented resume flag.
 */
export function checkResumeSupport(cliId: CliId, opts: { timeoutMs?: number; binaryPath?: string } = {}): boolean {
  const spec = getCliSpec(cliId);
  const cmd = opts.binaryPath ?? spec.binary;
  const helpArgs =
    cliId === 'codex' ? ['exec', '--help'] : cliId === 'opencode' || cliId === 'goose' ? ['run', '--help'] : ['--help'];
  const res = runSubprocessText(cmd, helpArgs, opts.timeoutMs ?? 5000);
  return res.text.includes(spec.resumeFlag);
}

/**
 * Run a one-line read-only PONG probe against a CLI+model(+effort) tuple synchronously.
 */
export function probeCliModel(
  cliId: CliId,
  model: string,
  opts: { timeoutMs?: number; binaryPath?: string; effort?: string } = {},
): ProbeResult {
  const { command, args } = buildProbeCommand(cliId, model, opts.effort);
  const cmd = opts.binaryPath ?? command;
  const env = cliId === 'goose' ? { ...process.env, GOOSE_MODE: 'chat', GOOSE_MODEL: model } : undefined;
  const res = runSubprocessText(cmd, args, opts.timeoutMs ?? 45000, env);
  const ok = res.status === 0 && /\bPONG\b/i.test(res.text);
  const resumeSupported = checkResumeSupport(cliId, opts);
  return {
    cli: cliId,
    model,
    ...(opts.effort ? { effort: opts.effort } : {}),
    ok,
    resumeSupported,
    output: res.text.split(/\r?\n/).slice(-5).join('\n'),
  };
}

/**
 * Async version of `probeCliModel` so interactive spinners can animate while probing.
 */
export async function probeCliModelAsync(
  cliId: CliId,
  model: string,
  opts: { timeoutMs?: number; binaryPath?: string; effort?: string } = {},
): Promise<ProbeResult> {
  const { command, args } = buildProbeCommand(cliId, model, opts.effort);
  const cmd = opts.binaryPath ?? command;
  const env = cliId === 'goose' ? { ...process.env, GOOSE_MODE: 'chat', GOOSE_MODEL: model } : undefined;
  const res = await runSubprocessTextAsync(cmd, args, opts.timeoutMs ?? 45000, env);
  const ok = res.status === 0 && /\bPONG\b/i.test(res.text);
  const resumeSupported = checkResumeSupport(cliId, opts);
  return {
    cli: cliId,
    model,
    ...(opts.effort ? { effort: opts.effort } : {}),
    ok,
    resumeSupported,
    output: res.text.split(/\r?\n/).slice(-5).join('\n'),
  };
}
