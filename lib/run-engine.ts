import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkRun,
  computeRoleFingerprints,
  findSeparationViolations,
  isNonWriteRole,
  isReadOnlyRole,
  isSafeRelativeArtifact,
  loadRoster,
  loadWorkflow,
  matchesWhenCondition,
  PROTECTED_SKIP_ROLES,
  type RosterRole,
  validateWorkflow,
  type WorkflowStep,
} from './check-run.js';
import { buildDispatchCommand, resolveSpawnCommand } from './cli-discovery.js';
import { type ContextSummary, inspectContext } from './context-inspector.js';
import { readJsonFile, writeFileAtomic } from './fs-utils.js';
import { DEFAULT_PACKAGE_ROOT, sha256 } from './manifest.js';
import { runProcess } from './proc.js';

export interface StepState {
  status: string;
  attempts: number;
  approvedBy?: string;
  route?: string | string[];
  skipReason?: string;
  stale?: boolean;
  /** Role the step actually ran as (resolved for `owner` steps). */
  role?: string;
  durationMs?: number;
  exitCode?: number;
  timedOut?: boolean;
  tokens?: { input?: number; output?: number; costUsd?: number };
  /** In-flight worker claim; a result is only accepted while its claim is still current. */
  claim?: { id: string; at: number; ttlMs: number };
}

export interface RunState {
  slug: string;
  workflow: string;
  context?: ContextSummary;
  budget?: { maxCostUsd?: number };
  /** Spend of step results discarded by reruns; keeps budget caps honest across retries. */
  carriedCostUsd?: number;
  roleFingerprints?: Record<string, string>;
  /** Roles excluded from this run only (team.json is untouched). */
  skipRoles?: string[];
  /** Default nested repo for roles without their own `repo` (run-level target). */
  repo?: string;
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

function isRoleDisabled(
  step: WorkflowStep,
  roster: Map<string, RosterRole> | null,
  skipRoles: readonly string[] = [],
): boolean {
  if (!roster || step.type !== 'agent' || step.conditional || step.when || !step.role || step.role === 'owner') {
    return false;
  }
  if (step.role === 'panel') {
    const active = (step.panel ?? []).filter(
      (m) => roster.has(m) && roster.get(m)?.enabled !== false && !skipRoles.includes(m),
    );
    return active.length === 0;
  }
  const cfg = roster.get(step.role);
  return !cfg || cfg.enabled === false || skipRoles.includes(step.role);
}

function readRunState(taskDir: string): RunState {
  const runPath = path.join(taskDir, 'run.json');
  if (!fs.existsSync(runPath)) throw new Error(`run.json not found in ${taskDir}`);
  return readJsonFile<RunState>(runPath);
}

function writeRunState(taskDir: string, state: RunState): void {
  writeFileAtomic(path.join(taskDir, 'run.json'), `${JSON.stringify(state, null, 2)}\n`);
}

const heldRunLocks = new Set<string>();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Probe whether `dir` sits on a case-insensitive filesystem (e.g. default macOS APFS). */
function isCaseInsensitiveDir(dir: string): boolean {
  const probe = path.join(dir, `.case-probe-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.writeFileSync(probe, '');
    return fs.existsSync(probe.replace(/case-probe/, 'CASE-PROBE'));
  } catch {
    return false;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

/** Whether the `pid-random` owner token names a process that is still running (unparsable tokens count as dead). */
function ownerAlive(token: string): boolean {
  const pid = Number.parseInt(token, 10);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Reset a just-published file's mtime so lease and staleness ages count from publication, not from the tmp write. */
function touchNow(file: string): void {
  try {
    const now = new Date();
    fs.utimesSync(file, now, now);
  } catch {
    // best effort
  }
}

/** A fully written `pid-random` owner token; anything else (empty, truncated) may be a write in progress. */
function isCompleteToken(token: string): boolean {
  return /^\d+-[a-z0-9]+$/.test(token);
}

const LOCK_STALE_MS = 30_000;
const LOCK_LEASE_MS = 600_000;

/** Whether a claim file is still held by a live contender (empty/unreadable claims stay live until LOCK_LEASE_MS). */
function isClaimLive(claimPath: string): boolean {
  let age: number;
  try {
    age = Date.now() - fs.statSync(claimPath).mtimeMs;
  } catch {
    return true;
  }
  let token: string;
  try {
    token = fs.readFileSync(claimPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    return age <= LOCK_LEASE_MS;
  }
  if (!isCompleteToken(token)) return age <= LOCK_LEASE_MS; // possibly a partially written token
  return ownerAlive(token) && age <= LOCK_LEASE_MS;
}

/**
 * Take over a stale `run.lock` using identity-keyed claims (`run.lock.claim-<ino>-<mtimeMs>-<gen>`).
 *
 * Why this is race-free: a stale lock's owner is dead, newcomers' atomic creates fail while it exists,
 * and only one contender wins each claim generation (atomic hard-link, or O_EXCL fallback). The winner
 * re-verifies the lock's inode, mtime, and content before atomically replacing it with `renameSync`.
 *
 * Assumptions:
 * - Mutual exclusion holds unless a process is suspended longer than the 10-minute lease
 *   (`LOCK_LEASE_MS`) inside a short critical section (lease assumption).
 * - Owner liveness is a pid probe, so contenders must share one PID namespace (one host or container).
 * - Old-version (`<=0.17.4`) processes using the legacy takeover protocol must not run concurrently
 *   against the same task directory during upgrade.
 */
function claimStaleLock(lockPath: string, seen: fs.Stats, owner: string): boolean {
  const identity = `${seen.ino}-${seen.mtimeMs}`;
  const age = Date.now() - seen.mtimeMs;
  let observed: string | null = null;
  try {
    observed = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    if (age <= LOCK_LEASE_MS) return false;
  }
  if (age <= LOCK_LEASE_MS && (observed === null || !isCompleteToken(observed) || ownerAlive(observed))) return false;

  const tmp = `${lockPath}.${owner}.tmp`;
  const claimPrefix = `${lockPath}.claim-${identity}-`;
  try {
    fs.writeFileSync(tmp, owner);
    let n = 0;
    for (; ; n++) {
      const candidate = `${claimPrefix}${n}`;
      let created = false;
      try {
        fs.linkSync(tmp, candidate);
        touchNow(candidate); // the tmp file's mtime predates publication; the lease starts now
        created = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EXDEV') {
          try {
            fs.writeFileSync(candidate, owner, { flag: 'wx' });
            created = true;
          } catch (e2) {
            if ((e2 as NodeJS.ErrnoException).code !== 'EEXIST') return false;
          }
        } else if (code !== 'EEXIST') {
          return false;
        }
      }
      if (created) {
        break;
      }
      try {
        if (
          fs.readFileSync(candidate, 'utf8') === owner &&
          Date.now() - fs.statSync(candidate).mtimeMs <= LOCK_LEASE_MS / 2
        ) {
          break; // our own claim from an earlier aborted attempt: resume it
        }
      } catch {
        // fall through to the liveness check
      }
      if (isClaimLive(candidate)) return false;
    }

    let matches = false;
    let replaced = false; // the lock is confirmed gone or different: identity X can never come back
    try {
      const cur = fs.statSync(lockPath);
      if (cur.ino === seen.ino && cur.mtimeMs === seen.mtimeMs) {
        matches = observed === null ? true : fs.readFileSync(lockPath, 'utf8') === observed;
      } else replaced = true;
    } catch (err) {
      replaced = (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (!matches) {
      // Only a confirmed replacement may drop the claim; after a transient error the generation must stay occupied
      // so a second contender cannot win it again.
      if (replaced) fs.rmSync(`${claimPrefix}${n}`, { force: true });
      return false;
    }

    // Fresh tmp inode so `lockPath` never shares an inode with `claimPath`, then atomic overwrite.
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, owner);
    // The claim must still be well inside its lease, or a successor generation may already be installing.
    if (Date.now() - fs.statSync(`${claimPrefix}${n}`).mtimeMs > LOCK_LEASE_MS / 2) return false;
    touchNow(tmp); // the lease counts from publication, not from the tmp write
    fs.renameSync(tmp, lockPath);

    const dir = path.dirname(lockPath);
    const claimBase = `${path.basename(lockPath)}.claim-${identity}-`;
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (entry.startsWith(claimBase)) fs.rmSync(path.join(dir, entry), { force: true });
      }
    } catch {
      // best-effort cleanup
    }
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Atomically create `lockPath` with `owner` via hard-link from a private tmp file (O_EXCL fallback). */
function tryCreateLock(lockPath: string, owner: string): boolean {
  const tmp = `${lockPath}.${owner}.tmp`;
  try {
    fs.writeFileSync(tmp, owner);
    try {
      fs.linkSync(tmp, lockPath);
      touchNow(lockPath); // the tmp file's mtime predates publication; the lease starts now
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EXDEV') {
        try {
          fs.writeFileSync(lockPath, owner, { flag: 'wx' });
          return true;
        } catch (e2) {
          if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') return false;
          throw e2;
        }
      }
      throw err;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Take the per-run mutation lock (`run.lock`). Only ever held across short synchronous sections. */
function lockRun(taskDir: string): () => void {
  const lockPath = path.join(taskDir, 'run.lock');
  if (heldRunLocks.has(lockPath)) return () => {};
  const owner = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (tryCreateLock(lockPath, owner)) break;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for run lock ${lockPath}`);
    try {
      const seen = fs.statSync(lockPath);
      if (Date.now() - seen.mtimeMs > LOCK_STALE_MS && claimStaleLock(lockPath, seen, owner)) break;
    } catch {
      // lock vanished or was taken over meanwhile; retry
    }
    sleepSync(20);
  }
  heldRunLocks.add(lockPath);
  return () => {
    heldRunLocks.delete(lockPath);
    try {
      if (fs.readFileSync(lockPath, 'utf8') === owner) fs.rmSync(lockPath, { force: true });
    } catch {
      // already gone
    }
  };
}

