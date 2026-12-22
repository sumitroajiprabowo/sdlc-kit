import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkRun,
  checkRunState,
  computeRoleFingerprints,
  findSeparationViolations,
  isNonWriteRole,
  isReadOnlyRole,
  isSafeRelativeArtifact,
  isSafeRelativePath,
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
import {
  assertSafeRev,
  assertSafeRevsDir,
  hasAnyRevMarker,
  hasRunState,
  readRunStateRolled,
  refreshRunJsonBestEffort,
  tryReadRevMarker,
} from './fs-utils.js';
import { DEFAULT_PACKAGE_ROOT, sha256 } from './manifest.js';
import { runProcess } from './proc.js';

export interface StepState {
  status: string;
  attempts: number;
  /** Monotonic per-step version bumped automatically whenever step state changes (missing = 0 for legacy files). */
  ver?: number;
  approvedBy?: string;
  route?: string | string[];
  skipReason?: string;
  stale?: boolean;
  /** Role the step actually ran as (resolved for `owner` steps). */
  role?: string;
  durationMs?: number;
  exitCode?: number;
  timedOut?: boolean;
  /** Explanatory failure message when a post-commit artifact/report write fails. */
  error?: string;
  tokens?: { input?: number; output?: number; costUsd?: number };
  /** In-flight worker claim; a result is only accepted while its claim is still current. */
  claim?: { id: string; at: number; ttlMs: number };
}

export interface RunState {
  /** Monotonic revision number for CAS fencing (missing = 0 for legacy files). */
  rev?: number;
  /** Unique epoch identifier generated per initRun (new or --force) so CAS retries never cross runs. */
  runId?: string;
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

const DEFAULT_CAS_MAX_ATTEMPTS = 200;
const RUN_REINITIALIZED_MSG = 'run was re-initialized while the operation was in flight';

interface StepIdentityCheck {
  runId: string | undefined;
  ver?: number | undefined;
  status: string | undefined;
  attempts: number | undefined;
  /** When true, requires `step.claim` to be absent (e.g. after commitStep cleared it). */
  expectNoClaim?: boolean;
  /** When present, requires `step.approvedBy === approvedBy` (e.g. gate approval). */
  approvedBy?: string | undefined;
}

/** Whether `stepId` in `state` still matches the exact run epoch and step identity we committed. */
function stepIsStill(state: RunState, stepId: string, expected: StepIdentityCheck): boolean {
  if (state.runId !== expected.runId) return false;
  const step = state.steps[stepId];
  if (!step) return false;
  if ('ver' in expected && step.ver !== expected.ver) return false;
  if (step.status !== expected.status) return false;
  if (step.attempts !== expected.attempts) return false;
  if (expected.expectNoClaim && step.claim) return false;
  if ('approvedBy' in expected && step.approvedBy !== expected.approvedBy) return false;
  return true;
}

export class RunStateConflict extends Error {
  readonly expectedRev: number;
  readonly nextRev: number;

  constructor(taskDir: string, nextRev: number) {
    super(`Run state conflict in ${taskDir}: revision ${nextRev} already exists`);
    this.name = 'RunStateConflict';
    this.expectedRev = nextRev - 1;
    this.nextRev = nextRev;
  }
}

const STEP_SNAPSHOT_SYM = Symbol('stepSnapshot');

type StepSnapshotMap = Map<string, { json: string; ver: number }>;

function canonicalizeForSnapshot(val: unknown): unknown {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalizeForSnapshot);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(val as Record<string, unknown>).sort()) {
    const v = (val as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = canonicalizeForSnapshot(v);
  }
  return out;
}

function stepSnapshotJson(step: StepState): string {
  const { ver: _ver, ...rest } = step;
  return JSON.stringify(canonicalizeForSnapshot(rest));
}

