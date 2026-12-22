import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRunStateRolled } from './fs-utils.js';
import { DEFAULT_PACKAGE_ROOT, sha256 } from './manifest.js';

export interface CheckRunResult {
  errors: string[];
  warnings: string[];
  strikes: string[];
  dissents: string[];
}

export interface RosterRole {
  cli?: string;
  model?: string;
  effort?: string;
  enabled?: boolean;
  repo?: string;
  paths?: string[];
}

export interface WorkflowStep {
  id: string;
  type: 'agent' | 'script' | 'gate' | string;
  role?: string;
  panel?: string[];
  run?: string;
  needs?: string[];
  when?: { step: string; route: string | string[] };
  join?: 'all_success' | 'any_success';
  conditional?: boolean;
  artifacts?: string[];
  on_fail?: string;
}

export interface WorkflowDef {
  name: string;
  steps: WorkflowStep[];
}

export const ALLOWED_STEP_TYPES: ReadonlySet<string> = new Set(['agent', 'script', 'gate']);
export const JOIN_MODES: ReadonlySet<string> = new Set(['all_success', 'any_success']);

const ALLOWED_STATUSES = new Set(['pending', 'running', 'done', 'failed', 'blocked', 'waiting-gate', 'skipped']);

const ALLOWED_BOARD_TYPES = new Set([
  'QUESTION',
  'ANSWER',
  'HANDOFF',
  'CONTRACT',
  'BLOCKED',
  'DECISION',
  'OBJECTION',
  'DISSENT',
]);

const BOARD_SPECIAL_PARTICIPANTS = new Set(['all', 'user', 'owner']);
const BOARD_LINE_RE = /^\[([^\]]+)\] (\S+) → (\S+): ([A-Z]+)\b/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const READ_ONLY_ROLES: readonly string[] = ['reviewer', 'security'];

/** Roles that gate quality and can never be skipped for a single run. */
export const PROTECTED_SKIP_ROLES: readonly string[] = ['tech-lead', 'reviewer', 'qa'];

export function isReadOnlyRole(role: string): boolean {
  return READ_ONLY_ROLES.includes(role);
}

const NON_WRITE_ROLES = new Set(['tech-lead', ...READ_ONLY_ROLES]);

/** Roles that never edit repo code (tech-lead plans, reviewer and security only read). */
export function isNonWriteRole(role: string): boolean {
  return NON_WRITE_ROLES.has(role);
}

