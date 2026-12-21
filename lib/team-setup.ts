import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  DEFAULT_ROLE_PATHS,
  findMissingRolePaths,
  findSeparationViolations,
  isReadOnlyRole,
  loadRoster,
  READ_ONLY_ROLES,
  type RosterRole,
} from './check-run.js';
import {
  AGY_SUFFIX_RE,
  type CliId,
  claudeOptionForModel,
  copilotOptionForModel,
  type DetectedCli,
  type DetectedCliWithModels,
  type DiscoveredModels,
  detectSystemClis,
  discoverModelsForCli,
  isKnownCliId,
  type ModelOption,
  type ProbeResult,
  probeCliModel,
  probeCliModelAsync,
} from './cli-discovery.js';
import { type ContextSummary, inspectContext } from './context-inspector.js';
import { writeFileAtomic } from './fs-utils.js';
import { COMMAND_FILES, DEFAULT_PACKAGE_ROOT } from './manifest.js';
import {
  isInteractiveTty,
  type SelectOption,
  SetupCancelledError,
  tuiConfirm,
  tuiSelect,
  tuiText,
  withSpinner,
} from './tui.js';

export * from './cli-discovery.js';
export { SetupCancelledError } from './tui.js';

export interface RoleDefinition {
  name: string;
  description: string;
  write: boolean;
  defaultEnabled: boolean;
  defaultPaths: string[];
}

export const DEFAULT_ROLES: readonly RoleDefinition[] = [
  {
    name: 'tech-lead',
    description: 'Orchestrator: plan, split, integrate',
    write: false,
    defaultEnabled: true,
    defaultPaths: [],
  },
  {
    name: 'backend',
    description: 'API, domain logic, DB, unit tests',
    write: true,
    defaultEnabled: true,
    defaultPaths: [],
  },
  { name: 'frontend', description: 'UI, 5 states, accessibility', write: true, defaultEnabled: true, defaultPaths: [] },
  {
    name: 'mobile',
    description: 'Mobile app (iOS/Android/cross-platform)',
    write: true,
    defaultEnabled: false,
    defaultPaths: [...(DEFAULT_ROLE_PATHS.mobile ?? [])],
  },
  {
    name: 'qa',
    description: 'SDET, test pyramid, new tests',
    write: true,
    defaultEnabled: true,
    defaultPaths: [...(DEFAULT_ROLE_PATHS.qa ?? [])],
  },
  {
    name: 'devops',
    description: 'CI/CD, IaC, release-plan',
    write: true,
    defaultEnabled: false,
    defaultPaths: [...(DEFAULT_ROLE_PATHS.devops ?? [])],
  },
  {
    name: 'security',
    description: 'AppSec, OWASP, secrets, deps (read-only)',
    write: false,
    defaultEnabled: true,
    defaultPaths: [],
  },
  {
    name: 'reviewer',
    description: 'Independent diff review (read-only)',
    write: false,
    defaultEnabled: true,
    defaultPaths: [],
  },
];

export const TEAM_SCHEMA_URL = 'https://unpkg.com/sdlc-kit/schemas/team.schema.json';

export interface TeamConfig {
  $schema?: string;
  version: 1;
  budget?: { maxCostUsd?: number };
  roles: Record<string, RosterRole & { resume?: boolean }>;
}

export interface TeamSetupOptions {
  cwd?: string;
  homeDir?: string;
  scope?: 'project' | 'global';
  role?: string;
  probe?: boolean;
  dryRun?: boolean;
  force?: boolean;
  refresh?: boolean;
  prompt?: (question: string) => Promise<string>;
  write?: (line: string) => void;
  detectClis?: () => DetectedCli[];
  discoverModels?: (cliId: CliId) => DiscoveredModels;
  probeModel?: (cliId: CliId, model: string, effort?: string) => ProbeResult;
  inspect?: (cwd: string) => ContextSummary;
}

export interface TeamSetupResult {
  targetPath: string;
  scope: 'project' | 'global';
  config: TeamConfig;
  violations: string[];
  probes: ProbeResult[];
  wrote: boolean;
}

function defaultCliForRole(role: RoleDefinition, available: DetectedCli[]): DetectedCli {
  const preference: Record<string, CliId[]> = {
    'tech-lead': ['claude', 'agy', 'copilot', 'codex', 'opencode'],
    backend: ['agy', 'codex', 'claude', 'copilot', 'opencode'],
    frontend: ['codex', 'agy', 'copilot', 'claude', 'opencode'],
    mobile: ['agy', 'claude', 'copilot', 'codex', 'opencode'],
    qa: ['opencode', 'codex', 'agy', 'copilot', 'claude'],
    devops: ['copilot', 'agy', 'claude', 'codex', 'opencode'],
    security: ['agy', 'claude', 'copilot', 'codex', 'opencode'],
    reviewer: ['codex', 'copilot', 'claude', 'agy', 'opencode'],
  };
  for (const id of Object.hasOwn(preference, role.name) ? (preference[role.name] ?? []) : []) {
    const found = available.find((c) => c.id === id);
    if (found) return found;
  }
  const fallback = available[0];
  if (!fallback) throw new Error('No available CLI');
  return fallback;
}

