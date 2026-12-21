import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkRun, isReadOnlyRole, loadRoster } from './check-run.js';
import { detectClisWithModels } from './cli-discovery.js';
import { inspectContext } from './context-inspector.js';
import { runDoctor } from './doctor.js';
import { scanWorkspaceIssues } from './issues-scanner.js';
import { DEFAULT_PACKAGE_ROOT, readPackageVersion } from './manifest.js';
import { auditWorkspace } from './project-audit.js';
import {
  getRunStatus,
  initRun,
  prepareStep,
  rerunFromStep,
  resolveRoleRepoDir,
  verifyOwnedPaths,
} from './run-engine.js';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerContext {
  cwd: string;
  homeDir: string;
  packageRoot: string;
  /** Connection state. When present, requests other than initialize/ping are rejected until initialize succeeds. */
  session?: { initialized: boolean };
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'sdlc_inspect',
    description: 'Inspect repository or multi-repo workspace stacks, package manager, scripts, profiles, CI & E2E.',
    inputSchema: {
      type: 'object',
      properties: { cwd: { type: 'string', description: 'Optional repository directory (defaults to workspace cwd)' } },
    },
  },
  {
    name: 'sdlc_doctor',
    description: 'Run read-only health, separation-of-duties, team CLI binary, multi-repo & token-efficiency audit.',
    inputSchema: {
      type: 'object',
      properties: { cwd: { type: 'string', description: 'Optional project directory' } },
    },
  },
  {
    name: 'sdlc_list_clis',
    description: 'Detect installed terminal coding agents (12 CLIs), available models, and reasoning effort levels.',
    inputSchema: {
      type: 'object',
      properties: { refresh: { type: 'boolean', description: 'Bypass 10-minute cache and re-scan system CLIs' } },
    },
  },
  {
    name: 'sdlc_init_run',
    description: 'Initialize a new orchestration task directory (run.json, board.md, contracts/, roleFingerprints).',
    inputSchema: {
      type: 'object',
      required: ['taskDir'],
      properties: {
        taskDir: { type: 'string' },
        workflow: { type: 'string', enum: ['feature', 'bugfix', 'hotfix'] },
        force: { type: 'boolean' },
      },
    },
  },
  {
    name: 'sdlc_prepare_step',
    description: 'Record sha256 artifact baselines and generate a scoped <step>-brief.md.',
    inputSchema: {
      type: 'object',
      required: ['taskDir', 'step'],
      properties: {
        taskDir: { type: 'string' },
        step: { type: 'string' },
      },
    },
  },
  {
    name: 'sdlc_run_status',
    description:
      'Get workflow step statuses, ready steps, validation errors, strikes, dissents, and token/cost totals.',
    inputSchema: {
      type: 'object',
      required: ['taskDir'],
      properties: { taskDir: { type: 'string' } },
    },
  },
  {
    name: 'sdlc_check_paths',
    description: 'Verify git diff in a worktree stays within the owned paths of a team.json role.',
    inputSchema: {
      type: 'object',
      required: ['worktreeDir', 'role'],
      properties: {
        worktreeDir: { type: 'string' },
        role: { type: 'string' },
        baseRef: { type: 'string' },
      },
    },
  },
  {
    name: 'sdlc_check_run',
    description:
      'Validate orchestration run.json, board.md, artifact baselines, roleFingerprints, and [DISSENT] lines.',
    inputSchema: {
      type: 'object',
      required: ['taskDir'],
      properties: { taskDir: { type: 'string' } },
    },
  },
  {
    name: 'sdlc_rerun_from',
    description: 'Reset a workflow step and all transitive downstream dependents to pending.',
    inputSchema: {
      type: 'object',
      required: ['taskDir', 'step'],
      properties: {
        taskDir: { type: 'string' },
        step: { type: 'string' },
        from: { type: 'string' },
        reason: { type: 'string' },
      },
    },
  },
  {
    name: 'sdlc_audit',
    description:
      'Audit an existing repository or multi-repo root workspace for SDLC readiness, security/secret hygiene, CI/CD, tests, and DB migration safety.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional workspace or project directory' },
        repo: { type: 'string', description: 'Optional child repository name in multi-repo mode' },
      },
    },
  },
  {
    name: 'sdlc_issues',
    description:
      'Scan and triage open/closed GitHub (gh), GitLab (glab), and local SDLC issues across a single repo or multi-repo root workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional workspace or project directory' },
        repo: { type: 'string', description: 'Optional child repository name filter' },
        label: { type: 'string' },
        milestone: { type: 'string' },
        assignee: { type: 'string' },
        search: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
        limit: { type: 'number' },
      },
    },
  },
];

