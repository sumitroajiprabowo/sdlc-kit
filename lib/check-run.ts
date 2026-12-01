import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PACKAGE_ROOT } from './manifest.js';

export interface CheckRunResult {
  errors: string[];
  strikes: string[];
  dissents: string[];
}

export interface RosterRole {
  cli?: string;
  model?: string;
  enabled?: boolean;
  paths?: string[];
}

interface WorkflowStep {
  id: string;
  type: 'agent' | 'script' | 'gate' | string;
  role?: string;
  panel?: string[];
  run?: string;
  needs?: string[];
  artifacts?: string[];
  on_fail?: string;
}

interface WorkflowDef {
  name: string;
  steps: WorkflowStep[];
}

const ALLOWED_STEP_TYPES = new Set(['agent', 'script', 'gate']);

const ALLOWED_STATUSES = new Set([
  'pending',
  'running',
  'done',
  'failed',
  'waiting-gate',
  'skipped',
]);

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

const BOARD_SPECIAL_PARTICIPANTS = new Set(['all', 'user']);
const BOARD_LINE_RE = /^\[([^\]]+)\] (\S+) → (\S+): ([A-Z]+)\b/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NON_WRITE_ROLES = new Set(['tech-lead', 'reviewer', 'security']);

function findSdlcFile(startDir: string, relSegments: string[]): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, '.sdlc', ...relSegments);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function loadRoster(
  taskDir: string,
  homeDir: string,
  errors: string[],
  rosterPath?: string,
): Map<string, RosterRole> | null {
  const candidates: string[] = [];
  if (rosterPath) {
    if (fs.existsSync(rosterPath)) candidates.push(rosterPath);
  } else {
    const globalPath = path.join(homeDir, '.sdlc-kit', 'team.json');
    if (fs.existsSync(globalPath)) candidates.push(globalPath);
    const projectPath = findSdlcFile(taskDir, ['team.json']);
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
    if (typeof cfg.cli === 'string' && cfg.cli.trim() && typeof cfg.model === 'string' && cfg.model.trim()) {
      writeRoles.push({ role, cli: cfg.cli.trim(), model: cfg.model.trim() });
    }
  }

  const violations: string[] = [];
  for (const reviewRole of ['reviewer', 'security']) {
    const cfg = roster.get(reviewRole);
    if (!cfg || cfg.enabled === false) continue;
    if (typeof cfg.cli !== 'string' || !cfg.cli.trim() || typeof cfg.model !== 'string' || !cfg.model.trim()) {
      continue;
    }
    const cli = cfg.cli.trim();
    const model = cfg.model.trim();
    for (const writer of writeRoles) {
      if (writer.cli === cli && writer.model === model) {
        violations.push(
          `separation of duties: "${reviewRole}" shares ${cli}/${model} with write role "${writer.role}"`,
        );
      }
    }
  }
  return violations;
}

function isSafeRelativeArtifact(artifact: unknown): artifact is string {
  return (
    typeof artifact === 'string' &&
    artifact.trim().length > 0 &&
    !artifact.startsWith('/') &&
    !artifact.startsWith('\\') &&
    !artifact.split(/[\\/]/).includes('..')
  );
}

