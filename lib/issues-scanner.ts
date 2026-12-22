import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSpawnCommand } from './cli-discovery.js';
import { hasRunState, isPlainFile, readRunStateRolled } from './fs-utils.js';
import { createStyle, truncateAnsi } from './tui.js';

/** Strip terminal escape sequences and control characters so scanned text cannot drive the terminal. */
function sanitizeText(text: string): string {
  return text
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .trim();
}

export type IssueProvider = 'github' | 'gitlab' | 'local';

export interface IssueItem {
  repo: string;
  repoPath: string;
  provider: IssueProvider;
  remoteSlug?: string;
  id: string;
  number?: number;
  title: string;
  state: 'open' | 'closed';
  labels: string[];
  assignees: string[];
  milestone?: string;
  updatedAt?: string;
  url?: string;
  suggestedWorkflow: 'hotfix' | 'bugfix' | 'feature';
  suggestedSize: 'S' | 'M' | 'L';
}

export interface ScannedRepoStatus {
  repo: string;
  path: string;
  provider: IssueProvider;
  remoteSlug?: string;
  warning?: string;
}

export interface WorkspaceIssuesReport {
  mode: 'single-repo' | 'multi-repo';
  cwd: string;
  reposScanned: ScannedRepoStatus[];
  issues: IssueItem[];
}

export type IssueCommandRunner = (
  command: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
) => { status: number | null; stdout: string; stderr: string };

export interface ScanIssuesOptions {
  repo?: string;
  label?: string;
  milestone?: string;
  assignee?: string;
  search?: string;
  state?: 'open' | 'closed' | 'all';
  limit?: number;
  includeLocalTasks?: boolean;
  timeoutMs?: number;
  commandRunner?: IssueCommandRunner;
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'vendor', 'backups', 'legacy', 'target', 'coverage']);

/**
 * Parse a git remote URL (SSH or HTTPS) into `{ provider, host, slug }`.
 */
export function parseGitRemoteUrl(
  remoteUrl: string,
): { provider: 'github' | 'gitlab' | 'other'; host: string; slug: string } | null {
  const raw = remoteUrl.trim();
  if (!raw) return null;

  let host = '';
  let slug = '';

  const sshUrl = /^ssh:\/\/(?:[^@/]+@)?([^:/]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(raw);
  const sshMatch = sshUrl ?? /^git@([^:/]+):(.+?)(?:\.git)?\/?$/i.exec(raw);
  if (sshMatch?.[1] && sshMatch[2]) {
    host = sshMatch[1].toLowerCase();
    slug = sshMatch[2];
  } else {
    const httpsMatch = /^https?:\/\/(?:[^@]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/i.exec(raw);
    if (httpsMatch?.[1] && httpsMatch[2]) {
      host = httpsMatch[1].toLowerCase();
      slug = httpsMatch[2];
    }
  }

  if (!host || !slug.includes('/')) return null;

  // Credentials are only sent to hosts whose first DNS label (or whole name) is the provider,
  // never to an arbitrary host that merely contains the word.
  const provider: 'github' | 'gitlab' | 'other' = /^(?:[^.]+\.)?github\.com$|^github\./.test(host)
    ? 'github'
    : /^(?:[^.]+\.)?gitlab\.com$|^gitlab\./.test(host)
      ? 'gitlab'
      : 'other';

  return { provider, host, slug };
}

/** Strip userinfo (user:token@) from a remote URL before it is shown or logged. */
function redactRemoteUrl(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/\s]*@/i, '$1***@');
}