function toolResult(
  data: unknown,
  isError = false,
): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

/** Resolve symlinks through the nearest existing ancestor (the target itself may not exist yet). */
function realpathAllowMissing(target: string): string {
  try {
    // native: also expands Windows 8.3 short names, matching the paths git prints.
    return fs.realpathSync.native(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(realpathAllowMissing(parent), path.basename(target));
  }
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** True when `dir` belongs to a git worktree whose main repository lives inside the workspace. */
function isWorkspaceWorktree(root: string, dir: string): boolean {
  let probe = dir;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: probe,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return isInside(root, realpathAllowMissing(path.resolve(probe, common)));
  } catch {
    return false;
  }
}

/** Tool paths must stay inside the workspace, or in a git worktree of a repository inside it. */
function resolveWorkspaceDir(ctx: McpServerContext, raw: unknown): string {
  const target = path.resolve(ctx.cwd, typeof raw === 'string' && raw ? raw : '.');
  const root = realpathAllowMissing(ctx.cwd);
  const real = realpathAllowMissing(target);
  if (!isInside(root, real) && !isWorkspaceWorktree(root, real)) {
    throw new Error(`Path "${target}" is outside the MCP workspace "${ctx.cwd}"`);
  }
  return target;
}

function findArgumentError(tool: McpToolDefinition, args: Record<string, unknown>): string | null {
  const schema = tool.inputSchema as {
    required?: string[];
    properties?: Record<string, { type: string; enum?: string[] }>;
  };
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === '') return `Missing required argument "${key}"`;
  }
  for (const [key, spec] of Object.entries(schema.properties ?? {})) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== spec.type) return `Argument "${key}" must be a ${spec.type}`;
    if (spec.enum && !spec.enum.includes(value as string)) {
      return `Argument "${key}" must be one of: ${spec.enum.join(', ')}`;
    }
  }
  return null;
}

