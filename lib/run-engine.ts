import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkRun,
  computeRoleFingerprints,
  isSafeRelativeArtifact,
  loadRoster,
  loadWorkflow,
  matchesWhenCondition,
  type RosterRole,
  validateWorkflow,
  type WorkflowStep,
} from './check-run.js';
import { buildDispatchCommand } from './cli-discovery.js';
import { type ContextSummary, inspectContext } from './context-inspector.js';
import { DEFAULT_PACKAGE_ROOT, sha256 } from './manifest.js';

export interface StepState {
  status: string;
  attempts: number;
  approvedBy?: string;
  route?: string | string[];
  skipReason?: string;
  stale?: boolean;
  durationMs?: number;
  exitCode?: number;
  tokens?: { input?: number; output?: number; costUsd?: number };
}

export interface RunState {
  slug: string;
  workflow: string;
  context?: ContextSummary;
  budget?: { maxCostUsd?: number };
  roleFingerprints?: Record<string, string>;
  steps: Record<string, StepState>;
  sessions?: Record<string, { cli: string; id: string }>;
  sendbacks?: Array<{ from: string; to: string; reason: string }>;
  artifactBaselines?: Record<string, Record<string, string>>;
}

const MESSAGE_ENUM_BLOCK = [
  'Allowed TYPE: QUESTION | ANSWER | HANDOFF | CONTRACT | BLOCKED | DECISION | OBJECTION | DISSENT',
  'Allowed to: exactly one role from the roster, or all',
  'Line format: - to: <role|all> | <TYPE> | <text>',
].join('\n');

function isRoleDisabled(step: WorkflowStep, roster: Map<string, RosterRole> | null): boolean {
  if (!roster || step.type !== 'agent' || step.conditional || step.when || !step.role || step.role === 'owner') {
    return false;
  }
  if (step.role === 'panel') {
    const active = (step.panel ?? []).filter((m) => roster.has(m) && roster.get(m)?.enabled !== false);
    return active.length === 0;
  }
  const cfg = roster.get(step.role);
  return !cfg || cfg.enabled === false;
}

function readRunState(taskDir: string): RunState {
  const runPath = path.join(taskDir, 'run.json');
  if (!fs.existsSync(runPath)) throw new Error(`run.json not found in ${taskDir}`);
  return JSON.parse(fs.readFileSync(runPath, 'utf8')) as RunState;
}

function writeRunState(taskDir: string, state: RunState): void {
  fs.writeFileSync(path.join(taskDir, 'run.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function loadValidatedWorkflow(packageRoot: string, taskDir: string, workflowName: string): Map<string, WorkflowStep> {
  const rawSteps = loadWorkflow(packageRoot, taskDir, workflowName);
  if (!rawSteps) throw new Error(`Unknown workflow "${workflowName}"`);
  const wfErrors: string[] = [];
  const byId = validateWorkflow(workflowName, rawSteps, wfErrors);
  if (wfErrors.length > 0) throw new Error(wfErrors.join('; '));
  return byId;
}

/**
 * Initialize a new orchestration task workspace (run.json, board.md, contracts/).
 */
export function initRun(
  taskDir: string,
  workflowName: string = 'feature',
  opts: { packageRoot?: string; homeDir?: string; cwd?: string; rosterPath?: string; force?: boolean } = {},
): { runPath: string; boardPath: string; workflow: string; steps: Record<string, StepState> } {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = opts.homeDir ?? os.homedir();
  const byId = loadValidatedWorkflow(packageRoot, taskDir, workflowName);

  const rosterErrors: string[] = [];
  const roster = loadRoster(taskDir, homeDir, rosterErrors, opts.rosterPath);
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));

  const runPath = path.join(taskDir, 'run.json');
  if (!opts.force && fs.existsSync(runPath)) {
    throw new Error(`run.json already exists in ${taskDir} (use --force to overwrite)`);
  }

  fs.mkdirSync(path.join(taskDir, 'contracts'), { recursive: true });
  const boardPath = path.join(taskDir, 'board.md');
  if (!fs.existsSync(boardPath)) {
    fs.writeFileSync(boardPath, '# Task Board\n', 'utf8');
  }

  const steps: Record<string, StepState> = {};
  for (const [id, step] of byId.entries()) {
    steps[id] = { status: isRoleDisabled(step, roster) ? 'skipped' : 'pending', attempts: 0 };
  }

  const state: RunState = {
    slug: path.basename(taskDir),
    workflow: workflowName,
    context: inspectContext(opts.cwd ?? process.cwd()),
    ...(readBudgetConfig(taskDir, homeDir, opts.rosterPath)
      ? { budget: readBudgetConfig(taskDir, homeDir, opts.rosterPath) }
      : {}),
    roleFingerprints: roster ? computeRoleFingerprints(roster) : {},
    steps,
    sessions: {},
    sendbacks: [],
    artifactBaselines: {},
  };
  writeRunState(taskDir, state);
  return { runPath: path.join(taskDir, 'run.json'), boardPath, workflow: workflowName, steps };
}