export function withRunLock<T>(taskDir: string, fn: () => T): T {
  const unlock = lockRun(taskDir);
  try {
    return fn();
  } finally {
    unlock();
  }
}

/** Atomic read-modify-write of run.json. */
function updateRunState(taskDir: string, fn: (state: RunState) => void): void {
  withRunLock(taskDir, () => {
    const state = readRunState(taskDir);
    fn(state);
    writeRunState(taskDir, state);
  });
}

/** Claim a step for one worker. Throws when another worker holds a fresh claim. */
function claimStep(taskDir: string, stepId: string, ttlMs: number): string {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let claimed = false;
  updateRunState(taskDir, (state) => {
    state.steps[stepId] ??= { status: 'pending', attempts: 0 };
    const cur = state.steps[stepId];
    if (cur.claim && Date.now() - cur.claim.at < (cur.claim.ttlMs ?? ttlMs)) {
      throw new Error(`Step "${stepId}" is already running (claimed by another worker)`);
    }
    cur.claim = { id: token, at: Date.now(), ttlMs };
    claimed = true;
  });
  return claimed ? token : '';
}

function releaseClaim(taskDir: string, stepId: string, token: string): void {
  if (!token) return;
  try {
    updateRunState(taskDir, (state) => {
      if (state.steps[stepId]?.claim?.id === token) delete state.steps[stepId]?.claim;
    });
  } catch {
    // run.json may be gone; nothing to release
  }
}

function claimIsCurrent(taskDir: string, stepId: string, token: string): boolean {
  if (!token) return true;
  return readRunState(taskDir).steps[stepId]?.claim?.id === token;
}

/** Reject a role that cannot run the step (no CLI, disabled/skipped, or read-only vs write mismatch). */
function assertRoleDispatchable(
  stepId: string,
  step: { role?: string },
  role: string,
  roster: Map<string, RosterRole> | null | undefined,
  state: RunState,
): void {
  const roleCfg = roster?.get(role);
  if (!roleCfg?.cli) throw new Error(`No CLI configured for role "${role}" in team.json`);
  if (roleCfg.enabled === false || (state.skipRoles ?? []).includes(role)) {
    throw new Error(`Role "${role}" is disabled or skipped for this run; refusing to dispatch step "${stepId}"`);
  }
  if (
    step.role &&
    step.role !== 'owner' &&
    step.role !== 'panel' &&
    isReadOnlyRole(step.role) !== isReadOnlyRole(role)
  ) {
    throw new Error(
      `Step "${stepId}" is a ${isReadOnlyRole(step.role) ? 'read-only' : 'write'} step; role "${role}" cannot replace "${step.role}"`,
    );
  }
}

/** Fold a finished attempt's spend into the run total before a retry overwrites the step's tokens. */
function carryPriorCost(state: RunState, stepId: string): void {
  const cost = state.steps[stepId]?.tokens?.costUsd;
  if (typeof cost === 'number') state.carriedCostUsd = Number(((state.carriedCostUsd ?? 0) + cost).toFixed(6));
}

/** Apply a worker result only if its claim is still current; a reset or superseded attempt is discarded. */
function commitStep(taskDir: string, stepId: string, token: string, mutate: (state: RunState) => void): void {
  withRunLock(taskDir, () => {
    const state = readRunState(taskDir);
    if (token && state.steps[stepId]?.claim?.id !== token) {
      throw new Error(`Step "${stepId}" was reset or superseded while running; its result was discarded`);
    }
    mutate(state);
    delete state.steps[stepId]?.claim;
    writeRunState(taskDir, state);
  });
}

function loadValidatedWorkflow(packageRoot: string, taskDir: string, workflowName: string): Map<string, WorkflowStep> {
  const rawSteps = loadWorkflow(packageRoot, taskDir, workflowName);
  if (!rawSteps) throw new Error(`Unknown workflow "${workflowName}"`);
  const wfErrors: string[] = [];
  const byId = validateWorkflow(workflowName, rawSteps, wfErrors);
  if (wfErrors.length > 0) throw new Error(wfErrors.join('; '));
  return byId;
}

/** Refuse to start or continue a run whose roster breaks separation of duties, so the gate does not fail late. */
function assertSeparationOfDuties(roster: Map<string, RosterRole> | null): void {
  if (!roster) return;
  const violations = findSeparationViolations(roster);
  if (violations.length > 0) throw new Error(`team.json: ${violations.join('; team.json: ')}`);
}

/**
 * Initialize a new orchestration task workspace (run.json, board.md, contracts/).
 */