function validateWorkflow(workflowName: string, steps: WorkflowStep[], errors: string[]): Map<string, WorkflowStep> {
  const byId = new Map<string, WorkflowStep>();
  for (const step of steps) {
    if (!step || typeof step.id !== 'string' || step.id.trim().length === 0) {
      errors.push(`workflow "${workflowName}": step missing non-empty "id"`);
      continue;
    }
    if (byId.has(step.id)) {
      errors.push(`workflow "${workflowName}": duplicate step "${step.id}"`);
      continue;
    }
    byId.set(step.id, step);
  }

  if (!steps.some((s) => s.type === 'gate')) {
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

function loadWorkflow(packageRoot: string, taskDir: string, workflow: string): WorkflowStep[] | null {
  if (!workflow || workflow.includes('/') || workflow.includes('\\') || workflow.includes('..')) {
    return null;
  }
  const projectOverride = findSdlcFile(taskDir, ['workflows', `${workflow}.json`]);
  const wfPath =
    projectOverride ??
    path.join(
      packageRoot,
      'skills',
      'sdlc-orchestrator',
      'references',
      'workflows',
      `${workflow}.json`,
    );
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
  const packageRoot = opts.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  const homeDir = opts.homeDir ?? os.homedir();
  const errors: string[] = [];
  const strikes: string[] = [];
  const dissents: string[] = [];

  const runPath = path.join(taskDir, 'run.json');
  if (!fs.existsSync(runPath)) {
    errors.push('run.json: file not found');
    return { errors, strikes, dissents };
  }

  let rawRun: unknown;
  try {
    rawRun = JSON.parse(fs.readFileSync(runPath, 'utf8'));
  } catch (err) {
    errors.push(`run.json: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
    return { errors, strikes, dissents };
  }

  if (!isRecord(rawRun)) {
    errors.push('run.json: root must be a JSON object');
    return { errors, strikes, dissents };
  }

  const roster = loadRoster(taskDir, homeDir, errors, opts.rosterPath);
  const rosterRoles = roster ? new Set(roster.keys()) : null;
  if (roster) {
    for (const violation of findSeparationViolations(roster)) {
      errors.push(`team.json: ${violation}`);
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
      if (
        typeof stepVal.attempts !== 'number' ||
        !Number.isInteger(stepVal.attempts) ||
        stepVal.attempts < 0
      ) {
        errors.push(`run.json: step "${stepId}" attempts must be an integer >= 0`);
      }

      if (wfStep && stepVal.status === 'done') {
        if (typeof stepVal.attempts === 'number' && Number.isInteger(stepVal.attempts) && stepVal.attempts < 1) {
          errors.push(`run.json: step "${stepId}" is done with attempts ${stepVal.attempts} (expected >= 1)`);
        }
        for (const need of wfStep.needs ?? []) {
          const depVal = stepsObj[need];
          const depStatus = isRecord(depVal) ? depVal.status : undefined;
          if (depStatus !== 'done' && depStatus !== 'skipped') {
            errors.push(
              `run.json: step "${stepId}" is done but needed step "${need}" is "${String(depStatus ?? 'missing')}"`,
            );
          }
        }
        if (wfStep.type === 'gate' && stepVal.approvedBy !== 'user') {
          errors.push(`run.json: gate "${stepId}" is done without approvedBy "user"`);
        }
        for (const artifact of wfStep.artifacts ?? []) {
          if (isSafeRelativeArtifact(artifact) && !fs.existsSync(path.join(taskDir, artifact))) {
            errors.push(`run.json: step "${stepId}" is done but missing artifact "${artifact}"`);
          }
        }
      }

      if (wfStep && stepVal.status === 'skipped') {
        if (wfStep.type === 'gate' || wfStep.type === 'script') {
          errors.push(`run.json: ${wfStep.type} step "${stepId}" cannot be skipped`);
        } else if (wfStep.type === 'agent' && roster) {
          if (wfStep.role === 'panel') {
            const activePanelists = (wfStep.panel ?? []).filter(
              (m) => roster.has(m) && roster.get(m)?.enabled !== false,
            );
            if (activePanelists.length > 0) {
              errors.push(`run.json: step "${stepId}" cannot be skipped while panelist(s) are enabled`);
            }
          } else if (
            wfStep.role &&
            wfStep.role !== 'owner' &&
            roster.has(wfStep.role) &&
            roster.get(wfStep.role)?.enabled !== false
          ) {
            errors.push(`run.json: step "${stepId}" cannot be skipped while role "${wfStep.role}" is enabled`);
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
            if (!workflowSteps.has(val) && !rosterRoles.has(val)) {
              errors.push(`run.json: sendbacks[${i}].${field} "${val}" is not a workflow step or roster role`);
            }
          }
        }
      }
    }
  }

  const boardPath = path.join(taskDir, 'board.md');
  if (fs.existsSync(boardPath)) {
    const lines = fs.readFileSync(boardPath, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const trimmed = (lines[i] ?? '').trim();
      if (trimmed.length === 0 || trimmed.startsWith('#')) continue;

      const match = BOARD_LINE_RE.exec(trimmed);
      if (!match) {
        errors.push(`board.md:${lineNo}: invalid line format`);
        continue;
      }

      const stepId = match[1]!;
      const from = match[2]!;
      const to = match[3]!;
      const msgType = match[4]!;

      let hadFinding = false;

      if (workflowSteps && stepId !== 'live-thread' && !workflowSteps.has(stepId)) {
        errors.push(`board.md:${lineNo}: unknown step "${stepId}"`);
        hadFinding = true;
      }

      const hasStrike = /\(strike:/i.test(trimmed);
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

  return { errors, strikes, dissents };
}