function attachStepSnapshot(state: RunState): void {
  if (!state || typeof state !== 'object') return;
  const snap: StepSnapshotMap = new Map();
  if (state.steps && typeof state.steps === 'object') {
    for (const [id, step] of Object.entries(state.steps)) {
      if (!step || typeof step !== 'object') continue;
      const ver = typeof step.ver === 'number' && Number.isSafeInteger(step.ver) && step.ver >= 0 ? step.ver : 0;
      snap.set(id, { json: stepSnapshotJson(step), ver });
    }
  }
  Object.defineProperty(state, STEP_SNAPSHOT_SYM, {
    value: snap,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

function getStepSnapshot(state: RunState): StepSnapshotMap | undefined {
  return (state as unknown as Record<symbol, StepSnapshotMap | undefined>)[STEP_SNAPSHOT_SYM];
}

function existingMaxRev(taskDir: string): number {
  let maxRev = 0;
  try {
    const cur = readRunState(taskDir);
    const rev = assertSafeRev(cur.rev, taskDir);
    if (rev > maxRev) maxRev = rev;
  } catch {
    // run.json absent or unreadable; still scan run.revs below so marker names are never reused
  }
  const revsDir = path.join(taskDir, 'run.revs');
  if (assertSafeRevsDir(revsDir)) {
    for (const entry of fs.readdirSync(revsDir)) {
      const m = /^(\d+)\.json$/.exec(entry);
      if (!m?.[1]) continue;
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > maxRev) maxRev = n;
    }
  }
  return maxRev;
}

function readRunState(taskDir: string): RunState {
  const state = readRunStateRolled<RunState>(taskDir);
  attachStepSnapshot(state);
  return state;
}

function assertSafeVer(ver: unknown, context: string): number {
  if (ver === undefined) return 0;
  if (typeof ver !== 'number' || !Number.isSafeInteger(ver) || ver < 0) {
    throw new Error(`Invalid ver in ${context}: expected a non-negative safe integer, got ${String(ver)}`);
  }
  return ver;
}

function nextSafeVer(curVer: number, context: string): number {
  const safe = assertSafeVer(curVer, context);
  const next = safe + 1;
  if (!Number.isSafeInteger(next)) {
    throw new Error(`Step ver ${safe} in ${context} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return next;
}

function writeRunState(taskDir: string, state: RunState): void {
  const cur = assertSafeRev(state.rev, taskDir);
  const next = cur + 1;
  if (!Number.isSafeInteger(next)) {
    throw new Error(`Run state rev ${cur} in ${taskDir} exceeds Number.MAX_SAFE_INTEGER`);
  }
  const revsDir = path.join(taskDir, 'run.revs');
  assertSafeRevsDir(revsDir);
  fs.mkdirSync(revsDir, { recursive: true });

  const prevSnap = getStepSnapshot(state);
  const nextSteps: Record<string, StepState> = {};
  for (const [id, step] of Object.entries(state.steps ?? {})) {
    const snap = prevSnap?.get(id);
    const curJson = stepSnapshotJson(step);
    const verContext = `${taskDir} step "${id}"`;
    const explicitVer = step.ver !== undefined ? assertSafeVer(step.ver, verContext) : undefined;
    let nextVer: number | undefined;
    if (!snap) {
      nextVer = explicitVer !== undefined && explicitVer >= 1 ? explicitVer : 1;
    } else if (curJson !== snap.json) {
      nextVer = explicitVer !== undefined && explicitVer > snap.ver ? explicitVer : nextSafeVer(snap.ver, verContext);
    } else if (explicitVer !== undefined && explicitVer > snap.ver) {
      nextVer = explicitVer;
    } else if (snap.ver > 0) {
      nextVer = snap.ver;
    } else if (explicitVer !== undefined) {
      nextVer = explicitVer;
    }
    nextSteps[id] = nextVer !== undefined ? { ...step, ver: nextVer } : { ...step };
  }

  let fileMode: number | undefined;
  try {
    const st = fs.lstatSync(path.join(taskDir, 'run.json'));
    if (!st.isSymbolicLink() && st.isFile()) {
      fileMode = st.mode & 0o777;
    }
  } catch {
    // run.json absent; try prior revision marker
  }
  if (fileMode === undefined && cur >= 1) {
    try {
      const revSt = fs.lstatSync(path.join(revsDir, `${cur}.json`));
      if (!revSt.isSymbolicLink() && revSt.isFile()) {
        fileMode = revSt.mode & 0o777;
      }
    } catch {
      // no prior marker; use default permissions
    }
  }

  const nextState: RunState = { ...state, rev: next, steps: nextSteps };
  const payload = `${JSON.stringify(nextState, null, 2)}\n`;
  const tmp = path.join(revsDir, `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  const target = path.join(revsDir, `${next}.json`);

  try {
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', flag: 'wx', mode: fileMode ?? 0o666 });
    if (fileMode !== undefined) fs.chmodSync(tmp, fileMode);
    try {
      fs.linkSync(tmp, target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw new RunStateConflict(taskDir, next);
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EXDEV') {
        let fd: number | null = null;
        try {
          fd = fs.openSync(target, 'wx', fileMode ?? 0o666);
          if (fileMode !== undefined) fs.fchmodSync(fd, fileMode);
          fs.writeFileSync(fd, payload, 'utf8');
        } catch (e2) {
          if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') throw new RunStateConflict(taskDir, next);
          throw e2;
        } finally {
          if (fd !== null) fs.closeSync(fd);
        }
      } else {
        throw err;
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // the marker is already published; a leftover private tmp file must not fail the commit
    }
  }

  state.rev = next;
  for (const [id, nextStep] of Object.entries(nextSteps)) {
    if (nextStep.ver !== undefined && state.steps[id]) {
      state.steps[id].ver = nextStep.ver;
    }
  }
  attachStepSnapshot(state);
  refreshRunJsonBestEffort(taskDir, payload, next);
}

/**
 * Run a read-mutate-write operation under CAS revision fencing, retrying on `RunStateConflict`.
 * `body` must avoid irreversible external side effects until `writeRunState` succeeds.
 * Captures `runId` from the first read (or uses `expectedRunId`) and aborts if the run is re-initialized mid-flight.
 * Fails closed when an incomplete marker at `rev + 1` persists across retries (never skips it).
 */
function runWithCasRetry<T>(
  taskDir: string,
  body: (state: RunState) => T,
  maxAttempts: number = DEFAULT_CAS_MAX_ATTEMPTS,
  expectedRunId?: { value: string | undefined },
): T {
  let capturedRunId: { value: string | undefined } | undefined = expectedRunId;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const state = readRunState(taskDir);
    if (capturedRunId === undefined) {
      capturedRunId = { value: state.runId };
    } else if (state.runId !== capturedRunId.value) {
      throw new Error(RUN_REINITIALIZED_MSG);
    }
    try {
      return body(state);
    } catch (err) {
      if (!(err instanceof RunStateConflict)) throw err;
      if (attempt + 1 >= maxAttempts) {
        if (attempt > 0) {
          const marker = tryReadRevMarker(path.join(taskDir, 'run.revs', `${err.nextRev}.json`), err.nextRev);
          if (marker.exists && !marker.state) {
            throw new Error(
              `run.revs/${err.nextRev}.json is incomplete (a writer crashed mid-publish on a filesystem without hard links); verify no writer is active, then remove it`,
            );
          }
        }
        throw err;
      }
      const baseMs = Math.min(10, 1 + Math.floor(attempt / 15));
      sleepSync(baseMs + Math.floor(Math.random() * 4));
    }
  }
  throw new RunStateConflict(taskDir, 0);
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
 * Role of the lock: `run.json` integrity no longer depends on the lock lease or PID liveness — every
 * state write is fenced by monotonic revision CAS (`run.revs/<rev>.json`). The lock only reduces
 * contention and orders side effects (reports, logs, board appends) in the common case.
 *
 * Assumptions (for contention reduction only):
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

/** Test-only flag to defeat `withRunLock` so tests can exercise CAS fencing without mutual exclusion. */
let bypassRunLockForTests = false;

/** Take the per-run advisory lock (`run.lock`) to reduce contention and order side effects. Only ever held across short synchronous sections. */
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
  if (bypassRunLockForTests) return fn();
  const unlock = lockRun(taskDir);
  try {
    return fn();
  } finally {
    unlock();
  }
}

/** Atomic read-modify-write of run.json with revision-CAS retry. */
function updateRunState(
  taskDir: string,
  fn: (state: RunState) => void,
  maxAttempts: number = DEFAULT_CAS_MAX_ATTEMPTS,
  expectedRunId?: { value: string | undefined },
): void {
  withRunLock(taskDir, () => {
    runWithCasRetry(
      taskDir,
      (state) => {
        fn(state);
        writeRunState(taskDir, state);
      },
      maxAttempts,
      expectedRunId,
    );
  });
}

export interface ExpectedStepSelection {
  runId: string | undefined;
  ver?: number | undefined;
  status?: string | undefined;
  attempts?: number | undefined;
  needs?: Array<{ id: string; ver: number | undefined; status: string | undefined; attempts: number | undefined }>;
}

/** Per-process: claim token -> prerequisites that were already done (with their ver/attempts) when claimed. */
/**
 * Per-process: claim token -> attempt counts of every transitive dependent when claimed. Deliberately no
 * any_success exemption: any dependent that ran while we were retrying may have consumed our old result, so the
 * commit fails closed and the operator redoes it with --rerun-from.
 */
const claimDependents = new Map<string, Map<string, string>>();

/** Progress marker of a dependent: its attempt count, plus `ver` for gates (an approval does not bump attempts). */
function progressMark(st: StepState | undefined, isGate: boolean): string {
  return `${st?.attempts ?? 0}:${isGate ? (st?.ver ?? 0) : ''}`;
}

function transitiveDependentIds(stepId: string, byId: Map<string, WorkflowStep>): string[] {
  const dependents = new Map<string, string[]>();
  for (const [id, st] of byId) {
    for (const need of st.needs ?? []) {
      const list = dependents.get(need);
      if (list) list.push(id);
      else dependents.set(need, [id]);
    }
  }
  const out = new Set<string>();
  const queue = [stepId];
  while (queue.length > 0) {
    for (const id of dependents.get(queue.pop() as string) ?? []) {
      if (out.has(id) || id === stepId) continue;
      out.add(id);
      queue.push(id);
    }
  }
  return [...out];
}

const claimInputs = new Map<string, Map<string, number | 'skipped' | undefined>>();

/** Prerequisites this worker built on that were redone (new attempt or reset) since its claim. */
function staleInputs(token: string, state: RunState): string[] {
  const seen = claimInputs.get(token);
  if (!seen) return [];
  const out: string[] = [];
  for (const [dep, was] of seen) {
    const d = state.steps[dep];
    // A claim/release bumps `ver` without redoing work, so only status and the attempt count matter.
    if (was === 'skipped' ? d?.status !== 'skipped' : d?.status !== 'done' || d.attempts !== was) out.push(dep);
  }
  return out;
}

/** Claim a step for one worker. Throws when another worker holds a fresh claim or expected selection no longer matches. */
function claimStep(
  taskDir: string,
  stepId: string,
  ttlMs: number,
  expected?: ExpectedStepSelection,
  byId?: Map<string, WorkflowStep>,
): string {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let claimed = false;
  updateRunState(
    taskDir,
    (state) => {
      if (expected && ('ver' in expected || 'status' in expected || 'attempts' in expected || 'needs' in expected)) {
        const cur = state.steps[stepId];
        if ('ver' in expected && cur?.ver !== expected.ver) {
          throw new Error(
            `step ${stepId} changed since selection (expected ver ${expected.ver ?? 0}, now ${cur?.ver ?? 0})`,
          );
        }
        if ('status' in expected && cur?.status !== expected.status) {
          throw new Error(
            `step ${stepId} is no longer ${expected.status ?? 'uninitialized'} (now ${cur?.status ?? 'missing'})`,
          );
        }
        if ('attempts' in expected && cur?.attempts !== expected.attempts) {
          throw new Error(
            `step ${stepId} is no longer ${expected.status ?? 'uninitialized'} at attempt ${expected.attempts ?? 0} (now attempt ${cur?.attempts ?? 0})`,
          );
        }
        if (expected.needs) {
          for (const n of expected.needs) {
            const dep = state.steps[n.id];
            if (dep?.ver !== n.ver || dep?.status !== n.status || dep?.attempts !== n.attempts) {
              throw new Error(`step ${stepId} prerequisite "${n.id}" changed since selection`);
            }
          }
        }
      }
      state.steps[stepId] ??= { status: 'pending', attempts: 0 };
      const cur = state.steps[stepId];
      if (cur.claim && Date.now() - cur.claim.at < (cur.claim.ttlMs ?? ttlMs)) {
        throw new Error(`Step "${stepId}" is already running (claimed by another worker)`);
      }
      if (byId && cur.status === 'done') {
        // Atomic with taking the claim: never re-run a done step whose dependents already progressed.
        const progressed = doneDependents(state, stepId, byId);
        if (progressed.length > 0) {
          throw new Error(
            `Step "${stepId}" is done and its dependents already progressed (${progressed.join(', ')}); use --rerun-from ${stepId} to redo it`,
          );
        }
      }
      cur.claim = { id: token, at: Date.now(), ttlMs };
      claimed = true;
      if (byId) {
        // Remember the prerequisites already done now; their results must still be current when this worker commits.
        const seen = new Map<string, number | 'skipped' | undefined>();
        const me = byId.get(stepId);
        const inputs =
          me?.join === 'any_success'
            ? (me.needs ?? []).filter((dep) => state.steps[dep]?.status !== 'skipped')
            : effectiveNeeds(stepId, state, byId);
        for (const dep of inputs) {
          const d = state.steps[dep];
          if (d?.status === 'done') seen.set(dep, d.attempts);
        }
        // A skipped direct prerequisite was looked through; running it later changes what this step built on.
        const skipWalk = (id: string): void => {
          for (const dep of byId.get(id)?.needs ?? []) {
            if (state.steps[dep]?.status !== 'skipped' || seen.has(dep)) continue;
            seen.set(dep, 'skipped');
            skipWalk(dep);
          }
        };
        skipWalk(stepId);
        claimInputs.set(token, seen);
        // Only a retry of a finished step consults this snapshot at commit.
        if (cur.status === 'done' || cur.status === 'skipped')
          claimDependents.set(
            token,
            new Map(
              transitiveDependentIds(stepId, byId).map((id) => [
                id,
                progressMark(state.steps[id], byId.get(id)?.type === 'gate'),
              ]),
            ),
          );
      }
    },
    DEFAULT_CAS_MAX_ATTEMPTS,
    expected ? { value: expected.runId } : undefined,
  );
  return claimed ? token : '';
}

function releaseClaim(taskDir: string, stepId: string, token: string): void {
  if (!token) return;
  claimInputs.delete(token);
  claimDependents.delete(token);
  try {
    withRunLock(taskDir, () => {
      runWithCasRetry(taskDir, (state) => {
        if (state.steps[stepId]?.claim?.id !== token) return;
        delete state.steps[stepId]?.claim;
        writeRunState(taskDir, state);
      });
    });
  } catch {
    // run.json may be gone; nothing to release
  }
}

function claimIsCurrent(taskDir: string, stepId: string, token: string): boolean {
  if (!token) return false;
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

/** Test-only hook fired after CAS commit and before `afterCommit` side effects. */
let beforeAfterCommitHookForTests: ((taskDir: string, stepId: string, committedRev: number) => void) | null = null;
/** Test-only hook fired in `approveGateLocked` before board append. */
let gateHookForTests:
  | ((stage: 'before-board-append', taskDir: string, stepId: string, committedRev: number) => void)
  | null = null;

/** Whether the step holds an unexpired claim (a worker is, or may still be, executing it). */
function hasLiveClaim(st: StepState | undefined): boolean {
  return st?.claim !== undefined && Date.now() - st.claim.at < st.claim.ttlMs;
}

/**
 * Dependents (walking through skipped intermediaries) that are `done` over `stepId`, so a result for `stepId`
 * would contradict them. An `any_success` join that another branch still satisfies does not count.
 */
function doneDependents(
  state: RunState,
  stepId: string,
  byId: Map<string, WorkflowStep>,
  firstAttempt = false,
): string[] {
  const out = new Set<string>();
  const seen = new Set<string>([stepId]);
  const queue = [stepId];
  while (queue.length > 0) {
    const cur = queue.pop() as string;
    for (const [id, st] of byId) {
      if (seen.has(id) || !(st.needs ?? []).includes(cur)) continue;
      // A skipped branch is not a success of an any_success join, so it never carries `stepId` into one.
      const status = state.steps[id]?.status;
      if (
        cur !== stepId &&
        status !== 'skipped' &&
        st.join === 'any_success' &&
        (st.needs ?? []).some((n) => n !== cur && state.steps[n]?.status === 'done')
      )
        continue;
      seen.add(id);
      if (status === 'skipped') {
        queue.push(id);
        if (hasLiveClaim(state.steps[id])) out.add(id);
      } else if (status === 'done' || hasLiveClaim(state.steps[id])) {
        const gatedOnThis = (st.when as { step?: string } | undefined)?.step === cur;
        const otherDone =
          firstAttempt &&
          state.steps[id]?.approvedBy === undefined &&
          !gatedOnThis &&
          st.join === 'any_success' &&
          (st.needs ?? []).some((n) => n !== cur && state.steps[n]?.status === 'done');
        if (!otherDone) out.add(id);
      }
    }
  }
  return [...out];
}

/** Whether any transitive dependent of `stepId` has already progressed (approved, running, done, failed, blocked, or claimed). */
function hasProgressedDependent(state: RunState, stepId: string, byId: Map<string, WorkflowStep>): boolean {
  const dependents = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, wfStep] of byId.entries()) {
      if (dependents.has(id)) continue;
      if ((wfStep.needs ?? []).some((dep) => dep === stepId || dependents.has(dep))) {
        dependents.add(id);
        changed = true;
      }
    }
  }
  for (const depId of dependents) {
    const dep = state.steps[depId];
    if (!dep) continue;
    if (
      dep.status === 'done' ||
      dep.status === 'running' ||
      dep.status === 'failed' ||
      dep.status === 'blocked' ||
      dep.approvedBy !== undefined ||
      dep.claim !== undefined
    ) {
      return true;
    }
  }
  return false;
}

/** Apply a worker result only if its claim is still current; a reset or superseded attempt is discarded. */
function commitStep(
  taskDir: string,
  stepId: string,
  token: string,
  mutate: (state: RunState) => void,
  afterCommit?: (isStillCurrent: () => boolean) => void,
  maxAttempts: number = DEFAULT_CAS_MAX_ATTEMPTS,
  opts: { packageRoot?: string; byId?: Map<string, WorkflowStep> } = {},
): void {
  withRunLock(taskDir, () => {
    const committed = runWithCasRetry(
      taskDir,
      (state) => {
        if (!token || state.steps[stepId]?.claim?.id !== token) {
          throw new Error(`Step "${stepId}" was reset or superseded while running; its result was discarded`);
        }
        const prevStatus = state.steps[stepId]?.status;
        mutate(state);
        delete state.steps[stepId]?.claim;
        const newStatus = state.steps[stepId]?.status;
        if (newStatus === 'done') delete state.steps[stepId]?.error;
        let wf = opts.byId;
        if (!wf) {
          try {
            wf = loadValidatedWorkflow(opts.packageRoot ?? DEFAULT_PACKAGE_ROOT, taskDir, state.workflow);
          } catch {
            wf = undefined;
          }
        }
        if (newStatus !== 'skipped') {
          const stale = staleInputs(token, state);
          if (stale.length > 0) {
            throw new Error(
              `Step "${stepId}" was reset or superseded while running (prerequisite was redone: ${stale.join(', ')}); its result was discarded`,
            );
          }
        }
        if (wf && newStatus === 'done') {
          // A prerequisite may have been retried or failed while this worker ran; never publish `done` over it.
          // Only a prerequisite that is now failed or being retried counts; directly running a step whose
          // prerequisites are merely pending stays allowed, as before.
          const unmet = retryingPrerequisites(stepId, state, wf);
          if (unmet.length > 0) {
            throw new Error(
              `Step "${stepId}" was reset or superseded while running (prerequisite no longer satisfied: ${unmet.join(', ')}); its result was discarded`,
            );
          }
        }
        if (newStatus !== 'skipped' && (prevStatus === 'done' || prevStatus === 'skipped')) {
          // A dependent consumed this step's result (and may have failed or blocked) since the claim.
          const downstream = claimDependents.get(token) ?? new Map<string, string>();
          const movedOn = [...downstream]
            .filter(([id, was]) => progressMark(state.steps[id], wf?.get(id)?.type === 'gate') !== was)
            .map(([id]) => id);
          if (movedOn.length > 0) {
            throw new Error(
              `Step "${stepId}" was reset or superseded while running (dependent already progressed: ${movedOn.join(', ')}); its result was discarded`,
            );
          }
        }
        if (
          wf &&
          newStatus !== 'skipped' &&
          (newStatus !== 'done' || prevStatus === 'done' || prevStatus === 'skipped')
        ) {
          // Never replace progressed work: an expired worker resuming after another worker completed the step
          // and its dependents progressed (or a gate was approved) must not publish over them.
          const progressed = doneDependents(
            state,
            stepId,
            wf,
            prevStatus === undefined || prevStatus === 'pending' || prevStatus === 'skipped',
          );
          if (progressed.length > 0) {
            throw new Error(
              `Step "${stepId}" was reset or superseded while running (dependent already progressed: ${progressed.join(', ')}); its result was discarded`,
            );
          }
        }
        writeRunState(taskDir, state);
        return {
          committedRev: state.rev as number,
          committedRunId: state.runId,
          committedVer: state.steps[stepId]?.ver,
          committedStatus: state.steps[stepId]?.status,
          committedAttempts: state.steps[stepId]?.attempts,
        };
      },
      maxAttempts,
    );
    beforeAfterCommitHookForTests?.(taskDir, stepId, committed.committedRev);
    const isStillCurrent = (): boolean =>
      stepIsStill(readRunState(taskDir), stepId, {
        runId: committed.committedRunId,
        ver: committed.committedVer,
        status: committed.committedStatus,
        attempts: committed.committedAttempts,
        expectNoClaim: true,
      });
    // File side effects (reports, logs, board appends) run only after the CAS state commit succeeds
    // and only while this step's committed identity & run epoch are still current.
    // Read failures in isStillCurrent() propagate into the compensation path rather than looking superseded.
    if (afterCommit) {
      try {
        if (isStillCurrent()) {
          afterCommit(isStillCurrent);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (committed.committedStatus === 'done') {
          try {
            runWithCasRetry(
              taskDir,
              (state) => {
                if (
                  !stepIsStill(state, stepId, {
                    runId: committed.committedRunId,
                    ver: committed.committedVer,
                    status: 'done',
                    attempts: committed.committedAttempts,
                    expectNoClaim: true,
                  })
                ) {
                  return;
                }
                let wfById = opts.byId;
                if (!wfById) {
                  try {
                    wfById = loadValidatedWorkflow(opts.packageRoot ?? DEFAULT_PACKAGE_ROOT, taskDir, state.workflow);
                  } catch {
                    wfById = undefined;
                  }
                }
                if (wfById && hasProgressedDependent(state, stepId, wfById)) {
                  process.stderr.write(
                    `[sdlc-kit] error: post-commit output write failed for step "${stepId}" (${reason}), ` +
                      `but a dependent step has already progressed; leaving "${stepId}" as done\n`,
                  );
                  return;
                }
                const cur = state.steps[stepId];
                if (!cur) return;
                state.steps[stepId] = {
                  ...cur,
                  status: 'failed',
                  exitCode: cur.exitCode === 0 || cur.exitCode === undefined ? 1 : cur.exitCode,
                  error: `post-commit output write failed: ${reason}`,
                };
                writeRunState(taskDir, state);
              },
              maxAttempts,
            );
          } catch {
            // best effort; rethrow the original write failure below
          }
        }
        throw err;
      }
    }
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
  if (!opts.force && (fs.existsSync(runPath) || hasAnyRevMarker(taskDir))) {
    throw new Error(`run.json already exists in ${taskDir} (use --force to overwrite)`);
  }

  for (const name of ['run.json', 'board.md', 'contracts', 'run.revs']) {
    try {
      if (fs.lstatSync(path.join(taskDir, name)).isSymbolicLink()) {
        throw new Error(`${path.join(taskDir, name)} is a symlink; refusing to write through it`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  fs.mkdirSync(taskDir, { recursive: true });
  const boardPath = path.join(taskDir, 'board.md');

  const steps: Record<string, StepState> = {};
  for (const [id, step] of byId.entries()) {
    steps[id] = { status: isRoleDisabled(step, roster, skipRoles) ? 'skipped' : 'pending', attempts: 0 };
  }

  const runId = crypto.randomUUID();
  const state: RunState = {
    runId,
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

  withRunLock(taskDir, () => {
    if (!opts.force && (fs.existsSync(runPath) || hasAnyRevMarker(taskDir))) {
      throw new Error(`run.json already exists in ${taskDir} (use --force to overwrite)`);
    }

    // Perform every fallible filesystem preparation before publishing the replacement revision,
    // so a failed init leaves any previous run completely untouched.
    for (const fileName of ['run.json', 'board.md']) {
      const targetPath = path.join(taskDir, fileName);
      try {
        const st = fs.lstatSync(targetPath);
        if (st.isSymbolicLink()) {
          throw new Error(`${targetPath} is a symlink; refusing to write through it`);
        }
        if (!st.isFile()) {
          throw new Error(`${targetPath} is not a regular file`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    const contractsDir = path.join(taskDir, 'contracts');
    try {
      if (fs.lstatSync(contractsDir).isSymbolicLink()) {
        throw new Error(`${contractsDir} is a symlink; refusing to write through it`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    fs.mkdirSync(contractsDir, { recursive: true });

    const revsDir = path.join(taskDir, 'run.revs');
    assertSafeRevsDir(revsDir);
    fs.mkdirSync(revsDir, { recursive: true });

    const stagedBoard = stageTaskOutputSafe(taskDir, boardPath, '# Task Board\n', { required: true });
    try {
      if (!opts.force) {
        // Publish exactly rev 1 via the CAS marker so a concurrent non-force init loses cleanly.
        try {
          writeRunState(taskDir, { ...state, rev: 0 });
        } catch (err) {
          if (err instanceof RunStateConflict) {
            throw new Error(`run.json already exists in ${taskDir} (use --force to overwrite)`);
          }
          throw err;
        }
        if (readRunState(taskDir).runId !== runId) {
          throw new Error(RUN_REINITIALIZED_MSG);
        }
        if (!fs.existsSync(boardPath) && readRunState(taskDir).runId === runId) {
          stagedBoard?.publish();
        }
        return;
      }

      // Force init: continue from existing max rev so marker names are never reused,
      // and rotate/replace board.md only if this init's runId is still the active run epoch.
      const hadRun = fs.existsSync(runPath) || hasAnyRevMarker(taskDir);
      // --force recovers an unusable plain run.json (bad JSON, wrong shape, invalid rev): it cannot be refreshed
      // in place, so move it aside (never delete) before publishing. Read errors are not treated as corruption.
      try {
        const st = fs.lstatSync(runPath);
        if (st.isFile()) {
          let raw: string | undefined;
          try {
            raw = fs.readFileSync(runPath, 'utf8');
          } catch (readErr) {
            // A persistent read error is not corruption: fail before publishing anything.
            throw readErr;
          }
          if (raw !== undefined) {
            let usable = false;
            try {
              const parsed = JSON.parse(raw) as Record<string, unknown> | null;
              usable =
                parsed !== null &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed) &&
                (parsed.rev === undefined ||
                  (typeof parsed.rev === 'number' && Number.isSafeInteger(parsed.rev) && parsed.rev >= 0));
            } catch {
              usable = false;
            }
            if (!usable) fs.renameSync(runPath, path.join(taskDir, `run.json.corrupt.${Date.now()}`));
          }
        }
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code !== 'ENOENT') throw statErr;
      }
      for (let attempt = 0; attempt < DEFAULT_CAS_MAX_ATTEMPTS; attempt++) {
        const nextState: RunState = { ...state, rev: existingMaxRev(taskDir) };
        try {
          writeRunState(taskDir, nextState);
          break;
        } catch (err) {
          if (!(err instanceof RunStateConflict) || attempt + 1 >= DEFAULT_CAS_MAX_ATTEMPTS) throw err;
          sleepSync(2 + Math.floor(Math.random() * 5));
        }
      }
      if (readRunState(taskDir).runId !== runId) {
        throw new Error(RUN_REINITIALIZED_MSG);
      }
      if (hadRun && fs.existsSync(boardPath)) {
        if (readRunState(taskDir).runId !== runId) {
          throw new Error(RUN_REINITIALIZED_MSG);
        }
        fs.renameSync(boardPath, path.join(taskDir, `board.${Date.now()}.prev.md`));
      }
      if (!fs.existsSync(boardPath)) {
        if (readRunState(taskDir).runId !== runId) {
          throw new Error(RUN_REINITIALIZED_MSG);
        }
        stagedBoard?.publish();
      }
    } finally {
      stagedBoard?.cleanup();
    }
  });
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
  opts: {
    packageRoot?: string;
    homeDir?: string;
    rosterPath?: string;
    claimToken?: string;
    expectedRunId?: { value: string | undefined };
  } = {},
): { briefPath: string; baselines: Record<string, string> } {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = opts.homeDir ?? os.homedir();
  const state = readRunState(taskDir);
  const runEpoch = opts.expectedRunId ?? { value: state.runId };
  if (state.runId !== runEpoch.value) {
    throw new Error(RUN_REINITIALIZED_MSG);
  }
  const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  const step = byId.get(stepId);
  if (!step) throw new Error(`Unknown step "${stepId}" in workflow "${state.workflow}"`);
  const briefPath = path.join(taskDir, `${stepId}-brief.md`);
  const earlyBriefCheck = validateTaskOutputPath(taskDir, briefPath);
  if (!earlyBriefCheck.ok) {
    throw new Error(`Refusing to write ${briefPath}: ${earlyBriefCheck.reason}`);
  }
  const initialStep = state.steps[stepId];
  let expectedStepVer = initialStep?.ver;
  const initialNeeds = collectTransitiveNeeds(stepId, byId).map((id) => ({
    id,
    ver: state.steps[id]?.ver,
    status: state.steps[id]?.status,
    attempts: state.steps[id]?.attempts,
  }));
  const stepIdentityMatches = (cur: RunState): boolean => {
    if (cur.runId !== runEpoch.value) return false;
    const curStep = cur.steps[stepId];
    if (
      curStep?.ver !== expectedStepVer ||
      curStep?.status !== initialStep?.status ||
      curStep?.attempts !== initialStep?.attempts
    ) {
      return false;
    }
    for (const n of initialNeeds) {
      const dep = cur.steps[n.id];
      if (dep?.ver !== n.ver || dep?.status !== n.status || dep?.attempts !== n.attempts) {
        return false;
      }
    }
    return true;
  };

  let baselines: Record<string, string> = {};
  let committedStepVer = expectedStepVer;
  updateRunState(
    taskDir,
    (latest) => {
      if (opts.claimToken !== undefined) {
        if (latest.steps[stepId]?.claim?.id !== opts.claimToken) {
          throw new Error(`Step "${stepId}" was reset or superseded while running; its result was discarded`);
        }
      } else {
        const activeClaim = latest.steps[stepId]?.claim;
        if (activeClaim && Date.now() - activeClaim.at < activeClaim.ttlMs) {
          throw new Error(`Step "${stepId}" is already running (step has an active claim)`);
        }
        if (!stepIdentityMatches(latest)) {
          throw new Error(`Step "${stepId}" changed while preparing; re-run --prepare-step`);
        }
        if (activeClaim && latest.steps[stepId]) {
          // Expired claim: clear it in the same CAS commit so the old worker cannot commit later.
          delete latest.steps[stepId].claim;
          const bumpedVer = nextSafeVer(
            assertSafeVer(latest.steps[stepId].ver, `${taskDir} step "${stepId}"`),
            `${taskDir} step "${stepId}"`,
          );
          latest.steps[stepId].ver = bumpedVer;
          committedStepVer = bumpedVer;
        }
      }
      const nextBaselines: Record<string, string> = {};
      for (const art of step.artifacts ?? []) {
        if (!isSafeRelativeArtifact(art)) continue;
        const artPath = path.join(taskDir, art);
        nextBaselines[art] = fs.existsSync(artPath) ? sha256(artPath) : '__missing__';
      }
      latest.artifactBaselines ??= {};
      latest.artifactBaselines[stepId] = nextBaselines;
      baselines = nextBaselines;
    },
    DEFAULT_CAS_MAX_ATTEMPTS,
    runEpoch,
  );
  if (opts.claimToken === undefined) {
    expectedStepVer = committedStepVer;
  }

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

  const cur = readRunState(taskDir);
  if (cur.runId !== runEpoch.value) throw new Error(RUN_REINITIALIZED_MSG);
  if (opts.claimToken !== undefined) {
    if (cur.steps[stepId]?.claim?.id !== opts.claimToken) {
      throw new Error(`Step "${stepId}" was reset or superseded while running; its result was discarded`);
    }
  } else if (!stepIdentityMatches(cur)) {
    throw new Error(`Step "${stepId}" changed while preparing; re-run --prepare-step`);
  }
  const stagedBrief = stageTaskOutputSafe(taskDir, briefPath, brief, { required: true });
  if (!stagedBrief) {
    throw new Error(`Refusing to write ${briefPath}: path is unsafe`);
  }
  try {
    if (!stagedBrief.publish()) {
      throw new Error(`Refusing to write ${briefPath}: target path became unsafe`);
    }
  } finally {
    stagedBrief.cleanup();
  }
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
  const rosterErrors: string[] = [];
  const roster = loadRoster(taskDir, homeDir, rosterErrors, opts.rosterPath);
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));

  // Wrap read-validate-mutate-write in CAS retry; board.md append happens only after the write commits.
  const { resetSteps, committedRunId, committedSteps } = runWithCasRetry(taskDir, (state) => {
    const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
    if (!byId.has(stepId)) throw new Error(`Unknown step "${stepId}" in workflow "${state.workflow}"`);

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
      const bumpedVer = nextSafeVer(assertSafeVer(prev.ver, `${taskDir} step "${id}"`), `${taskDir} step "${id}"`);
      if (typeof prev.tokens?.costUsd === 'number') {
        state.carriedCostUsd = Number(((state.carriedCostUsd ?? 0) + prev.tokens.costUsd).toFixed(6));
      }
      if (isRoleDisabled(wfStep, roster, state.skipRoles ?? [])) {
        state.steps[id] = { status: 'skipped', attempts: prev.attempts ?? 0, ver: bumpedVer };
        continue;
      }
      const next: StepState = {
        status: 'pending',
        attempts: prev.attempts ?? 0,
        ver: bumpedVer,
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
    const resetList = [...resetSet];
    return {
      resetSteps: resetList,
      committedRunId: state.runId,
      committedSteps: resetList.map((id) => ({
        id,
        ver: state.steps[id]?.ver,
        status: state.steps[id]?.status,
        attempts: state.steps[id]?.attempts,
      })),
    };
  });

  // Marker so check-run counts strikes per attempt rather than across the whole board history.
  // Read board.md first, then fence by reset step identity immediately before appending.
  const boardPath = path.join(taskDir, 'board.md');
  appendTaskOutputSafe(
    taskDir,
    boardPath,
    (body) => {
      const lead = body.length > 0 && !body.endsWith('\n') ? '\n' : '';
      return `${lead}# rerun: ${resetSteps.join(',')}\n`;
    },
    {
      createIfMissing: false,
      fence: () => {
        const cur = readRunState(taskDir);
        return committedSteps.every((s) =>
          stepIsStill(cur, s.id, {
            runId: committedRunId,
            ver: s.ver,
            status: s.status,
            attempts: s.attempts,
            expectNoClaim: true,
          }),
        );
      },
    },
  );
  return { resetSteps };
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
  if (!roleRepo || !isSafeRelativePath(roleRepo)) return targetDir;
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
  if (state.steps[stepId]?.status === 'done') {
    const progressed = doneDependents(state, stepId, byId);
    if (progressed.length > 0) {
      throw new Error(
        `Step "${stepId}" is done and its dependents already progressed (${progressed.join(', ')}); use --rerun-from ${stepId} to redo it`,
      );
    }
  }

  const cur0 = state.steps[stepId];
  const token = claimStep(
    taskDir,
    stepId,
    (opts.timeoutMs ?? 300_000) + 60_000,
    { runId: state.runId, ver: cur0?.ver, status: cur0?.status, attempts: cur0?.attempts },
    byId,
  );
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
    const stagedLog = stageTaskOutputSafe(taskDir, logPath, logBody);

    try {
      commitStep(
        taskDir,
        stepId,
        token,
        (latest) => {
          const prev = latest.steps[stepId] ?? { status: 'pending', attempts: 0 };
          latest.steps[stepId] = { ...prev, status, attempts: (prev.attempts ?? 0) + 1, durationMs, exitCode };
        },
        (isStillCurrent) => {
          if (!isStillCurrent()) return;
          stagedLog?.publish();
        },
        DEFAULT_CAS_MAX_ATTEMPTS,
        { packageRoot, byId },
      );
    } finally {
      stagedLog?.cleanup();
    }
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

/**
 * Prerequisites that a dependent must not complete over: failed, blocked, or being retried under a live claim.
 * With `any_success`, only fails when no prerequisite remains that is done and not being retried.
 */
function retryingPrerequisites(stepId: string, state: RunState, byId: Map<string, WorkflowStep>): string[] {
  const now = Date.now();
  const bad = (dep: string): boolean => {
    const d = state.steps[dep];
    const liveClaim = d?.claim !== undefined && now - d.claim.at < d.claim.ttlMs;
    return liveClaim || d?.status === 'failed' || d?.status === 'blocked';
  };
  const needs = effectiveNeeds(stepId, state, byId);
  const step = byId.get(stepId);
  const whenId = (step?.when as { step?: string } | undefined)?.step;
  if (whenId && hasLiveClaim(state.steps[whenId])) return [whenId];
  if (step?.join === 'any_success') {
    // A skipped branch is not a success and must not be replaced by its (done) upstream.
    // A skipped branch is out unless it is being retried right now.
    const pool = (step.needs ?? []).filter(
      (dep) => state.steps[dep]?.status !== 'skipped' || hasLiveClaim(state.steps[dep]),
    );
    const good = pool.some((dep) => state.steps[dep]?.status === 'done' && !bad(dep));
    return good ? [] : pool.filter(bad);
  }
  // effectiveNeeds looks through skipped steps, but one being executed right now (role override) still counts.
  const retriedSkipped = (step?.needs ?? []).filter(
    (dep) => state.steps[dep]?.status === 'skipped' && hasLiveClaim(state.steps[dep]),
  );
  return [...new Set([...needs, ...retriedSkipped])].filter(bad);
}

/**
 * Transitive ancestors of `stepId` that are being retried right now (live claim). An `any_success` join only
 * waits on its non-skipped branches, and not at all once one branch is done and clear of retries.
 */
function retryingAncestors(stepId: string, state: RunState, byId: Map<string, WorkflowStep>): string[] {
  const out = new Set<string>();
  const visiting = new Set<string>();
  // Workflows are acyclic (`when.step` must be in `needs`), so a node's result never depends on the path to it.
  const memo = new Map<string, string[]>();
  const walk = (id: string): string[] => {
    const cached = memo.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return [];
    visiting.add(id);
    const step = byId.get(id);
    const needs = step?.needs ?? [];
    const branch = (dep: string): string[] => {
      const found = hasLiveClaim(state.steps[dep]) ? [dep] : [];
      return [...found, ...walk(dep)];
    };
    let result: string[];
    if (step?.join === 'any_success') {
      const skippedJoin = state.steps[id]?.status === 'skipped';
      const live = needs.filter(
        (dep) => skippedJoin || state.steps[dep]?.status !== 'skipped' || hasLiveClaim(state.steps[dep]),
      );
      const perBranch = live.map((dep) => ({ dep, bad: branch(dep) }));
      const good = perBranch.some((b) => state.steps[b.dep]?.status === 'done' && b.bad.length === 0);
      // A skipped join is already decided: another branch's success cannot hide a retry running under it.
      result = good && state.steps[id]?.status !== 'skipped' ? [] : perBranch.flatMap((b) => b.bad);
    } else {
      result = needs.flatMap((dep) => {
        return branch(dep);
      });
    }
    visiting.delete(id);
    const whenId = (step?.when as { step?: string } | undefined)?.step;
    if (whenId) {
      // The route of a `when` step depends on everything that step built on, not only on the step itself.
      result = [...result, ...(hasLiveClaim(state.steps[whenId]) ? [whenId] : []), ...walk(whenId)];
    }
    result = [...new Set(result)];
    memo.set(id, result);
    return result;
  };
  for (const r of walk(stepId)) out.add(r);
  return [...out];
}

/** Prerequisites of `stepId` that are not satisfied yet (empty means the step may run or be approved). */
function unmetPrerequisites(stepId: string, state: RunState, byId: Map<string, WorkflowStep>): string[] {
  const step = byId.get(stepId);
  if (!step) return [];
  const needs = effectiveNeeds(stepId, state, byId);
  const settled = (dep: string): boolean =>
    state.steps[dep]?.status === 'done' && (byId.get(dep)?.type !== 'gate' || state.steps[dep]?.approvedBy === 'user');
  const unmet = needs.filter((dep) => !settled(dep));
  if (step.join === 'any_success' && (step.needs ?? []).length > 0) {
    // A skipped branch is not a success and must not be replaced by its (done) upstream.
    const live = (step.needs ?? []).filter((dep) => state.steps[dep]?.status !== 'skipped');
    // With every branch skipped no branch can succeed, so the join stays unmet.
    const pool = live.length > 0 ? live : (step.needs ?? []);
    return pool.some(settled) ? [] : pool;
  }
  return unmet;
}

export function getRunStatus(
  taskDir: string,
  opts: { packageRoot?: string; homeDir?: string; rosterPath?: string } = {},
): {
  runId?: string;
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
    // A live retry of the step this one is gated on may still change its route; wait for it.
    const whenStep = (step.when as { step?: string } | undefined)?.step;
    if (whenStep && hasLiveClaim(state.steps[whenStep])) continue;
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
    ...(state.runId !== undefined ? { runId: state.runId } : {}),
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
  /** Expected step selection snapshot from wave/status dispatch; claim aborts if state drifted. */
  expectedSelection?: ExpectedStepSelection;
  /** Expected run epoch for multi-wave invocations (`--run-all`). */
  expectedRunId?: { value: string | undefined };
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

/** Collect the transitive closure of `needs` for `stepId` (walking through skipped and gate steps). */
function collectTransitiveNeeds(stepId: string, byId: Map<string, WorkflowStep>): string[] {
  const visited = new Set<string>();
  const stack = [...(byId.get(stepId)?.needs ?? [])];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || visited.has(id)) continue;
    visited.add(id);
    for (const dep of byId.get(id)?.needs ?? []) {
      if (!visited.has(dep)) stack.push(dep);
    }
  }
  return [...visited];
}

function approveGateLocked(
  taskDir: string,
  stepId: string,
  opts: { packageRoot?: string; homeDir?: string; rosterPath?: string; note?: string },
): { ok: boolean; errors: string[]; dissents: string[] } {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;

  interface GateSnapshot {
    runId: string | undefined;
    gate: { ver: number | undefined; status: string | undefined; attempts: number | undefined };
    needs: Array<{ id: string; ver: number | undefined; status: string | undefined; attempts: number | undefined }>;
  }
  let snapshot: GateSnapshot | null = null;

  // Phase 1: validate and record approval via CAS retry (no external side effects yet).
  const approval = runWithCasRetry(
    taskDir,
    (
      state,
    ):
      | { committed: false; result: { ok: boolean; errors: string[]; dissents: string[] } }
      | {
          committed: true;
          committedRev: number;
          committedRunId: string | undefined;
          committedVer: number | undefined;
          committedAttempts: number;
          dissents: string[];
        } => {
      if (snapshot !== null) {
        const gateCur = state.steps[stepId];
        const gateChanged =
          state.runId !== snapshot.runId ||
          gateCur?.ver !== snapshot.gate.ver ||
          gateCur?.status !== snapshot.gate.status ||
          gateCur?.attempts !== snapshot.gate.attempts;
        const needsChanged = snapshot.needs.some((n) => {
          const cur = state.steps[n.id];
          return cur?.ver !== n.ver || cur?.status !== n.status || cur?.attempts !== n.attempts;
        });
        if (gateChanged || needsChanged) {
          throw new Error('gate or its prerequisites changed while approving; re-run the approval');
        }
      }

      const byId = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
      const step = byId.get(stepId);
      if (step?.type !== 'gate') {
        throw new Error(`Step "${stepId}" is not a gate step in workflow "${state.workflow}"`);
      }

      const unmet = [
        ...new Set([
          ...unmetPrerequisites(stepId, state, byId),
          ...retryingPrerequisites(stepId, state, byId),
          ...retryingAncestors(stepId, state, byId),
        ]),
      ];
      if (unmet.length > 0) {
        return {
          committed: false,
          result: {
            ok: false,
            errors: [`gate "${stepId}" is not ready: waiting for ${unmet.join(', ')}`],
            dissents: [],
          },
        };
      }
      // Validate the run before recording approval, so errors hidden by a closed run still block it.
      const before = checkRunState(taskDir, state, opts);
      if (before.errors.length > 0) {
        return { committed: false, result: { ok: false, errors: before.errors, dissents: before.dissents } };
      }

      const prev = state.steps[stepId] ?? { status: 'pending', attempts: 0 };
      const nextVer = nextSafeVer(
        assertSafeVer(prev.ver, `${taskDir} step "${stepId}"`),
        `${taskDir} step "${stepId}"`,
      );
      const committedAttempts = Math.max(1, prev.attempts ?? 0);
      const approvedStep: StepState = {
        ...prev,
        ver: nextVer,
        status: 'done',
        attempts: committedAttempts,
        approvedBy: 'user',
      };
      // Validate the proposed post-approval state in memory before publishing anything.
      const candidateState: RunState = {
        ...state,
        steps: {
          ...state.steps,
          [stepId]: approvedStep,
        },
      };
      const after = checkRunState(taskDir, candidateState, opts);
      if (after.errors.length > 0) {
        return { committed: false, result: { ok: false, errors: after.errors, dissents: after.dissents } };
      }

      if (snapshot === null) {
        const gateCur = state.steps[stepId];
        snapshot = {
          runId: state.runId,
          gate: { ver: gateCur?.ver, status: gateCur?.status, attempts: gateCur?.attempts },
          needs: collectTransitiveNeeds(stepId, byId).map((id) => ({
            id,
            ver: state.steps[id]?.ver,
            status: state.steps[id]?.status,
            attempts: state.steps[id]?.attempts,
          })),
        };
      }

      state.steps[stepId] = approvedStep;
      writeRunState(taskDir, state);
      return {
        committed: true,
        committedRev: state.rev as number,
        committedRunId: state.runId,
        committedVer: state.steps[stepId]?.ver,
        committedAttempts,
        dissents: after.dissents,
      };
    },
  );
  if (!approval.committed) return approval.result;

  gateHookForTests?.('before-board-append', taskDir, stepId, approval.committedRev);

  const boardPath = path.join(taskDir, 'board.md');
  const note = opts.note ? ` (${opts.note})` : '';
  const line = `[${stepId}] user → tech-lead: DECISION approved${note}\n`;
  const stillCurrent = (): boolean =>
    stepIsStill(readRunState(taskDir), stepId, {
      runId: approval.committedRunId,
      ver: approval.committedVer,
      status: 'done',
      attempts: approval.committedAttempts,
      approvedBy: 'user',
      expectNoClaim: true,
    });

  if (fs.existsSync(boardPath) && stillCurrent()) {
    let lastErr: unknown;
    let appended = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0 && !stillCurrent()) {
        appended = true;
        break;
      }
      try {
        appendTaskOutputSafe(taskDir, boardPath, line, { createIfMissing: false, fence: stillCurrent });
        appended = true;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!appended) {
      const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
      throw new Error(
        `Gate "${stepId}" approval was recorded in run.json, but the board entry could not be written to ${boardPath}: ${detail}`,
      );
    }
  }

  return { ok: true, errors: [], dissents: approval.dissents };
}

/** A run-level `--repo` must be a relative, existing git repository inside the workspace. */
export function assertTargetRepo(baseDir: string, repo: string): void {
  if (!isSafeRelativePath(repo) || !fs.existsSync(path.join(baseDir, repo, '.git'))) {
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
 * When `fence` is provided, re-checks it after parsing and immediately before creating or appending to `board.md`.
 */
export function routeMessagesToBoard(
  taskDir: string,
  stepId: string,
  fromRole: string,
  reportText: string,
  fence?: () => boolean,
): number {
  const boardPath = path.join(taskDir, 'board.md');
  const linesToAdd: string[] = [];
  for (const raw of reportText.split(/\r?\n/)) {
    const m = /^\s*-\s*to:\s*(\S+)\s*\|\s*([A-Z]+)\s*\|\s*(.+?)\s*$/.exec(raw);
    if (!m?.[1] || !m[2] || !m[3]) continue;
    linesToAdd.push(`[${stepId}] ${fromRole} → ${m[1]}: ${m[2]} ${m[3]}`);
  }
  if (linesToAdd.length === 0) return 0;
  const payload = `${linesToAdd.join('\n')}\n`;
  const res = appendTaskOutputSafe(taskDir, boardPath, payload, {
    initPrefix: '# Task Board\n',
    createIfMissing: true,
    ...(fence ? { fence } : {}),
  });
  return res === 'written' ? linesToAdd.length : 0;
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
const RESERVED_TASK_OUTPUT_NAMES = new Set(['run.json', 'run.revs', 'run.lock']);

function validateTaskOutputPath(
  taskDir: string,
  targetPath: string,
): { ok: true; resolvedTarget: string } | { ok: false; reason: string } {
  const resolvedTask = path.resolve(taskDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedTask, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, reason: 'path escapes task directory' };
  }
  const segments = rel.split(/[\\/]+/).filter((s) => s.length > 0 && s !== '.');
  const first = segments[0]?.toLowerCase();
  if (!first || RESERVED_TASK_OUTPUT_NAMES.has(first) || first.startsWith('run.lock.')) {
    return { ok: false, reason: 'path targets reserved run-state name' };
  }
  let cur = resolvedTask;
  for (let i = 0; i < segments.length - 1; i++) {
    cur = path.join(cur, segments[i] as string);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        return { ok: false, reason: `ancestor "${segments.slice(0, i + 1).join('/')}" is a symlink` };
      }
      if (!st.isDirectory()) {
        return { ok: false, reason: `ancestor "${segments.slice(0, i + 1).join('/')}" is not a directory` };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw err;
    }
  }
  try {
    const st = fs.lstatSync(resolvedTarget);
    if (st.isSymbolicLink()) return { ok: false, reason: 'target is a symlink' };
    if (!st.isFile()) return { ok: false, reason: 'target is not a regular file' };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  try {
    const realTask = fs.realpathSync(resolvedTask);
    const realRevs = path.join(realTask, 'run.revs');
    const parentDir = path.dirname(resolvedTarget);
    if (fs.existsSync(parentDir)) {
      const realParent = fs.realpathSync(parentDir);
      const relParent = path.relative(realTask, realParent);
      if (relParent.startsWith('..') || path.isAbsolute(relParent)) {
        return { ok: false, reason: 'parent directory resolves outside task directory' };
      }
      const relToRevs = path.relative(realRevs, realParent);
      if (relToRevs === '' || (!relToRevs.startsWith('..') && !path.isAbsolute(relToRevs))) {
        return { ok: false, reason: 'parent directory resolves inside run.revs' };
      }
    }
  } catch {
    // parent or taskDir not yet on disk; lexical and ancestor lstat checks above still apply
  }
  return { ok: true, resolvedTarget };
}

interface StagedTaskOutput {
  targetPath: string;
  tmpPath: string;
  /** Rename the staged tmp file into place after re-checking path safety. Returns false if target became unsafe. */
  publish: () => boolean;
  /** Remove the staged tmp file if not yet published. */
  cleanup: () => void;
}

/**
 * Validate and stage a task-dir output file into a `wx` temp file BEFORE publishing `done` via CAS.
 * Refuses symlinks, realpath escapes, and reserved run-state names (`run.json`, `run.revs`, `run.lock*`).
 * When `required` is true, throws on unsafe paths so callers never publish `done` with a missing artifact;
 * when false/omitted, logs a stderr warning and returns `null`.
 */
function stageTaskOutputSafe(
  taskDir: string,
  targetPath: string,
  content: string,
  opts: { required?: boolean } = {},
): StagedTaskOutput | null {
  const check = validateTaskOutputPath(taskDir, targetPath);
  if (!check.ok) {
    if (opts.required) {
      throw new Error(`Refusing to write ${targetPath}: ${check.reason}`);
    }
    process.stderr.write(`[sdlc-kit] warning: refusing to write ${targetPath}: ${check.reason}\n`);
    return null;
  }
  const resolvedTarget = check.resolvedTarget;
  const dir = path.dirname(resolvedTarget);
  fs.mkdirSync(dir, { recursive: true });
  const postMkdirCheck = validateTaskOutputPath(taskDir, resolvedTarget);
  if (!postMkdirCheck.ok) {
    if (opts.required) {
      throw new Error(`Refusing to write ${targetPath}: ${postMkdirCheck.reason}`);
    }
    process.stderr.write(`[sdlc-kit] warning: refusing to write ${targetPath}: ${postMkdirCheck.reason}\n`);
    return null;
  }
  const tmp = path.join(
    dir,
    `.${path.basename(resolvedTarget)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
    // Preserve a restrictive mode (e.g. 0600) of the file being replaced.
    try {
      const existing = fs.lstatSync(resolvedTarget);
      if (existing.isFile()) fs.chmodSync(tmp, existing.mode & 0o777);
    } catch {
      // target absent: keep default mode
    }
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  let finished = false;
  const cleanup = (): void => {
    if (finished) return;
    finished = true;
    fs.rmSync(tmp, { force: true });
  };
  const publish = (): boolean => {
    if (finished) return true;
    const recheck = validateTaskOutputPath(taskDir, resolvedTarget);
    if (!recheck.ok) {
      cleanup();
      process.stderr.write(`[sdlc-kit] warning: refusing to write ${targetPath}: ${recheck.reason}\n`);
      return false;
    }
    fs.renameSync(tmp, resolvedTarget);
    finished = true;
    return true;
  };
  return { targetPath: resolvedTarget, tmpPath: tmp, publish, cleanup };
}

/**
 * Safely read a task-dir file (such as `<step>-brief.md`) without ever following symlinks or
 * escaping `taskDir`. Returns `null` when the file does not exist (`ENOENT`); throws on symlinks,
 * non-regular files, or containment violations.
 */
function readTaskOutputSafe(taskDir: string, targetPath: string): string | null {
  const check = validateTaskOutputPath(taskDir, targetPath);
  if (!check.ok) {
    throw new Error(`Refusing to read ${targetPath}: ${check.reason}`);
  }
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(check.resolvedTarget, fs.constants.O_RDONLY | noFollow);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new Error(`Refusing to read ${targetPath}: target is a symlink`);
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing to read ${targetPath}: target is not a regular file`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Safely append text to a task-dir file (such as `board.md`) with true atomic `O_APPEND` semantics
 * (never read-modify-rename, so concurrent appends cannot overwrite each other), while refusing
 * symlinks, non-regular files, and paths outside `taskDir` via lstat/realpath containment + `O_NOFOLLOW`.
 */
function appendTaskOutputSafe(
  taskDir: string,
  targetPath: string,
  append: string | ((existing: string) => string),
  opts: { initPrefix?: string; createIfMissing?: boolean; fence?: () => boolean } = {},
): 'written' | 'skipped' | 'refused' {
  const check = validateTaskOutputPath(taskDir, targetPath);
  if (!check.ok) {
    process.stderr.write(`[sdlc-kit] warning: refusing to write ${targetPath}: ${check.reason}\n`);
    return 'refused';
  }
  const resolvedTarget = check.resolvedTarget;
  let exists = false;
  try {
    const st = fs.lstatSync(resolvedTarget);
    if (st.isSymbolicLink() || !st.isFile()) {
      process.stderr.write(`[sdlc-kit] warning: refusing to write ${targetPath}: target is not a regular file\n`);
      return 'refused';
    }
    exists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (!exists && opts.createIfMissing === false) return 'skipped';

  let addition: string;
  if (typeof append === 'function') {
    let existing = opts.initPrefix ?? '';
    if (exists) {
      const read = readTaskOutputSafe(taskDir, resolvedTarget);
      if (read !== null) existing = read;
    }
    addition = append(existing);
  } else {
    addition = append;
  }

  if (opts.fence && !opts.fence()) return 'skipped';

  // Re-validate containment & symlink status right before opening.
  const recheck = validateTaskOutputPath(taskDir, resolvedTarget);
  if (!recheck.ok) {
    process.stderr.write(`[sdlc-kit] warning: refusing to write ${targetPath}: ${recheck.reason}\n`);
    return 'refused';
  }

  const noFollow = fs.constants.O_NOFOLLOW ?? 0;

  // When creating a new file with an initPrefix, use exclusive create (O_CREAT | O_EXCL | O_NOFOLLOW)
  // so only one concurrent creator writes the header; any racer that hits EEXIST falls through to O_APPEND.
  if (!exists && opts.createIfMissing !== false && opts.initPrefix) {
    try {
      const createFlags =
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | noFollow;
      const fd = fs.openSync(resolvedTarget, createFlags, 0o666);
      try {
        fs.writeFileSync(fd, `${opts.initPrefix}${addition}`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return 'written';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') {
        process.stderr.write(`[sdlc-kit] warning: refusing to write ${targetPath}: target is a symlink\n`);
        return 'refused';
      }
      if (code !== 'EEXIST') throw err;
      // Created concurrently: fall through to atomic O_APPEND below.
    }
  }

  const appendFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_APPEND |
    (opts.createIfMissing === false ? 0 : fs.constants.O_CREAT) |
    noFollow;
  let fd: number;
  try {
    fd = fs.openSync(resolvedTarget, appendFlags, 0o666);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' && opts.createIfMissing === false) return 'skipped';
    if (code === 'ELOOP') {
      process.stderr.write(`[sdlc-kit] warning: refusing to write ${targetPath}: target is a symlink\n`);
      return 'refused';
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      process.stderr.write(`[sdlc-kit] warning: refusing to write ${targetPath}: target is not a regular file\n`);
      return 'refused';
    }
    fs.appendFileSync(fd, addition, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return 'written';
}

function formatWorkerLog(
  command: string,
  cwd: string,
  out: { status: number | null; timedOut?: boolean; aborted?: boolean; stdout: string; stderr: string },
): string {
  const tail = (t: string): string => (t.length > WORKER_LOG_CAP ? `[truncated]\n${t.slice(-WORKER_LOG_CAP)}` : t);
  return [
    `$ ${command} (cwd: ${cwd})`,
    `exit: ${out.status ?? 'null'}${out.timedOut ? ' [TIMEOUT]' : ''}${out.aborted ? ' [ABORTED]' : ''}`,
    '--- stdout ---',
    tail(out.stdout),
    '--- stderr ---',
    tail(out.stderr),
    '',
  ].join('\n');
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
  if (opts.expectedSelection && state.runId !== opts.expectedSelection.runId) {
    throw new Error(RUN_REINITIALIZED_MSG);
  }
  const wfById = loadValidatedWorkflow(packageRoot, taskDir, state.workflow);
  const known = wfById.get(stepId);
  // Gates and unknown steps are rejected by the inner checks; only runnable steps take a claim.
  const cur0 = state.steps[stepId];
  // A partial selection (e.g. only a runId) is completed from the state just read, so the window between
  // this read and the claim is always fenced.
  const claimExpected: ExpectedStepSelection = {
    runId: state.runId,
    ver: cur0?.ver,
    status: cur0?.status,
    attempts: cur0?.attempts,
    ...opts.expectedSelection,
  };
  const token =
    known && known.type !== 'gate'
      ? claimStep(taskDir, stepId, (opts.timeoutMs ?? 300_000) + 60_000, claimExpected, wfById)
      : '';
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
  if (state.steps[stepId]?.status === 'done') {
    const progressed = doneDependents(state, stepId, byId);
    if (progressed.length > 0) {
      throw new Error(
        `Step "${stepId}" is done and its dependents already progressed (${progressed.join(', ')}); use --rerun-from ${stepId} to redo it`,
      );
    }
  }
  const whenRetry = (step.when as { step?: string } | undefined)?.step;
  if (whenRetry && hasLiveClaim(state.steps[whenRetry])) {
    throw new Error(`Step "${stepId}" is not ready: its "when" step "${whenRetry}" is being retried`);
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
    const stagedLog = stageTaskOutputSafe(taskDir, logPath, logBody);
    try {
      commitStep(
        taskDir,
        stepId,
        token,
        (latest) => {
          const cur = latest.steps[stepId] ?? { status: 'pending', attempts: 0 };
          latest.steps[stepId] = { ...cur, status, attempts: (cur.attempts ?? 0) + 1, durationMs, exitCode };
          if (timedOut) latest.steps[stepId].timedOut = true;
          else delete latest.steps[stepId].timedOut;
          delete latest.steps[stepId].stale;
        },
        (isStillCurrent) => {
          if (!isStillCurrent()) return;
          stagedLog?.publish();
        },
        DEFAULT_CAS_MAX_ATTEMPTS,
        { packageRoot, byId },
      );
    } finally {
      stagedLog?.cleanup();
    }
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
      claimToken: token,
      expectedRunId: { value: state.runId },
    });
  }

  const rosterErrors: string[] = [];
  const roster = loadRoster(taskDir, homeDir, rosterErrors, opts.rosterPath, opts.cwd ?? process.cwd());
  if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));
  assertSeparationOfDuties(roster);

  const briefContent = readTaskOutputSafe(taskDir, briefPath);
  if (briefContent === null && opts.prepare !== false) {
    throw new Error(`Brief ${briefPath} was not written safely for step "${stepId}"`);
  }
  const prompt = briefContent ?? `Execute workflow step "${stepId}".`;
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
    const stagedReport = stageTaskOutputSafe(taskDir, reportPath, `${reportBody}\n`, { required: true });
    const stagedMemberLogs: StagedTaskOutput[] = [];
    for (const pr of fulfilled) {
      if (logCollides(pr.logPath)) continue;
      try {
        const staged = stageTaskOutputSafe(taskDir, pr.logPath, formatWorkerLog(pr.command, pr.workDir, pr.out));
        if (staged) stagedMemberLogs.push(staged);
      } catch {
        // a member log that cannot be staged must not abort the commit
      }
    }
    try {
      commitStep(
        taskDir,
        stepId,
        token,
        (latest) => {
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
          if (Object.keys(sessionUpdates).length > 0) {
            latest.sessions = { ...(latest.sessions ?? {}), ...sessionUpdates };
          }
        },
        (isStillCurrent) => {
          // Published under the run lock only after the CAS state commit succeeds and while still current.
          if (!isStillCurrent()) return;
          if (!stagedReport?.publish()) {
            throw new Error(`Refusing to publish required report "${reportPath}"`);
          }
          for (const stagedLog of stagedMemberLogs) {
            if (!isStillCurrent()) return;
            try {
              stagedLog.publish();
            } catch {
              // a member log that cannot be written must not abort the commit
            }
          }
          for (const entry of boardEntries) {
            if (!isStillCurrent()) return;
            routeMessagesToBoard(taskDir, stepId, entry.member, entry.body, isStillCurrent);
          }
        },
        DEFAULT_CAS_MAX_ATTEMPTS,
        { packageRoot, byId },
      );
    } finally {
      stagedReport?.cleanup();
      for (const stagedLog of stagedMemberLogs) stagedLog.cleanup();
    }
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

  // Stage required report and optional worker log before publishing done.
  const stagedReport = stageTaskOutputSafe(taskDir, reportPath, `${reportBody}\n`, { required: true });
  let stagedWorkerLog: StagedTaskOutput | null = null;
  try {
    stagedWorkerLog = stageTaskOutputSafe(
      taskDir,
      path.join(taskDir, `${stepId}.log`),
      formatWorkerLog(spec.command, workDir, runOut),
    );
  } catch (err) {
    process.stderr.write(
      `[sdlc-kit] warning: failed to stage worker log for "${stepId}": ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
  // Re-read after the await: sibling steps of the same parallel wave may have written run.json meanwhile.
  try {
    commitStep(
      taskDir,
      stepId,
      token,
      (latestState) => {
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
      },
      (isStillCurrent) => {
        // Published under the run lock only after the CAS state commit succeeds and while still current.
        if (!isStillCurrent()) return;
        try {
          stagedWorkerLog?.publish();
        } catch (err) {
          process.stderr.write(
            `[sdlc-kit] warning: failed to publish worker log for "${stepId}": ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
        if (!isStillCurrent()) return;
        if (!stagedReport?.publish()) {
          throw new Error(`Refusing to publish required report "${reportPath}"`);
        }
        if (!isStillCurrent()) return;
        routeMessagesToBoard(taskDir, stepId, resolvedRole, reportBody, isStillCurrent);
      },
      DEFAULT_CAS_MAX_ATTEMPTS,
      { packageRoot, byId },
    );
  } finally {
    stagedWorkerLog?.cleanup();
    stagedReport?.cleanup();
  }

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

  if (opts.expectedRunId !== undefined && st.runId !== opts.expectedRunId.value) {
    throw new Error(RUN_REINITIALIZED_MSG);
  }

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

  const byId = loadValidatedWorkflow(packageRoot, taskDir, st.workflow);
  const gateSteps = st.readySteps.filter((id) => byId.get(id)?.type === 'gate');
  const runnableSteps = st.readySteps.filter((id) => byId.get(id)?.type !== 'gate');

  if (runnableSteps.length === 0) {
    return { status: 'waiting-gate', readySteps: st.readySteps, gateSteps, results: [], dissents: st.dissents };
  }

  const ac = new AbortController();
  const forwardAbort = (): void => ac.abort();
  if (opts.signal?.aborted) ac.abort();
  else opts.signal?.addEventListener('abort', forwardAbort, { once: true });
  const runnableSet = new Set(runnableSteps);
  const settled = await Promise.allSettled(
    runnableSteps.map((id) => {
      const snapStep = st.steps[id];
      const expectedSelection: ExpectedStepSelection = {
        ver: snapStep?.ver,
        status: snapStep?.status,
        attempts: snapStep?.attempts,
        runId: opts.expectedRunId ? opts.expectedRunId.value : st.runId,
        needs: collectTransitiveNeeds(id, byId)
          .filter((depId) => !runnableSet.has(depId))
          .map((depId) => ({
            id: depId,
            ver: st.steps[depId]?.ver,
            status: st.steps[depId]?.status,
            attempts: st.steps[depId]?.attempts,
          })),
      };
      return runStepAsync(taskDir, id, { ...opts, signal: ac.signal, expectedSelection }).catch((err) => {
        ac.abort();
        throw err;
      });
    }),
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
  const expectedRunId = opts.expectedRunId ?? { value: readRunState(taskDir).runId };
  const waveOpts: RunStepAsyncOptions = { ...opts, expectedRunId };
  const allResults: RunStepResult[] = [];
  let waves = 0;
  let lastWave: WaveResult = { status: 'idle', readySteps: [], gateSteps: [], results: [], dissents: [] };

  while (waves < maxWaves) {
    lastWave = await runNextWave(taskDir, waveOpts);
    allResults.push(...lastWave.results);
    if (lastWave.status !== 'progressed') break;
    waves += 1;
  }

  const finalStatus = getRunStatus(taskDir, {
    ...(opts.packageRoot ? { packageRoot: opts.packageRoot } : {}),
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.rosterPath ? { rosterPath: opts.rosterPath } : {}),
  });
  if (finalStatus.runId !== expectedRunId.value) {
    throw new Error(RUN_REINITIALIZED_MSG);
  }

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
      const taskDir = path.join(tasksDir, entry.name);
      if (!hasRunState(taskDir)) continue;
      try {
        const parsed = readRunStateRolled<RunState>(taskDir);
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

/** Minimal test seam for exercising revision-CAS fencing directly. */
export const _runStateTestSeam = {
  readRunState,
  writeRunState,
  updateRunState,
  commitStep,
  claimStep,
  releaseClaim,
  setBypassRunLock(bypass: boolean): void {
    bypassRunLockForTests = bypass;
  },
  setBeforeAfterCommitHook(hook: ((taskDir: string, stepId: string, committedRev: number) => void) | null): void {
    beforeAfterCommitHookForTests = hook;
  },
  setGateHook(
    hook: ((stage: 'before-board-append', taskDir: string, stepId: string, committedRev: number) => void) | null,
  ): void {
    gateHookForTests = hook;
  },
};