function callMcpTool(name: string, args: Record<string, unknown>, ctx: McpServerContext): unknown {
  const tool = MCP_TOOLS.find((t) => t.name === name);
  if (!tool) return null;
  const argumentError = findArgumentError(tool, args);
  if (argumentError) return toolResult(argumentError, true);
  const resolveDir = (raw: unknown): string => resolveWorkspaceDir(ctx, raw);

  switch (name) {
    case 'sdlc_inspect':
      return toolResult(inspectContext(resolveDir(args.cwd)));
    case 'sdlc_doctor':
      return toolResult(runDoctor({ cwd: resolveDir(args.cwd), homeDir: ctx.homeDir, packageRoot: ctx.packageRoot }));
    case 'sdlc_list_clis':
      return toolResult({
        clis: detectClisWithModels({ homeDir: ctx.homeDir, useCache: true, refresh: Boolean(args.refresh) }),
      });
    case 'sdlc_init_run': {
      const taskDir = resolveDir(args.taskDir);
      const wf = typeof args.workflow === 'string' ? args.workflow : 'feature';
      return toolResult(
        initRun(taskDir, wf, {
          cwd: ctx.cwd,
          homeDir: ctx.homeDir,
          packageRoot: ctx.packageRoot,
          force: Boolean(args.force),
        }),
      );
    }
    case 'sdlc_prepare_step': {
      const taskDir = resolveDir(args.taskDir);
      const step = String(args.step ?? '');
      return toolResult(prepareStep(taskDir, step, { homeDir: ctx.homeDir, packageRoot: ctx.packageRoot }));
    }
    case 'sdlc_run_status':
      return toolResult(getRunStatus(resolveDir(args.taskDir), { homeDir: ctx.homeDir, packageRoot: ctx.packageRoot }));
    case 'sdlc_check_paths': {
      const wt = resolveDir(args.worktreeDir);
      const role = String(args.role ?? '');
      const errors: string[] = [];
      const roster = loadRoster(wt, ctx.homeDir, errors, undefined, ctx.cwd);
      if (errors.length > 0) return toolResult({ ok: false, errors }, true);
      if (!roster?.has(role)) return toolResult({ ok: false, error: `Role "${role}" not found in team.json` }, true);
      const cfg = roster.get(role);
      const owned = cfg?.paths ?? [];
      const readOnly = isReadOnlyRole(role) && owned.length === 0;
      const gitDir = resolveRoleRepoDir(wt, cfg?.repo);
      return toolResult(
        verifyOwnedPaths(gitDir, owned, {
          ...(typeof args.baseRef === 'string' && args.baseRef ? { baseRef: args.baseRef } : {}),
          ...(readOnly ? { readOnly: true } : {}),
        }),
      );
    }
    case 'sdlc_check_run':
      return toolResult(checkRun(resolveDir(args.taskDir), { homeDir: ctx.homeDir, packageRoot: ctx.packageRoot }));
    case 'sdlc_rerun_from': {
      const taskDir = resolveDir(args.taskDir);
      const step = String(args.step ?? '');
      return toolResult(
        rerunFromStep(taskDir, step, {
          homeDir: ctx.homeDir,
          packageRoot: ctx.packageRoot,
          ...(typeof args.from === 'string' ? { from: args.from } : {}),
          ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
        }),
      );
    }
    case 'sdlc_audit':
      return toolResult(
        auditWorkspace(resolveDir(args.cwd), {
          ...(typeof args.repo === 'string' && args.repo ? { repo: args.repo } : {}),
        }),
      );
    case 'sdlc_issues': {
      const st = args.state === 'closed' || args.state === 'all' ? args.state : 'open';
      return toolResult(
        scanWorkspaceIssues(resolveDir(args.cwd), {
          state: st,
          ...(typeof args.repo === 'string' && args.repo ? { repo: args.repo } : {}),
          ...(typeof args.label === 'string' && args.label ? { label: args.label } : {}),
          ...(typeof args.milestone === 'string' && args.milestone ? { milestone: args.milestone } : {}),
          ...(typeof args.assignee === 'string' && args.assignee ? { assignee: args.assignee } : {}),
          ...(typeof args.search === 'string' && args.search ? { search: args.search } : {}),
          ...(typeof args.limit === 'number' && args.limit > 0 ? { limit: args.limit } : {}),
        }),
      );
    }
    default:
      return null;
  }
}

/**
 * Handle a single MCP JSON-RPC 2.0 request and return a response (or `null` for notifications).
 */
export function handleMcpMessage(msg: JsonRpcRequest, ctx: McpServerContext): JsonRpcResponse | null {
  const id = msg.id ?? null;
  if (
    msg.jsonrpc !== '2.0' ||
    (msg.id !== undefined && msg.id !== null && typeof msg.id !== 'string' && typeof msg.id !== 'number')
  ) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  if (msg.method === 'notifications/initialized' || msg.id === undefined) {
    return null;
  }

  if (msg.method === 'initialize') {
    const p = msg.params;
    if (!p || typeof p.protocolVersion !== 'string' || !p.capabilities || typeof p.capabilities !== 'object') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid params: protocolVersion and capabilities are required' },
      };
    }
    if (ctx.session) ctx.session.initialized = true;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'sdlc-kit', version: readPackageVersion(ctx.packageRoot) },
      },
    };
  }

  if (msg.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (ctx.session && !ctx.session.initialized) {
    return { jsonrpc: '2.0', id, error: { code: -32002, message: 'Server not initialized' } };
  }

  if (msg.method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }

  if (msg.method === 'tools/call') {
    const params = msg.params ?? {};
    const name = typeof params.name === 'string' ? params.name : '';
    if (
      params.arguments !== undefined &&
      (params.arguments === null || typeof params.arguments !== 'object' || Array.isArray(params.arguments))
    ) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: arguments must be an object' } };
    }
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    try {
      const out = callMcpTool(name, args, ctx);
      if (!out) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
      }
      return { jsonrpc: '2.0', id, result: out };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: toolResult(err instanceof Error ? err.message : String(err), true),
      };
    }
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
}