export function initRun(
  taskDir: string,
  workflowName: string = 'feature',
  opts: {
    packageRoot?: string;
    homeDir?: string;
    cwd?: string;
    rosterPath?: string;
    force?: boolean;
    skipRoles?: string[];
    repo?: string;
  } = {},
): { runPath: string; boardPath: string; workflow: string; steps: Record<string, StepState> } {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = opts.homeDir ?? os.homedir();
  const byId = loadValidatedWorkflow(packageRoot, taskDir, workflowName);

  const rosterErrors: string[] = [];
  const roster = loadRoster(taskDir, homeDir, rosterErrors, opts.rosterPath);
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));
  assertSeparationOfDuties(roster);

  const skipRoles = [...new Set(opts.skipRoles ?? [])];
  for (const role of skipRoles) {
    if (PROTECTED_SKIP_ROLES.includes(role)) {
      throw new Error(`--skip-role cannot skip "${role}" (protected: ${PROTECTED_SKIP_ROLES.join(', ')})`);
    }
    if (!roster?.has(role)) throw new Error(`--skip-role: unknown role "${role}" (not in team.json)`);
  }

  if (opts.repo !== undefined) assertTargetRepo(opts.cwd ?? process.cwd(), opts.repo);

  const runPath = path.join(taskDir, 'run.json');
  if (!opts.force && fs.existsSync(runPath)) {
    throw new Error(`run.json already exists in ${taskDir} (use --force to overwrite)`);
  }

  for (const name of ['run.json', 'board.md', 'contracts']) {
    try {
      if (fs.lstatSync(path.join(taskDir, name)).isSymbolicLink()) {
        throw new Error(`${path.join(taskDir, name)} is a symlink; refusing to write through it`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  fs.mkdirSync(path.join(taskDir, 'contracts'), { recursive: true });
  const boardPath = path.join(taskDir, 'board.md');
  if (opts.force && fs.existsSync(boardPath) && fs.existsSync(runPath)) {
    fs.renameSync(boardPath, path.join(taskDir, `board.${Date.now()}.prev.md`));
  }
  if (!fs.existsSync(boardPath)) {
    fs.writeFileSync(boardPath, '# Task Board\n', 'utf8');
  }

  const steps: Record<string, StepState> = {};
  for (const [id, step] of byId.entries()) {
    steps[id] = { status: isRoleDisabled(step, roster, skipRoles) ? 'skipped' : 'pending', attempts: 0 };
  }

  const state: RunState = {
    slug: path.basename(taskDir),
    workflow: workflowName,
    context: inspectContext(opts.cwd ?? process.cwd()),
    ...(readBudgetConfig(taskDir, homeDir, opts.rosterPath)
      ? { budget: readBudgetConfig(taskDir, homeDir, opts.rosterPath) }
      : {}),
    roleFingerprints: roster ? computeRoleFingerprints(roster) : {},
    ...(skipRoles.length > 0 ? { skipRoles } : {}),
    ...(opts.repo !== undefined ? { repo: opts.repo } : {}),
    steps,
    sessions: {},
    sendbacks: [],
    artifactBaselines: {},
  };
  withRunLock(taskDir, () => writeRunState(taskDir, state));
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

const CHECK_LOG_TAIL_LINES = 40;

/** Board lines addressed only to `role`, formatted as a prompt section ('' when none). */
function boardSectionFor(taskDir: string, role: string): string {
  const boardPath = path.join(taskDir, 'board.md');
  if (!fs.existsSync(boardPath)) return '';
  const lines: string[] = [];
  for (const raw of fs.readFileSync(boardPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^\[[^\]]+\]\s+\S+\s+→\s+(\S+):/.exec(line);
    if (m?.[1] === role) lines.push(line);
  }
  return lines.length > 0 ? `\n\nBoard messages for ${role}:\n${lines.join('\n')}` : '';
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
  updateRunState(taskDir, (latest) => {
    latest.artifactBaselines ??= {};
    latest.artifactBaselines[stepId] = baselines;
  });

  const rosterErrors: string[] = [];
  const roster = loadRoster(taskDir, homeDir, rosterErrors, opts.rosterPath);

  const targetRoles = new Set<string>(['all']);
  if (step.role === 'panel') {
    // Shared brief: only `all` lines. Member-addressed lines are appended per panelist at dispatch (boardSectionFor).
  } else if (step.role && step.role !== 'owner') {
    targetRoles.add(step.role);
  } else {
    targetRoles.add('tech-lead');
    if (step.role === 'owner') {
      targetRoles.add('owner');
      for (const r of resolveOwnerRoles(taskDir, roster)) targetRoles.add(r);
    }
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

  const planPath = path.join(taskDir, 'plan.md');
  const planSection = fs.existsSync(planPath)
    ? `\`\`\`markdown\n${fs.readFileSync(planPath, 'utf8').split(/\r?\n/).slice(0, 120).join('\n')}\n\`\`\``
    : '';
  const roleCfg = step.role && roster ? roster.get(step.role) : undefined;
  const scopeLines: string[] = [];
  if (roleCfg?.repo) scopeLines.push(`- Repo: \`${roleCfg.repo}\``);
  if (Array.isArray(roleCfg?.paths) && roleCfg.paths.length > 0) {
    scopeLines.push(`- Owned paths: ${roleCfg.paths.map((p) => `\`${p}\``).join(', ')}`);
  }

  const artifactsList = (step.artifacts ?? []).map((a) => `- \`${a}\``).join('\n') || '- (none)';
  const boardSection = scopedLines.length > 0 ? scopedLines.join('\n') : '(no scoped messages)';
  const contractsSection = contractBlocks.length > 0 ? contractBlocks.join('\n\n') : '(none)';

  // Read-only roles run in a sandbox that cannot execute the project's own checks (build tools
  // write caches and generated files). Hand them the result of the lead's script steps instead.
  const checkSections: string[] = [];
  if (step.role && step.role !== 'panel' && isReadOnlyRole(step.role)) {
    for (const depId of step.needs ?? []) {
      const dep = byId.get(depId);
      if (dep?.type !== 'script') continue;
      const logPath = path.join(taskDir, `${depId}.log`);
      if (!fs.existsSync(logPath)) continue;
      const tail = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).slice(-CHECK_LOG_TAIL_LINES).join('\n');
      checkSections.push(
        `### ${depId} (status: ${state.steps[depId]?.status ?? 'unknown'}, last ${CHECK_LOG_TAIL_LINES} lines of ${depId}.log)`,
        '```text',
        tail.trim() || '(empty log)',
        '```',
      );
    }
  }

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
    ...(planSection ? ['## Plan', planSection, ''] : []),
    '## Contracts',
    contractsSection,
    '',
    ...(checkSections.length > 0
      ? [
          '## Check Results',
          'The lead already ran these steps with write access. Treat them as authoritative; do not re-run them, and do not report BLOCKED because your sandbox is read-only.',
          ...checkSections,
          '',
        ]
      : []),
    '## Message Enum (use verbatim)',
    '```text',
    MESSAGE_ENUM_BLOCK,
    '```',
    '',
    '## Rules',
    '- Run one shell command per tool call; do not chain commands with `&&`, `;` or `|`.',
    ...(step.role && step.role !== 'panel' && !isReadOnlyRole(step.role)
      ? ['- Do not commit, push, or switch branches.']
      : []),
    '- Stay inside the scope above.',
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
  return withRunLock(taskDir, () => rerunFromStepLocked(taskDir, stepId, opts));
}

function rerunFromStepLocked(
  taskDir: string,
  stepId: string,
  opts: { packageRoot?: string; homeDir?: string; rosterPath?: string; from?: string; reason?: string },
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
    if (typeof prev.tokens?.costUsd === 'number') {
      state.carriedCostUsd = Number(((state.carriedCostUsd ?? 0) + prev.tokens.costUsd).toFixed(6));
    }
    if (isRoleDisabled(wfStep, roster, state.skipRoles ?? [])) {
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
  // Marker so check-run counts strikes per attempt rather than across the whole board history.
  const boardPath = path.join(taskDir, 'board.md');
  if (fs.existsSync(boardPath)) {
    const body = fs.readFileSync(boardPath, 'utf8');
    const lead = body.length > 0 && !body.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(boardPath, `${lead}# rerun: ${[...resetSet].join(',')}\n`, 'utf8');
  }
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
  const statusOut = execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
    cwd: worktreeDir,
    encoding: 'utf8',
  });
  // NUL-delimited: "XY path" entries; renames/copies carry the source path as the next field.
  const fields = statusOut.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const raw = fields[i] ?? '';
    if (raw.length < 4) continue;
    const code = raw.slice(0, 2);
    files.add(normalizePath(raw.slice(3)));
    if (/[RC]/.test(code)) {
      const from = fields[++i];
      if (from) files.add(normalizePath(from));
    }
  }
  if (opts.baseRef) {
    const diffOut = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', `${opts.baseRef}...HEAD`], {
      cwd: worktreeDir,
      encoding: 'utf8',
    });
    for (const raw of diffOut.split('\0')) {
      if (raw) files.add(normalizePath(raw));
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

export type WorkerStatus = 'DONE' | 'FAIL' | 'BLOCKED' | 'PASS';

/** Accepts `Status: X`, `**Status:** X`, `**Status**: X` and list/quote/heading prefixes. */
const STATUS_LINE_RE = /^[\s>#*-]*\**Status\**\s*:\s*\**\s*(DONE|FAIL|BLOCKED|PASS)\b(?!\s*\|)/i;

export interface ExtractedWorkerOutput {
  sessionId: string | null;
  reportText: string;
  hasStatusLine: boolean;
  /** Structured outcome parsed from the last status line, before the report is truncated. */
  status?: WorkerStatus;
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
        else if (typeof ev.result === 'string') parts.push(ev.result);
        else if (typeof ev.response === 'string') parts.push(ev.response);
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
  let status: WorkerStatus | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = STATUS_LINE_RE.exec(lines[i] ?? '');
    if (m?.[1]) {
      statusIdx = i;
      status = m[1].toUpperCase() as WorkerStatus;
      break;
    }
  }
  const hasStatusLine = statusIdx !== -1;
  const sliced = !opts.keepFullText && hasStatusLine ? lines.slice(statusIdx) : lines;
  const reportText = sliced.slice(-50).join('\n').trim();

  const out: ExtractedWorkerOutput = { sessionId, reportText, hasStatusLine, ...(status ? { status } : {}) };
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

  const cmd = opts.command ?? resolveChecksCommand(step, state, opts.cwd ?? process.cwd());
  if (!cmd) throw new Error(`Script step "${stepId}" has no command`);

  const token = claimStep(taskDir, stepId, (opts.timeoutMs ?? 300_000) + 60_000);
  try {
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

    commitStep(taskDir, stepId, token, (latest) => {
      const prev = latest.steps[stepId] ?? { status: 'pending', attempts: 0 };
      latest.steps[stepId] = { ...prev, status, attempts: (prev.attempts ?? 0) + 1, durationMs, exitCode };
    });
    return { ok, status, exitCode, timedOut, durationMs, logPath };
  } finally {
    releaseClaim(taskDir, stepId, token);
  }
}

/**
 * Compute run status, ready steps (respecting when/join), validation errors, and telemetry totals.
 */
/** Needs of a step with skipped dependencies replaced by their own needs, so a skipped role never lifts a prerequisite. */
function effectiveNeeds(
  stepId: string,
  state: RunState,
  byId: Map<string, WorkflowStep>,
  seen: Set<string> = new Set(),
): string[] {
  const out: string[] = [];
  for (const dep of byId.get(stepId)?.needs ?? []) {
    if (seen.has(dep)) continue;
    if (state.steps[dep]?.status === 'skipped') {
      seen.add(dep);
      out.push(...effectiveNeeds(dep, state, byId, seen));
    } else {
      out.push(dep);
    }
  }
  return [...new Set(out)];
}

/** Prerequisites of `stepId` that are not satisfied yet (empty means the step may run or be approved). */
function unmetPrerequisites(stepId: string, state: RunState, byId: Map<string, WorkflowStep>): string[] {
  const step = byId.get(stepId);
  if (!step) return [];
  const needs = effectiveNeeds(stepId, state, byId);
  const settled = (dep: string): boolean =>
    state.steps[dep]?.status === 'done' && (byId.get(dep)?.type !== 'gate' || state.steps[dep]?.approvedBy === 'user');
  const unmet = needs.filter((dep) => !settled(dep));
  if (step.join === 'any_success' && needs.length > 0) {
    // A skipped branch is not a success and must not be replaced by its (done) upstream.
    const live = (step.needs ?? []).filter((dep) => state.steps[dep]?.status !== 'skipped');
    const pool = live.length > 0 ? live : needs;
    return pool.some(settled) ? [] : pool;
  }
  return unmet;
}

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
    // A step another worker is already running must not be scheduled a second time.
    if (cur.claim && Date.now() - cur.claim.at < cur.claim.ttlMs) continue;
    if (!matchesWhenCondition(step, state.steps as unknown as Record<string, unknown>)) continue;
    if (unmetPrerequisites(id, state, byId).length > 0) continue;
    readySteps.push(id);
  }

  let durationMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = state.carriedCostUsd ?? 0;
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

export interface RunStepAsyncOptions {
  packageRoot?: string;
  homeDir?: string;
  rosterPath?: string;
  cwd?: string;
  role?: string;
  timeoutMs?: number;
  force?: boolean;
  prepare?: boolean;
  signal?: AbortSignal;
  onData?: (chunk: string) => void;
  asyncRunner?: AsyncSpawnRunner;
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
  timedOut?: boolean;
  output: string;
}

/**
 * Validate `run.json` via `checkRun` and record human approval (`approvedBy: "user"`) for a gate step.
 */
export function approveGate(
  taskDir: string,
  stepId: string,
  opts: { packageRoot?: string; homeDir?: string; rosterPath?: string; note?: string } = {},
): { ok: boolean; errors: string[]; dissents: string[] } {
  return withRunLock(taskDir, () => approveGateLocked(taskDir, stepId, opts));
}

function approveGateLocked(
  taskDir: string,
  stepId: string,
  opts: { packageRoot?: string; homeDir?: string; rosterPath?: string; note?: string },
): { ok: boolean; errors: string[]; dissents: string[] } {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const state = readRunState(taskDir);
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  const step = byId.get(stepId);
  if (step?.type !== 'gate') {
    throw new Error(`Step "${stepId}" is not a gate step in workflow "${state.workflow}"`);
  }

  const unmet = unmetPrerequisites(stepId, state, byId);
  if (unmet.length > 0) {
    return { ok: false, errors: [`gate "${stepId}" is not ready: waiting for ${unmet.join(', ')}`], dissents: [] };
  }
  // Validate the run before recording approval, so errors hidden by a closed run still block it.
  const before = checkRun(taskDir, opts);
  if (before.errors.length > 0) return { ok: false, errors: before.errors, dissents: before.dissents };

  const prev = state.steps[stepId] ?? { status: 'pending', attempts: 0 };
  state.steps[stepId] = {
    ...prev,
    status: 'done',
    attempts: Math.max(1, prev.attempts ?? 0),
    approvedBy: 'user',
  };
  writeRunState(taskDir, state);

  let report: ReturnType<typeof checkRun>;
  try {
    report = checkRun(taskDir, opts);
  } catch (err) {
    state.steps[stepId] = prev;
    writeRunState(taskDir, state);
    throw err;
  }
  if (report.errors.length > 0) {
    state.steps[stepId] = prev;
    writeRunState(taskDir, state);
    return { ok: false, errors: report.errors, dissents: report.dissents };
  }

  const boardPath = path.join(taskDir, 'board.md');
  const note = opts.note ? ` (${opts.note})` : '';
  const line = `[${stepId}] user → tech-lead: DECISION approved${note}\n`;
  try {
    if (fs.existsSync(boardPath)) {
      fs.appendFileSync(boardPath, line, 'utf8');
    }
  } catch (err) {
    state.steps[stepId] = prev;
    writeRunState(taskDir, state);
    throw err;
  }

  return { ok: true, errors: [], dissents: report.dissents };
}

/** A run-level `--repo` must be a relative, existing git repository inside the workspace. */
export function assertTargetRepo(baseDir: string, repo: string): void {
  if (!isSafeRelativeArtifact(repo) || !fs.existsSync(path.join(baseDir, repo, '.git'))) {
    throw new Error(`--repo: "${repo}" must be a relative git repository inside the workspace`);
  }
}

/** Role names become branch and directory suffixes, so they must not contain path syntax. */
function assertRoleName(roleName: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(roleName)) {
    throw new Error(`Invalid role name "${roleName}" (use letters, digits, "-" or "_")`);
  }
}