function defaultRepoForRole(role: RoleDefinition, context: ContextSummary): string | undefined {
  if (context.mode !== 'multi-repo' || !context.repos || context.repos.length === 0) return undefined;
  if (role.name === 'frontend') {
    const fe = context.repos.find((r) => r.profiles.includes('frontend'));
    if (fe) return fe.path;
  }
  return undefined;
}

/**
 * Format a `team.json` roles map as an aligned table for terminal display.
 */
export function formatRosterTable(roles: Record<string, RosterRole>): string {
  const lines: string[] = [
    'Active roster:',
    '  Role       | Status   | CLI      | Model                      | Effort  | Repo / Paths',
  ];
  const seen = new Set<string>();
  const orderedNames = [...DEFAULT_ROLES.map((r) => r.name), ...Object.keys(roles)];
  for (const name of orderedNames) {
    if (seen.has(name)) continue;
    seen.add(name);
    const c = roles[name];
    if (!c) continue;
    const st = c.enabled === false ? 'disabled' : 'enabled ';
    const loc = [c.repo ? `repo:${c.repo}` : '', (c.paths ?? []).join(',')].filter(Boolean).join(' ') || '-';
    lines.push(
      `  ${name.padEnd(10)} | ${st} | ${(c.cli ?? '-').padEnd(8)} | ${(c.model ?? '-').padEnd(26)} | ${(c.effort ?? '-').padEnd(7)} | ${loc}`,
    );
  }
  return lines.join('\n');
}

/**
 * Build a balanced preset roster from installed CLIs while avoiding separation-of-duties collisions.
 */
export function buildAutoPresetRoster(
  available: DetectedCliWithModels[],
  context: ContextSummary,
): Record<string, RosterRole & { resume?: boolean }> {
  const roles: Record<string, RosterRole & { resume?: boolean }> = {};
  if (available.length === 0) return roles;

  const pickOption = (cliInfo: DetectedCliWithModels, preferIdx = 0): { model: string; effort?: string } => {
    const opts = cliInfo.modelOptions;
    const opt = opts[Math.min(preferIdx, Math.max(0, opts.length - 1))];
    if (!opt) return { model: cliInfo.models[0] ?? 'default' };
    if (opt.effortMode === 'suffix' && opt.efforts.length > 0) {
      const tier = opt.defaultEffort ?? opt.efforts[0];
      return { model: `${opt.id}-${tier}` };
    }
    if (opt.effortMode === 'flag' && opt.efforts.length > 0) {
      return { model: opt.id, effort: opt.defaultEffort ?? opt.efforts[0] };
    }
    return { model: opt.id };
  };

  // Amp has no read-only mode, so it can never take a read-only role.
  const readOnlyCapable = available.filter((c) => c.id !== 'amp');

  for (const role of DEFAULT_ROLES) {
    const candidates = isReadOnlyRole(role.name) ? readOnlyCapable : available;
    if (!role.defaultEnabled || candidates.length === 0) {
      roles[role.name] = { enabled: false, paths: role.defaultPaths };
      continue;
    }
    const baseCli = defaultCliForRole(role, candidates);
    const cliInfo = candidates.find((c) => c.id === baseCli.id) ?? candidates[0];
    if (!cliInfo) continue;
    const picked = pickOption(cliInfo, 0);
    const repo = role.write ? defaultRepoForRole(role, context) : undefined;
    roles[role.name] = {
      cli: cliInfo.id,
      model: picked.model,
      ...(picked.effort ? { effort: picked.effort } : {}),
      enabled: true,
      ...(repo ? { repo } : {}),
      paths: role.write ? [...role.defaultPaths] : [],
    };
  }

  // Ensure reviewer & security pick a distinct CLI+model from write roles when possible.
  const writeKeys = new Set(
    DEFAULT_ROLES.filter((r) => r.write && roles[r.name]?.enabled !== false).map(
      (r) => `${roles[r.name]?.cli ?? ''}:${roles[r.name]?.model ?? ''}`,
    ),
  );
  for (const roName of READ_ONLY_ROLES) {
    const cur = roles[roName];
    if (!cur || !writeKeys.has(`${cur.cli ?? ''}:${cur.model ?? ''}`)) continue;
    for (const candidate of readOnlyCapable) {
      for (let idx = 0; idx < Math.max(1, candidate.modelOptions.length); idx++) {
        const alt = pickOption(candidate, idx);
        if (!writeKeys.has(`${candidate.id}:${alt.model}`)) {
          cur.cli = candidate.id;
          cur.model = alt.model;
          if (alt.effort) cur.effort = alt.effort;
          else delete cur.effort;
          break;
        }
      }
      if (!writeKeys.has(`${cur.cli ?? ''}:${cur.model ?? ''}`)) break;
    }
  }

  return roles;
}

interface SetupUi {
  interactive: boolean;
  confirm(title: string, defaultValue: boolean): Promise<boolean>;
  select(title: string, options: SelectOption[], defaultIndex: number, maxVisible?: number): Promise<string>;
  text(title: string, defaultValue?: string): Promise<string>;
}

