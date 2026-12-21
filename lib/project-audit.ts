import fs from 'node:fs';
import path from 'node:path';
import { type ChildRepoSummary, inspectContext } from './context-inspector.js';
import { createStyle } from './tui.js';

export type AuditSeverity = 'P0' | 'P1' | 'P2';
export type AuditCategory = 'security' | 'ci-cd' | 'quality' | 'docs' | 'database' | 'infra';

export interface AuditFinding {
  severity: AuditSeverity;
  category: AuditCategory;
  repo: string;
  message: string;
  path?: string;
  line?: number;
  fix: string;
}

export interface RepoAuditReport {
  repo: string;
  path: string;
  stacks: string[];
  profiles: string[];
  score: number;
  grade: 'A' | 'B' | 'C' | 'D';
  findings: AuditFinding[];
}

export interface WorkspaceAuditReport {
  mode: 'single-repo' | 'multi-repo';
  cwd: string;
  score: number;
  grade: 'A' | 'B' | 'C' | 'D';
  counts: { p0: number; p1: number; p2: number };
  repos: RepoAuditReport[];
}

const SKIP_WALK_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'vendor',
  '.next',
  '.nuxt',
  '.output',
  'coverage',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.claude',
  '.sdlc',
]);

const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp4',
  '.mp3',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.sqlite',
  '.db',
  '.lockb',
]);

const SECRET_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'Private key header', re: new RegExp(['-----BEGIN', '(?:[A-Z0-9]+ )?PRIVATE KEY-----'].join(' ')) },
  { label: 'GitHub PAT', re: new RegExp('\\bgh' + 'p_[A-Za-z0-9]{36}\\b') },
  { label: 'AWS access key ID', re: new RegExp('\\bAK' + 'IA[0-9A-Z]{16}\\b') },
  { label: 'API secret key', re: /\bsk-(?:live|proj)-[A-Za-z0-9_-]{20,}\b/ },
  { label: 'npm access token', re: new RegExp('\\bnp' + 'm_[A-Za-z0-9]{36}\\b') },
  { label: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
];