export function findSdlcFile(startDir: string, relSegments: string[]): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, '.sdlc', ...relSegments);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function loadRoster(
  taskDir: string,
  homeDir: string,
  errors: string[],
  rosterPath?: string,
  fallbackDir?: string,
): Map<string, RosterRole> | null {
  const candidates: string[] = [];
  if (rosterPath) {
    if (fs.existsSync(rosterPath)) candidates.push(rosterPath);
  } else {
    const globalPath = path.join(homeDir, '.sdlc-kit', 'team.json');
    if (fs.existsSync(globalPath)) candidates.push(globalPath);
    const projectPath =
      findSdlcFile(taskDir, ['team.json']) ?? (fallbackDir ? findSdlcFile(fallbackDir, ['team.json']) : null);
    if (projectPath && projectPath !== globalPath) candidates.push(projectPath);
  }

  if (candidates.length === 0) return null;

  const merged = new Map<string, RosterRole>();
  let loadedAny = false;
  for (const file of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      errors.push(`team.json (${file}): invalid JSON (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (isRecord(parsed) && isRecord(parsed.roles)) {
      loadedAny = true;
      for (const [role, val] of Object.entries(parsed.roles)) {
        const prev = merged.get(role) ?? {};
        merged.set(role, { ...prev, ...(isRecord(val) ? (val as RosterRole) : {}) });
      }
    }
  }
  return loadedAny ? merged : null;
}

export function findSeparationViolations(roster: Map<string, RosterRole>): string[] {
  const writeRoles: Array<{ role: string; cli: string; model: string }> = [];
  for (const [role, cfg] of roster.entries()) {
    if (NON_WRITE_ROLES.has(role) || cfg.enabled === false) continue;
    if (typeof cfg.cli === 'string' && cfg.cli.trim()) {
      writeRoles.push({ role, cli: cfg.cli.trim(), model: typeof cfg.model === 'string' ? cfg.model.trim() : '' });
    }
  }

  const violations: string[] = [];
  for (const reviewRole of READ_ONLY_ROLES) {
    const cfg = roster.get(reviewRole);
    if (!cfg || cfg.enabled === false) continue;
    if (typeof cfg.cli !== 'string' || !cfg.cli.trim()) continue;
    const cli = cfg.cli.trim();
    const model = typeof cfg.model === 'string' ? cfg.model.trim() : '';
    for (const writer of writeRoles) {
      // An unspecified model means the CLI default, so treat it as possibly identical (conservative).
      if (writer.cli === cli && (writer.model === model || !writer.model || !model)) {
        violations.push(
          `separation of duties: "${reviewRole}" shares ${cli}/${model || 'default'} with write role "${writer.role}" (give "${reviewRole}" a different CLI or model in team.json, e.g. sdlc-kit team --role ${reviewRole})`,
        );
      }
    }
  }
  return violations;
}

/** Owned paths the team presets suggest; they may not exist yet, so they are never reported as missing. */
export const DEFAULT_ROLE_PATHS: Readonly<Record<string, readonly string[]>> = {
  mobile: ['mobile/'],
  qa: ['test/', 'tests/'],
  devops: ['.github/', 'deploy/', 'infra/'],
};

/** Owned paths of enabled write roles that are neither presets nor present on disk (e.g. a mistyped entry). */
export function findMissingRolePaths(roster: Map<string, RosterRole>, cwd: string): string[] {
  const missing: string[] = [];
  for (const [role, cfg] of roster.entries()) {
    if (NON_WRITE_ROLES.has(role) || cfg.enabled === false || !Array.isArray(cfg.paths)) continue;
    const repo = isSafeRelativePath(cfg.repo) ? cfg.repo : undefined;
    const base = path.join(cwd, repo ?? '');
    // A bad or absent role repo is reported on its own.
    if (cfg.repo !== undefined && (!repo || !fs.existsSync(base))) continue;
    for (const entry of cfg.paths) {
      if (DEFAULT_ROLE_PATHS[role]?.includes(entry)) continue;
      if (isSafeRelativePath(entry) && fs.existsSync(path.join(base, entry))) continue;
      missing.push(`${role} path "${String(entry)}" does not exist${repo ? ` in ${repo}` : ''}`);
    }
  }
  return missing;
}

export function computeRoleFingerprints(roster: Map<string, RosterRole>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const role of [...roster.keys()].sort()) {
    const cfg = roster.get(role) ?? {};
    const canonical = JSON.stringify({
      cli: cfg.cli ?? null,
      model: cfg.model ?? null,
      ...(cfg.effort ? { effort: cfg.effort } : {}),
      enabled: cfg.enabled !== false,
      repo: cfg.repo ?? null,
      paths: Array.isArray(cfg.paths) ? [...cfg.paths].sort() : [],
    });
    out[role] = crypto.createHash('sha256').update(canonical).digest('hex');
  }
  return out;
}

const RESERVED_ARTIFACT_NAMES = new Set(['run.json', 'run.revs', 'run.lock']);

function isReservedArtifactPath(artifact: string): boolean {
  const segments = artifact
    .trim()
    .split(/[\\/]+/)
    .filter((seg) => seg.length > 0 && seg !== '.');
  const first = segments[0]?.toLowerCase();
  if (!first) return true;
  return RESERVED_ARTIFACT_NAMES.has(first) || first.startsWith('run.lock.');
}

/** Check that a path is a safe relative path (no absolute, drive-letter, or `..` traversal). */
export function isSafeRelativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !value.startsWith('/') &&
    !value.startsWith('\\') &&
    !/^[A-Za-z]:/.test(value) &&
    !value.split(/[\\/]/).includes('..')
  );
}

/** Check that a workflow task artifact path is a safe relative path and not a reserved run-state file. */
export function isSafeRelativeArtifact(artifact: unknown): artifact is string {
  return isSafeRelativePath(artifact) && !isReservedArtifactPath(artifact);
}

export function validateWorkflow(
  workflowName: string,
  steps: WorkflowStep[],
  errors: string[],
): Map<string, WorkflowStep> {
  const byId = new Map<string, WorkflowStep>();
  for (const step of steps) {
    if (!step || typeof step.id !== 'string' || step.id.trim().length === 0) {
      errors.push(`workflow "${workflowName}": step missing non-empty "id"`);
      continue;
    }
    if (['__proto__', 'constructor', 'prototype'].includes(step.id)) {
      errors.push(`workflow "${workflowName}": reserved step id "${step.id}"`);
      continue;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(step.id) || step.id.includes('..')) {
      errors.push(`workflow "${workflowName}": invalid step id "${step.id}" (use letters, digits, ".", "_", "-")`);
      continue;
    }
    if (byId.has(step.id)) {
      errors.push(`workflow "${workflowName}": duplicate step "${step.id}"`);
      continue;
    }
    byId.set(step.id, step);
  }

  if (!steps.some((s) => s?.type === 'gate')) {
    errors.push(`workflow "${workflowName}": must include at least one gate step`);
  }

  for (const step of byId.values()) {
    if (!ALLOWED_STEP_TYPES.has(step.type)) {
      errors.push(`workflow "${workflowName}": step "${step.id}" has invalid type "${String(step.type)}"`);
    }
    if (step.type === 'agent') {
      if (typeof step.role !== 'string' || step.role.trim().length === 0) {
        errors.push(`workflow "${workflowName}": agent step "${step.id}" must have a non-empty role`);
      } else if (step.role === 'panel' && (!Array.isArray(step.panel) || step.panel.length === 0)) {
        errors.push(`workflow "${workflowName}": panel step "${step.id}" must have a non-empty panel array`);
      }
    }
    if (step.type === 'script' && (typeof step.run !== 'string' || step.run.trim().length === 0)) {
      errors.push(`workflow "${workflowName}": script step "${step.id}" must have a non-empty run`);
    }
    for (const dep of step.needs ?? []) {
      if (!byId.has(dep)) {
        errors.push(`workflow "${workflowName}": step "${step.id}" references unknown needs "${dep}"`);
      }
    }
    if (step.on_fail !== undefined && step.on_fail !== 'owner' && !byId.has(step.on_fail)) {
      errors.push(`workflow "${workflowName}": step "${step.id}" references unknown on_fail "${step.on_fail}"`);
    }
    for (const art of step.artifacts ?? []) {
      if (!isSafeRelativeArtifact(art)) {
        errors.push(`workflow "${workflowName}": step "${step.id}" has invalid artifact path "${String(art)}"`);
      }
    }
    if (step.join !== undefined && !JOIN_MODES.has(step.join)) {
      errors.push(`workflow "${workflowName}": step "${step.id}" has invalid join "${String(step.join)}"`);
    }
    if (step.when !== undefined) {
      if (!isRecord(step.when) || typeof step.when.step !== 'string' || !byId.has(step.when.step)) {
        errors.push(`workflow "${workflowName}": step "${step.id}" has invalid "when.step"`);
      } else {
        if (!(step.needs ?? []).includes(step.when.step)) {
          errors.push(
            `workflow "${workflowName}": step "${step.id}" "when.step" "${step.when.step}" must be listed in needs`,
          );
        }
        const r = step.when.route;
        const validRoute =
          (typeof r === 'string' && r.trim().length > 0) ||
          (Array.isArray(r) && r.length > 0 && r.every((x) => typeof x === 'string' && x.trim().length > 0));
        if (!validRoute) {
          errors.push(`workflow "${workflowName}": step "${step.id}" has invalid "when.route"`);
        }
      }
    }
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) {
      errors.push(`workflow "${workflowName}": cycle detected involving "${id}"`);
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id)?.needs ?? []) {
      if (byId.has(dep)) visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of byId.keys()) {
    visit(id);
  }
  return byId;
}

export function matchesWhenCondition(wfStep: WorkflowStep, stepsObj: Record<string, unknown>): boolean {
  if (!wfStep.when) return true;
  const src = stepsObj[wfStep.when.step];
  if (!isRecord(src) || src.status !== 'done') return false;
  const srcRoutes =
    typeof src.route === 'string'
      ? [src.route]
      : Array.isArray(src.route)
        ? src.route.filter((x): x is string => typeof x === 'string')
        : [];
  const expected = Array.isArray(wfStep.when.route) ? wfStep.when.route : [wfStep.when.route];
  return expected.some((r) => srcRoutes.includes(r));
}

export function loadWorkflow(packageRoot: string, taskDir: string, workflow: string): WorkflowStep[] | null {
  if (!workflow || workflow.includes('/') || workflow.includes('\\') || workflow.includes('..')) {
    return null;
  }
  const projectOverride = findSdlcFile(taskDir, ['workflows', `${workflow}.json`]);
  const wfPath =
    projectOverride ??
    path.join(packageRoot, 'skills', 'sdlc-orchestrator', 'references', 'workflows', `${workflow}.json`);
  if (!fs.existsSync(wfPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(wfPath, 'utf8')) as WorkflowDef;
    if (!parsed || !Array.isArray(parsed.steps)) return null;
    return parsed.steps;
  } catch {
    return null;
  }
}

export function checkRun(
  taskDir: string,
  opts: { packageRoot?: string; rosterPath?: string; homeDir?: string } = {},
): CheckRunResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const strikes: string[] = [];
  const dissents: string[] = [];

  let rawRun: unknown;
  try {
    rawRun = readRunStateRolled(taskDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      errors.push('run.json: file not found');
    } else {
      errors.push(`run.json: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
    }
    return { errors, warnings, strikes, dissents };
  }

  return checkRunState(taskDir, rawRun, opts);
}