async function promptChoice(
  ask: (q: string) => Promise<string>,
  write: (line: string) => void,
  heading: string,
  options: Array<{ label: string; value: string }>,
  defaultIndex: number,
): Promise<string> {
  write(heading);
  options.forEach((opt, idx) => {
    const mark = idx === defaultIndex ? ' (default)' : '';
    write(`  ${idx + 1}) ${opt.label}${mark}`);
  });
  while (true) {
    const raw = (await ask(`Select [1-${options.length}, Enter=${defaultIndex + 1}]: `)).trim();
    if (!raw) {
      const def = options[defaultIndex];
      if (!def) throw new Error('Empty options list');
      return def.value;
    }
    const num = Number.parseInt(raw, 10);
    const chosen = Number.isInteger(num) ? options[num - 1] : undefined;
    if (chosen) return chosen.value;
    const byId = options.find((o) => o.value === raw);
    if (byId) return byId.value;
    write(`Invalid selection "${raw}". Enter a number between 1 and ${options.length}.`);
  }
}

function formatEffortTag(opt: ModelOption): string {
  if (opt.effortMode === 'none' || opt.efforts.length === 0) return '';
  if (opt.efforts.length === 1) return ` [${opt.efforts[0]} only]`;
  return ` [${opt.efforts.join('|')}]`;
}

async function promptModelAndEffort(
  ask: (q: string) => Promise<string>,
  write: (line: string) => void,
  ui: SetupUi,
  cliId: CliId,
  discovered: DiscoveredModels,
  preferredModel?: string,
  preferredEffort?: string,
): Promise<{ model: string; effort?: string }> {
  const options: ModelOption[] = discovered.modelOptions?.length
    ? discovered.modelOptions
    : discovered.models.map((id) => ({ id, efforts: [], effortMode: 'none' as const }));

  const prefBase = cliId === 'agy' && preferredModel ? preferredModel.replace(AGY_SUFFIX_RE, '') : preferredModel;
  const defaultIdx = prefBase
    ? Math.max(
        0,
        options.findIndex((o) => o.id === prefBase),
      )
    : 0;

  let chosenOption: ModelOption | undefined;
  if (ui.interactive) {
    const selectOpts: SelectOption[] = [
      ...options.map((opt) => ({
        label: opt.id,
        value: opt.id,
        hint: [opt.label, formatEffortTag(opt).trim()].filter(Boolean).join(' ') || undefined,
      })),
      { label: 'Custom model ID...', value: '__custom__' },
    ];
    const picked = await ui.select(`Model for ${cliId} (${discovered.source})`, selectOpts, defaultIdx, 12);
    if (picked === '__custom__') {
      let custom = '';
      while (!custom) {
        custom = (await ui.text(`Custom model ID for ${cliId}`)).trim();
      }
      chosenOption =
        cliId === 'claude'
          ? claudeOptionForModel(custom, ['low', 'medium', 'high', 'xhigh', 'max'])
          : cliId === 'codex' || cliId === 'copilot'
            ? copilotOptionForModel(custom, ['low', 'medium', 'high', 'xhigh'])
            : { id: custom, efforts: [], effortMode: 'none' };
    } else {
      chosenOption = options.find((o) => o.id === picked);
    }
  } else {
    write(`Models for ${cliId} (${discovered.source}):`);
    options.forEach((opt, idx) => {
      const mark = idx === defaultIdx ? ' (default)' : '';
      const lbl = opt.label ? ` (${opt.label})` : '';
      write(`  ${idx + 1}) ${opt.id}${lbl}${formatEffortTag(opt)}${mark}`);
    });
    write('  0) Custom model ID');

    while (!chosenOption) {
      const raw = (await ask(`Model [0-${options.length}, Enter=${defaultIdx + 1}]: `)).trim();
      if (!raw) {
        chosenOption = options[defaultIdx];
        break;
      }
      if (raw === '0') {
        const custom = (await ask('Enter custom model ID: ')).trim();
        if (!custom) {
          write('Model ID cannot be empty.');
          continue;
        }
        chosenOption =
          cliId === 'claude'
            ? claudeOptionForModel(custom, ['low', 'medium', 'high', 'xhigh', 'max'])
            : cliId === 'codex' || cliId === 'copilot'
              ? copilotOptionForModel(custom, ['low', 'medium', 'high', 'xhigh'])
              : { id: custom, efforts: [], effortMode: 'none' };
        break;
      }
      const num = Number.parseInt(raw, 10);
      const byNum = Number.isInteger(num) && num >= 1 ? options[num - 1] : undefined;
      if (byNum) {
        chosenOption = byNum;
        break;
      }
      const byId = options.find((o) => o.id === raw);
      if (byId) {
        chosenOption = byId;
        break;
      }
      chosenOption = { id: raw, efforts: [], effortMode: 'none' };
    }
  }
  if (!chosenOption) throw new Error('No model selected');

  if (chosenOption.effortMode === 'none' || chosenOption.efforts.length === 0) {
    return { model: chosenOption.id };
  }

  if (chosenOption.effortMode === 'suffix') {
    const prevTier = preferredModel?.match(AGY_SUFFIX_RE)?.[1];
    const defTier =
      prevTier && chosenOption.efforts.includes(prevTier)
        ? prevTier
        : (chosenOption.defaultEffort ?? chosenOption.efforts[0]);
    const defTierIdx = Math.max(0, chosenOption.efforts.indexOf(defTier ?? ''));
    const singleTier = chosenOption.efforts.length === 1 ? chosenOption.efforts[0] : undefined;
    const tier =
      singleTier ??
      (await ui.select(
        `Effort for ${chosenOption.id}`,
        chosenOption.efforts.map((e) => ({ label: e, value: e })),
        defTierIdx,
      ));
    return { model: `${chosenOption.id}-${tier}` };
  }

  const singleEffort = chosenOption.efforts.length === 1 ? chosenOption.efforts[0] : undefined;
  if (singleEffort) {
    write(`Effort for ${chosenOption.id}: ${singleEffort} (only supported effort)`);
    return { model: chosenOption.id, effort: singleEffort };
  }

  const defEffort =
    preferredEffort && chosenOption.efforts.includes(preferredEffort)
      ? preferredEffort
      : (chosenOption.defaultEffort ?? chosenOption.efforts[0]);
  const defEffortIdx = Math.max(0, chosenOption.efforts.indexOf(defEffort ?? ''));

  if (ui.interactive) {
    const effortOpts: SelectOption[] = [
      ...chosenOption.efforts.map((e) => ({ label: e, value: e })),
      { label: '(CLI default)', value: '__default__' },
    ];
    const picked = await ui.select(`Effort for ${chosenOption.id}`, effortOpts, defEffortIdx);
    return picked === '__default__' ? { model: chosenOption.id } : { model: chosenOption.id, effort: picked };
  }

  write(`Effort for ${chosenOption.id}:`);
  chosenOption.efforts.forEach((e, idx) => {
    const mark = idx === defEffortIdx ? ' (default)' : '';
    write(`  ${idx + 1}) ${e}${mark}`);
  });
  write('  0) (CLI default)');

  while (true) {
    const raw = (await ask(`Effort [0-${chosenOption.efforts.length}, Enter=${defEffortIdx + 1}]: `)).trim();
    if (!raw) {
      const picked = chosenOption.efforts[defEffortIdx];
      return picked ? { model: chosenOption.id, effort: picked } : { model: chosenOption.id };
    }
    if (raw === '0') return { model: chosenOption.id };
    const num = Number.parseInt(raw, 10);
    const byNum = Number.isInteger(num) && num >= 1 ? chosenOption.efforts[num - 1] : undefined;
    if (byNum) return { model: chosenOption.id, effort: byNum };
    if (chosenOption.efforts.includes(raw)) return { model: chosenOption.id, effort: raw };
    write(`Invalid effort "${raw}". Choose 0-${chosenOption.efforts.length}.`);
  }
}