const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|spec)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.go$|^test_.*\.py$/i;
const MIGRATION_DIR_RE = /(?:^|\/)(?:migrations|prisma\/migrations|drizzle|db\/migrate)(?:\/|$)/i;
const DESTRUCTIVE_SQL_RE = /\b(?:DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE(?:\s+TABLE)?\s+(?:ONLY\s+)?[\w"`.]+)/i;
// Rollback migrations drop what the forward migration added.
const ROLLBACK_MIGRATION_RE = /\.down\.(?:sql|ts|js)$|(?:^|\/)down\//i;
const SAFE_MIGRATION_COMMENT_RE =
  /sdlc-safe|(?<!non[- ])(?<!not )expand-contract|(?<!non[- ])(?<!not )(?<!in)backward-compatible/i;
const UNPINNED_PIPE_SH_RE = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/i;
const LATEST_IMAGE_RE = /(?:^\s*FROM\s+[^\s:#]+:latest\b|image:\s*['"]?[^\s'":#]+:latest\b)/im;

function scoreToGrade(score: number): 'A' | 'B' | 'C' | 'D' {
  if (score >= 90) return 'A';
  if (score >= 75) return 'B';
  if (score >= 60) return 'C';
  return 'D';
}

function computeRepoScore(findings: AuditFinding[]): number {
  let penalty = 0;
  for (const f of findings) {
    if (f.severity === 'P0') penalty += 25;
    else if (f.severity === 'P1') penalty += 10;
    else penalty += 4;
  }
  return Math.max(0, 100 - penalty);
}

function collectBoundedFiles(rootDir: string, maxFiles: number): string[] {
  const results: string[] = [];
  const walk = (dir: string): void => {
    if (results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (SKIP_WALK_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!BINARY_EXTS.has(ext)) {
          results.push(path.relative(rootDir, full).split(path.sep).join('/'));
        }
      }
    }
  };
  walk(rootDir);
  return results;
}

/** True when the last matching rule in `.gitignore` ignores `file` (supports `*`, `!`, leading `/` and `**\/`). */
function gitignoreCoversEnv(gitignoreText: string, file = '.env'): boolean {
  let covered = false;
  for (const raw of gitignoreText.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    line = line.replace(/^\*\*\//, '').replace(/^\//, '');
    const re = new RegExp(
      `^${line
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')}$`,
    );
    if (re.test(file)) covered = !negate;
  }
  return covered;
}

function auditSingleRepo(
  repoName: string,
  repoDir: string,
  meta: {
    stacks: string[];
    profiles: string[];
    commands: { build?: string; lint?: string; typecheck?: string; test?: string };
    hasCi: boolean;
    hasE2e: boolean;
  },
  maxFiles: number,
  stateIgnoredByRoot: boolean,
): RepoAuditReport {
  const findings: AuditFinding[] = [];
  const files = collectBoundedFiles(repoDir, maxFiles);
  const isCodeRepo = meta.stacks.length > 0 || files.length > 0;

  // 1. .gitignore & .env exposure
  const gitignorePath = path.join(repoDir, '.gitignore');
  const hasGitignore = fs.existsSync(gitignorePath);
  const gitignoreText = hasGitignore ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const envFiles = ['.env', '.env.local', '.env.production', '.env.development'].filter(
    (f) => fs.existsSync(path.join(repoDir, f)) && !f.endsWith('.example'),
  );
  const uncoveredEnv = envFiles.filter((f) => !gitignoreCoversEnv(gitignoreText, f));
  if (uncoveredEnv.length > 0) {
    findings.push({
      severity: 'P0',
      category: 'security',
      repo: repoName,
      path: uncoveredEnv[0],
      message: `Environment file (${uncoveredEnv.join(', ')}) exists without a matching .env rule in .gitignore`,
      fix: 'Add `.env` and `.env.*` to `.gitignore` and remove any tracked `.env` from git history.',
    });
  }
  if (isCodeRepo && !stateIgnoredByRoot && (!hasGitignore || !gitignoreText.includes('.claude/tasks'))) {
    findings.push({
      severity: 'P2',
      category: 'docs',
      repo: repoName,
      path: '.gitignore',
      message: 'Missing SDLC state exclusions (`.claude/tasks/`, `.claude/HANDOFF.md`) in `.gitignore`',
      fix: 'Run `npx sdlc-kit --project` to append safe SDLC ignore rules.',
    });
  }

  // 2. Docs & agent instruction bloat
  if (isCodeRepo && !fs.existsSync(path.join(repoDir, 'README.md'))) {
    findings.push({
      severity: 'P2',
      category: 'docs',
      repo: repoName,
      message: 'Missing `README.md` with setup, architecture, and test commands',
      fix: 'Add a concise `README.md` documenting stack, setup, and verification commands.',
    });
  }
  for (const agentDoc of ['AGENTS.md', 'CLAUDE.md']) {
    const p = path.join(repoDir, agentDoc);
    if (fs.existsSync(p)) {
      const size = fs.statSync(p).size;
      if (size > 4096) {
        findings.push({
          severity: 'P2',
          category: 'docs',
          repo: repoName,
          path: agentDoc,
          message: `\`${agentDoc}\` is ${size} bytes (>4 KB token budget); oversized instructions burn context on every turn`,
          fix: `Trim \`${agentDoc}\` under 4 KB and move deep guides to on-demand \`docs/\` linked from \`docs/INDEX.md\`.`,
        });
      }
    }
  }

  // 3. CI/CD, tests, lint/typecheck, lockfiles, E2E
  if (
    isCodeRepo &&
    !meta.hasCi &&
    !fs.existsSync(path.join(repoDir, 'Jenkinsfile')) &&
    !fs.existsSync(path.join(repoDir, '.circleci', 'config.yml'))
  ) {
    findings.push({
      severity: 'P1',
      category: 'ci-cd',
      repo: repoName,
      message: 'No CI pipeline detected (`.github/workflows/`, `.gitlab-ci.yml`, `Jenkinsfile`, or CircleCI)',
      fix: 'Add a CI PR gate running lint, typecheck, tests, and secret/dependency audit.',
    });
  }

  const hasTestFiles = files.some((f) => TEST_FILE_RE.test(f));
  if (meta.stacks.length > 0 && !meta.commands.test && !hasTestFiles) {
    findings.push({
      severity: 'P1',
      category: 'quality',
      repo: repoName,
      message: 'No automated test script or test files detected',
      fix: 'Add unit/integration tests and expose a standard `test` command.',
    });
  }

  const hasLintConfig = [
    'biome.json',
    'biome.jsonc',
    '.eslintrc',
    '.eslintrc.js',
    '.eslintrc.json',
    'eslint.config.js',
    'eslint.config.mjs',
    '.golangci.yml',
    '.golangci.yaml',
    'ruff.toml',
    'rustfmt.toml',
  ].some((c) => fs.existsSync(path.join(repoDir, c)));
  if (meta.stacks.length > 0 && !meta.commands.lint && !meta.commands.typecheck && !hasLintConfig) {
    findings.push({
      severity: 'P2',
      category: 'quality',
      repo: repoName,
      message: 'No lint or typecheck gate configured',
      fix: 'Add a fast linter/typechecker (`biome`, `eslint`, `tsc --noEmit`, `golangci-lint`, or `ruff`).',
    });
  }

  if (fs.existsSync(path.join(repoDir, 'package.json'))) {
    const lockfiles = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'].filter((l) =>
      fs.existsSync(path.join(repoDir, l)),
    );
    if (lockfiles.length === 0) {
      findings.push({
        severity: 'P2',
        category: 'quality',
        repo: repoName,
        path: 'package.json',
        message: 'Node project has `package.json` without a committed lockfile',
        fix: 'Commit a single lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, or `bun.lock`) for reproducible builds.',
      });
    } else if (lockfiles.length > 1) {
      findings.push({
        severity: 'P2',
        category: 'quality',
        repo: repoName,
        path: lockfiles[1],
        message: `Multiple conflicting Node lockfiles present (${lockfiles.join(', ')})`,
        fix: 'Keep only one package manager lockfile and delete the others.',
      });
    }
  }

  if (meta.profiles.includes('frontend') && !meta.hasE2e) {
    findings.push({
      severity: 'P2',
      category: 'quality',
      repo: repoName,
      message: 'Frontend profile detected without CLI E2E test configuration (`playwright` / `cypress` / `e2e/`)',
      fix: 'Add critical-path CLI E2E smoke coverage (e.g. Playwright `--reporter=line`).',
    });
  }

  // 4. Static file scan: secrets, destructive SQL migrations, container/CI hygiene
  for (const rel of files) {
    if (rel.endsWith('.env.example') || rel.endsWith('.env.sample') || rel.endsWith('.env.template')) continue;
    const abs = path.join(repoDir, rel);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (stat.size > 512 * 1024) continue;
    let content: string;
    try {
      content = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }

    // Secret scan (redacted — never emit matched token value!)
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx] ?? '';
      for (const pat of SECRET_PATTERNS) {
        if (pat.re.test(lineText)) {
          findings.push({
            severity: 'P0',
            category: 'security',
            repo: repoName,
            path: rel,
            line: idx + 1,
            message: `${pat.label} pattern detected (value redacted)`,
            fix: 'Rotate the credential immediately, load it from secret manager / env vars, and purge it from git history.',
          });
          break;
        }
      }
    }

    // Migration destructive SQL check
    if (MIGRATION_DIR_RE.test(rel) && /\.(?:sql|ts|js)$/i.test(rel) && !ROLLBACK_MIGRATION_RE.test(rel)) {
      if (DESTRUCTIVE_SQL_RE.test(content) && !SAFE_MIGRATION_COMMENT_RE.test(content)) {
        findings.push({
          severity: 'P1',
          category: 'database',
          repo: repoName,
          path: rel,
          message:
            'Destructive migration statement (`DROP TABLE`/`DROP COLUMN`/`TRUNCATE`) without Expand-Contract note',
          fix: 'Split into Expand -> Backfill/Switch -> Contract releases (or annotate `-- sdlc-safe` if verified).',
        });
      }
    }

    // Dockerfile / compose / workflow checks
    const isInfraFile =
      /(?:^|\/)Dockerfile(?:\.[^/]+)?$/i.test(rel) ||
      /(?:^|\/)(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i.test(rel) ||
      /^\.github\/workflows\/.*\.ya?ml$/i.test(rel) ||
      rel === '.gitlab-ci.yml';
    if (isInfraFile) {
      if (UNPINNED_PIPE_SH_RE.test(content)) {
        findings.push({
          severity: 'P1',
          category: 'infra',
          repo: repoName,
          path: rel,
          message: 'Unverified remote script piped directly to shell (`curl/wget ... | sh`)',
          fix: 'Download to a file, verify SHA-256 checksum or signature, then execute.',
        });
      }
      if (LATEST_IMAGE_RE.test(content)) {
        findings.push({
          severity: 'P2',
          category: 'infra',
          repo: repoName,
          path: rel,
          message: 'Mutable `:latest` container image tag detected',
          fix: 'Pin container images to an explicit version tag or `@sha256:...` digest.',
        });
      }
    }
  }

  const order: Record<AuditSeverity, number> = { P0: 0, P1: 1, P2: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  const score = computeRepoScore(findings);

  return {
    repo: repoName,
    path: repoDir,
    stacks: meta.stacks,
    profiles: meta.profiles,
    score,
    grade: scoreToGrade(score),
    findings,
  };
}

/**
 * Audit an existing single repository or a multi-repo root directory for SDLC readiness, security, CI/CD, and hygiene.
 */
export function auditWorkspace(
  cwd: string = process.cwd(),
  opts: { repo?: string; maxFilesPerRepo?: number } = {},
): WorkspaceAuditReport {
  const rootDir = path.resolve(cwd);
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`Audit target is not a directory: ${rootDir}`);
  }
  const maxFiles = opts.maxFilesPerRepo ?? 1500;
  const ctx = inspectContext(rootDir);

  const repoTargets: Array<{
    name: string;
    dir: string;
    meta: ChildRepoSummary | Omit<typeof ctx, 'mode' | 'repos'>;
  }> = [];

  if (ctx.mode === 'multi-repo' && ctx.repos && ctx.repos.length > 0) {
    for (const child of ctx.repos) {
      if (opts.repo && child.name !== opts.repo) continue;
      repoTargets.push({
        name: child.name,
        dir: path.join(rootDir, child.path),
        meta: child,
      });
    }
    if (opts.repo && repoTargets.length === 0) {
      throw new Error(`Child repository "${opts.repo}" not found under ${rootDir}`);
    }
  } else {
    const repoName = path.basename(rootDir) || 'root';
    if (opts.repo && opts.repo !== '.' && opts.repo !== repoName) {
      throw new Error(`Repository "${opts.repo}" not found at ${rootDir}`);
    }
    repoTargets.push({ name: repoName, dir: rootDir, meta: ctx });
  }

  // Multi-repo run state lives in the umbrella root, so its .gitignore covers the child repos.
  const rootIgnore = path.join(rootDir, '.gitignore');
  const stateIgnoredByRoot =
    ctx.mode === 'multi-repo' &&
    fs.existsSync(rootIgnore) &&
    fs.readFileSync(rootIgnore, 'utf8').includes('.claude/tasks');
  const reports = repoTargets.map((t) => auditSingleRepo(t.name, t.dir, t.meta, maxFiles, stateIgnoredByRoot));
  const totalScore =
    reports.length === 0 ? 100 : Math.round(reports.reduce((acc, r) => acc + r.score, 0) / reports.length);

  let p0 = 0;
  let p1 = 0;
  let p2 = 0;
  for (const r of reports) {
    for (const f of r.findings) {
      if (f.severity === 'P0') p0 += 1;
      else if (f.severity === 'P1') p1 += 1;
      else p2 += 1;
    }
  }

  return {
    mode: ctx.mode,
    cwd: rootDir,
    score: totalScore,
    grade: scoreToGrade(totalScore),
    counts: { p0, p1, p2 },
    repos: reports,
  };
}

/**
 * Format a `WorkspaceAuditReport` into a concise human-readable summary and prioritized finding list.
 */
export function formatAuditReport(report: WorkspaceAuditReport, color = false): string {
  const st = createStyle(color);
  const gradeStyled =
    report.grade === 'A'
      ? st.green(`${report.score}/100 (${report.grade})`)
      : report.grade === 'B'
        ? st.cyan(`${report.score}/100 (${report.grade})`)
        : report.grade === 'C'
          ? st.yellow(`${report.score}/100 (${report.grade})`)
          : st.red(`${report.score}/100 (${report.grade})`);

  const lines: string[] = [
    `${st.bold('SDLC Project Audit')} — ${report.mode} · Score: ${gradeStyled} · P0: ${report.counts.p0}, P1: ${report.counts.p1}, P2: ${report.counts.p2}`,
  ];

  for (const r of report.repos) {
    const stackStr = r.stacks.length > 0 ? r.stacks.join(', ') : 'generic';
    lines.push('');
    lines.push(`  ${st.bold(r.repo)} [${stackStr}] — ${r.score}/100 (${r.grade})`);
    if (r.findings.length === 0) {
      lines.push(`    ${st.green('[OK]')} All SDLC readiness, security, and quality checks passed.`);
      continue;
    }
    for (const f of r.findings) {
      const badge = f.severity === 'P0' ? st.red('[P0]') : f.severity === 'P1' ? st.yellow('[P1]') : st.dim('[P2]');
      const loc = f.path ? ` (${f.path}${f.line ? `:${f.line}` : ''})` : '';
      lines.push(`    ${badge} ${f.category}${loc}: ${f.message}`);
      lines.push(`         ${st.dim(`Fix: ${f.fix}`)}`);
    }
  }

  return lines.join('\n');
}