function readBudgetConfig(taskDir: string, homeDir: string, rosterPath?: string): { maxCostUsd?: number } | undefined {
  const candidates = rosterPath
    ? [rosterPath]
    : [
        path.join(homeDir, '.sdlc-kit', 'team.json'),
        path.join(path.resolve(taskDir, '..', '..', '..'), '.sdlc', 'team.json'),
      ];
  let maxCostUsd: number | undefined;
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { budget?: { maxCostUsd?: unknown } };
      if (typeof parsed.budget?.maxCostUsd === 'number' && Number.isFinite(parsed.budget.maxCostUsd)) {
        maxCostUsd = parsed.budget.maxCostUsd;
      }
    } catch {
      // ignore invalid team.json
    }
  }
  return maxCostUsd !== undefined ? { maxCostUsd } : undefined;
}

/**
 * Record artifact baselines and generate a scoped, fresh-context brief for a workflow step.
 */
export function prepareStep(
  taskDir: string,
  stepId: string,
  opts: { packageRoot?: string; homeDir?: string; rosterPath?: string } = {},
): { briefPath: string; baselines: Record<string, string> } {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = opts.homeDir ?? os.homedir();
  const state = readRunState(taskDir);
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  const step = byId.get(stepId);
  if (!step) throw new Error(`Unknown step "${stepId}" in workflow "${state.workflow}"`);

  const baselines: Record<string, string> = {};
  for (const art of step.artifacts ?? []) {
    if (!isSafeRelativeArtifact(art)) continue;
    const artPath = path.join(taskDir, art);
    baselines[art] = fs.existsSync(artPath) ? sha256(artPath) : '__missing__';
  }
  state.artifactBaselines ??= {};
  state.artifactBaselines[stepId] = baselines;
  writeRunState(taskDir, state);

  const targetRoles = new Set<string>(['all']);
  if (step.role === 'panel') {
    targetRoles.add('tech-lead');
    for (const member of step.panel ?? []) {
      targetRoles.add(member);
    }
  } else if (step.role && step.role !== 'owner') {
    targetRoles.add(step.role);
  } else {
    targetRoles.add('tech-lead');
  }
  const boardPath = path.join(taskDir, 'board.md');
  const scopedLines: string[] = [];
  if (fs.existsSync(boardPath)) {
    for (const raw of fs.readFileSync(boardPath, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^\[[^\]]+\]\s+\S+\s+→\s+(\S+):/.exec(line);
      if (m?.[1] && targetRoles.has(m[1])) {
        scopedLines.push(line);
      }
    }
  }

  const contractsDir = path.join(taskDir, 'contracts');
  const contractBlocks: string[] = [];
  if (fs.existsSync(contractsDir)) {
    for (const file of fs.readdirSync(contractsDir).sort()) {
      const full = path.join(contractsDir, file);
      if (!fs.statSync(full).isFile()) continue;
      const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/).slice(0, 120).join('\n');
      contractBlocks.push(`### contracts/${file}\n\`\`\`markdown\n${lines}\n\`\`\``);
    }
  }

  const rosterErrors: string[] = [];
  const roster = loadRoster(taskDir, homeDir, rosterErrors, opts.rosterPath);
  const roleCfg = step.role && roster ? roster.get(step.role) : undefined;
  const scopeLines: string[] = [];
  if (roleCfg?.repo) scopeLines.push(`- Repo: \`${roleCfg.repo}\``);
  if (Array.isArray(roleCfg?.paths) && roleCfg.paths.length > 0) {
    scopeLines.push(`- Owned paths: ${roleCfg.paths.map((p) => `\`${p}\``).join(', ')}`);
  }

  const artifactsList = (step.artifacts ?? []).map((a) => `- \`${a}\``).join('\n') || '- (none)';
  const boardSection = scopedLines.length > 0 ? scopedLines.join('\n') : '(no scoped messages)';
  const contractsSection = contractBlocks.length > 0 ? contractBlocks.join('\n\n') : '(none)';

  const brief = [
    `# Brief: ${stepId} (role: ${step.role ?? step.type})`,
    '',
    ...(scopeLines.length > 0 ? ['## Scope', ...scopeLines, ''] : []),
    '## Expected Artifacts',
    artifactsList,
    '',
    '## Scoped Board Messages',
    boardSection,
    '',
    '## Contracts',
    contractsSection,
    '',
    '## Message Enum (use verbatim)',
    '```text',
    MESSAGE_ENUM_BLOCK,
    '```',
    '',
    '## Report Format (<30 lines)',
    'Open the final report block with `Status: DONE | FAIL | BLOCKED` at line start.',
    '',
  ].join('\n');

  const briefPath = path.join(taskDir, `${stepId}-brief.md`);
  fs.writeFileSync(briefPath, brief, 'utf8');
  return { briefPath, baselines };
}

