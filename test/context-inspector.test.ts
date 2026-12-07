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
  assert.equal(ctx.mode, 'single-repo');
  assert.equal(ctx.repos, undefined);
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

test('inspectContext detects multi-repo umbrella workspaces and nested frontend/ apps', () => {
  const umbrella = makeTempDir('sdlc-ctx-multi-');
  const apiDir = path.join(umbrella, 'billing-svc');
  const feDir = path.join(umbrella, 'ops-fe');
  const infraDir = path.join(umbrella, 'gitops');

  fs.mkdirSync(path.join(apiDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(apiDir, 'go.mod'), 'module example.com/billing\n');

  fs.mkdirSync(path.join(feDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(feDir, 'frontend'), { recursive: true });
  fs.writeFileSync(
    path.join(feDir, 'frontend', 'package.json'),
    JSON.stringify({ scripts: { dev: 'nuxt dev', build: 'nuxt build' }, dependencies: { nuxt: '^3.0.0' } }),
  );
  fs.writeFileSync(path.join(feDir, 'frontend', 'tsconfig.json'), '{}');

  fs.mkdirSync(path.join(infraDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(infraDir, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(infraDir, '.github', 'workflows', 'ci.yml'), 'name: ci\n');

  const ctx = inspectContext(umbrella);
  assert.equal(ctx.mode, 'multi-repo');
  assert.equal(ctx.repos?.length, 3);
  assert.ok(ctx.stacks.includes('go'));
  assert.ok(ctx.stacks.includes('node'));
  assert.ok(ctx.stacks.includes('typescript'));
  assert.ok(ctx.profiles.includes('backend'));
  assert.ok(ctx.profiles.includes('frontend'));
  assert.ok(ctx.profiles.includes('infra'));
  assert.equal(ctx.hasCi, true);
  const opsFe = ctx.repos?.find((r) => r.name === 'ops-fe');
  assert.ok(opsFe?.profiles.includes('frontend'));
  assert.equal(opsFe?.commands.build, 'npm run build');
});

test('inspectContext detects monorepo, Java, PHP, Flutter, Helm, and Makefile targets', () => {
  const mono = makeTempDir('sdlc-ctx-mono-');
  fs.writeFileSync(path.join(mono, 'turbo.json'), '{}');
  fs.writeFileSync(path.join(mono, 'pom.xml'), '<project/>');
  fs.writeFileSync(path.join(mono, 'composer.json'), '{}');
  fs.writeFileSync(path.join(mono, 'pubspec.yaml'), 'name: app\n');
  fs.writeFileSync(path.join(mono, 'Chart.yaml'), 'name: chart\n');
  fs.writeFileSync(path.join(mono, 'Makefile'), 'build:\n\techo build\nlint:\n\techo lint\n');

  const ctx = inspectContext(mono);
  assert.ok(ctx.stacks.includes('java'));
  assert.ok(ctx.stacks.includes('php'));
  assert.ok(ctx.stacks.includes('flutter'));
  assert.ok(ctx.profiles.includes('monorepo'));
  assert.ok(ctx.profiles.includes('infra'));
  assert.equal(ctx.commands.lint, 'make lint');
});

test('inspectContext detects E2E config inside a frontend subdirectory', () => {
  const withE2e = makeTempDir('sdlc-ctx-fe-e2e-');
  fs.mkdirSync(path.join(withE2e, 'frontend'));
  fs.writeFileSync(path.join(withE2e, 'frontend', 'playwright.config.ts'), 'export default {};\n');
  const ctx = inspectContext(withE2e);
  assert.ok(ctx.profiles.includes('frontend'));
  assert.equal(ctx.hasE2e, true);

  const withoutE2e = makeTempDir('sdlc-ctx-fe-none-');
  fs.mkdirSync(path.join(withoutE2e, 'frontend'));
  const bare = inspectContext(withoutE2e);
  assert.ok(bare.profiles.includes('frontend'));
  assert.equal(bare.hasE2e, false);
});