async function promptCliSelection(
  ask: (q: string) => Promise<string>,
  write: (line: string) => void,
  ui: SetupUi,
  heading: string,
  available: DetectedCli[],
  defaultCliId: string,
): Promise<string> {
  const defaultIdx = Math.max(
    0,
    available.findIndex((c) => c.id === defaultCliId),
  );
  if (ui.interactive) {
    const opts: SelectOption[] = [
      ...available.map((c) => ({ label: `${c.id}`, value: c.id, hint: c.label })),
      { label: 'Custom CLI (enter binary name)...', value: '__custom__' },
    ];
    const picked = await ui.select(heading.replace(/:$/, ''), opts, defaultIdx, 12);
    if (picked !== '__custom__') return picked;
    while (true) {
      const custom = (await ui.text('Custom CLI binary name')).trim();
      if (custom) return custom;
    }
  }

  write(heading);
  available.forEach((c, idx) => {
    const mark = idx === defaultIdx ? ' (default)' : '';
    write(`  ${idx + 1}) ${c.id} (${c.label})${mark}`);
  });
  write('  0) Custom CLI (enter binary name)');

  while (true) {
    const raw = (await ask(`Select [0-${available.length}, Enter=${defaultIdx + 1}]: `)).trim();
    if (!raw) {
      const def = available[defaultIdx];
      if (!def) throw new Error('No available CLI');
      return def.id;
    }
    if (raw === '0') {
      const custom = (await ask('Enter custom CLI binary name: ')).trim();
      if (custom) return custom;
      write('CLI binary name cannot be empty.');
      continue;
    }
    const num = Number.parseInt(raw, 10);
    const chosen = Number.isInteger(num) && num >= 1 ? available[num - 1] : undefined;
    if (chosen) return chosen.id;
    const byId = available.find((c) => c.id === raw);
    if (byId) return byId.id;
    write(`Invalid selection "${raw}". Enter a number between 0 and ${available.length}.`);
  }
}

async function pickModelAndEffortForCli(
  ask: (q: string) => Promise<string>,
  write: (line: string) => void,
  ui: SetupUi,
  cliName: string,
  getModels: (id: CliId) => DiscoveredModels,
  preferredModel?: string,
  preferredEffort?: string,
): Promise<{ model: string; effort?: string }> {
  if (!isKnownCliId(cliName)) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const model = (await ui.text(`Model ID for custom CLI "${cliName}"`, preferredModel)).trim();
      if (model) return { model };
      write('Model ID cannot be empty.');
    }
    throw new SetupCancelledError();
  }
  return promptModelAndEffort(ask, write, ui, cliName, getModels(cliName), preferredModel, preferredEffort);
}

