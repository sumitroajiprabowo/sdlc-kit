import fs from 'node:fs';
import path from 'node:path';

export interface ContextSummary {
  stacks: string[];
  packageManager: string | null;
  commands: {
    build?: string;
    lint?: string;
    typecheck?: string;
    test?: string;
  };
  profiles: string[];
  hasCi: boolean;
  hasE2e: boolean;
  docs: string[];
}

function detectPackageManager(cwd: string): string | null {
  if (fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(cwd, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(cwd, 'bun.lockb')) || fs.existsSync(path.join(cwd, 'bun.lock'))) return 'bun';
  if (fs.existsSync(path.join(cwd, 'package-lock.json'))) return 'npm';
  return null;
}

function hasAny(cwd: string, relPaths: string[]): boolean {
  return relPaths.some((p) => fs.existsSync(path.join(cwd, p)));
}

/**
 * Inspect repository stack, package manager, scripts, profiles, CI/E2E, and key docs.
 */
export function inspectContext(cwd: string = process.cwd()): ContextSummary {
  const stacks: string[] = [];
  const profiles = new Set<string>();
  const commands: ContextSummary['commands'] = {};
  const packageManager = detectPackageManager(cwd);

  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    stacks.push('node');
    if (fs.existsSync(path.join(cwd, 'tsconfig.json'))) stacks.push('typescript');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const runner = packageManager ?? 'npm';
      const runPrefix = runner === 'npm' ? 'npm run' : runner;
      const scripts = pkg.scripts ?? {};
      if (scripts.build) commands.build = `${runPrefix} build`;
      if (scripts.lint) commands.lint = `${runPrefix} lint`;
      if (scripts.typecheck) commands.typecheck = `${runPrefix} typecheck`;
      if (scripts.test) commands.test = runner === 'npm' ? 'npm test' : `${runner} test`;

      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      if (['react', 'vue', 'svelte', 'next', 'vite', '@angular/core'].some((d) => d in deps)) {
        profiles.add('frontend');
      }
      if (['express', 'fastify', 'hono', '@nestjs/core', 'koa'].some((d) => d in deps)) {
        profiles.add('backend');
      }
      if (['react-native', 'expo'].some((d) => d in deps)) {
        profiles.add('mobile');
      }
      if (['prisma', '@prisma/client', 'drizzle-orm', 'knex', 'typeorm'].some((d) => d in deps)) {
        profiles.add('db');
      }
    } catch {
      // ignore malformed package.json
    }
  }

  if (fs.existsSync(path.join(cwd, 'go.mod'))) {
    stacks.push('go');
    profiles.add('backend');
    if (!commands.build) commands.build = 'go build ./...';
    if (!commands.test) commands.test = 'go test ./...';
  }
  if (hasAny(cwd, ['pyproject.toml', 'requirements.txt'])) {
    stacks.push('python');
    profiles.add('backend');
    if (!commands.test) commands.test = 'pytest';
  }
  if (fs.existsSync(path.join(cwd, 'Cargo.toml'))) {
    stacks.push('rust');
    if (!commands.build) commands.build = 'cargo build';
    if (!commands.test) commands.test = 'cargo test';
  }

  if (hasAny(cwd, ['src/web', 'frontend', 'app/components'])) profiles.add('frontend');
  if (hasAny(cwd, ['src/api', 'cmd', 'internal'])) profiles.add('backend');
  if (hasAny(cwd, ['mobile', 'ios', 'android', 'pubspec.yaml'])) profiles.add('mobile');
  if (hasAny(cwd, ['migrations', 'prisma', 'drizzle'])) profiles.add('db');

  const workflowsDir = path.join(cwd, '.github', 'workflows');
  const hasGitHubWorkflows =
    fs.existsSync(workflowsDir) && fs.readdirSync(workflowsDir).some((f) => !f.startsWith('.'));
  const hasCi = hasGitHubWorkflows || fs.existsSync(path.join(cwd, '.gitlab-ci.yml'));
  if (hasCi || hasAny(cwd, ['Dockerfile', 'docker-compose.yml', 'compose.yaml', 'infra', 'k8s'])) {
    profiles.add('infra');
  }

  const hasE2e = hasAny(cwd, [
    'playwright.config.ts',
    'playwright.config.js',
    'playwright.config.mjs',
    'cypress.config.ts',
    'cypress.config.js',
    'e2e',
  ]);

  const docs = ['AGENTS.md', 'CLAUDE.md', 'docs/INDEX.md', 'README.md'].filter((d) =>
    fs.existsSync(path.join(cwd, d)),
  );

  return {
    stacks,
    packageManager,
    commands,
    profiles: [...profiles].sort(),
    hasCi,
    hasE2e,
    docs,
  };
}