/**
 * Reset a step and all transitive downstream dependents to pending, marking prior done steps stale.
 */
export function rerunFromStep(
  taskDir: string,
  stepId: string,
  opts: { packageRoot?: string; homeDir?: string; rosterPath?: string; from?: string; reason?: string } = {},
): { resetSteps: string[] } {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = opts.homeDir ?? os.homedir();
  const state = readRunState(taskDir);
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  if (!byId.has(stepId)) throw new Error(`Unknown step "${stepId}" in workflow "${state.workflow}"`);

  const rosterErrors: string[] = [];
  const roster = loadRoster(taskDir, homeDir, rosterErrors, opts.rosterPath);
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));

  const resetSet = new Set<string>([stepId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, step] of byId.entries()) {
      if (resetSet.has(id)) continue;
      if ((step.needs ?? []).some((dep) => resetSet.has(dep))) {
        resetSet.add(id);
        changed = true;
      }
    }
  }

  state.artifactBaselines ??= {};
  for (const id of resetSet) {
    const wfStep = byId.get(id);
    if (!wfStep) continue;
    const prev = state.steps[id] ?? { status: 'pending', attempts: 0 };
    if (isRoleDisabled(wfStep, roster)) {
      state.steps[id] = { status: 'skipped', attempts: prev.attempts ?? 0 };
      continue;
    }
    const next: StepState = {
      status: 'pending',
      attempts: prev.attempts ?? 0,
    };
    if (prev.status === 'done') next.stale = true;
    state.steps[id] = next;

    if ((wfStep.artifacts ?? []).length > 0) {
      const baselines: Record<string, string> = {};
      for (const art of wfStep.artifacts ?? []) {
        if (!isSafeRelativeArtifact(art)) continue;
        const artPath = path.join(taskDir, art);
        baselines[art] = fs.existsSync(artPath) ? sha256(artPath) : '__missing__';
      }
      state.artifactBaselines[id] = baselines;
    }
  }

  state.sendbacks ??= [];
  state.sendbacks.push({
    from: opts.from ?? 'user',
    to: stepId,
    reason: opts.reason ?? 'rerun requested',
  });
  writeRunState(taskDir, state);
  return { resetSteps: [...resetSet] };
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function matchesOwnedPrefix(file: string, prefixRaw: string): boolean {
  const prefix = normalizePath(prefixRaw);
  if (!prefix) return false;
  if (prefix.endsWith('/')) return file.startsWith(prefix);
  return file === prefix || file.startsWith(`${prefix}/`);
}

function unquoteGitPath(p: string): string {
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    return p.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return p;
}

/**
 * Resolve a role's target git directory when running in a multi-repo umbrella workspace.
 */
export function resolveRoleRepoDir(targetDir: string, roleRepo?: string): string {
  if (!roleRepo || !isSafeRelativeArtifact(roleRepo)) return targetDir;
  const nested = path.join(targetDir, roleRepo);
  if (fs.existsSync(path.join(nested, '.git'))) return nested;
  return targetDir;
}

/**
 * Verify all modified/untracked files in a git worktree stay within a role's owned paths.
 */