function defaultIssueCommandRunner(
  command: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
): { status: number | null; stdout: string; stderr: string } {
  const resolved = resolveSpawnCommand(command, args, opts.env);
  const res = spawnSync(resolved.command, resolved.args, {
    cwd: opts.cwd,
    ...(opts.env ? { env: opts.env } : {}),
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    encoding: 'utf8',
    timeout: opts.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: res.error ? (res.status ?? 1) || 1 : res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? (res.error ? res.error.message : ''),
  };
}

function inferWorkflowAndSize(
  title: string,
  labels: string[],
): { suggestedWorkflow: 'hotfix' | 'bugfix' | 'feature'; suggestedSize: 'S' | 'M' | 'L' } {
  const joined = `${title} ${labels.join(' ')}`.toLowerCase();

  const suggestedWorkflow: 'hotfix' | 'bugfix' | 'feature' =
    /\b(?:hotfix|sev1|sev-1|incident|outage|p0|critical)\b/.test(joined)
      ? 'hotfix'
      : /\b(?:bug|fix|regression|crash|error|defect|broken)\b/.test(joined)
        ? 'bugfix'
        : 'feature';

  const suggestedSize: 'S' | 'M' | 'L' =
    /\b(?:size[:/\s-]*l|epic|rfc|architecture|migration|multi-repo|rewrite|large)\b/.test(joined)
      ? 'L'
      : /\b(?:size[:/\s-]*s|typo|chore|docs|copy|bump|nit|small)\b/.test(joined)
        ? 'S'
        : 'M';

  return { suggestedWorkflow, suggestedSize };
}

function readGitRemoteOrigin(repoDir: string): string | null {
  try {
    const out = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function discoverGitRepos(
  cwd: string,
  repoFilter?: string,
): { mode: 'single-repo' | 'multi-repo'; dirs: Array<{ name: string; dir: string }> } {
  const rootDir = path.resolve(cwd);
  const childRepos: Array<{ name: string; dir: string }> = [];

  if (fs.existsSync(rootDir)) {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const candidate = path.join(rootDir, entry.name);
      if (fs.existsSync(path.join(candidate, '.git'))) {
        childRepos.push({ name: entry.name, dir: candidate });
      }
    }
  }
  childRepos.sort((a, b) => a.name.localeCompare(b.name));

  const rootHasGit = fs.existsSync(path.join(rootDir, '.git'));
  if (childRepos.length > 0) {
    const all = rootHasGit ? [{ name: path.basename(rootDir) || 'root', dir: rootDir }, ...childRepos] : childRepos;
    const filtered = repoFilter
      ? all.filter((r) => r.name === repoFilter || (repoFilter === '.' && r.dir === rootDir))
      : all;
    if (repoFilter && filtered.length === 0) {
      throw new Error(`Repository "${repoFilter}" not found under ${rootDir}`);
    }
    return { mode: 'multi-repo', dirs: filtered };
  }

  const singleName = path.basename(rootDir) || 'root';
  if (repoFilter && repoFilter !== '.' && repoFilter !== singleName) {
    throw new Error(`Repository "${repoFilter}" not found at ${rootDir}`);
  }
  return { mode: 'single-repo', dirs: [{ name: singleName, dir: rootDir }] };
}

function collectLocalTaskItems(repoName: string, repoDir: string, stateFilter: 'open' | 'closed' | 'all'): IssueItem[] {
  const tasksRoot = path.join(repoDir, '.claude', 'tasks');
  if (!fs.existsSync(tasksRoot)) return [];

  const items: IssueItem[] = [];
  for (const entry of fs.readdirSync(tasksRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const slug = entry.name;
    const taskDir = path.join(tasksRoot, slug);
    const runPath = path.join(taskDir, 'run.json');
    const planPath = path.join(taskDir, 'plan.md');

    let workflow: 'hotfix' | 'bugfix' | 'feature' = 'feature';
    let isDone = false;
    let updatedAt: string | undefined;

    let runPathExists = false;
    try {
      fs.lstatSync(runPath);
      runPathExists = true;
    } catch {
      runPathExists = false;
    }
    const runIsPlain = runPathExists && isPlainFile(runPath);
    if (runIsPlain || (!runPathExists && hasRunState(taskDir))) {
      try {
        const raw = readRunStateRolled<{
          workflow?: string;
          steps?: Record<string, { status?: string }>;
          rev?: number;
        }>(taskDir, { plainFilesOnly: true });
        if (raw.workflow === 'hotfix' || raw.workflow === 'bugfix' || raw.workflow === 'feature') {
          workflow = raw.workflow;
        }
        const vals = Object.values(raw.steps ?? {});
        isDone = vals.length > 0 && vals.every((s) => s.status === 'done' || s.status === 'skipped');
        if (isPlainFile(runPath)) updatedAt = fs.statSync(runPath).mtime.toISOString();
      } catch {
        // ignore invalid run.json
      }
    }

    let title = `Local task: ${slug}`;
    if (isPlainFile(planPath)) {
      try {
        const firstHeading = fs
          .readFileSync(planPath, 'utf8')
          .split(/\r?\n/)
          .find((l) => l.trim().startsWith('#'));
        if (firstHeading) {
          title = sanitizeText(firstHeading.replace(/^#+\s*/, ''));
        }
        if (!updatedAt) updatedAt = fs.statSync(planPath).mtime.toISOString();
      } catch {
        // ignore unreadable plan.md
      }
    } else if (!fs.existsSync(runPath)) {
      continue;
    }

    const itemState: 'open' | 'closed' = isDone ? 'closed' : 'open';
    if (stateFilter !== 'all' && itemState !== stateFilter) continue;

    items.push({
      repo: repoName,
      repoPath: repoDir,
      provider: 'local',
      id: slug,
      title,
      state: itemState,
      labels: ['local-task'],
      assignees: [],
      ...(updatedAt ? { updatedAt } : {}),
      suggestedWorkflow: workflow,
      suggestedSize: 'M',
    });
  }
  return items;
}

function parseGitHubIssuesJson(raw: string, repoName: string, repoDir: string, remoteSlug: string): IssueItem[] {
  const parsed = JSON.parse(raw) as Array<{
    number?: number;
    title?: string;
    state?: string;
    labels?: Array<string | { name?: string }>;
    assignees?: Array<string | { login?: string }>;
    milestone?: { title?: string } | null;
    updatedAt?: string;
    url?: string;
  }>;
  if (!Array.isArray(parsed)) throw new Error('expected a JSON array');

  return parsed.map((row) => {
    if (!row || typeof row !== 'object' || typeof row.number !== 'number') throw new Error('malformed issue row');
    const num = typeof row.number === 'number' ? row.number : 0;
    const title = typeof row.title === 'string' ? sanitizeText(row.title) : '';
    const labels = (row.labels ?? []).map((l) => (typeof l === 'string' ? l : (l?.name ?? ''))).filter(Boolean);
    const assignees = (row.assignees ?? []).map((a) => (typeof a === 'string' ? a : (a?.login ?? ''))).filter(Boolean);
    const state: 'open' | 'closed' = String(row.state ?? 'OPEN').toLowerCase() === 'closed' ? 'closed' : 'open';
    const { suggestedWorkflow, suggestedSize } = inferWorkflowAndSize(title, labels);
    return {
      repo: repoName,
      repoPath: repoDir,
      provider: 'github',
      remoteSlug,
      id: `#${num}`,
      number: num,
      title,
      state,
      labels,
      assignees,
      ...(row.milestone?.title ? { milestone: row.milestone.title } : {}),
      ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
      ...(row.url ? { url: row.url } : {}),
      suggestedWorkflow,
      suggestedSize,
    };
  });
}

function parseGitLabIssuesJson(raw: string, repoName: string, repoDir: string, remoteSlug: string): IssueItem[] {
  const parsed = JSON.parse(raw) as Array<{
    iid?: number;
    title?: string;
    state?: string;
    labels?: string[];
    assignees?: Array<{ username?: string }>;
    milestone?: { title?: string } | null;
    updated_at?: string;
    web_url?: string;
  }>;
  if (!Array.isArray(parsed)) throw new Error('expected a JSON array');

  return parsed.map((row) => {
    if (!row || typeof row !== 'object' || typeof row.iid !== 'number') throw new Error('malformed issue row');
    const num = typeof row.iid === 'number' ? row.iid : 0;
    const title = typeof row.title === 'string' ? sanitizeText(row.title) : '';
    const labels = Array.isArray(row.labels) ? row.labels.filter((l): l is string => typeof l === 'string') : [];
    const assignees = (row.assignees ?? []).map((a) => a?.username ?? '').filter(Boolean);
    const state: 'open' | 'closed' = String(row.state ?? 'opened').toLowerCase() === 'closed' ? 'closed' : 'open';
    const { suggestedWorkflow, suggestedSize } = inferWorkflowAndSize(title, labels);
    return {
      repo: repoName,
      repoPath: repoDir,
      provider: 'gitlab',
      remoteSlug,
      id: `#${num}`,
      number: num,
      title,
      state,
      labels,
      assignees,
      ...(row.milestone?.title ? { milestone: row.milestone.title } : {}),
      ...(row.updated_at ? { updatedAt: row.updated_at } : {}),
      ...(row.web_url ? { url: row.web_url } : {}),
      suggestedWorkflow,
      suggestedSize,
    };
  });
}

/**
 * Scan open/closed GitHub (`gh`), GitLab (`glab`), and local SDLC issues across a single project or multi-repo root folder.
 */
export function scanWorkspaceIssues(cwd: string = process.cwd(), opts: ScanIssuesOptions = {}): WorkspaceIssuesReport {
  const rootDir = path.resolve(cwd);
  const stateFilter = opts.state ?? 'open';
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  const includeLocal = opts.includeLocalTasks ?? true;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const runner = opts.commandRunner ?? defaultIssueCommandRunner;

  const { mode, dirs } = discoverGitRepos(rootDir, opts.repo);
  const reposScanned: ScannedRepoStatus[] = [];
  const allIssues: IssueItem[] = [];

  for (const target of dirs) {
    const originUrl = readGitRemoteOrigin(target.dir);
    const parsedRemote = originUrl ? parseGitRemoteUrl(originUrl) : null;

    if (parsedRemote?.provider === 'github') {
      const args = [
        'issue',
        'list',
        '-R',
        parsedRemote.slug,
        '--state',
        stateFilter,
        '--limit',
        String(limit),
        '--json',
        'number,title,state,labels,assignees,milestone,updatedAt,url',
      ];
      if (opts.label) args.push('--label', opts.label);
      if (opts.milestone) args.push('--milestone', opts.milestone);
      if (opts.assignee) args.push('--assignee', opts.assignee);
      if (opts.search) args.push('--search', opts.search);

      const env = parsedRemote.host !== 'github.com' ? { ...process.env, GH_HOST: parsedRemote.host } : undefined;
      const res = runner('gh', args, { cwd: target.dir, ...(env ? { env } : {}), timeoutMs });

      if (res.status === 0) {
        try {
          const ghIssues = parseGitHubIssuesJson(res.stdout, target.name, target.dir, parsedRemote.slug);
          allIssues.push(...ghIssues);
          reposScanned.push({
            repo: target.name,
            path: target.dir,
            provider: 'github',
            remoteSlug: parsedRemote.slug,
          });
        } catch {
          reposScanned.push({
            repo: target.name,
            path: target.dir,
            provider: 'github',
            remoteSlug: parsedRemote.slug,
            warning: 'Failed to parse JSON output from `gh issue list`',
          });
        }
      } else {
        const firstErr = res.stderr.trim().split(/\r?\n/)[0] || `gh exited with status ${res.status ?? 1}`;
        reposScanned.push({
          repo: target.name,
          path: target.dir,
          provider: 'github',
          remoteSlug: parsedRemote.slug,
          warning: firstErr,
        });
      }
    } else if (parsedRemote?.provider === 'gitlab') {
      const args = ['issue', 'list', '-R', parsedRemote.slug, '-O', 'json', '--per-page', String(limit)];
      if (stateFilter === 'closed') args.push('--closed');
      else if (stateFilter === 'all') args.push('--all');
      if (opts.label) args.push('--label', opts.label);
      if (opts.milestone) args.push('--milestone', opts.milestone);
      if (opts.assignee) args.push('--assignee', opts.assignee);
      if (opts.search) args.push('--search', opts.search);

      const env = parsedRemote.host !== 'gitlab.com' ? { ...process.env, GITLAB_HOST: parsedRemote.host } : undefined;
      const res = runner('glab', args, { cwd: target.dir, ...(env ? { env } : {}), timeoutMs });

      if (res.status === 0) {
        try {
          const glIssues = parseGitLabIssuesJson(res.stdout, target.name, target.dir, parsedRemote.slug);
          allIssues.push(...glIssues);
          reposScanned.push({
            repo: target.name,
            path: target.dir,
            provider: 'gitlab',
            remoteSlug: parsedRemote.slug,
          });
        } catch {
          reposScanned.push({
            repo: target.name,
            path: target.dir,
            provider: 'gitlab',
            remoteSlug: parsedRemote.slug,
            warning: 'Failed to parse JSON output from `glab issue list`',
          });
        }
      } else {
        const firstErr = res.stderr.trim().split(/\r?\n/)[0] || `glab exited with status ${res.status ?? 1}`;
        reposScanned.push({
          repo: target.name,
          path: target.dir,
          provider: 'gitlab',
          remoteSlug: parsedRemote.slug,
          warning: firstErr,
        });
      }
    } else {
      reposScanned.push({
        repo: target.name,
        path: target.dir,
        provider: 'local',
        ...(originUrl
          ? { warning: `Unsupported remote tracker (${redactRemoteUrl(originUrl)}); showing local tasks only` }
          : {}),
      });
    }

    if (includeLocal) {
      const localItems = collectLocalTaskItems(target.name, target.dir, stateFilter).filter((item) => {
        if (opts.label && !item.labels.includes(opts.label)) return false;
        if (opts.search && !item.title.toLowerCase().includes(opts.search.toLowerCase())) return false;
        return true;
      });
      allIssues.push(...localItems);
    }
  }

  // Also include umbrella root local tasks if in multi-repo mode without root `.git`
  if (includeLocal && mode === 'multi-repo' && !opts.repo && !fs.existsSync(path.join(rootDir, '.git'))) {
    allIssues.push(...collectLocalTaskItems(path.basename(rootDir) || 'workspace', rootDir, stateFilter));
  }

  const wfPriority: Record<IssueItem['suggestedWorkflow'], number> = { hotfix: 0, bugfix: 1, feature: 2 };
  allIssues.sort((a, b) => {
    const prio = wfPriority[a.suggestedWorkflow] - wfPriority[b.suggestedWorkflow];
    if (prio !== 0) return prio;
    if (a.repo !== b.repo) return a.repo.localeCompare(b.repo);
    return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
  });

  return {
    mode,
    cwd: rootDir,
    reposScanned,
    issues: allIssues,
  };
}

/**
 * Format `WorkspaceIssuesReport` into a concise terminal table grouped across single or multi-repo projects.
 */
export function formatIssuesReport(report: WorkspaceIssuesReport, color = false): string {
  const st = createStyle(color);
  const lines: string[] = [
    `${st.bold('Workspace Issues')} — ${report.mode} · ${report.reposScanned.length} repo(s) · ${report.issues.length} issue(s)`,
  ];

  for (const r of report.reposScanned) {
    if (r.warning) {
      lines.push(`  ${st.yellow('[WARN]')} ${r.repo}: ${r.warning}`);
    }
  }

  if (report.issues.length === 0) {
    lines.push(`  ${st.dim('No matching issues found.')}`);
    return lines.join('\n');
  }

  lines.push('');
  const repoCol = Math.min(20, Math.max(...report.issues.map((i) => i.repo.length), 6)) + 2;
  const idCol = Math.min(16, Math.max(...report.issues.map((i) => i.id.length), 4)) + 2;

  for (const item of report.issues) {
    const wfTag =
      item.suggestedWorkflow === 'hotfix'
        ? st.red('[hotfix] ')
        : item.suggestedWorkflow === 'bugfix'
          ? st.yellow('[bugfix] ')
          : st.cyan('[feature]');
    const sizeTag = st.dim(`[${item.suggestedSize}]`);
    const labelStr = item.labels.length > 0 ? st.dim(` (${item.labels.slice(0, 3).join(', ')})`) : '';
    const titleShort = truncateAnsi(item.title, 58);
    lines.push(
      `  ${st.bold(item.repo.slice(0, repoCol - 2).padEnd(repoCol))}${item.id.slice(0, idCol - 2).padEnd(idCol)}${wfTag} ${sizeTag} ${titleShort}${labelStr}`,
    );
  }

  return lines.join('\n');
}
