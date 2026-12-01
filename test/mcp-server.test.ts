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

  const init = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' }, ctx);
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
  assert.equal(unknownTool?.error?.code, -32601);
});

test('CLI mcp stdio server handles newline JSON-RPC requests cleanly', () => {
  const proj = makeTempDir('sdlc-mcp-cli-');
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -v' } }));
  const cliPath = path.join(DEFAULT_PACKAGE_ROOT, 'dist', 'bin', 'cli.js');
  const input = `${[
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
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