export function verifyOwnedPaths(
  worktreeDir: string,
  ownedPaths: string[],
  opts: { baseRef?: string; readOnly?: boolean } = {},
): { ok: boolean; changedFiles: string[]; violations: string[] } {
  if (opts.baseRef?.startsWith('-')) {
    throw new Error(`Invalid baseRef "${opts.baseRef}"`);
  }
  const files = new Set<string>();
  const statusOut = execFileSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'], {
    cwd: worktreeDir,
    encoding: 'utf8',
  });
  for (const raw of statusOut.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const entry = raw.slice(3).trim();
    const target = entry.includes(' -> ') ? (entry.split(' -> ').pop() ?? '').trim() : entry;
    if (target) files.add(normalizePath(unquoteGitPath(target)));
  }
  if (opts.baseRef) {
    const diffOut = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '--name-only', `${opts.baseRef}...HEAD`],
      {
        cwd: worktreeDir,
        encoding: 'utf8',
      },
    );
    for (const raw of diffOut.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (trimmed) files.add(normalizePath(unquoteGitPath(trimmed)));
    }
  }

  const changedFiles = [...files].sort();
  if (opts.readOnly) {
    return { ok: changedFiles.length === 0, changedFiles, violations: changedFiles };
  }
  if (ownedPaths.length === 0) {
    return { ok: true, changedFiles, violations: [] };
  }
  const violations = changedFiles.filter((f) => !ownedPaths.some((prefix) => matchesOwnedPrefix(f, prefix)));
  return { ok: violations.length === 0, changedFiles, violations };
}

export interface ExtractedWorkerOutput {
  sessionId: string | null;
  reportText: string;
  hasStatusLine: boolean;
  tokens?: { input?: number; output?: number };
  costDeltaUsd?: number;
}

function numField(obj: unknown, key: string): number | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const v = (obj as Record<string, unknown>)[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/**
 * Extract session ID, bounded report text (<=50 lines), and delta usage from headless CLI output.
 */
export function extractWorkerOutput(
  cli: string,
  rawStdout: string,
  opts: { previousCostUsd?: number; keepFullText?: boolean; stderr?: string } = {},
): ExtractedWorkerOutput {
  let sessionId: string | null = null;
  let text = rawStdout;
  let inputTok: number | undefined;
  let outputTok: number | undefined;
  let costDeltaUsd: number | undefined;

  if (cli === 'claude' || cli === 'agy' || cli === 'copilot') {
    try {
      const parsed = JSON.parse(rawStdout) as Record<string, unknown>;
      if (typeof parsed.session_id === 'string') sessionId = parsed.session_id;
      else if (typeof parsed.sessionId === 'string') sessionId = parsed.sessionId;
      else if (typeof parsed.conversation_id === 'string') sessionId = parsed.conversation_id;

      const body = parsed.result ?? parsed.response ?? parsed.text ?? parsed.output ?? parsed.content;
      if (typeof body === 'string') text = body;

      inputTok = numField(parsed.usage, 'input_tokens') ?? numField(parsed.usage, 'prompt_tokens');
      outputTok = numField(parsed.usage, 'output_tokens') ?? numField(parsed.usage, 'completion_tokens');
      const totalCost = numField(parsed, 'total_cost_usd');
      if (totalCost !== undefined) {
        costDeltaUsd = Math.max(0, Number((totalCost - (opts.previousCostUsd ?? 0)).toFixed(6)));
      }
    } catch {
      // Try NDJSON fallback for streaming JSON outputs
      const parts: string[] = [];
      for (const line of rawStdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const ev = JSON.parse(trimmed) as Record<string, unknown>;
          if (!sessionId) {
            if (typeof ev.session_id === 'string') sessionId = ev.session_id;
            else if (typeof ev.sessionId === 'string') sessionId = ev.sessionId;
            else if (typeof ev.conversation_id === 'string') sessionId = ev.conversation_id;
          }
          const body = ev.result ?? ev.response ?? ev.text ?? ev.content;
          if (typeof body === 'string') parts.push(body);
          const inT = numField(ev.usage, 'input_tokens') ?? numField(ev.usage, 'prompt_tokens');
          const outT = numField(ev.usage, 'output_tokens') ?? numField(ev.usage, 'completion_tokens');
          if (inT !== undefined) inputTok = inT;
          if (outT !== undefined) outputTok = outT;
        } catch {
          // ignore non-JSON line
        }
      }
      if (parts.length > 0) text = parts.join('\n');
    }
  } else if (cli === 'opencode') {
    const parts: string[] = [];
    for (const line of rawStdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const ev = JSON.parse(trimmed) as Record<string, unknown>;
        if (!sessionId) {
          if (typeof ev.sessionID === 'string') sessionId = ev.sessionID;
          else if (typeof ev.session_id === 'string') sessionId = ev.session_id;
        }
        const part = ev.part as Record<string, unknown> | undefined;
        if (part && typeof part.text === 'string') parts.push(part.text);
        else if (typeof ev.text === 'string') parts.push(ev.text);
        else if (typeof ev.content === 'string') parts.push(ev.content);
        const inT = numField(ev.usage, 'input_tokens') ?? numField(ev.tokens, 'input');
        const outT = numField(ev.usage, 'output_tokens') ?? numField(ev.tokens, 'output');
        if (inT !== undefined) inputTok = inT;
        if (outT !== undefined) outputTok = outT;
      } catch {
        // ignore non-JSON line
      }
    }
    if (parts.length > 0) text = parts.join('\n');
  } else if (cli === 'codex') {
    const parts: string[] = [];
    for (const line of rawStdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const ev = JSON.parse(trimmed) as Record<string, unknown>;
        if (!sessionId && typeof ev.thread_id === 'string') sessionId = ev.thread_id;
        const item = ev.item as Record<string, unknown> | undefined;
        if (item && item.type === 'agent_message' && typeof item.text === 'string') {
          parts.push(item.text);
        }
        const inT = numField(ev.usage, 'input_tokens');
        const outT = numField(ev.usage, 'output_tokens');
        if (inT !== undefined) inputTok = inT;
        if (outT !== undefined) outputTok = outT;
      } catch {
        // ignore non-JSON line
      }
    }
    if (parts.length > 0) text = parts.join('\n');
    if (!sessionId) {
      const m = `${rawStdout}\n${opts.stderr ?? ''}`.match(/session\s+id:\s*(\S+)/i);
      if (m?.[1]) sessionId = m[1];
    }
  } else {
    // Generic JSON / NDJSON fallback for gemini, goose, cline, roo, aider, plandex, amp, custom CLIs
    const trimmed = rawStdout.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof parsed.session_id === 'string') sessionId = parsed.session_id;
        else if (typeof parsed.sessionId === 'string') sessionId = parsed.sessionId;
        else if (typeof parsed.thread_id === 'string') sessionId = parsed.thread_id;
        const body = parsed.response ?? parsed.result ?? parsed.text ?? parsed.output ?? parsed.content;
        if (typeof body === 'string') text = body;
        inputTok = numField(parsed.usage, 'input_tokens') ?? numField(parsed.stats, 'input_tokens');
        outputTok = numField(parsed.usage, 'output_tokens') ?? numField(parsed.stats, 'output_tokens');
      } catch {
        // plain text fallback
      }
    }
  }

  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let statusIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^Status:\s*(DONE|FAIL|BLOCKED|PASS)\b/.test(lines[i] ?? '')) {
      statusIdx = i;
      break;
    }
  }
  const hasStatusLine = statusIdx !== -1;
  const sliced = !opts.keepFullText && hasStatusLine ? lines.slice(statusIdx) : lines;
  const reportText = sliced.slice(-50).join('\n').trim();

  const out: ExtractedWorkerOutput = { sessionId, reportText, hasStatusLine };
  if (inputTok !== undefined || outputTok !== undefined) {
    out.tokens = {
      ...(inputTok !== undefined ? { input: inputTok } : {}),
      ...(outputTok !== undefined ? { output: outputTok } : {}),
    };
  }
  if (costDeltaUsd !== undefined) out.costDeltaUsd = costDeltaUsd;
  return out;
}