/**
 * Create (or reuse) an isolated git worktree for a role, resolving `role.repo` in multi-repo workspaces.
 */
export function setupRoleWorktree(
  targetDir: string,
  roleName: string,
  slugOrBranch: string,
  opts: { baseRef?: string; homeDir?: string; cwd?: string; repo?: string } = {},
): { worktreeDir: string; repoDir: string; branch: string; created: boolean } {
  if (opts.baseRef?.startsWith('-')) {
    throw new Error(`Invalid baseRef "${opts.baseRef}"`);
  }
  assertRoleName(roleName);
  const rosterErrors: string[] = [];
  const roster = loadRoster(targetDir, opts.homeDir ?? os.homedir(), rosterErrors, undefined, opts.cwd ?? targetDir);
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));
  if (roster && !roster.has(roleName)) throw new Error(`Role "${roleName}" not found in team.json`);
  const roleCfg = roster?.get(roleName);
  if (opts.repo !== undefined) assertTargetRepo(targetDir, opts.repo);
  const repoDir = resolveRoleRepoDir(targetDir, roleCfg?.repo ?? opts.repo);
  const repoName = path.basename(repoDir);
  const safeSlug = slugOrBranch.replace(/[^a-zA-Z0-9._/-]+/g, '-').replace(/^-+|-+$/g, '') || 'work';
  const branch = `${safeSlug}-${roleName}`;
  const worktreeDir = path.resolve(repoDir, '..', `${repoName}-${roleName}`);

  if (fs.existsSync(worktreeDir)) {
    const reg = assertManagedWorktree(repoDir, worktreeDir);
    if (!reg) throw new Error(`${worktreeDir} has a detached HEAD; refusing to reuse it`);
    return { worktreeDir, repoDir, branch: reg, created: false };
  }

  const args = ['worktree', 'add', worktreeDir, '-b', branch, ...(opts.baseRef ? [opts.baseRef] : [])];
  execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { worktreeDir, repoDir, branch, created: true };
}

function canonical(p: string): string {
  let r: string;
  try {
    r = fs.realpathSync.native(p); // expands Windows 8.3 short names, unlike fs.realpathSync
  } catch {
    r = path.resolve(p);
  }
  return process.platform === 'win32' ? r.toLowerCase().replace(/\\/g, '/') : r;
}

/** Worktrees registered in `repoDir`'s git metadata: canonical path → short branch name ('' if detached). */
function registeredWorktrees(repoDir: string): Map<string, string> {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const map = new Map<string, string>();
  let cur: string | null = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      cur = canonical(line.slice('worktree '.length));
      map.set(cur, '');
    } else if (line.startsWith('branch ') && cur) {
      map.set(cur, line.slice('branch '.length).replace(/^refs\/heads\//, ''));
    }
  }
  return map;
}