/**
 * Interactive wizard to configure an orchestration team roster (`team.json`), or edit a single role (`opts.role`).
 */
export async function runTeamSetup(opts: TeamSetupOptions = {}): Promise<TeamSetupResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const homeDir = opts.homeDir ?? os.homedir();
  const write = opts.write ?? ((line: string) => console.log(line));
  const doProbe = opts.probe ?? true;

  let rl: ReturnType<typeof createInterface> | undefined;
  let pipedQueue: string[] | undefined;
  const ask =
    opts.prompt ??
    (async (q: string): Promise<string> => {
      if (process.stdin.isTTY) {
        if (!rl) rl = createInterface({ input: process.stdin, output: process.stdout });
        return rl.question(q);
      }
      if (!pipedQueue) {
        let raw = '';
        try {
          raw = fs.readFileSync(0, 'utf8');
        } catch {
          raw = '';
        }
        pipedQueue = raw.split(/\r?\n/);
      }
      process.stdout.write(q);
      const next = pipedQueue.shift() ?? '';
      process.stdout.write(`${next}\n`);
      return next;
    });

  const interactive = !opts.prompt && isInteractiveTty();
  const ui: SetupUi = interactive
    ? {
        interactive: true,
        confirm: (title, defaultValue) => tuiConfirm({ title, defaultValue }),
        select: (title, options, defaultIndex, maxVisible) =>
          tuiSelect({ title, options, defaultIndex, ...(maxVisible ? { maxVisible } : {}) }),
        text: (title, defaultValue) => tuiText({ title, ...(defaultValue !== undefined ? { defaultValue } : {}) }),
      }
    : {
        interactive: false,
        confirm: async (title, defaultValue) => {
          const raw = (await ask(`${title} [${defaultValue ? 'Y/n' : 'y/N'}]: `)).trim().toLowerCase();
          return raw === '' ? defaultValue : raw === 'y' || raw === 'yes';
        },
        select: (title, options, defaultIndex) =>
          promptChoice(
            ask,
            write,
            title,
            options.map((o) => ({ label: o.hint ? `${o.label} (${o.hint})` : o.label, value: o.value })),
            defaultIndex,
          ),
        text: async (title, defaultValue) => {
          const hint = defaultValue !== undefined ? ` (Enter=[${defaultValue}])` : '';
          const raw = (await ask(`${title}${hint}: `)).trim();
          return raw || defaultValue || '';
        },
      };

  try {
    if (opts.refresh) {
      write('Refreshing AI CLI detection, model caches, and team.json config...');
    }
    const detected = (opts.detectClis ?? (() => detectSystemClis()))();
    const available = detected.filter((c) => c.available);
    const missing = detected.filter((c) => !c.available);
    write('Detected AI CLIs on this system:');
    for (const cli of available) {
      write(`  [OK] ${cli.id.padEnd(9)} ${cli.label} (${cli.binaryPath})`);
    }
    if (missing.length > 0) {
      write(`  Not installed: ${missing.map((c) => c.id).join(', ')}`);
    }
    if (available.length === 0) {
      throw new Error('No supported AI CLI found on PATH.');
    }

    const context = (opts.inspect ?? inspectContext)(cwd);
    if (context.mode === 'multi-repo' && context.repos) {
      write(`Workspace: multi-repo (${context.repos.length} child repos detected)`);
    }

    const existing = loadRoster(cwd, homeDir, [], undefined, cwd);
    const modelCache = new Map<CliId, DiscoveredModels>();
    const getModels = (cliId: CliId): DiscoveredModels => {
      const cached = modelCache.get(cliId);
      if (cached) return cached;
      const cliInfo = available.find((c) => c.id === cliId);
      const res = (
        opts.discoverModels ??
        ((id) =>
          discoverModelsForCli(id, {
            homeDir,
            ...(cliInfo?.binaryPath ? { binaryPath: cliInfo.binaryPath } : {}),
          }))
      )(cliId);
      modelCache.set(cliId, res);
      return res;
    };

    const roles: Record<string, RosterRole & { resume?: boolean }> = {};
    if (existing) {
      for (const [name, cfg] of existing.entries()) {
        roles[name] = { ...cfg };
      }
    }

    const repoChoices =
      context.mode === 'multi-repo' && context.repos
        ? context.repos.map((r) => ({ label: `${r.path} [${r.stacks.join(', ') || 'infra'}]`, value: r.path }))
        : [];

    let useAutoPreset = false;
    if (interactive && !opts.role) {
      const mode = await ui.select(
        'Team Setup Mode',
        [
          { label: 'Step-by-step wizard (role > CLI > model > effort)', value: 'step' },
          { label: 'Quick Auto-Preset (smart separation of duties)', value: 'preset' },
        ],
        0,
      );
      useAutoPreset = mode === 'preset';
    }

    const targetRoles = opts.role
      ? [
          DEFAULT_ROLES.find((r) => r.name === opts.role) ?? {
            name: opts.role,
            description: `Custom role (${opts.role})`,
            write: true,
            defaultEnabled: true,
            defaultPaths: [],
          },
        ]
      : DEFAULT_ROLES;

    if (useAutoPreset) {
      const withModels: DetectedCliWithModels[] = available.map((c) => {
        const disc = getModels(c.id);
        return { ...c, models: disc.models, modelOptions: disc.modelOptions, modelSource: disc.source };
      });
      Object.assign(roles, buildAutoPresetRoster(withModels, context));
    } else {
      for (const [idx, role] of targetRoles.entries()) {
        const prev = existing?.get(role.name);
        const defaultOn = prev?.enabled ?? role.defaultEnabled;
        write(`\n[${idx + 1}/${targetRoles.length}] Role: ${role.name} — ${role.description}`);
        const enabled = await ui.confirm(`Enable ${role.name}?`, defaultOn);

        if (!enabled) {
          roles[role.name] = {
            ...(prev?.cli ? { cli: prev.cli } : {}),
            ...(prev?.model ? { model: prev.model } : {}),
            ...(prev?.effort ? { effort: prev.effort } : {}),
            enabled: false,
            paths: prev?.paths ?? [],
          };
          continue;
        }

        const prevCli = prev?.cli;
        const defaultCli =
          prevCli && available.some((c) => c.id === prevCli) ? prevCli : defaultCliForRole(role, available).id;
        const chosenCli = await promptCliSelection(ask, write, ui, `CLI for ${role.name}:`, available, defaultCli);

        const { model: chosenModel, effort: chosenEffort } = await pickModelAndEffortForCli(
          ask,
          write,
          ui,
          chosenCli,
          getModels,
          prev?.model,
          prev?.effort,
        );

        let chosenRepo = prev?.repo;
        if (role.write && repoChoices.length > 0) {
          const repoOpts: SelectOption[] = [{ label: '(none / cross-repo)', value: '' }, ...repoChoices];
          const prefRepo = prev?.repo ?? defaultRepoForRole(role, context) ?? '';
          const defRepoIdx = Math.max(
            0,
            repoOpts.findIndex((o) => o.value === prefRepo),
          );
          const selected = await ui.select(`Child repo for ${role.name}`, repoOpts, defRepoIdx, 12);
          chosenRepo = selected || undefined;
        }

        let chosenPaths = prev?.paths ?? role.defaultPaths;
        if (role.write) {
          const defStr = chosenPaths.join(', ');
          const pathsRaw = await ui.text(`Owned paths for ${role.name} (comma-separated)`, defStr);
          if (pathsRaw !== defStr) {
            chosenPaths = pathsRaw
              .split(',')
              .map((p) => p.trim())
              .filter(Boolean);
          }
          const entry = new Map([[role.name, { repo: chosenRepo, paths: chosenPaths }]]);
          for (const missing of findMissingRolePaths(entry, cwd)) write(`  [WARN] ${missing}`);
        } else {
          chosenPaths = [];
        }

        roles[role.name] = {
          cli: chosenCli,
          model: chosenModel,
          ...(chosenEffort ? { effort: chosenEffort } : {}),
          enabled: true,
          ...(chosenRepo ? { repo: chosenRepo } : {}),
          paths: chosenPaths,
        };
      }
    }

    const toMap = (): Map<string, RosterRole> => new Map(Object.entries(roles));
    let violations = findSeparationViolations(toMap());
    if (violations.length > 0) {
      write('\nWarning: Separation-of-duties violations detected:');
      for (const v of violations) write(`  ! ${v}`);
      for (const roRole of READ_ONLY_ROLES) {
        const cfg = roles[roRole];
        if (!cfg || cfg.enabled === false) continue;
        const hasViolation = violations.some((v) => v.includes(roRole));
        if (!hasViolation) continue;
        const fix = await ui.confirm(`Change ${roRole} CLI/model now to avoid sharing with write role?`, true);
        if (fix) {
          const newCli = await promptCliSelection(
            ask,
            write,
            ui,
            `New CLI for ${roRole}:`,
            available,
            available[0]?.id ?? 'claude',
          );
          const picked = await pickModelAndEffortForCli(ask, write, ui, newCli, getModels);
          cfg.cli = newCli;
          cfg.model = picked.model;
          if (picked.effort) cfg.effort = picked.effort;
          else delete cfg.effort;
        }
      }
      violations = findSeparationViolations(toMap());
    }

    const probes: ProbeResult[] = [];
    if (doProbe) {
      write('\nProbing configured CLI+model pairs...');
      const probed = new Map<string, ProbeResult>();
      const retriesByRole = new Map<string, number>();

      while (true) {
        const grouped = new Map<string, { cliId: string; model: string; effort?: string; roles: string[] }>();
        for (const [roleName, cfg] of Object.entries(roles)) {
          if (opts.role && roleName !== opts.role) continue;
          if (cfg.enabled === false || !cfg.cli || !cfg.model) continue;
          const cliId = cfg.cli;
          const key = `${cliId}:${cfg.model}:${cfg.effort ?? ''}`;
          const existingGroup = grouped.get(key);
          if (existingGroup) {
            existingGroup.roles.push(roleName);
          } else {
            grouped.set(key, {
              cliId,
              model: cfg.model,
              ...(cfg.effort ? { effort: cfg.effort } : {}),
              roles: [roleName],
            });
          }
        }

        let repickedAny = false;
        for (const [key, group] of grouped.entries()) {
          if (!isKnownCliId(group.cliId)) {
            if (!probed.has(key)) {
              const skipped: ProbeResult = {
                cli: 'claude',
                model: group.model,
                ok: true,
                resumeSupported: true,
                output: 'custom CLI',
              };
              probed.set(key, skipped);
              write(`  [SKIP] ${group.cliId} / ${group.model} (custom CLI probe skipped)`);
            }
            continue;
          }
          const knownCli = group.cliId;
          let res = probed.get(key);
          if (!res) {
            const cliInfo = available.find((c) => c.id === knownCli);
            const effStr = group.effort ? ` (${group.effort})` : '';
            if (opts.probeModel) {
              res = opts.probeModel(knownCli, group.model, group.effort);
            } else if (interactive) {
              res = await withSpinner(`Probing ${knownCli} / ${group.model}${effStr}`, () =>
                probeCliModelAsync(knownCli, group.model, {
                  ...(cliInfo?.binaryPath ? { binaryPath: cliInfo.binaryPath } : {}),
                  ...(group.effort ? { effort: group.effort } : {}),
                }),
              );
            } else {
              res = probeCliModel(knownCli, group.model, {
                ...(cliInfo?.binaryPath ? { binaryPath: cliInfo.binaryPath } : {}),
                ...(group.effort ? { effort: group.effort } : {}),
              });
            }
            probed.set(key, res);
            probes.push(res);
            write(
              `  [${res.ok ? 'OK' : 'FAIL'}] ${knownCli} / ${group.model}${effStr}${res.resumeSupported ? '' : ' (resume unsupported)'}`,
            );
            if (!res.ok && res.output) {
              write(`         ${res.output.split('\n')[0]}`);
            }
          }

          for (const roleName of group.roles) {
            const roleCfg = roles[roleName];
            if (!res.resumeSupported && roleCfg) {
              roleCfg.resume = false;
            }
          }

          if (!res.ok) {
            const eligible = group.roles.filter((r) => (retriesByRole.get(r) ?? 0) < 2);
            if (eligible.length > 0) {
              const fix = await ui.confirm(
                `Probe failed for ${knownCli}/${group.model}. Pick another CLI/model for ${eligible.join(', ')}?`,
                true,
              );
              if (fix) {
                for (const roleName of eligible) {
                  retriesByRole.set(roleName, (retriesByRole.get(roleName) ?? 0) + 1);
                  const roleCfg = roles[roleName];
                  if (!roleCfg) continue;
                  const newCli = await promptCliSelection(
                    ask,
                    write,
                    ui,
                    `New CLI for ${roleName}:`,
                    available,
                    available[0]?.id ?? 'claude',
                  );
                  const picked = await pickModelAndEffortForCli(ask, write, ui, newCli, getModels);
                  roleCfg.cli = newCli;
                  roleCfg.model = picked.model;
                  if (picked.effort) roleCfg.effort = picked.effort;
                  else delete roleCfg.effort;
                  delete roleCfg.resume;
                }
                repickedAny = true;
                break;
              }
            }
          }
        }
        if (!repickedAny) break;
      }
    }

    let scope = opts.scope;
    if (!scope) {
      scope = (await ui.select(
        'Where should team.json be saved?',
        [
          { label: `Project (${path.join(cwd, '.sdlc', 'team.json')})`, value: 'project' },
          { label: `Global (${path.join(homeDir, '.sdlc-kit', 'team.json')})`, value: 'global' },
        ],
        0,
      )) as 'project' | 'global';
    }

    const targetPath =
      scope === 'global' ? path.join(homeDir, '.sdlc-kit', 'team.json') : path.join(cwd, '.sdlc', 'team.json');

    write(`\n${formatRosterTable(roles)}`);

    // Keep unrelated top-level keys (e.g. `budget`) of the file being rewritten.
    let preserved: Record<string, unknown> = {};
    try {
      const prior = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as unknown;
      if (prior && typeof prior === 'object' && !Array.isArray(prior)) preserved = prior as Record<string, unknown>;
    } catch {
      // no readable prior config
    }
    const config: TeamConfig = { ...preserved, $schema: TEAM_SCHEMA_URL, version: 1, roles };
    let wrote = false;
    if (!opts.dryRun) {
      let shouldWrite = true;
      const targetExists = ((): boolean => {
        try {
          fs.lstatSync(targetPath); // also true for a dangling symlink
          return true;
        } catch {
          return false;
        }
      })();
      if (targetExists && !opts.force) {
        shouldWrite = await ui.confirm(`Existing config found at ${targetPath}. Overwrite?`, false);
      }
      if (shouldWrite) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        writeFileAtomic(targetPath, `${JSON.stringify(config, null, 2)}\n`);
        write(`\nSaved ${targetPath}`);
        wrote = true;
      } else {
        write(`\nKept existing ${targetPath}`);
      }
    } else {
      write(`\n[dry-run] Would write ${targetPath}`);
    }

    return {
      targetPath,
      scope,
      config,
      violations,
      probes,
      wrote,
    };
  } finally {
    if (rl) (rl as ReturnType<typeof createInterface>).close();
  }
}

