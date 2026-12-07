import fs from 'node:fs';
import path from 'node:path';

export interface ChildRepoSummary {
  name: string;
  path: string;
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
}

export interface ContextSummary {
  mode: 'single-repo' | 'multi-repo';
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
  repos?: ChildRepoSummary[];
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

const SKIP_DIRS = new Set(['node_modules', 'dist', 'vendor', 'backups', 'legacy']);

function inspectSingleDir(cwd: string): Omit<ContextSummary, 'mode' | 'repos'> {
  const stacks: string[] = [];
  const profiles = new Set<string>();
  const commands: ContextSummary['commands'] = {};

  const nestedFeDir = path.join(cwd, 'frontend');
  const rootPkg = path.join(cwd, 'package.json');
  const fePkg = path.join(nestedFeDir, 'package.json');
  const pkgPath = fs.existsSync(rootPkg) ? rootPkg : fs.existsSync(fePkg) ? fePkg : null;
  const nodeBaseDir = pkgPath ? path.dirname(pkgPath) : cwd;
  const packageManager = detectPackageManager(cwd) ?? (nodeBaseDir !== cwd ? detectPackageManager(nodeBaseDir) : null);

  if (pkgPath) {
    stacks.push('node');
    if (fs.existsSync(path.join(nodeBaseDir, 'tsconfig.json'))) stacks.push('typescript');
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
      if (['react', 'vue', 'svelte', 'next', 'nuxt', 'vite', '@angular/core'].some((d) => d in deps)) {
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
  if (fs.existsSync(path.join(cwd, 'pom.xml'))) {
    stacks.push('java');
    profiles.add('backend');
    if (!commands.build) commands.build = 'mvn package -DskipTests';
    if (!commands.test) commands.test = 'mvn test';
  } else if (hasAny(cwd, ['build.gradle', 'build.gradle.kts'])) {
    stacks.push('java');
    profiles.add('backend');
    const gw = fs.existsSync(path.join(cwd, 'gradlew')) ? './gradlew' : 'gradle';
    if (!commands.build) commands.build = `${gw} build -x test`;
    if (!commands.test) commands.test = `${gw} test`;
  }
  if (fs.existsSync(path.join(cwd, 'composer.json'))) {
    stacks.push('php');
    profiles.add('backend');
    if (!commands.test && fs.existsSync(path.join(cwd, 'phpunit.xml'))) {
      commands.test = 'vendor/bin/phpunit';
    }
  }
  if (fs.existsSync(path.join(cwd, 'pubspec.yaml'))) {
    stacks.push('flutter');
    profiles.add('mobile');
    if (!commands.test) commands.test = 'flutter test';
  }

  const makefilePath = path.join(cwd, 'Makefile');
  if (fs.existsSync(makefilePath)) {
    try {
      const mk = fs.readFileSync(makefilePath, 'utf8');
      const targets = new Set<string>();
      for (const raw of mk.split(/\r?\n/)) {
        const m = /^([a-zA-Z0-9_-]+)\s*:/.exec(raw);
        if (m?.[1]) targets.add(m[1]);
      }
      if (!commands.build && targets.has('build')) commands.build = 'make build';
      if (!commands.lint && targets.has('lint')) commands.lint = 'make lint';
      if (!commands.test && targets.has('test')) commands.test = 'make test';
    } catch {
      // ignore unreadable Makefile
    }
  }

  if (hasAny(cwd, ['turbo.json', 'nx.json', 'pnpm-workspace.yaml'])) profiles.add('monorepo');
  if (hasAny(cwd, ['src/web', 'frontend', 'app/components'])) profiles.add('frontend');
  if (hasAny(cwd, ['src/api', 'cmd', 'internal'])) profiles.add('backend');
  if (hasAny(cwd, ['mobile', 'ios', 'android', 'pubspec.yaml'])) profiles.add('mobile');
  if (hasAny(cwd, ['migrations', 'prisma', 'drizzle'])) profiles.add('db');

  const workflowsDir = path.join(cwd, '.github', 'workflows');
  const hasGitHubWorkflows =
    fs.existsSync(workflowsDir) && fs.readdirSync(workflowsDir).some((f) => !f.startsWith('.'));
  const hasCi = hasGitHubWorkflows || fs.existsSync(path.join(cwd, '.gitlab-ci.yml'));
  if (
    hasCi ||
    hasAny(cwd, [
      'Dockerfile',
      'docker-compose.yml',
      'compose.yaml',
      'infra',
      'k8s',
      'Chart.yaml',
      'main.tf',
      'terraform',
    ])
  ) {
    profiles.add('infra');
  }

  const e2eNames = [
    'playwright.config.ts',
    'playwright.config.js',
    'playwright.config.mjs',
    'cypress.config.ts',
    'cypress.config.js',
    'e2e',
  ];
  const hasE2e = ['.', 'src/web', 'frontend', 'app'].some((dir) =>
    hasAny(
      cwd,
      e2eNames.map((n) => path.join(dir, n)),
    ),
  );

  const docs = ['AGENTS.md', 'CLAUDE.md', 'docs/INDEX.md', 'README.md'].filter((d) => fs.existsSync(path.join(cwd, d)));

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

/**
 * Inspect repository stack, package manager, scripts, profiles, CI/E2E, and multi-repo child repos.
 */
export function inspectContext(cwd: string = process.cwd()): ContextSummary {
  const root = inspectSingleDir(cwd);
  const repos: ChildRepoSummary[] = [];

  if (fs.existsSync(cwd)) {
    for (const entry of fs.readdirSync(cwd, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const childDir = path.join(cwd, entry.name);
      if (!fs.existsSync(path.join(childDir, '.git'))) continue;
      const child = inspectSingleDir(childDir);
      repos.push({
        name: entry.name,
        path: entry.name,
        stacks: child.stacks,
        packageManager: child.packageManager,
        commands: child.commands,
        profiles: child.profiles,
        hasCi: child.hasCi,
        hasE2e: child.hasE2e,
      });
    }
  }

  repos.sort((a, b) => a.name.localeCompare(b.name));
  if (repos.length === 0) {
    return { mode: 'single-repo', ...root };
  }

  const allStacks = new Set(root.stacks);
  const allProfiles = new Set(root.profiles);
  for (const r of repos) {
    for (const s of r.stacks) allStacks.add(s);
    for (const p of r.profiles) allProfiles.add(p);
  }

  return {
    mode: 'multi-repo',
    stacks: [...allStacks].sort(),
    packageManager: root.packageManager,
    commands: root.commands,
    profiles: [...allProfiles].sort(),
    hasCi: root.hasCi || repos.some((r) => r.hasCi),
    hasE2e: root.hasE2e || repos.some((r) => r.hasE2e),
    docs: root.docs,
    repos,
  };
}