/**
 * Execute a workflow script step with timeout, capturing full output to <stepId>.log.
 */
export function runScriptStep(
  taskDir: string,
  stepId: string,
  opts: { packageRoot?: string; cwd?: string; command?: string; timeoutMs?: number } = {},
): { ok: boolean; status: string; exitCode: number; timedOut: boolean; durationMs: number; logPath: string } {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const state = readRunState(taskDir);
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  const step = byId.get(stepId);
  if (step?.type !== 'script') {
    throw new Error(`Step "${stepId}" is not a script step in workflow "${state.workflow}"`);
  }

  const cmd = opts.command ?? step.run;
  if (!cmd) throw new Error(`Script step "${stepId}" has no command`);

  const start = Date.now();
  const res = spawnSync(cmd, {
    shell: true,
    cwd: opts.cwd ?? process.cwd(),
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 300_000,
  });
  const durationMs = Date.now() - start;
  const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT');
  const exitCode = res.status ?? (timedOut ? 124 : 1);
  const ok = !timedOut && exitCode === 0;
  const status = ok ? 'done' : 'failed';

  const logPath = path.join(taskDir, `${stepId}.log`);
  const logBody = [res.stdout ?? '', res.stderr ?? '', timedOut ? '\n[TIMEOUT]\n' : ''].join('');
  fs.writeFileSync(logPath, logBody, 'utf8');

  const prev = state.steps[stepId] ?? { status: 'pending', attempts: 0 };
  state.steps[stepId] = {
    ...prev,
    status,
    attempts: (prev.attempts ?? 0) + 1,
    durationMs,
    exitCode,
  };
  writeRunState(taskDir, state);
  return { ok, status, exitCode, timedOut, durationMs, logPath };
}