export interface SlashCommandEntry {
  command: string;
  description: string;
  kind: 'cli' | 'workflow';
  usage?: string;
}

const CLI_SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  {
    command: '/refresh',
    description: 'Refresh detected AI CLIs, model caches, and team.json config (confirms overwrite)',
    kind: 'cli',
    usage: 'sdlc-kit /refresh [-p|-g] [--force]',
  },
  {
    command: '/team',
    description: 'Interactive wizard to configure multi-CLI team.json roster (role > CLI > model > effort)',
    kind: 'cli',
    usage: 'sdlc-kit team [-p|-g] [--role <name>] [--no-probe] [--dry-run]',
  },
  {
    command: '/clis',
    description: 'Detect installed terminal coding agents (12 CLIs), available models, and effort tiers',
    kind: 'cli',
    usage: 'sdlc-kit clis',
  },
  {
    command: '/doctor',
    description: 'Run read-only health, separation-of-duties, multi-repo & token-efficiency audit',
    kind: 'cli',
    usage: 'sdlc-kit doctor [--json]',
  },
  {
    command: '/inspect',
    description: 'Inspect current repository or multi-repo workspace stacks, scripts & profiles',
    kind: 'cli',
    usage: 'sdlc-kit inspect',
  },
  {
    command: '/audit',
    description: 'Audit existing project or multi-repo workspace SDLC readiness, security & CI/CD',
    kind: 'cli',
    usage: 'sdlc-kit audit [path] [--repo <name>] [--json]',
  },
  {
    command: '/issues',
    description: 'List & triage open issues across single project or multi-repo root workspace',
    kind: 'cli',
    usage: 'sdlc-kit issues [path] [--repo <name>] [--label <tag>] [--pick] [--json]',
  },
  {
    command: '/help',
    description: 'Show CLI flags and slash command reference',
    kind: 'cli',
    usage: 'sdlc-kit --help',
  },
];