/** Throws unless `worktreeDir` is a real (non-symlink) linked worktree of `repoDir`; returns its branch ('' if detached). */
function assertManagedWorktree(repoDir: string, worktreeDir: string): string {
  const fail = (why: string): never => {
    throw new Error(`${worktreeDir} is not a git worktree of ${repoDir} (${why}); refusing to use it`);
  };
  if (fs.lstatSync(worktreeDir).isSymbolicLink()) return fail('symlink');
  const real = canonical(worktreeDir);
  if (real === canonical(repoDir)) return fail('main checkout');
  const branch = registeredWorktrees(repoDir).get(real);
  if (branch === undefined) return fail('not registered');
  const common = (dir: string) =>
    canonical(
      path.resolve(
        dir,
        execFileSync('git', ['rev-parse', '--git-common-dir'], {
          cwd: dir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim(),
      ),
    );
  if (common(worktreeDir) !== common(repoDir)) return fail('different repository');
  return branch;
}

/**
 * Clean up managed sibling git worktrees (`<repo>-<role>`) for a repository or umbrella workspace.
 */
export function cleanRoleWorktrees(
  targetDir: string,
  roles: string[],
  opts: { homeDir?: string; cwd?: string; repo?: string } = {},
): { removed: string[] } {
  const rosterErrors: string[] = [];
  const roster = loadRoster(targetDir, opts.homeDir ?? os.homedir(), rosterErrors, undefined, opts.cwd ?? targetDir);
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));
  if (opts.repo !== undefined) assertTargetRepo(targetDir, opts.repo);
  const removed: string[] = [];
  const failed: string[] = [];
  for (const roleName of roles) {
    assertRoleName(roleName);
    const roleCfg = roster?.get(roleName);
    const repoDir = resolveRoleRepoDir(targetDir, roleCfg?.repo ?? opts.repo);
    const worktreeDir = path.resolve(repoDir, '..', `${path.basename(repoDir)}-${roleName}`);
    if (!fs.existsSync(worktreeDir)) continue;
    try {
      assertManagedWorktree(repoDir, worktreeDir);
      const dirty = execFileSync('git', ['status', '--porcelain', '-uall'], {
        cwd: worktreeDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (dirty) throw new Error('worktree has uncommitted changes; commit, stash or discard them first');
      execFileSync('git', ['worktree', 'remove', worktreeDir], {
        cwd: repoDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      removed.push(worktreeDir);
    } catch (err) {
      failed.push(`${worktreeDir}: ${err instanceof Error ? err.message.trim() : String(err)}`);
    }
  }
  if (failed.length > 0) {
    throw new Error(`Failed to remove worktrees (removed ${removed.length}):\n  ${failed.join('\n  ')}`);
  }
  return { removed };
}

/**
 * Repo dirs a script step should run in: the distinct `repo` dirs of roles whose agent steps are done.
 * Falls back to `baseDir` when no role has a nested repo, so single-repo projects are unchanged.
 */
export function resolveScriptRepoDirs(
  baseDir: string,
  state: RunState,
  byId: Map<string, WorkflowStep>,
  roster: Map<string, RosterRole> | null,
): string[] {
  const dirs: string[] = [];
  if (roster) {
    for (const [id, wf] of byId) {
      if (wf.type !== 'agent' || !wf.role || state.steps[id]?.status !== 'done') continue;
      const role = state.steps[id]?.role ?? wf.role;
      const dir = resolveRoleRepoDir(baseDir, roster.get(role)?.repo ?? state.repo);
      if (dir !== baseDir && !dirs.includes(dir)) dirs.push(dir);
    }
  }
  return dirs.length > 0 ? dirs : [baseDir];
}

/**
 * Synthesize a stack-aware `checks` command when `checks` uses the default npm script string on a non-Node repo.
 */
export function resolveChecksCommand(step: WorkflowStep, _state: RunState, cwd: string): string | undefined {
  if (!step.run) return undefined;
  const isDefaultNpmChecks =
    step.id === 'checks' && step.run.trim() === 'npm run lint && npm run typecheck && npm test';
  if (!isDefaultNpmChecks) return step.run;
  if (fs.existsSync(path.join(cwd, 'package.json'))) return step.run;

  // Inspect the execution directory itself: a persisted run-level context may describe another repo
  // or contain outdated commands.
  const ctx = inspectContext(cwd);
  const parts: string[] = [];
  for (const key of ['lint', 'typecheck', 'build', 'test'] as const) {
    const val = ctx.commands[key];
    if (val && !parts.includes(val)) parts.push(val);
  }
  return parts.length > 0 ? parts.join(' && ') : step.run;
}

/**
 * Resolve owning write role(s) from failure logs/reports by longest matching path prefix in `team.json`.
 */
export function resolveOwnerRoles(taskDir: string, roster: Map<string, RosterRole> | null): string[] {
  if (!roster || roster.size === 0) return ['tech-lead'];
  const snippets: string[] = [];
  for (const rel of ['reproduce-report.md', 'checks.log', 'review-report.md', 'qa-report.md']) {
    const full = path.join(taskDir, rel);
    if (fs.existsSync(full)) {
      try {
        snippets.push(fs.readFileSync(full, 'utf8'));
      } catch {
        // ignore unreadable report
      }
    }
  }
  // Windows tools print backslash paths; normalize separators before matching owned prefixes.
  const combined = snippets.join('\n').replace(/([A-Za-z0-9._-])\\(?=[A-Za-z0-9._-])/g, '$1/');
  const fileMatches = combined.match(/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+/g) ?? [];
  const scores = new Map<string, number>();

  for (const fileRaw of fileMatches) {
    const file = normalizePath(fileRaw);
    let bestRole: string | undefined;
    let bestLen = 0;
    for (const [roleName, cfg] of roster.entries()) {
      if (cfg.enabled === false) continue;
      for (const prefix of cfg.paths ?? []) {
        if (matchesOwnedPrefix(file, prefix) && prefix.length > bestLen) {
          bestLen = prefix.length;
          bestRole = roleName;
        }
      }
    }
    if (bestRole) {
      scores.set(bestRole, (scores.get(bestRole) ?? 0) + 1);
    }
  }

  if (scores.size > 0) {
    return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([r]) => r);
  }
  if (roster.has('backend') && roster.get('backend')?.enabled !== false) return ['backend'];
  if (roster.has('tech-lead')) return ['tech-lead'];
  const firstEnabled = [...roster.entries()].find(([, c]) => c.enabled !== false)?.[0];
  return firstEnabled ? [firstEnabled] : ['tech-lead'];
}

/**
 * Parse `- to: <role|all> | <TYPE> | <text>` lines from a worker report and append to `board.md`.
 */
export function routeMessagesToBoard(taskDir: string, stepId: string, fromRole: string, reportText: string): number {
  const boardPath = path.join(taskDir, 'board.md');
  const linesToAdd: string[] = [];
  for (const raw of reportText.split(/\r?\n/)) {
    const m = /^\s*-\s*to:\s*(\S+)\s*\|\s*([A-Z]+)\s*\|\s*(.+?)\s*$/.exec(raw);
    if (!m?.[1] || !m[2] || !m[3]) continue;
    linesToAdd.push(`[${stepId}] ${fromRole} → ${m[1]}: ${m[2]} ${m[3]}`);
  }
  if (linesToAdd.length === 0) return 0;
  if (!fs.existsSync(boardPath)) {
    fs.writeFileSync(boardPath, '# Task Board\n', 'utf8');
  }
  fs.appendFileSync(boardPath, `${linesToAdd.join('\n')}\n`, 'utf8');
  return linesToAdd.length;
}

export interface AsyncRunnerResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
}

export type AsyncSpawnRunner = (
  command: string,
  args: string[],
  opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    onData?: (chunk: string) => void;
    /** Run `command` as a shell command line (script steps). */
    shell?: boolean;
  },
) => Promise<AsyncRunnerResult>;

function defaultAsyncSpawnRunner(...[command, args, opts]: Parameters<AsyncSpawnRunner>): Promise<AsyncRunnerResult> {
  // A shell command line is passed through as is; only real executables need Windows shim resolution.
  const resolved: ReturnType<typeof resolveSpawnCommand> = opts.shell
    ? { command, args }
    : resolveSpawnCommand(command, args, opts.env);
  return runProcess(resolved.command, resolved.args, {
    ...opts,
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

const WORKER_LOG_CAP = 256 * 1024;

/** Persist a worker CLI's raw output (tail-capped) so failures stay diagnosable from the task dir. */
function writeWorkerLog(
  taskDir: string,
  name: string,
  command: string,
  cwd: string,
  out: { status: number | null; timedOut?: boolean; aborted?: boolean; stdout: string; stderr: string },
): string {
  const tail = (t: string): string => (t.length > WORKER_LOG_CAP ? `[truncated]\n${t.slice(-WORKER_LOG_CAP)}` : t);
  const body = [
    `$ ${command} (cwd: ${cwd})`,
    `exit: ${out.status ?? 'null'}${out.timedOut ? ' [TIMEOUT]' : ''}${out.aborted ? ' [ABORTED]' : ''}`,
    '--- stdout ---',
    tail(out.stdout),
    '--- stderr ---',
    tail(out.stderr),
    '',
  ].join('\n');
  const logPath = path.join(taskDir, `${name}.log`);
  fs.writeFileSync(logPath, body, 'utf8');
  return logPath;
}

/** Refuse to run a write step directly on a default branch (main/master or origin/HEAD). */
function assertNotDefaultBranch(stepId: string, workDir: string): void {
  const git = (args: string[]): string | null => {
    try {
      return execFileSync('git', args, { cwd: workDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return null;
    }
  };
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch || branch === 'HEAD') return;
  const remoteHead = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])?.replace(/^origin\//, '');
  if (branch === 'main' || branch === 'master' || branch === remoteHead) {
    throw new Error(
      `write step "${stepId}" would run on branch "${branch}" of ${workDir}; create a feature branch first (or pass --force)`,
    );
  }
}

/**
 * Execute a workflow step asynchronously (supporting streaming, AbortSignal, `owner`, and parallel `panel` steps).
 */
export async function runStepAsync(
  taskDir: string,
  stepId: string,
  opts: RunStepAsyncOptions = {},
): Promise<RunStepResult> {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const state = readRunState(taskDir);
  const known = loadValidatedWorkflow(packageRoot, taskDir, state.workflow).get(stepId);
  // Gates and unknown steps are rejected by the inner checks; only runnable steps take a claim.
  const token = known && known.type !== 'gate' ? claimStep(taskDir, stepId, (opts.timeoutMs ?? 300_000) + 60_000) : '';
  try {
    return await runStepClaimed(taskDir, stepId, opts, token);
  } finally {
    releaseClaim(taskDir, stepId, token);
  }
}

async function runStepClaimed(
  taskDir: string,
  stepId: string,
  opts: RunStepAsyncOptions,
  token: string,
): Promise<RunStepResult> {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = opts.homeDir ?? os.homedir();
  const state = readRunState(taskDir);
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  const step = byId.get(stepId);
  if (!step) throw new Error(`Unknown step "${stepId}" in workflow "${state.workflow}"`);
  if (step.type === 'gate') {
    throw new Error(`Gate step "${stepId}" requires human approval via --approve-gate <dir> ${stepId}`);
  }
  if (step.when && !matchesWhenCondition(step, state.steps as unknown as Record<string, unknown>)) {
    throw new Error(`Step "${stepId}" is not ready: its "when" condition is not met`);
  }
  const unmet = unmetPrerequisites(stepId, state, byId);
  if (unmet.length > 0) {
    throw new Error(`Step "${stepId}" is not ready: waiting for ${unmet.join(', ')}`);
  }

  const maxCost = state.budget?.maxCostUsd;
  if (typeof maxCost === 'number' && Number.isFinite(maxCost)) {
    const spent = Object.values(state.steps).reduce(
      (sum, s) => sum + (s.tokens?.costUsd ?? 0),
      state.carriedCostUsd ?? 0,
    );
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

  const runner = opts.asyncRunner ?? defaultAsyncSpawnRunner;

  if (step.type === 'script') {
    const prevScript = state.steps[stepId];
    if (!opts.force && prevScript?.status === 'failed' && (prevScript.attempts ?? 0) >= 2) {
      throw new Error(
        `Circuit breaker: step "${stepId}" already failed ${prevScript.attempts} times (pass --force or --rerun-from to retry)`,
      );
    }
    const baseDir = opts.cwd ?? process.cwd();
    const dirs = opts.cwd
      ? [resolveRoleRepoDir(baseDir, state.repo)]
      : resolveScriptRepoDirs(baseDir, state, byId, loadRoster(taskDir, homeDir, [], opts.rosterPath, baseDir));
    const start = Date.now();
    let exitCode = 0;
    let timedOut = false;
    let aborted = false;
    let stdout = '';
    let stderr = '';
    let logBody = '';
    const totalTimeoutMs = opts.timeoutMs ?? 300_000;
    for (const dir of dirs) {
      const cmd = resolveChecksCommand(step, state, dir);
      if (!cmd) throw new Error(`Script step "${stepId}" has no command`);
      // One deadline for the whole step, shared across repositories.
      const remainingMs = Math.max(1, totalTimeoutMs - (Date.now() - start));
      const res = await runner(cmd, [], {
        shell: true,
        cwd: dir,
        timeoutMs: remainingMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.onData ? { onData: opts.onData } : {}),
      });
      const code = res.status ?? (res.timedOut ? 124 : 1);
      if (dirs.length > 1) logBody += `== ${path.relative(baseDir, dir) || '.'}\n`;
      logBody += `${res.stdout}${res.stderr}${res.timedOut ? '\n[TIMEOUT]\n' : ''}${res.aborted ? '\n[ABORTED]\n' : ''}`;
      stdout += res.stdout;
      stderr += res.stderr;
      timedOut ||= Boolean(res.timedOut);
      aborted ||= Boolean(res.aborted);
      if (code !== 0 && exitCode === 0) exitCode = code;
      if (res.aborted) break;
    }
    const durationMs = Date.now() - start;
    const ok = !timedOut && !aborted && exitCode === 0;
    const status = ok ? 'done' : 'failed';
    const logPath = path.join(taskDir, `${stepId}.log`);
    if (!claimIsCurrent(taskDir, stepId, token)) {
      throw new Error(`Step "${stepId}" was reset or superseded while running; its result was discarded`);
    }
    fs.writeFileSync(logPath, logBody, 'utf8');
    commitStep(taskDir, stepId, token, (latest) => {
      const cur = latest.steps[stepId] ?? { status: 'pending', attempts: 0 };
      latest.steps[stepId] = { ...cur, status, attempts: (cur.attempts ?? 0) + 1, durationMs, exitCode };
      if (timedOut) latest.steps[stepId].timedOut = true;
      else delete latest.steps[stepId].timedOut;
      delete latest.steps[stepId].stale;
    });
    return {
      ok,
      stepId,
      status,
      durationMs,
      exitCode,
      ...(timedOut ? { timedOut } : {}),
      reportPath: logPath,
      output: stdout || stderr,
    };
  }

  const prev = state.steps[stepId] ?? { status: 'pending', attempts: 0 };
  if (!opts.force && prev.status === 'failed' && prev.attempts >= 2) {
    throw new Error(
      `Circuit breaker: step "${stepId}" already failed ${prev.attempts} times (pass --force or --rerun-from to retry)`,
    );
  }

  const briefPath = path.join(taskDir, `${stepId}-brief.md`);
  if (opts.role && step.role !== 'panel') {
    // Reject a bad role override before prepareStep refreshes artifact baselines.
    const earlyErrors: string[] = [];
    const earlyRoster = loadRoster(taskDir, homeDir, earlyErrors, opts.rosterPath, opts.cwd ?? process.cwd());
    if (earlyErrors.length > 0) throw new Error(earlyErrors.join('; '));
    assertRoleDispatchable(stepId, step, opts.role, earlyRoster, state);
  }
  if (opts.prepare !== false) {
    prepareStep(taskDir, stepId, {
      packageRoot,
      homeDir,
      ...(opts.rosterPath ? { rosterPath: opts.rosterPath } : {}),
    });
  }

  const rosterErrors: string[] = [];
  const roster = loadRoster(taskDir, homeDir, rosterErrors, opts.rosterPath, opts.cwd ?? process.cwd());
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));
  assertSeparationOfDuties(roster);

  const prompt = fs.existsSync(briefPath) ? fs.readFileSync(briefPath, 'utf8') : `Execute workflow step "${stepId}".`;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const baseDir = opts.cwd ?? process.cwd();

  const retrying = prev.status === 'failed' || prev.status === 'blocked';

  // Parallel panel execution (e.g. design-review)
  if (step.role === 'panel') {
    const skipRoles = state.skipRoles ?? [];
    const enabledMembers = (step.panel ?? []).filter(
      (m) => roster?.has(m) && roster.get(m)?.enabled !== false && !skipRoles.includes(m),
    );
    const noCli = enabledMembers.filter((m) => !roster?.get(m)?.cli);
    if (noCli.length > 0) {
      throw new Error(`Enabled panel member(s) without a configured CLI for "${stepId}": ${noCli.join(', ')}`);
    }
    const activeMembers = enabledMembers;
    if (activeMembers.length === 0) {
      throw new Error(`No enabled panel members with configured CLI for "${stepId}"`);
    }
    const start = Date.now();
    const settled = await Promise.allSettled(
      activeMembers.map(async (member) => {
        const cfg = roster?.get(member);
        if (!cfg?.cli) throw new Error(`Missing CLI for panelist "${member}"`);
        const latest = readRunState(taskDir);
        const existingSession = latest.sessions?.[member]?.id;
        const spec = buildDispatchCommand({
          cli: cfg.cli,
          ...(cfg.model ? { model: cfg.model } : {}),
          ...(cfg.effort ? { effort: cfg.effort } : {}),
          mode: 'read-only',
          prompt: `${prompt}\n\nPanelist role: ${member}${boardSectionFor(taskDir, member)}`,
          ...(!retrying && existingSession && (cfg as RosterRole & { resume?: boolean }).resume !== false
            ? { sessionId: existingSession }
            : {}),
        });
        const workDir = resolveRoleRepoDir(baseDir, cfg.repo ?? state.repo);
        const out = await runner(spec.command, spec.args, {
          cwd: workDir,
          ...(spec.env ? { env: spec.env } : {}),
          timeoutMs,
          ...(opts.signal ? { signal: opts.signal } : {}),
          ...(opts.onData ? { onData: opts.onData } : {}),
        });
        const extracted = extractWorkerOutput(cfg.cli, out.stdout, { stderr: out.stderr });
        // The log is written later, inside commitStep, once the claim is verified, so a reset leaves nothing behind.
        const logPath = path.join(taskDir, `${stepId}-${member}.log`);
        return { member, cli: cfg.cli, out, extracted, logPath, command: spec.command, workDir };
      }),
    );
    const durationMs = Date.now() - start;
    const combinedSections: string[] = [`# ${stepId} Panel Review\n`];
    let allOk = true;
    let anyBlocked = false;
    let anyHardFail = false;
    let inSum = 0;
    let outSum = 0;
    let costSum = 0;
    let anyTimedOut = false;
    const sessionUpdates: Record<string, { cli: string; id: string }> = {};
    const boardEntries: Array<{ member: string; body: string }> = [];
    const fulfilled = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    if (!claimIsCurrent(taskDir, stepId, token)) {
      throw new Error(`Step "${stepId}" was reset or superseded while running; its result was discarded`);
    }

    // allSettled: every panelist finishes first, and one that cannot be dispatched fails only its own section.
    const ownFiles = [step.artifacts?.[0] ?? '', `${stepId}-report.md`, ...(step.artifacts ?? [])].map((f) =>
      path.join(taskDir, f),
    );
    // Names differing only by case collide only when this directory's filesystem ignores case.
    const caseInsensitive = isCaseInsensitiveDir(taskDir);
    const logCollides = (logPath: string): boolean =>
      ownFiles.some((f) => f === logPath || (caseInsensitive && f.toLowerCase() === logPath.toLowerCase()));
    for (const [index, result] of settled.entries()) {
      if (result.status === 'rejected') {
        const member = activeMembers[index] as string;
        const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
        allOk = false;
        anyHardFail = true;
        combinedSections.push(`## ${member} (${roster?.get(member)?.cli})\nStatus: FAIL - ${reason}\n`);
        continue;
      }
      const pr = result.value;
      const code = pr.out.status ?? 1;
      const rawBody = pr.extracted.reportText || pr.out.stderr.trim() || 'Status: FAIL';
      const noStatus = !pr.extracted.hasStatusLine;
      const logRef = logCollides(pr.logPath) ? '' : ` (see ${path.basename(pr.logPath)})`;
      const body = noStatus ? `Status: FAIL - no status line${logRef}\n${rawBody}` : rawBody;
      if (pr.extracted.status === 'BLOCKED') anyBlocked = true;
      if (
        code !== 0 ||
        pr.out.timedOut ||
        pr.out.aborted ||
        noStatus ||
        pr.extracted.status === 'FAIL' ||
        pr.extracted.status === 'BLOCKED'
      ) {
        allOk = false;
        if (code !== 0 || pr.out.timedOut || pr.out.aborted || noStatus || pr.extracted.status === 'FAIL') {
          anyHardFail = true;
        }
      }
      anyTimedOut ||= Boolean(pr.out.timedOut);
      combinedSections.push(`## ${pr.member} (${pr.cli})\n${body}\n`);
      boardEntries.push({ member: pr.member, body });
      if (pr.extracted.sessionId) sessionUpdates[pr.member] = { cli: pr.cli, id: pr.extracted.sessionId };
      inSum += pr.extracted.tokens?.input ?? 0;
      outSum += pr.extracted.tokens?.output ?? 0;
      costSum += pr.extracted.costDeltaUsd ?? 0;
    }

    const artifactRel =
      step.artifacts?.[0] && isSafeRelativeArtifact(step.artifacts[0]) ? step.artifacts[0] : `${stepId}-report.md`;
    const reportPath = path.join(taskDir, artifactRel);
    const reportBody = combinedSections.join('\n');

    const nextStatus = allOk ? 'done' : anyBlocked && !anyHardFail ? 'blocked' : 'failed';
    commitStep(taskDir, stepId, token, (latest) => {
      // Written under the run lock, after the claim is verified, so a superseded worker leaves nothing behind.
      fs.writeFileSync(reportPath, `${reportBody}\n`, 'utf8');
      for (const pr of fulfilled) {
        // Best effort, and never over the step's own report or artifacts.
        if (logCollides(pr.logPath)) continue;
        try {
          writeWorkerLog(taskDir, `${stepId}-${pr.member}`, pr.command, pr.workDir, pr.out);
        } catch {
          // a member log that cannot be written must not abort the commit
        }
      }
      for (const entry of boardEntries) routeMessagesToBoard(taskDir, stepId, entry.member, entry.body);
      carryPriorCost(latest, stepId);
      latest.steps[stepId] = {
        ...prev,
        tokens: undefined,
        status: nextStatus,
        attempts: (prev.attempts ?? 0) + 1,
        durationMs,
        exitCode: allOk ? 0 : 1,
        ...(inSum > 0 || outSum > 0 || costSum > 0
          ? { tokens: { input: inSum, output: outSum, costUsd: Number(costSum.toFixed(6)) } }
          : {}),
      };
      if (anyTimedOut) latest.steps[stepId].timedOut = true;
      else delete latest.steps[stepId].timedOut;
      delete latest.steps[stepId].stale;
      if (Object.keys(sessionUpdates).length > 0) latest.sessions = { ...(latest.sessions ?? {}), ...sessionUpdates };
    });
    return {
      ok: allOk,
      stepId,
      status: nextStatus,
      role: 'panel',
      ...(anyTimedOut ? { timedOut: true } : {}),
      reportPath,
      durationMs,
      exitCode: allOk ? 0 : 1,
      output: reportBody,
    };
  }

  const resolvedRole =
    opts.role ?? (step.role === 'owner' ? resolveOwnerRoles(taskDir, roster)[0] : step.role) ?? 'tech-lead';
  assertRoleDispatchable(stepId, step, resolvedRole, roster, state);
  const roleCfg = roster?.get(resolvedRole) as RosterRole;
  const cli = roleCfg.cli as string;

  const preRunState = readRunState(taskDir);
  const existingSession = preRunState.sessions?.[resolvedRole]?.id;
  const spec = buildDispatchCommand({
    cli,
    ...(roleCfg.model ? { model: roleCfg.model } : {}),
    ...(roleCfg.effort ? { effort: roleCfg.effort } : {}),
    mode: isReadOnlyRole(resolvedRole) ? 'read-only' : 'write',
    prompt,
    ...(!retrying && existingSession && (roleCfg as RosterRole & { resume?: boolean }).resume !== false
      ? { sessionId: existingSession }
      : {}),
  });

  const workDir = resolveRoleRepoDir(baseDir, roleCfg.repo ?? preRunState.repo);
  if (!opts.force && !isNonWriteRole(resolvedRole)) assertNotDefaultBranch(stepId, workDir);
  const start = Date.now();
  const runOut = await runner(spec.command, spec.args, {
    cwd: workDir,
    ...(spec.env ? { env: spec.env } : {}),
    timeoutMs,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.onData ? { onData: opts.onData } : {}),
  });
  const durationMs = Date.now() - start;
  if (!claimIsCurrent(taskDir, stepId, token)) {
    throw new Error(`Step "${stepId}" was reset or superseded while running; its result was discarded`);
  }
  const extracted = extractWorkerOutput(cli, runOut.stdout, { stderr: runOut.stderr });
  const exitCode = runOut.status ?? (runOut.timedOut ? 124 : 1);
  const reportBody =
    extracted.reportText || runOut.stderr.trim() || `Status: FAIL\n- No output produced (see ${stepId}.log).\n`;
  const reportPath = path.join(taskDir, `${stepId}-report.md`);

  const blocked = extracted.status === 'BLOCKED';
  const failed =
    exitCode !== 0 || runOut.timedOut || runOut.aborted || !extracted.hasStatusLine || extracted.status === 'FAIL';
  const nextStatus = blocked ? 'blocked' : failed ? 'failed' : 'done';

  // Re-read after the await: sibling steps of the same parallel wave may have written run.json meanwhile.
  commitStep(taskDir, stepId, token, (latestState) => {
    // Written under the run lock, after the claim is verified, so a superseded worker leaves nothing behind.
    writeWorkerLog(taskDir, stepId, spec.command, workDir, runOut);
    fs.writeFileSync(reportPath, `${reportBody}\n`, 'utf8');
    routeMessagesToBoard(taskDir, stepId, resolvedRole, reportBody);
    carryPriorCost(latestState, stepId);
    latestState.steps[stepId] = {
      ...prev,
      tokens: undefined,
      status: nextStatus,
      attempts: (prev.attempts ?? 0) + 1,
      role: resolvedRole,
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
      latestState.sessions[resolvedRole] = { cli, id: extracted.sessionId };
    }
    if (runOut.timedOut) latestState.steps[stepId].timedOut = true;
    else delete latestState.steps[stepId].timedOut;
  });

  return {
    ok: nextStatus === 'done',
    stepId,
    status: nextStatus,
    role: resolvedRole,
    cli,
    reportPath,
    sessionId: extracted.sessionId,
    durationMs,
    exitCode,
    ...(runOut.timedOut ? { timedOut: true } : {}),
    output: reportBody,
  };
}

export interface WaveResult {
  status: 'progressed' | 'waiting-gate' | 'completed' | 'failed' | 'blocked-budget' | 'idle';
  readySteps: string[];
  gateSteps: string[];
  results: RunStepResult[];
  dissents: string[];
  /** Run validation errors that stopped the wave. */
  errors?: string[];
}

/**
 * Execute all non-gate ready steps for the current DAG wave in parallel.
 */
export async function runNextWave(taskDir: string, opts: RunStepAsyncOptions = {}): Promise<WaveResult> {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const st = getRunStatus(taskDir, {
    packageRoot,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.rosterPath ? { rosterPath: opts.rosterPath } : {}),
  });

  if (st.errors.length > 0) {
    return {
      status: 'failed',
      readySteps: st.readySteps,
      gateSteps: [],
      results: [],
      dissents: st.dissents,
      errors: st.errors,
    };
  }
  const settledWorkflow = st.readySteps.length === 0 ? loadValidatedWorkflow(packageRoot, taskDir, st.workflow) : null;
  const allSettled = settledWorkflow
    ? [...settledWorkflow.values()].every((w) => {
        const cur = st.steps[w.id];
        if (w.type === 'gate') {
          if (cur?.status === 'skipped') {
            return !!w.when && !matchesWhenCondition(w, st.steps as unknown as Record<string, unknown>);
          }
          return cur?.status === 'done' && cur.approvedBy === 'user';
        }
        return cur?.status === 'done' || cur?.status === 'skipped';
      })
    : false;
  // A finished run that spent exactly its budget is still completed, not blocked.
  if (st.budgetExceeded && !allSettled) {
    return { status: 'blocked-budget', readySteps: st.readySteps, gateSteps: [], results: [], dissents: st.dissents };
  }
  if (st.readySteps.length === 0) {
    // Nothing runnable: a failed step means the run is stuck, not idle.
    const hasFailed = Object.values(st.steps).some((v) => v?.status === 'failed' || v?.status === 'blocked');
    return {
      status: allSettled ? 'completed' : hasFailed ? 'failed' : 'idle',
      readySteps: [],
      gateSteps: [],
      results: [],
      dissents: st.dissents,
    };
  }

  const state = readRunState(taskDir);
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  const gateSteps = st.readySteps.filter((id) => byId.get(id)?.type === 'gate');
  const runnableSteps = st.readySteps.filter((id) => byId.get(id)?.type !== 'gate');

  if (runnableSteps.length === 0) {
    return { status: 'waiting-gate', readySteps: st.readySteps, gateSteps, results: [], dissents: st.dissents };
  }

  const ac = new AbortController();
  const forwardAbort = (): void => ac.abort();
  if (opts.signal?.aborted) ac.abort();
  else opts.signal?.addEventListener('abort', forwardAbort, { once: true });
  const settled = await Promise.allSettled(
    runnableSteps.map((id) =>
      runStepAsync(taskDir, id, { ...opts, signal: ac.signal }).catch((err) => {
        ac.abort();
        throw err;
      }),
    ),
  );
  opts.signal?.removeEventListener('abort', forwardAbort);
  const rejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (rejected) throw rejected.reason;
  const results = settled.map((r) => (r as PromiseFulfilledResult<RunStepResult>).value);
  const allOk = results.every((r) => r.ok);
  return {
    status: allOk ? 'progressed' : 'failed',
    readySteps: st.readySteps,
    gateSteps,
    results,
    dissents: st.dissents,
  };
}