/** Largest accepted JSON-RPC frame (bytes); larger input is rejected instead of buffered without bound. */
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * Start the stdio MCP server (accepts both newline-delimited JSON and `Content-Length:` framed JSON-RPC 2.0).
 */
export function startMcpServer(
  opts: {
    cwd?: string;
    homeDir?: string;
    packageRoot?: string;
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
  } = {},
): Promise<void> {
  const ctx: McpServerContext = {
    cwd: path.resolve(opts.cwd ?? process.cwd()),
    homeDir: opts.homeDir ?? os.homedir(),
    packageRoot: opts.packageRoot ?? DEFAULT_PACKAGE_ROOT,
    session: { initialized: false },
  };
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;

  return new Promise((resolve) => {
    let buffer: Buffer = Buffer.alloc(0);
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      processJsonText(buffer.toString('utf8'));
      finished = true;
      resolve();
    };
    // Honor backpressure: stop reading until the writable drains.
    const send = (text: string): void => {
      if (finished) return;
      if (output.write(text) === false) {
        input.pause();
        output.once('drain', () => input.resume());
      }
    };
    const writeError = (id: string | number | null, code: number, message: string): void => {
      send(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
    };

    const processJsonText = (raw: string): void => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        writeError(null, -32700, 'Parse error');
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
        writeError(null, -32600, 'Invalid Request');
        return;
      }
      try {
        const resp = handleMcpMessage(msg, ctx);
        if (resp) {
          send(`${JSON.stringify(resp)}\n`);
        }
      } catch (err) {
        writeError(msg.id ?? null, -32603, `Internal error: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    // Buffer raw bytes: Content-Length counts bytes, not UTF-16 string units.
    const drain = (): void => {
      while (buffer.length > 0) {
        if (buffer.subarray(0, 15).toString('latin1') === 'Content-Length:') {
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd === -1) {
            if (buffer.length > MAX_FRAME_BYTES) {
              writeError(null, -32600, 'Frame too large');
              buffer = Buffer.alloc(0);
            }
            break;
          }
          const header = buffer.subarray(0, headerEnd).toString('latin1');
          const lenMatch = /Content-Length:\s*(\d+)/i.exec(header);
          const len = lenMatch?.[1] ? Number.parseInt(lenMatch[1], 10) : -1;
          const bodyStart = headerEnd + 4;
          if (len < 0 || len > MAX_FRAME_BYTES) {
            writeError(null, -32600, len < 0 ? 'Invalid Content-Length header' : 'Frame too large');
            buffer = buffer.subarray(len < 0 ? bodyStart : buffer.length);
            continue;
          }
          if (buffer.length < bodyStart + len) break;
          const body = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
          buffer = buffer.subarray(bodyStart + len);
          processJsonText(body);
        } else {
          const nl = buffer.indexOf('\n');
          if (nl === -1) {
            if (buffer.length > MAX_FRAME_BYTES) {
              writeError(null, -32600, 'Frame too large');
              buffer = Buffer.alloc(0);
            }
            break;
          }
          if (nl > MAX_FRAME_BYTES) {
            writeError(null, -32600, 'Frame too large');
            buffer = buffer.subarray(nl + 1);
            continue;
          }
          const line = buffer.subarray(0, nl).toString('utf8');
          buffer = buffer.subarray(nl + 1);
          processJsonText(line);
        }
      }
    };

    input.on('data', (chunk: Buffer | string) => {
      buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk]);
      drain();
    });
    input.on('end', finish);
    input.on('close', finish);
    input.on('error', finish);
  });
}
