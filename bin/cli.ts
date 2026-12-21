#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAppShell } from '../lib/app-shell.js';
import { checkRun, loadRoster } from '../lib/check-run.js';
import { inspectContext } from '../lib/context-inspector.js';
import { DEFAULT_PACKAGE_ROOT, parseArgs, runDoctor, runInstall } from '../lib/installer.js';
import { formatIssuesReport, scanWorkspaceIssues } from '../lib/issues-scanner.js';
import { startMcpServer } from '../lib/mcp-server.js';
import { auditWorkspace, formatAuditReport } from '../lib/project-audit.js';
import {
  approveGate,
  assertTargetRepo,
  cleanRoleWorktrees,
  collectRunStats,
  getRunStatus,
  initRun,
  prepareStep,
  rerunFromStep,
  resolveRoleRepoDir,
  runStepAsync,
  runUntilGate,
  setupRoleWorktree,
  verifyOwnedPaths,
} from '../lib/run-engine.js';
import { detectClisWithModels, runSlashPalette, runTeamSetup, SetupCancelledError } from '../lib/team-setup.js';
import { formatTokenBaseline, measureTokenBaseline } from '../lib/token-baseline.js';
import { isInteractiveTty, tuiSelect } from '../lib/tui.js';

const HELP_TEXT = `sdlc-kit — SDLC skills, slash commands & multi-agent orchestrator protocol

Usage:
  sdlc                              Launch interactive SDLC App CLI (also sdlc-kit in TTY)
  npx sdlc-kit --install [options]  Run installer directly (auto-runs in non-TTY)
  npx github:sumitroajiprabowo/sdlc-kit [options]

Targets (auto-detected if omitted):
  --claude            Install skills, 13 slash commands & 2 subagents to ~/.claude/
  --codex             Install skills to ~/.agents/skills/ and 13 $sdlc-* skills to ~/.codex/skills/
  --antigravity       Install skills to ~/.agents/skills/ and 13 /sdlc-* skills to ~/.gemini/config/skills/
  --cursor            Install skills & commands to ~/.cursor/
  --opencode          Install skills to ~/.agents/skills/ and commands to ~/.config/opencode/commands/
  --copilot           Install skills to ~/.agents/skills/ and commands to ~/.copilot/commands/
  --gemini            Install skills to ~/.agents/skills/ and commands to ~/.gemini/commands/
  --local             Install a compact prompt (<800 tokens) to ~/.sdlc-kit/LOCAL_PROMPT.md
  --project           Scaffold docs/, PR template, AGENTS.md, CLAUDE.md bridge & .gitignore
  --all               Install to claude, codex, antigravity, cursor, opencode, copilot, gemini, and local

Options:
  --install           Run installer directly (auto-runs in non-TTY or when target flags are passed)
  --optimize          (With --claude) Add opusplan, 200k cap, tool search & statusline (ctx %, cost, tokens) to ~/.claude/settings.json (keeps your existing values)
  --doctor            Run a read-only health & token-efficiency audit
  --json              Output JSON for --doctor, audit, issues, stats, baseline, --check-run, or --run-status
  --no-orchestrator   Skip installing the multi-agent sdlc-orchestrator skill
  --dry-run           Preview planned changes without writing files
  --uninstall         Remove sdlc-kit managed files from selected targets (skips files you edited)
  --force             Overwrite/remove files even if they were not installed by sdlc-kit
  -h, --help          Show help
  -v, --version       Show version

Orchestration CLI:
  app     | --app                   Launch interactive SDLC App CLI (banner + live / commands)
  inspect | --inspect               Inspect current repo stack, scripts, profiles & CI/E2E
  audit   | --audit [dir]           Audit existing project or multi-repo workspace (--repo <name>, --json)
  issues  | --issues [dir]          List & triage GitHub/GitLab/local issues across repos (--repo, --label, --pick, --json)
  clis    | --detect-clis           Detect installed AI CLIs & available models as JSON
  team    | --setup-team [-p|-g]    Interactive wizard to configure team.json (--role, --no-probe, --dry-run, --force)
  refresh | /refresh [-p|-g]        Refresh detected CLIs, models & team.json (confirms overwrite)
  /       | commands                Show interactive slash command reference palette (English)
  doctor  | --doctor                Run read-only health & token-efficiency audit
  stats   | --stats                 Show cumulative tokens, cost & sendbacks (--json)
  baseline | --baseline              Measure always-loaded vs on-demand tokens of the kit (--json)
  mcp     | --mcp                   Start zero-dependency stdio MCP server (11 tools)
  --init-run <dir>                  Initialize orchestration workspace (--workflow <name>, --skip-role a,b, --repo <dir>)
  --prepare-step <dir> <step>       Record artifact baselines & build scoped step brief
  --run-step <dir> <step>           Execute a script, owner, panel, or agent step (--role, --force, --timeout <sec>)
  --run-all <dir>                   Run ready DAG waves in parallel until gate/completion
  --approve-gate <dir> <step>       Validate run & record user approval (approvedBy: user)
  --worktree-setup <dir>            Create/reuse role git worktree (--role <role>, --base <ref>, --repo <dir>)
  --worktree-clean <dir>            Remove managed role git worktrees (--repo <dir>)
  --check-paths <wt> --role <role>  Verify git diff stays in role paths (--base <ref>, --repo <dir>)
  --check-run <dir>                 Validate an orchestration run (run.json + board.md)
  --run-status <dir>                Print DAG status, ready steps, dissents & totals
  --rerun-from <dir> <step>         Reset step & downstream dependents (--from, --reason)
`;

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(rawArgs);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (parsed.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (parsed.version) {
    const pkg = JSON.parse(fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'package.json'), 'utf8'));
    console.log(pkg.version);
    return;
  }

  if (parsed.app || (rawArgs.length === 0 && isInteractiveTty())) {
    const code = await runAppShell({
      cwd: process.cwd(),
      homeDir: os.homedir(),
      packageRoot: DEFAULT_PACKAGE_ROOT,
    });
    if (code !== 0) process.exitCode = code;
    return;
  }

  if (parsed.slashPalette) {
    try {
      const picked = await runSlashPalette({ packageRoot: DEFAULT_PACKAGE_ROOT });
      if (!picked) return;
      if (picked.kind === 'workflow') {
        console.log(`${picked.command} — ${picked.description}`);
        if (picked.usage) console.log(`Usage: ${picked.usage}`);
        return;
      }
      if (picked.command === '/help') {
        process.stdout.write(HELP_TEXT);
        return;
      }
      if (picked.command === '/doctor') parsed.doctor = true;
      else if (picked.command === '/inspect') parsed.inspect = true;
      else if (picked.command === '/audit') parsed.audit = true;
      else if (picked.command === '/issues') parsed.issues = true;
      else if (picked.command === '/clis') parsed.detectClis = true;
      else if (picked.command === '/team') parsed.setupTeam = true;
      else if (picked.command === '/refresh') {
        parsed.setupTeam = true;
        parsed.refresh = true;
      }
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        process.exitCode = 130;
        return;
      }
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
  }

  if (parsed.mcp) {
    await startMcpServer({ cwd: process.cwd(), homeDir: os.homedir(), packageRoot: DEFAULT_PACKAGE_ROOT });
    return;
  }

  if (parsed.baseline) {
    const result = measureTokenBaseline();
    console.log(parsed.json ? JSON.stringify(result, null, 2) : formatTokenBaseline(result));
    return;
  }

  if (parsed.stats) {
    const stats = collectRunStats(process.cwd());
    if (parsed.json) {
      console.log(JSON.stringify(stats, null, 2));
      return;
    }
    console.log(
      `SDLC Stats: ${stats.totalRuns} run(s) (${stats.completedRuns} completed) · ${stats.totalInputTokens + stats.totalOutputTokens} tokens · $${stats.totalCostUsd.toFixed(4)} · ${stats.totalSendbacks} sendback(s)`,
    );
    for (const r of stats.runs) {
      console.log(
        `  - ${r.slug.padEnd(20)} [${r.workflow}] ${r.doneSteps}/${r.totalSteps} steps · $${r.costUsd.toFixed(4)}`,
      );
    }
    return;
  }

  if (parsed.doctor) {
    const report = runDoctor();
    if (parsed.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log('sdlc-kit --doctor');
    for (const c of report.checks) {
      console.log(`  [${c.level}] ${c.area}: ${c.message}`);
    }
    console.log(`Summary: ${report.okCount} ok, ${report.warnCount} warning(s)`);
    return;
  }

  if (parsed.inspect) {
    console.log(JSON.stringify(inspectContext(process.cwd()), null, 2));
    return;
  }

  if (parsed.audit !== undefined) {
    try {
      const targetDir = typeof parsed.audit === 'string' ? path.resolve(parsed.audit) : process.cwd();
      const report = auditWorkspace(targetDir, { ...(parsed.repo ? { repo: parsed.repo } : {}) });
      if (parsed.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatAuditReport(report, Boolean(process.stdout.isTTY)));
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.issues !== undefined) {
    try {
      const targetDir = typeof parsed.issues === 'string' ? path.resolve(parsed.issues) : process.cwd();
      const report = scanWorkspaceIssues(targetDir, {
        ...(parsed.repo ? { repo: parsed.repo } : {}),
        ...(parsed.label ? { label: parsed.label } : {}),
        ...(parsed.milestone ? { milestone: parsed.milestone } : {}),
        ...(parsed.assignee ? { assignee: parsed.assignee } : {}),
        ...(parsed.search ? { search: parsed.search } : {}),
        ...(parsed.state ? { state: parsed.state } : {}),
        ...(parsed.limit ? { limit: parsed.limit } : {}),
      });
      if (parsed.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(formatIssuesReport(report, Boolean(process.stdout.isTTY)));

      if (parsed.pick && report.issues.length > 0 && isInteractiveTty()) {
        const pickedIdx = await tuiSelect({
          title: 'Select issue to initialize run',
          options: report.issues.map((item, idx) => ({
            label: `${item.repo} ${item.id} — ${item.title}`,
            value: String(idx),
            hint: `[${item.suggestedWorkflow} · ${item.suggestedSize}]`,
          })),
        });
        const chosen = report.issues[Number.parseInt(pickedIdx, 10)];
        if (chosen) {
          const cleanId = chosen.id.replace(/^#/, 'issue-').replace(/[^a-zA-Z0-9_-]/g, '-');
          const slug = report.mode === 'multi-repo' ? `${chosen.repo}-${cleanId}` : cleanId;
          const taskDir = path.join(targetDir, '.claude', 'tasks', slug);
          const initRes = initRun(taskDir, chosen.suggestedWorkflow, { cwd: targetDir });
          console.log(`Initialized ${initRes.workflow} run "${slug}" at ${initRes.runPath}`);
        }
      }
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        process.exitCode = 130;
        return;
      }
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.detectClis) {
    console.log(JSON.stringify({ clis: detectClisWithModels() }, null, 2));
    return;
  }

  if (parsed.setupTeam) {
    try {
      const scope = parsed.global ? 'global' : parsed.targets.includes('project') ? 'project' : undefined;
      await runTeamSetup({
        cwd: process.cwd(),
        homeDir: os.homedir(),
        ...(scope ? { scope } : {}),
        ...(parsed.role ? { role: parsed.role } : {}),
        probe: !parsed.noProbe,
        dryRun: parsed.dryRun,
        force: parsed.force,
        refresh: Boolean(parsed.refresh),
      });
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        process.exitCode = 130;
        return;
      }
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.initRun) {
    try {
      const res = initRun(path.resolve(parsed.initRun), parsed.workflow ?? 'feature', {
        force: parsed.force,
        ...(parsed.skipRoles ? { skipRoles: parsed.skipRoles } : {}),
        ...(parsed.repo ? { repo: parsed.repo } : {}),
      });
      console.log(`Initialized ${res.workflow} run at ${res.runPath} (${Object.keys(res.steps).length} steps)`);
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        process.exitCode = 130;
        return;
      }
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.prepareStep) {
    try {
      const res = prepareStep(path.resolve(parsed.prepareStep.dir), parsed.prepareStep.step);
      console.log(`Prepared ${parsed.prepareStep.step} -> ${res.briefPath}`);
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        process.exitCode = 130;
        return;
      }
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.runStep) {
    try {
      const res = await runStepAsync(path.resolve(parsed.runStep.dir), parsed.runStep.step, {
        ...(parsed.role ? { role: parsed.role } : {}),
        ...(parsed.timeout ? { timeoutMs: parsed.timeout * 1000 } : {}),
        force: parsed.force,
      });
      if (parsed.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`[${res.timedOut ? 'TIMEOUT' : res.status.toUpperCase()}] ${res.stepId} (${res.durationMs}ms)`);
        if (res.reportPath) console.log(`Report: ${res.reportPath}`);
      }
      if (!res.ok) process.exitCode = 1;
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.runAll) {
    try {
      const res = await runUntilGate(path.resolve(parsed.runAll), {
        ...(parsed.timeout ? { timeoutMs: parsed.timeout * 1000 } : {}),
        force: parsed.force,
      });
      if (parsed.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `[${res.status.toUpperCase()}] ${res.waves} wave(s), ${res.results.length} step(s), $${res.totals.costUsd.toFixed(4)}`,
        );
        if (res.gateSteps.length > 0) {
          console.log(`Waiting gate(s): ${res.gateSteps.join(', ')}`);
        }
        for (const d of res.dissents) console.log(`  [DISSENT] ${d}`);
        for (const e of res.errors) console.error(`  [ERROR] ${e}`);
      }
      if (res.status === 'failed' || res.status === 'blocked-budget') process.exitCode = 1;
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.approveGate) {
    try {
      const res = approveGate(path.resolve(parsed.approveGate.dir), parsed.approveGate.step, {
        ...(parsed.reason ? { note: parsed.reason } : {}),
      });
      if (parsed.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.ok) {
        for (const err of res.errors) console.error(`  [ERROR] ${err}`);
        console.error(`Gate "${parsed.approveGate.step}" NOT approved.`);
      } else {
        for (const d of res.dissents) console.log(`  [DISSENT] ${d}`);
        console.log(`[OK] Gate "${parsed.approveGate.step}" approved by user.`);
      }
      if (!res.ok) process.exitCode = 1;
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.worktreeSetup) {
    if (!parsed.role) {
      console.error('Error: --worktree-setup requires --role <role>');
      process.exitCode = 1;
      return;
    }
    try {
      const res = setupRoleWorktree(path.resolve(parsed.worktreeSetup), parsed.role, parsed.workflow ?? 'work', {
        ...(parsed.base ? { baseRef: parsed.base } : {}),
        ...(parsed.repo ? { repo: parsed.repo } : {}),
      });
      console.log(`${res.created ? 'Created' : 'Reused'} worktree: ${res.worktreeDir} (branch: ${res.branch})`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.worktreeClean) {
    try {
      const target = path.resolve(parsed.worktreeClean);
      const rosterErrors: string[] = [];
      const roster = loadRoster(target, os.homedir(), rosterErrors, undefined, process.cwd());
      if (rosterErrors.length > 0) throw new Error(rosterErrors.join('; '));
      const roles = parsed.role ? [parsed.role] : [...(roster?.keys() ?? [])];
      const res = cleanRoleWorktrees(target, roles, parsed.repo ? { repo: parsed.repo } : {});
      console.log(
        res.removed.length > 0 ? `Removed worktrees:\n  ${res.removed.join('\n  ')}` : 'No managed worktrees removed.',
      );
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.rerunFrom) {
    try {
      const res = rerunFromStep(path.resolve(parsed.rerunFrom.dir), parsed.rerunFrom.step, {
        ...(parsed.from !== undefined ? { from: parsed.from } : {}),
        ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
      });
      console.log(`Reset steps: ${res.resetSteps.join(', ')}`);
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        process.exitCode = 130;
        return;
      }
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.checkPaths) {
    if (!parsed.role) {
      console.error('Error: --check-paths requires --role <role>');
      process.exitCode = 1;
      return;
    }
    const wt = path.resolve(parsed.checkPaths);
    const rosterErrors: string[] = [];
    const roster = loadRoster(wt, os.homedir(), rosterErrors, undefined, process.cwd());
    if (rosterErrors.length > 0) {
      console.error(`Error: ${rosterErrors.join('; ')}`);
      process.exitCode = 1;
      return;
    }
    if (!roster?.has(parsed.role)) {
      console.error(`Error: role "${parsed.role}" not found in team.json`);
      process.exitCode = 1;
      return;
    }
    const READ_ONLY_ROLES = new Set(['reviewer', 'security']);
    const roleCfg = roster.get(parsed.role);
    const owned = roleCfg?.paths ?? [];
    const readOnly = READ_ONLY_ROLES.has(parsed.role) && owned.length === 0;
    try {
      if (parsed.repo) assertTargetRepo(wt, parsed.repo);
      const gitDir = resolveRoleRepoDir(wt, roleCfg?.repo ?? parsed.repo);
      const res = verifyOwnedPaths(gitDir, owned, {
        ...(parsed.base ? { baseRef: parsed.base } : {}),
        ...(readOnly ? { readOnly: true } : {}),
      });
      if (!res.ok) {
        console.error(`Path ownership violations for ${parsed.role}:`);
        for (const v of res.violations) console.error(`  - ${v}`);
        process.exitCode = 1;
      } else {
        console.log(`OK (${res.changedFiles.length} changed file(s) within ${parsed.role} paths)`);
      }
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        process.exitCode = 130;
        return;
      }
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.runStatus) {
    try {
      const status = getRunStatus(path.resolve(parsed.runStatus));
      if (parsed.json) {
        console.log(JSON.stringify(status, null, 2));
        if (status.errors.length > 0) process.exitCode = 1;
        return;
      }
      console.log(`Workflow: ${status.workflow}`);
      for (const [id, st] of Object.entries(status.steps)) {
        const dur = st.durationMs !== undefined ? ` (${st.durationMs}ms)` : '';
        console.log(`  - ${id}: ${st.status} [attempts=${st.attempts}]${dur}`);
      }
      console.log(`Ready: ${status.readySteps.length > 0 ? status.readySteps.join(', ') : '(none)'}`);
      for (const err of status.errors) {
        console.log(`  [ERROR] ${err}`);
      }
      for (const dissent of status.dissents) {
        console.log(`  [DISSENT] ${dissent}`);
      }
      if (status.budgetExceeded) {
        console.log('  [BUDGET] maxCostUsd limit reached');
      }
      console.log(
        `Totals: ${status.totals.durationMs}ms, in ${status.totals.inputTokens} / out ${status.totals.outputTokens} tokens, $${status.totals.costUsd.toFixed(4)}`,
      );
      console.log(
        `Summary: ${status.errors.length} error(s), ${status.strikes.length} strike(s), ${status.dissents.length} dissent(s)`,
      );
      if (status.errors.length > 0) process.exitCode = 1;
    } catch (err) {
      if (err instanceof SetupCancelledError) {
        process.exitCode = 130;
        return;
      }
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.checkRun) {
    const report = checkRun(path.resolve(parsed.checkRun));
    if (parsed.json) {
      console.log(JSON.stringify(report, null, 2));
      if (report.errors.length > 0) process.exitCode = 1;
      return;
    }
    console.log(`sdlc-kit --check-run ${parsed.checkRun}`);
    for (const err of report.errors) {
      console.log(`  [ERROR] ${err}`);
    }
    for (const warning of report.warnings) {
      console.log(`  [WARN] ${warning}`);
    }
    for (const strike of report.strikes) {
      console.log(`  [STRIKE] ${strike}`);
    }
    for (const dissent of report.dissents) {
      console.log(`  [DISSENT] ${dissent}`);
    }
    console.log(
      `Summary: ${report.errors.length} error(s), ${report.strikes.length} strike(s), ${report.dissents.length} dissent(s)${report.warnings.length > 0 ? `, ${report.warnings.length} warning(s)` : ''}`,
    );
    if (report.errors.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.json && !parsed.install && parsed.targets.length === 0 && !parsed.uninstall) {
    console.error('Error: --json needs a command that supports it (audit, issues, --check-run, --stats, ...)');
    process.exitCode = 1;
    return;
  }

  const result = runInstall(parsed);
  const mode = parsed.uninstall ? 'Uninstall' : 'Install';
  console.log(`sdlc-kit (${mode}) targets: ${result.targets.join(', ')}`);
  for (const action of result.actions) {
    console.log(`  - ${action}`);
  }
  for (const warn of result.warnings) {
    console.log(`  ! ${warn}`);
  }
  if (result.actions.length === 0) {
    console.log('  (no changes)');
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
