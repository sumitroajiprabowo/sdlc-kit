import os from 'node:os';
import path from 'node:path';
import { checkRun, loadRoster } from './check-run.js';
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

function callMcpTool(name: string, args: Record<string, unknown>, ctx: McpServerContext): unknown {
  const resolveDir = (raw: unknown): string => path.resolve(ctx.cwd, typeof raw === 'string' && raw ? raw : '.');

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
      const readOnly = (role === 'reviewer' || role === 'security') && owned.length === 0;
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
  if (msg.method === 'notifications/initialized' || msg.id === undefined) {
    return null;
  }

  if (msg.method === 'initialize') {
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

  if (msg.method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }

  if (msg.method === 'tools/call') {
    const params = msg.params ?? {};
    const name = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments && typeof params.arguments === 'object' ? (params.arguments as Record<string, unknown>) : {};
    try {
      const out = callMcpTool(name, args, ctx);
      if (!out) {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } };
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
  };
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;

  return new Promise((resolve) => {
    let buffer = '';

    const processJsonText = (raw: string): void => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as JsonRpcRequest;
        const resp = handleMcpMessage(msg, ctx);
        if (resp) {
          output.write(`${JSON.stringify(resp)}\n`);
        }
      } catch {
        output.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
        );
      }
    };

    const drain = (): void => {
      while (buffer.length > 0) {
        if (buffer.startsWith('Content-Length:')) {
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd === -1) break;
          const header = buffer.slice(0, headerEnd);
          const lenMatch = /Content-Length:\s*(\d+)/i.exec(header);
          const len = lenMatch?.[1] ? Number.parseInt(lenMatch[1], 10) : 0;
          const bodyStart = headerEnd + 4;
          if (buffer.length < bodyStart + len) break;
          const body = buffer.slice(bodyStart, bodyStart + len);
          buffer = buffer.slice(bodyStart + len);
          processJsonText(body);
        } else {
          const nl = buffer.indexOf('\n');
          if (nl === -1) break;
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          processJsonText(line);
        }
      }
    };

    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      buffer += chunk;
      drain();
    });
    input.on('end', () => {
      if (buffer.trim()) processJsonText(buffer);
      resolve();
    });
  });
}