/**
 * Return built-in CLI slash commands and all installed `/sdlc-*` workflow slash commands with English descriptions.
 */
export function getSlashCommands(packageRoot: string = DEFAULT_PACKAGE_ROOT): SlashCommandEntry[] {
  const workflowEntries: SlashCommandEntry[] = [];
  for (const file of COMMAND_FILES) {
    const name = file.replace(/\.md$/, '');
    let description = `Run ${name} workflow`;
    try {
      const content = fs.readFileSync(path.join(packageRoot, 'commands', file), 'utf8').replace(/\r\n/g, '\n');
      const match = content.match(/^---\n[\s\S]*?^description:\s*"?(.*?)"?\s*$[\s\S]*?^---/m);
      if (match?.[1]) {
        description = match[1].trim();
      }
    } catch {
      // fallback description if command file is missing
    }
    workflowEntries.push({
      command: `/${name}`,
      description,
      kind: 'workflow',
      usage: `/${name} (Claude/Antigravity/OpenCode/Cursor) or $${name} (Codex)`,
    });
  }
  return [...CLI_SLASH_COMMANDS, ...workflowEntries];
}

/**
 * Format slash commands as a clean Claude-CLI-style English reference table.
 */
export function formatSlashCommandReference(commands: SlashCommandEntry[] = getSlashCommands()): string {
  const cliCmds = commands.filter((c) => c.kind === 'cli');
  const wfCmds = commands.filter((c) => c.kind === 'workflow');
  const pad = Math.max(...commands.map((c) => c.command.length), 12) + 2;

  const lines: string[] = [
    'Slash Commands Reference',
    '',
    '  CLI Commands (run directly in terminal: sdlc-kit <command>):',
  ];
  for (const c of cliCmds) {
    lines.push(`    ${c.command.padEnd(pad)}${c.description}`);
  }
  lines.push('');
  lines.push('  AI Workflow Slash Commands (Claude / Antigravity / OpenCode / Cursor: /sdlc-*, Codex: $sdlc-*):');
  for (const c of wfCmds) {
    lines.push(`    ${c.command.padEnd(pad)}${c.description}`);
  }
  lines.push('');
  lines.push('  Tip: Run `sdlc-kit /` in an interactive terminal to open the filterable command palette.');
  return `${lines.join('\n')}\n`;
}

/**
 * Show an interactive filterable slash command palette (TTY) or print the English reference (non-TTY).
 */
export async function runSlashPalette(
  opts: { packageRoot?: string; write?: (line: string) => void } = {},
): Promise<SlashCommandEntry | null> {
  const commands = getSlashCommands(opts.packageRoot ?? DEFAULT_PACKAGE_ROOT);
  const write = opts.write ?? ((line: string) => console.log(line));

  if (!isInteractiveTty()) {
    write(formatSlashCommandReference(commands).trimEnd());
    return null;
  }

  const chosen = await tuiSelect({
    title: 'Slash Commands',
    options: commands.map((c) => ({
      label: c.command,
      value: c.command,
      hint: c.description,
    })),
    maxVisible: 14,
  });

  return commands.find((c) => c.command === chosen) ?? null;
}