/** Validate an in-memory run state object against `taskDir`'s workflow, roster, artifacts, and board without writing it. */
export function checkRunState(
  taskDir: string,
  rawRun: unknown,
  opts: { packageRoot?: string; rosterPath?: string; homeDir?: string } = {},
): CheckRunResult {
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = opts.homeDir ?? os.homedir();
  const errors: string[] = [];
  const warnings: string[] = [];
  // Config drift and skip-while-enabled only matter while the run is open; once every gate is approved they warn.
  const closedRunSoftErrors: string[] = [];
  const strikes: string[] = [];
  const dissents: string[] = [];

  if (!isRecord(rawRun)) {
    errors.push('run.json: root must be a JSON object');
    return { errors, warnings, strikes, dissents };
  }

  const roster = loadRoster(taskDir, homeDir, errors, opts.rosterPath);
  const rosterRoles = roster ? new Set(roster.keys()) : null;
  const skipRoles: string[] = [];
  if (rawRun.skipRoles !== undefined) {
    if (!Array.isArray(rawRun.skipRoles) || rawRun.skipRoles.some((r) => typeof r !== 'string')) {
      errors.push('run.json: skipRoles must be an array of role names');
    } else {
      for (const role of rawRun.skipRoles as string[]) {
        if (PROTECTED_SKIP_ROLES.includes(role)) {
          errors.push(`run.json: skipRoles contains protected role "${role}"`);
        } else if (rosterRoles && !rosterRoles.has(role)) {
          errors.push(`run.json: skipRoles contains unknown role "${role}"`);
        } else {
          skipRoles.push(role);
        }
      }
    }
  }
  if (roster) {
    for (const [role, cfg] of roster.entries()) {
      if (cfg.repo !== undefined && !isSafeRelativePath(cfg.repo)) {
        errors.push(`team.json: role "${role}" has invalid repo "${String(cfg.repo)}"`);
      }
    }
    for (const violation of findSeparationViolations(roster)) {
      errors.push(`team.json: ${violation}`);
    }
    if (isRecord(rawRun.roleFingerprints)) {
      const currentFp = computeRoleFingerprints(roster);
      const allRoles = new Set([...Object.keys(rawRun.roleFingerprints), ...Object.keys(currentFp)]);
      for (const role of [...allRoles].sort()) {
        const recordedHash = rawRun.roleFingerprints[role];
        if (typeof recordedHash !== 'string' || currentFp[role] !== recordedHash) {
          closedRunSoftErrors.push(`team.json: role "${role}" config drifted since run init`);
        }
      }
    }
  }

  let workflowSteps: Map<string, WorkflowStep> | null = null;
  if (typeof rawRun.workflow !== 'string' || rawRun.workflow.trim().length === 0) {
    errors.push('run.json: missing or invalid "workflow"');
  } else {
    const rawSteps = loadWorkflow(packageRoot, taskDir, rawRun.workflow);
    if (!rawSteps) {
      errors.push(`run.json: unknown workflow "${rawRun.workflow}"`);
    } else {
      workflowSteps = validateWorkflow(rawRun.workflow, rawSteps, errors);
    }
  }

  if (!isRecord(rawRun.steps)) {
    errors.push('run.json: missing or invalid "steps"');
  } else {
    const stepsObj = rawRun.steps;
    for (const [stepId, stepVal] of Object.entries(stepsObj)) {
      const wfStep = workflowSteps?.get(stepId);
      if (workflowSteps && !wfStep) {
        errors.push(`run.json: unknown step "${stepId}"`);
      }
      if (!isRecord(stepVal)) {
        errors.push(`run.json: step "${stepId}" must be an object`);
        continue;
      }
      if (typeof stepVal.status !== 'string' || !ALLOWED_STATUSES.has(stepVal.status)) {
        errors.push(`run.json: step "${stepId}" has invalid status "${String(stepVal.status)}"`);
      }
      if (typeof stepVal.attempts !== 'number' || !Number.isInteger(stepVal.attempts) || stepVal.attempts < 0) {
        errors.push(`run.json: step "${stepId}" attempts must be an integer >= 0`);
      }
      if (
        stepVal.ver !== undefined &&
        (typeof stepVal.ver !== 'number' || !Number.isSafeInteger(stepVal.ver) || stepVal.ver < 0)
      ) {
        errors.push(`run.json: step "${stepId}" ver must be a non-negative integer`);
      }

      if (
        stepVal.durationMs !== undefined &&
        (typeof stepVal.durationMs !== 'number' || !Number.isFinite(stepVal.durationMs) || stepVal.durationMs < 0)
      ) {
        errors.push(`run.json: step "${stepId}" durationMs must be a number >= 0`);
      }
      if (stepVal.tokens !== undefined && !isRecord(stepVal.tokens)) {
        errors.push(`run.json: step "${stepId}" tokens must be an object`);
      }

      if (wfStep && stepVal.status === 'done') {
        if (typeof stepVal.attempts === 'number' && Number.isInteger(stepVal.attempts) && stepVal.attempts < 1) {
          errors.push(`run.json: step "${stepId}" is done with attempts ${stepVal.attempts} (expected >= 1)`);
        }
        let doneNeedCount = 0;
        for (const need of wfStep.needs ?? []) {
          const depVal = stepsObj[need];
          const depStatus = isRecord(depVal) ? depVal.status : undefined;
          if (depStatus === 'done') doneNeedCount += 1;
          if (depStatus !== 'done' && depStatus !== 'skipped') {
            errors.push(
              `run.json: step "${stepId}" is done but needed step "${need}" is "${String(depStatus ?? 'missing')}"`,
            );
          }
        }
        if (wfStep.join === 'any_success' && (wfStep.needs ?? []).length > 0 && doneNeedCount === 0) {
          errors.push(`run.json: step "${stepId}" has join "any_success" but no needed step is done`);
        }
        if (wfStep.when && !matchesWhenCondition(wfStep, stepsObj)) {
          errors.push(`run.json: step "${stepId}" is done but its "when" condition did not match`);
        }
        if (wfStep.type === 'gate' && stepVal.approvedBy !== 'user') {
          errors.push(`run.json: gate "${stepId}" is done without approvedBy "user"`);
        }
        const baselines =
          isRecord(rawRun.artifactBaselines) && isRecord(rawRun.artifactBaselines[stepId])
            ? rawRun.artifactBaselines[stepId]
            : null;
        for (const artifact of wfStep.artifacts ?? []) {
          if (!isSafeRelativeArtifact(artifact)) continue;
          const artPath = path.join(taskDir, artifact);
          if (!fs.existsSync(artPath)) {
            errors.push(`run.json: step "${stepId}" is done but missing artifact "${artifact}"`);
          } else {
            const artText = fs.readFileSync(artPath, 'utf8');
            if (artText.trim().length === 0) {
              errors.push(`run.json: step "${stepId}" artifact "${artifact}" is empty`);
            } else if (/\{\{[^{}\n]+\}\}/.test(artText)) {
              errors.push(`run.json: step "${stepId}" artifact "${artifact}" contains unfilled placeholder`);
            }
            if (baselines && typeof baselines[artifact] === 'string' && sha256(artPath) === baselines[artifact]) {
              errors.push(
                `run.json: step "${stepId}" artifact "${artifact}" is unchanged since prepare (stale artifact)`,
              );
            }
          }
        }
      }

      if (wfStep && stepVal.status === 'skipped') {
        if (wfStep.when && !matchesWhenCondition(wfStep, stepsObj)) {
          // conditional branch not taken: allowed to be skipped
        } else if (wfStep.type === 'gate') {
          errors.push(`run.json: gate step "${stepId}" cannot be skipped`);
        } else if (wfStep.conditional === true) {
          if (typeof stepVal.skipReason !== 'string' || stepVal.skipReason.trim().length === 0) {
            errors.push(`run.json: conditional step "${stepId}" is skipped without a non-empty "skipReason"`);
          }
        } else if (wfStep.type === 'gate' || wfStep.type === 'script') {
          errors.push(`run.json: ${wfStep.type} step "${stepId}" cannot be skipped`);
        } else if (wfStep.type === 'agent' && roster) {
          if (wfStep.role === 'panel') {
            const activePanelists = (wfStep.panel ?? []).filter(
              (m) => roster.has(m) && roster.get(m)?.enabled !== false && !skipRoles.includes(m),
            );
            if (activePanelists.length > 0) {
              closedRunSoftErrors.push(`run.json: step "${stepId}" cannot be skipped while panelist(s) are enabled`);
            }
          } else if (
            wfStep.role &&
            wfStep.role !== 'owner' &&
            roster.has(wfStep.role) &&
            roster.get(wfStep.role)?.enabled !== false &&
            !skipRoles.includes(wfStep.role)
          ) {
            closedRunSoftErrors.push(
              `run.json: step "${stepId}" cannot be skipped while role "${wfStep.role}" is enabled`,
            );
          }
        }
      }
    }
  }

  if (rawRun.sessions !== undefined) {
    if (!isRecord(rawRun.sessions)) {
      errors.push('run.json: "sessions" must be an object');
    } else {
      for (const [role, entry] of Object.entries(rawRun.sessions)) {
        if (rosterRoles && !rosterRoles.has(role)) {
          errors.push(`run.json: session "${role}" is not a roster role`);
        }
        if (!isRecord(entry)) {
          errors.push(`run.json: session "${role}" must be an object`);
          continue;
        }
        if (typeof entry.cli !== 'string' || entry.cli.trim().length === 0) {
          errors.push(`run.json: session "${role}" missing non-empty "cli"`);
        }
        if (typeof entry.id !== 'string' || entry.id.trim().length === 0) {
          errors.push(`run.json: session "${role}" missing non-empty "id"`);
        }
      }
    }
  }

  if (rawRun.sendbacks !== undefined) {
    if (!Array.isArray(rawRun.sendbacks)) {
      errors.push('run.json: "sendbacks" must be an array');
    } else {
      for (let i = 0; i < rawRun.sendbacks.length; i++) {
        const sb = rawRun.sendbacks[i];
        if (!isRecord(sb)) {
          errors.push(`run.json: sendbacks[${i}] must be an object`);
          continue;
        }
        for (const field of ['from', 'to'] as const) {
          const val = sb[field];
          if (typeof val !== 'string' || val.trim().length === 0) {
            errors.push(`run.json: sendbacks[${i}].${field} must be a non-empty string`);
            continue;
          }
          if (workflowSteps && rosterRoles) {
            const allowedUserFrom = field === 'from' && val === 'user';
            if (!allowedUserFrom && !workflowSteps.has(val) && !rosterRoles.has(val)) {
              errors.push(`run.json: sendbacks[${i}].${field} "${val}" is not a workflow step or roster role`);
            }
          }
        }
      }
    }
  }

  const boardPath = path.join(taskDir, 'board.md');
  if (fs.existsSync(boardPath)) {
    const strikeCounts = new Map<string, number>();
    const strikeErrors = new Map<string, string[]>();
    const lines = fs.readFileSync(boardPath, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const trimmed = (lines[i] ?? '').trim();
      const rerunMarker = /^#\s*rerun:\s*(.+)$/.exec(trimmed);
      if (rerunMarker) {
        const reset = new Set((rerunMarker[1] ?? '').split(',').map((v) => v.trim()));
        for (const key of [...strikeCounts.keys()]) {
          if (reset.has(key.split('\u0000')[0] ?? '')) strikeCounts.delete(key);
        }
        // A rerun supersedes the previous attempt's invalidation.
        for (const [stepKey, msgs] of strikeErrors) {
          if (!reset.has(stepKey.split('\u0000')[0] ?? '')) continue;
          for (const msg of msgs) {
            const at = errors.indexOf(msg);
            if (at >= 0) errors.splice(at, 1);
          }
          strikeErrors.delete(stepKey);
        }
        continue;
      }
      if (trimmed.length === 0 || trimmed.startsWith('#')) continue;

      const match = BOARD_LINE_RE.exec(trimmed);
      if (!match) {
        errors.push(`board.md:${lineNo}: invalid line format`);
        continue;
      }

      const stepId = match[1] ?? '';
      const from = match[2] ?? '';
      const to = match[3] ?? '';
      const msgType = match[4] ?? '';

      let hadFinding = false;

      if (workflowSteps && stepId !== 'live-thread' && !workflowSteps.has(stepId)) {
        errors.push(`board.md:${lineNo}: unknown step "${stepId}"`);
        hadFinding = true;
      }

      const hasStrike = /\(strike:/i.test(trimmed);
      if (hasStrike) {
        const key = `${stepId}\u0000${from}`;
        const count = (strikeCounts.get(key) ?? 0) + 1;
        strikeCounts.set(key, count);
        if (count === 2) {
          const msg = `board.md:${lineNo}: report from "${from}" in step "${stepId}" is invalid after 2 strikes; rerun the step`;
          errors.push(msg);
          strikeErrors.set(key, [...(strikeErrors.get(key) ?? []), msg]);
        }
      }
      const bucket = hasStrike ? strikes : errors;

      if (!ALLOWED_BOARD_TYPES.has(msgType)) {
        bucket.push(`board.md:${lineNo}: unknown TYPE "${msgType}"`);
        hadFinding = true;
      }

      if (msgType === 'CONTRACT' && from !== 'tech-lead' && to !== 'tech-lead') {
        bucket.push(`board.md:${lineNo}: CONTRACT from "${from}" must be addressed to "tech-lead"`);
        hadFinding = true;
      }

      if (rosterRoles) {
        if (!rosterRoles.has(from) && !BOARD_SPECIAL_PARTICIPANTS.has(from)) {
          bucket.push(`board.md:${lineNo}: unknown sender "${from}"`);
          hadFinding = true;
        }
        if (!rosterRoles.has(to) && !BOARD_SPECIAL_PARTICIPANTS.has(to)) {
          bucket.push(`board.md:${lineNo}: unknown recipient "${to}"`);
          hadFinding = true;
        }
      }

      if (msgType === 'DISSENT') {
        dissents.push(`board.md:${lineNo}: ${trimmed}`);
      }

      if (hasStrike && !hadFinding) {
        strikes.push(`board.md:${lineNo}: strike recorded`);
      }
    }
  }

  const gateIds = workflowSteps ? [...workflowSteps.values()].filter((w) => w.type === 'gate').map((w) => w.id) : [];
  const stepStates = isRecord(rawRun.steps) ? rawRun.steps : {};
  const runClosed =
    gateIds.length > 0 &&
    gateIds.every((id) => {
      const st = stepStates[id];
      return isRecord(st) && st.status === 'done' && st.approvedBy === 'user';
    });
  (runClosed ? warnings : errors).push(...closedRunSoftErrors);

  return { errors, warnings, strikes, dissents };
}