/**
 * Compute run status, ready steps (respecting when/join), validation errors, and telemetry totals.
 */
export function getRunStatus(
  taskDir: string,
  opts: { packageRoot?: string; homeDir?: string; rosterPath?: string } = {},
): {
  workflow: string;
  steps: Record<string, StepState>;
  readySteps: string[];
  errors: string[];
  strikes: string[];
  dissents: string[];
  budgetExceeded: boolean;
  totals: { durationMs: number; inputTokens: number; outputTokens: number; costUsd: number };
} {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const state = readRunState(taskDir);
  const validation = checkRun(taskDir, opts);
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);

  const readySteps: string[] = [];
  for (const [id, step] of byId.entries()) {
    const cur = state.steps[id];
    if (cur?.status !== 'pending') continue;
    if (!matchesWhenCondition(step, state.steps as unknown as Record<string, unknown>)) continue;
    const needs = step.needs ?? [];
    let doneCount = 0;
    let allSettled = true;
    for (const dep of needs) {
      const depStatus = state.steps[dep]?.status;
      if (depStatus === 'done') doneCount += 1;
      if (depStatus !== 'done' && depStatus !== 'skipped') {
        allSettled = false;
        break;
      }
    }
    if (!allSettled) continue;
    if (step.join === 'any_success' && needs.length > 0 && doneCount === 0) continue;
    readySteps.push(id);
  }

  let durationMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  for (const s of Object.values(state.steps)) {
    if (typeof s.durationMs === 'number') durationMs += s.durationMs;
    if (typeof s.tokens?.input === 'number') inputTokens += s.tokens.input;
    if (typeof s.tokens?.output === 'number') outputTokens += s.tokens.output;
    if (typeof s.tokens?.costUsd === 'number') costUsd += s.tokens.costUsd;
  }

  const roundedCost = Number(costUsd.toFixed(6));
  const maxCost = state.budget?.maxCostUsd;
  const budgetExceeded = typeof maxCost === 'number' && Number.isFinite(maxCost) && roundedCost >= maxCost;

  return {
    workflow: state.workflow,
    steps: state.steps,
    readySteps,
    errors: validation.errors,
    strikes: validation.strikes,
    dissents: validation.dissents,
    budgetExceeded,
    totals: {
      durationMs,
      inputTokens,
      outputTokens,
      costUsd: roundedCost,
    },
  };
}

export interface RunStepOptions {
  packageRoot?: string;
  homeDir?: string;
  rosterPath?: string;
  cwd?: string;
  role?: string;
  timeoutMs?: number;
  force?: boolean;
  prepare?: boolean;
  spawnRunner?: (
    command: string,
    args: string[],
    opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
  ) => { status: number | null; stdout: string; stderr: string; timedOut?: boolean };
}

export interface RunStepResult {
  ok: boolean;
  stepId: string;
  status: string;
  role?: string;
  cli?: string;
  reportPath?: string;
  sessionId?: string | null;
  durationMs: number;
  exitCode: number;
  output: string;
}

const READ_ONLY_STEP_ROLES = new Set(['reviewer', 'security']);

/**
 * Execute a single workflow step (script or agent) deterministically, updating `run.json` and `<step>-report.md`.
 * Enforces the 2-strike circuit breaker and optional `budget.maxCostUsd` guardrail.
 */
