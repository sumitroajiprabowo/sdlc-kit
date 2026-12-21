import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';
import { handleMcpMessage, type MCP_TOOLS } from '../lib/mcp-server.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleMcpMessage supports initialize, ping, tools/list, and tools/call', () => {
  const home = makeTempDir('sdlc-mcp-home-');
  const proj = makeTempDir('sdlc-mcp-proj-');
  fs.writeFileSync(path.join(proj, 'go.mod'), 'module example.com/app\n');
  const ctx = { cwd: proj, homeDir: home, packageRoot: DEFAULT_PACKAGE_ROOT };

  const init = handleMcpMessage(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } },
    ctx,
  );
  assert.equal(init?.id, 1);
  assert.equal((init?.result as { serverInfo?: { name?: string } } | undefined)?.serverInfo?.name, 'sdlc-kit');

  assert.equal(handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx), null);

  const ping = handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }, ctx);
  assert.deepEqual(ping?.result, {});

  const list = handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, ctx);
  const tools = (list?.result as { tools?: typeof MCP_TOOLS } | undefined)?.tools ?? [];
  assert.equal(tools.length, 11);

  const auditCall = handleMcpMessage(
    { jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'sdlc_audit', arguments: {} } },
    ctx,
  );
  const auditText = (auditCall?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ?? '';
  assert.ok(auditText.includes('"score"'));

  const issuesCall = handleMcpMessage(
    { jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'sdlc_issues', arguments: {} } },
    ctx,
  );
  const issuesText =
    (issuesCall?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ?? '';
  assert.ok(issuesText.includes('"reposScanned"'));

  const inspectCall = handleMcpMessage(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sdlc_inspect', arguments: {} } },
    ctx,
  );
  const inspectText =
    (inspectCall?.result as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ?? '';
  assert.ok(inspectText.includes('"go"'));

  const unknownTool = handleMcpMessage(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    ctx,
  );
  assert.equal(unknownTool?.error?.code, -32602);
});

test('CLI mcp stdio server handles newline JSON-RPC requests cleanly', () => {
  const proj = makeTempDir('sdlc-mcp-cli-');
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -v' } }));
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist', 'bin', 'cli.js');
  const input = `${[
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {} },
    }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sdlc_inspect', arguments: {} } }),
  ].join('\n')}\n`;

  const out = execFileSync(process.execPath, [cliPath, 'mcp'], {
    cwd: proj,
    input,
    encoding: 'utf8',
    env: { ...process.env, HOME: proj, USERPROFILE: proj },
  });
  const lines = out
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 1);
  assert.ok(lines[1].result.content[0].text.includes('"node"'));
});

type ToolData = {
  ok?: boolean;
  briefPath: string;
  resetSteps: string[];
  steps: Record<string, { status: string }>;
  clis: unknown[];
};
type ToolReply = { isError: boolean; data: ToolData; message: string };

function callTool(
  ctx: { cwd: string; homeDir: string; packageRoot: string },
  name: string,
  args: Record<string, unknown>,
): ToolReply {
  const res = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx);
  const result = res?.result as { content?: Array<{ text: string }>; isError?: boolean } | undefined;
  const text = result?.content?.[0]?.text ?? '';
  let data = text as unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // plain-text error result
  }
  return {
    isError: Boolean(result?.isError),
    data: data as ToolData,
    message: res?.error?.message ?? text,
  };
}

function makeGitWorkspace(): { cwd: string; homeDir: string; packageRoot: string } {
  const homeDir = makeTempDir('sdlc-mcp-home-');
  const cwd = makeTempDir('sdlc-mcp-git-');
  const gitConfig = path.join(homeDir, 'gitconfig');
  fs.writeFileSync(gitConfig, '');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd, env, stdio: 'pipe' });
  };
  fs.mkdirSync(path.join(cwd, '.sdlc'));
  fs.mkdirSync(path.join(cwd, 'src', 'api'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, '.sdlc', 'team.json'),
    JSON.stringify({
      roles: {
        'tech-lead': { cli: 'claude', model: 'claude-opus-5-5', enabled: true },
        backend: { cli: 'codex', model: 'gpt-6.2-sol', enabled: true, paths: ['src/api/'] },
      },
    }),
  );
  fs.writeFileSync(path.join(cwd, 'src', 'api', 'index.ts'), 'export const a = 1;\n');
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '.');
  git('commit', '-m', 'init');
  return { cwd, homeDir, packageRoot: DEFAULT_PACKAGE_ROOT };
}