/**
 * Autonomously execute ready DAG waves in parallel until reaching a human gate, completion, failure, or budget limit.
 */
export async function runUntilGate(
  taskDir: string,
  opts: RunStepAsyncOptions & { maxWaves?: number } = {},
): Promise<{
  status: 'waiting-gate' | 'completed' | 'failed' | 'blocked-budget' | 'idle';
  waves: number;
  gateSteps: string[];
  results: RunStepResult[];
  dissents: string[];
  errors: string[];
  totals: { durationMs: number; inputTokens: number; outputTokens: number; costUsd: number };
}> {
  const maxWaves = opts.maxWaves ?? 20;
  const allResults: RunStepResult[] = [];
  let waves = 0;
  let lastWave: WaveResult = { status: 'idle', readySteps: [], gateSteps: [], results: [], dissents: [] };

  while (waves < maxWaves) {
    lastWave = await runNextWave(taskDir, opts);
    allResults.push(...lastWave.results);
    if (lastWave.status !== 'progressed') break;
    waves += 1;
  }

  const finalStatus = getRunStatus(taskDir, {
    ...(opts.packageRoot ? { packageRoot: opts.packageRoot } : {}),
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.rosterPath ? { rosterPath: opts.rosterPath } : {}),
  });

  return {
    status: lastWave.status === 'progressed' ? 'idle' : lastWave.status,
    waves,
    gateSteps: lastWave.gateSteps,
    results: allResults,
    dissents: finalStatus.dissents,
    errors: lastWave.errors ?? [],
    totals: finalStatus.totals,
  };
}