export function runStep(taskDir: string, stepId: string, opts: RunStepOptions = {}): RunStepResult {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = opts.homeDir ?? os.homedir();
  const state = readRunState(taskDir);
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  const step = byId.get(stepId);
  if (!step) throw new Error(`Unknown step "${stepId}" in workflow "${state.workflow}"`);

  if (step.type === 'gate') {
    throw new Error(`Gate step "${stepId}" requires human approval via --approve-gate <dir> ${stepId}`);
  }

  const maxCost = state.budget?.maxCostUsd;
  if (typeof maxCost === 'number' && Number.isFinite(maxCost)) {
    const spent = Object.values(state.steps).reduce((sum, s) => sum + (s.tokens?.costUsd ?? 0), 0);
    if (spent >= maxCost) {
      return {
        ok: false,
        stepId,
        status: 'blocked-budget',
        durationMs: 0,
        exitCode: 1,
        output: `Budget limit reached ($${spent.toFixed(4)} >= maxCostUsd $${maxCost.toFixed(4)})`,
      };
    }
  }

  if (step.type === 'script') {
    const sres = runScriptStep(taskDir, stepId, {
      packageRoot,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
    return {
      ok: sres.ok,
      stepId,
      status: sres.status,
      durationMs: sres.durationMs,
      exitCode: sres.exitCode,
      reportPath: sres.logPath,
      output: fs.existsSync(sres.logPath) ? fs.readFileSync(sres.logPath, 'utf8').slice(-1000) : '',
    };
  }

  const prev = state.steps[stepId] ?? { status: 'pending', attempts: 0 };
  if (!opts.force && prev.status === 'failed' && prev.attempts >= 2) {
    throw new Error(
      `Circuit breaker: step "${stepId}" already failed ${prev.attempts} times (pass --force or --rerun-from to retry)`,
    );
  }

  const briefPath = path.join(taskDir, `${stepId}-brief.md`);
  if (opts.prepare !== false && !fs.existsSync(briefPath)) {
    prepareStep(taskDir, stepId, {
      packageRoot,
      homeDir,
      ...(opts.rosterPath ? { rosterPath: opts.rosterPath } : {}),
    });
  }
  const latestState = readRunState(taskDir);

  const rosterErrors: string[] = [];
  const roster = loadRoster(taskDir, homeDir, rosterErrors, opts.rosterPath, opts.cwd ?? process.cwd());
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));
  const roleName = opts.role ?? step.role ?? 'tech-lead';
  const roleCfg = roster?.get(roleName);
  const cli = roleCfg?.cli;
  if (!cli) {
    throw new Error(`No CLI configured for role "${roleName}" in team.json`);
  }

  const prompt = fs.existsSync(briefPath)
    ? fs.readFileSync(briefPath, 'utf8')
    : `Execute workflow step "${stepId}" for role "${roleName}".`;
  const existingSession = latestState.sessions?.[roleName]?.id;
  const spec = buildDispatchCommand({
    cli,
    ...(roleCfg.model ? { model: roleCfg.model } : {}),
    ...(roleCfg.effort ? { effort: roleCfg.effort } : {}),
    mode: READ_ONLY_STEP_ROLES.has(roleName) ? 'read-only' : 'write',
    prompt,
    ...(existingSession && (roleCfg as RosterRole & { resume?: boolean }).resume !== false
      ? { sessionId: existingSession }
      : {}),
  });

  const baseDir = opts.cwd ?? process.cwd();
  const workDir = resolveRoleRepoDir(baseDir, roleCfg.repo);
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const start = Date.now();
  const runner =
    opts.spawnRunner ??
    ((command: string, args: string[], runOpts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number }) => {
      const res = spawnSync(command, args, {
        cwd: runOpts.cwd,
        ...(runOpts.env ? { env: runOpts.env } : {}),
        encoding: 'utf8',
        timeout: runOpts.timeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT');
      return {
        status: res.status ?? (timedOut ? 124 : 1),
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        timedOut,
      };
    });

  const runOut = runner(spec.command, spec.args, { cwd: workDir, ...(spec.env ? { env: spec.env } : {}), timeoutMs });
  const durationMs = Date.now() - start;
  const extracted = extractWorkerOutput(cli, runOut.stdout, { stderr: runOut.stderr });
  const exitCode = runOut.status ?? (runOut.timedOut ? 124 : 1);

  const reportBody = extracted.reportText || runOut.stderr.trim() || 'Status: FAIL\n- No output produced.\n';
  const reportPath = path.join(taskDir, `${stepId}-report.md`);
  fs.writeFileSync(reportPath, `${reportBody}\n`, 'utf8');

  const blocked = /\bStatus:\s*BLOCKED\b/i.test(reportBody);
  const failed =
    exitCode !== 0 || runOut.timedOut || !extracted.hasStatusLine || /\bStatus:\s*FAIL\b/i.test(reportBody);
  const nextStatus = blocked ? 'blocked' : failed ? 'failed' : 'done';

  latestState.steps[stepId] = {
    ...prev,
    status: nextStatus,
    attempts: (prev.attempts ?? 0) + 1,
    durationMs,
    exitCode,
    ...(extracted.tokens || extracted.costDeltaUsd !== undefined
      ? {
          tokens: {
            ...(extracted.tokens?.input !== undefined ? { input: extracted.tokens.input } : {}),
            ...(extracted.tokens?.output !== undefined ? { output: extracted.tokens.output } : {}),
            ...(extracted.costDeltaUsd !== undefined ? { costUsd: extracted.costDeltaUsd } : {}),
          },
        }
      : {}),
  };
  if (extracted.sessionId) {
    latestState.sessions ??= {};
    latestState.sessions[roleName] = { cli, id: extracted.sessionId };
  }
  writeRunState(taskDir, latestState);

  return {
    ok: nextStatus === 'done',
    stepId,
    status: nextStatus,
    role: roleName,
    cli,
    reportPath,
    sessionId: extracted.sessionId,
    durationMs,
    exitCode,
    output: reportBody,
  };
}

/**
 * Validate `run.json` via `checkRun` and record human approval (`approvedBy: "user"`) for a gate step.
 */
export function approveGate(
  taskDir: string,
  stepId: string,
  opts: { packageRoot?: string; homeDir?: string; rosterPath?: string; note?: string } = {},
): { ok: boolean; errors: string[]; dissents: string[] } {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const state = readRunState(taskDir);
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  const step = byId.get(stepId);
  if (step?.type !== 'gate') {
    throw new Error(`Step "${stepId}" is not a gate step in workflow "${state.workflow}"`);
  }

  const prev = state.steps[stepId] ?? { status: 'pending', attempts: 0 };
  state.steps[stepId] = {
    ...prev,
    status: 'done',
    attempts: Math.max(1, prev.attempts ?? 0),
    approvedBy: 'user',
  };
  writeRunState(taskDir, state);

  const report = checkRun(taskDir, opts);
  if (report.errors.length > 0) {
    state.steps[stepId] = prev;
    writeRunState(taskDir, state);
    return { ok: false, errors: report.errors, dissents: report.dissents };
  }

  const boardPath = path.join(taskDir, 'board.md');
  const note = opts.note ? ` (${opts.note})` : '';
  const line = `[${stepId}] user → tech-lead: DECISION approved${note}\n`;
  if (fs.existsSync(boardPath)) {
    fs.appendFileSync(boardPath, line, 'utf8');
  }

  return { ok: true, errors: [], dissents: report.dissents };
}

/**
 * Create (or reuse) an isolated git worktree for a role, resolving `role.repo` in multi-repo workspaces.
 */
export function setupRoleWorktree(
  targetDir: string,
  roleName: string,
  slugOrBranch: string,
  opts: { baseRef?: string; homeDir?: string; cwd?: string } = {},
): { worktreeDir: string; repoDir: string; branch: string; created: boolean } {
  if (opts.baseRef?.startsWith('-')) {
    throw new Error(`Invalid baseRef "${opts.baseRef}"`);
  }
  const rosterErrors: string[] = [];
  const roster = loadRoster(targetDir, opts.homeDir ?? os.homedir(), rosterErrors, undefined, opts.cwd ?? targetDir);
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));
  const roleCfg = roster?.get(roleName);
  const repoDir = resolveRoleRepoDir(targetDir, roleCfg?.repo);
  const repoName = path.basename(repoDir);
  const safeSlug = slugOrBranch.replace(/[^a-zA-Z0-9._/-]+/g, '-').replace(/^-+|-+$/g, '') || 'work';
  const branch = `${safeSlug}-${roleName}`;
  const worktreeDir = path.resolve(repoDir, '..', `${repoName}-${roleName}`);

  if (fs.existsSync(worktreeDir)) {
    return { worktreeDir, repoDir, branch, created: false };
  }

  const args = ['worktree', 'add', worktreeDir, '-b', branch, ...(opts.baseRef ? [opts.baseRef] : [])];
  execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { worktreeDir, repoDir, branch, created: true };
}

/**
 * Clean up managed sibling git worktrees (`<repo>-<role>`) for a repository or umbrella workspace.
 */
export function cleanRoleWorktrees(
  targetDir: string,
  roles: string[],
  opts: { homeDir?: string; cwd?: string } = {},
): { removed: string[] } {
  const roster = loadRoster(targetDir, opts.homeDir ?? os.homedir(), [], undefined, opts.cwd ?? targetDir);
  const removed: string[] = [];
  for (const roleName of roles) {
    const roleCfg = roster?.get(roleName);
    const repoDir = resolveRoleRepoDir(targetDir, roleCfg?.repo);
    const worktreeDir = path.resolve(repoDir, '..', `${path.basename(repoDir)}-${roleName}`);
    if (!fs.existsSync(worktreeDir)) continue;
    execFileSync('git', ['worktree', 'remove', '--force', worktreeDir], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    removed.push(worktreeDir);
  }
  return { removed };
}
