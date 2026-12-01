import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { inspectContext } from '../lib/context-inspector.js';
import { DEFAULT_PACKAGE_ROOT } from '../lib/manifest.js';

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

test('inspectContext detects Node/TS, scripts, CI, and docs on sdlc-kit itself', () => {
  const ctx = inspectContext(DEFAULT_PACKAGE_ROOT);
  assert.ok(ctx.stacks.includes('node'));
  assert.ok(ctx.stacks.includes('typescript'));
  assert.equal(ctx.packageManager, 'npm');
  assert.equal(ctx.commands.build, 'npm run build');
  assert.equal(ctx.commands.typecheck, 'npm run typecheck');
  assert.equal(ctx.commands.test, 'npm test');
  assert.equal(ctx.hasCi, true);
  assert.ok(ctx.profiles.includes('infra'));
  assert.ok(ctx.docs.includes('AGENTS.md'));
  assert.ok(ctx.docs.includes('README.md'));
});

test('inspectContext detects full-stack, Go, Python, Rust, and empty repos', () => {
  const empty = makeTempDir('sdlc-ctx-empty-');
  const emptyCtx = inspectContext(empty);
  assert.deepEqual(emptyCtx.stacks, []);
  assert.equal(emptyCtx.packageManager, null);
  assert.equal(emptyCtx.hasCi, false);
  assert.equal(emptyCtx.hasE2e, false);

  const full = makeTempDir('sdlc-ctx-full-');
  fs.writeFileSync(path.join(full, 'pnpm-lock.yaml'), '');
  fs.writeFileSync(
    path.join(full, 'package.json'),
    JSON.stringify({
      scripts: { lint: 'eslint .' },
      dependencies: { react: '^19.0.0', express: '^5.0.0', prisma: '^6.0.0' },
    }),
  );
  fs.writeFileSync(path.join(full, 'go.mod'), 'module example.com/app\n');
  fs.writeFileSync(path.join(full, 'pyproject.toml'), '[project]\nname = "app"\n');
  fs.writeFileSync(path.join(full, 'Cargo.toml'), '[package]\nname = "app"\n');
  fs.writeFileSync(path.join(full, 'playwright.config.ts'), 'export default {};\n');
  fs.mkdirSync(path.join(full, 'mobile'));

  const fullCtx = inspectContext(full);
  assert.equal(fullCtx.packageManager, 'pnpm');
  assert.equal(fullCtx.commands.lint, 'pnpm lint');
  assert.ok(fullCtx.stacks.includes('node'));
  assert.ok(fullCtx.stacks.includes('go'));
  assert.ok(fullCtx.stacks.includes('python'));
  assert.ok(fullCtx.stacks.includes('rust'));
  assert.equal(fullCtx.hasE2e, true);
  for (const p of ['frontend', 'backend', 'mobile', 'db']) {
    assert.ok(fullCtx.profiles.includes(p), `expected profile ${p}`);
  }
});