export interface RunStatsSummary {
  totalRuns: number;
  completedRuns: number;
  totalDurationMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  totalSendbacks: number;
  runs: Array<{
    slug: string;
    workflow: string;
    doneSteps: number;
    totalSteps: number;
    costUsd: number;
    sendbacks: number;
  }>;
}

/**
 * Aggregate token, cost, duration, and sendback statistics across all `.claude/tasks/<slug>/run.json` runs.
 */
export function collectRunStats(cwd: string = process.cwd()): RunStatsSummary {
  const tasksDir = path.join(cwd, '.claude', 'tasks');
  const runs: RunStatsSummary['runs'] = [];
  let completedRuns = 0;
  let totalDurationMs = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let totalSendbacks = 0;

  if (fs.existsSync(tasksDir)) {
    for (const entry of fs
      .readdirSync(tasksDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const runFile = path.join(tasksDir, entry.name, 'run.json');
      if (!fs.existsSync(runFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(runFile, 'utf8')) as RunState;
        const steps = Object.values(parsed.steps ?? {});
        const doneSteps = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
        const totalSteps = steps.length;
        if (totalSteps > 0 && doneSteps === totalSteps) completedRuns += 1;

        let runCost = 0;
        for (const s of steps) {
          totalDurationMs += s.durationMs ?? 0;
          totalInputTokens += s.tokens?.input ?? 0;
          totalOutputTokens += s.tokens?.output ?? 0;
          runCost += s.tokens?.costUsd ?? 0;
        }
        runCost += typeof parsed.carriedCostUsd === 'number' ? parsed.carriedCostUsd : 0;
        totalCostUsd += runCost;
        const sb = Array.isArray(parsed.sendbacks) ? parsed.sendbacks.length : 0;
        totalSendbacks += sb;

        runs.push({
          slug: parsed.slug || entry.name,
          workflow: parsed.workflow || 'feature',
          doneSteps,
          totalSteps,
          costUsd: Number(runCost.toFixed(6)),
          sendbacks: sb,
        });
      } catch {
        // skip unreadable run.json
      }
    }
  }

  return {
    totalRuns: runs.length,
    completedRuns,
    totalDurationMs,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    totalSendbacks,
    runs,
  };
}