test('MCP sdlc_check_paths reports edits inside and outside the role paths', () => {
  const ctx = makeGitWorkspace();
  const args = { worktreeDir: '.', role: 'backend' };

  fs.writeFileSync(path.join(ctx.cwd, 'src', 'api', 'index.ts'), 'export const a = 2;\n');
  assert.equal(callTool(ctx, 'sdlc_check_paths', args).data.ok, true);

  fs.writeFileSync(path.join(ctx.cwd, 'outside.txt'), 'nope\n');
  const outside = callTool(ctx, 'sdlc_check_paths', args);
  assert.equal(outside.data.ok, false);
  assert.ok(JSON.stringify(outside.data).includes('outside.txt'));

  const unknown = callTool(ctx, 'sdlc_check_paths', { worktreeDir: '.', role: 'ghost' });
  assert.equal(unknown.isError, true);
  assert.match(unknown.message, /not found in team\.json/);
});

test('MCP run lifecycle tools: init, status, prepare, rerun and check', () => {
  const ctx = makeGitWorkspace();
  const taskDir = path.join('.claude', 'tasks', 'demo');
  const runPath = path.join(ctx.cwd, taskDir, 'run.json');

  const init = callTool(ctx, 'sdlc_init_run', { taskDir, workflow: 'feature' });
  assert.equal(init.isError, false, init.message);
  assert.equal(init.data.steps.clarify?.status, 'pending');
  assert.ok(fs.existsSync(runPath));

  const again = callTool(ctx, 'sdlc_init_run', { taskDir });
  assert.match(again.message, /already exists/);
  assert.equal(callTool(ctx, 'sdlc_init_run', { taskDir, force: true }).isError, false);

  const status = callTool(ctx, 'sdlc_run_status', { taskDir });
  assert.equal(status.isError, false, status.message);
  assert.ok(JSON.stringify(status.data).includes('clarify'));

  const prepared = callTool(ctx, 'sdlc_prepare_step', { taskDir, step: 'clarify' });
  assert.equal(prepared.isError, false, prepared.message);
  assert.ok(fs.existsSync(prepared.data.briefPath));

  const run = JSON.parse(fs.readFileSync(runPath, 'utf8'));
  run.steps.clarify = { status: 'done', attempts: 1 };
  fs.writeFileSync(runPath, JSON.stringify(run));
  const invalid = callTool(ctx, 'sdlc_check_run', { taskDir });
  assert.ok(JSON.stringify(invalid.data).includes('missing artifact'));

  const rerun = callTool(ctx, 'sdlc_rerun_from', { taskDir, step: 'clarify', reason: 'redo' });
  assert.equal(rerun.isError, false, rerun.message);
  assert.ok(rerun.data.resetSteps.includes('clarify'));
  assert.equal(JSON.parse(fs.readFileSync(runPath, 'utf8')).steps.clarify.status, 'pending');
});

test('MCP sdlc_doctor and sdlc_list_clis return structured results', () => {
  const ctx = makeGitWorkspace();
  const doctor = callTool(ctx, 'sdlc_doctor', {});
  assert.equal(doctor.isError, false, doctor.message);
  assert.equal(typeof doctor.data, 'object');

  const savedPath = process.env.PATH;
  process.env.PATH = makeTempDir('sdlc-mcp-nopath-');
  try {
    const clis = callTool(ctx, 'sdlc_list_clis', { refresh: true });
    assert.equal(clis.isError, false, clis.message);
    assert.equal(clis.data.clis.length, 12);
  } finally {
    process.env.PATH = savedPath;
  }
});

test('handleMcpMessage rejects wrong JSON-RPC version, bad ids and non-object tool arguments', () => {
  const ctx = { cwd: process.cwd(), homeDir: process.cwd(), packageRoot: DEFAULT_PACKAGE_ROOT };
  const v1 = handleMcpMessage({ jsonrpc: '1.0', id: 1, method: 'ping' }, ctx);
  assert.equal(v1?.error?.code, -32600);
  const boolId = handleMcpMessage({ jsonrpc: '2.0', id: true as unknown as number, method: 'ping' }, ctx);
  assert.equal(boolId?.error?.code, -32600);
  const numArgs = handleMcpMessage(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sdlc_inspect', arguments: 5 } },
    ctx,
  );
  assert.equal(numArgs?.error?.code, -32602);
  assert.equal(handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'ping' }, ctx)?.error, undefined);
});

test('handleMcpMessage gates requests until initialize and validates its params', () => {
  const ctx = {
    cwd: makeTempDir('sdlc-mcp-gate-'),
    homeDir: makeTempDir('sdlc-mcp-gate-home-'),
    packageRoot: DEFAULT_PACKAGE_ROOT,
    session: { initialized: false },
  };
  const early = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx);
  assert.equal(early?.error?.code, -32002);
  assert.ok(handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }, ctx)?.result);
  assert.equal(handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'initialize' }, ctx)?.error?.code, -32602);
  assert.equal(ctx.session.initialized, false);
  const ok = handleMcpMessage(
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {} },
    },
    ctx,
  );
  assert.ok(ok?.result);
  assert.ok(handleMcpMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, ctx)?.result);
  const unknown = handleMcpMessage(
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    ctx,
  );
  assert.equal(unknown?.error?.code, -32602);
});
