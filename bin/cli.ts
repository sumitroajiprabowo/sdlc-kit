#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkRun, loadRoster } from '../lib/check-run.js';
import { inspectContext } from '../lib/context-inspector.js';
import { DEFAULT_PACKAGE_ROOT, parseArgs, runDoctor, runInstall } from '../lib/installer.js';
import { getRunStatus, initRun, prepareStep, rerunFromStep, resolveRoleRepoDir, verifyOwnedPaths } from '../lib/run-engine.js';

const HELP_TEXT = `sdlc-kit — SDLC skills, slash commands & multi-agent orchestrator protocol

Usage:
  npx sdlc-kit [options]
  npx github:sumitroajiprabowo/sdlc-kit [options]

Targets (auto-detected if omitted):
  --claude            Install skills, 10 slash commands & 2 subagents to ~/.claude/
  --codex             Install skills to ~/.agents/skills/ and 10 \$sdlc-* skills to ~/.codex/skills/
  --antigravity       Install skills to ~/.agents/skills/ and 10 /sdlc-* skills to ~/.gemini/config/skills/
  --cursor            Install skills & commands to ~/.cursor/
  --opencode          Install skills to ~/.agents/skills/ and commands to ~/.config/opencode/commands/
  --local             Install a compact prompt (<800 tokens) to ~/.sdlc-kit/LOCAL_PROMPT.md
  --project           Scaffold docs/, PR template, AGENTS.md, CLAUDE.md bridge & .gitignore
  --all               Install to claude, codex, antigravity, cursor, opencode, and local

Options:
  --optimize          (With --claude) Add opusplan, 200k cap, tool search & statusline (ctx %, cost, tokens) to ~/.claude/settings.json (keeps your existing values)
  --doctor            Run a read-only health & token-efficiency audit
  --no-orchestrator   Skip installing the multi-agent sdlc-orchestrator skill
  --dry-run           Preview planned changes without writing files
  --uninstall         Remove sdlc-kit managed files from selected targets (skips files you edited)
  --force             Overwrite/remove files even if they were not installed by sdlc-kit
  -h, --help          Show help
  -v, --version       Show version

Orchestration CLI:
  --inspect                         Inspect current repo stack, scripts, profiles & CI/E2E
  --init-run <dir>                  Initialize orchestration workspace (--workflow <name>)
  --prepare-step <dir> <step>       Record artifact baselines & build scoped step brief
  --check-paths <wt> --role <role>  Verify git diff stays in role paths (--base <ref>)
  --check-run <dir>                 Validate an orchestration run (run.json + board.md)
  --run-status <dir>                Print DAG status, ready steps, dissents & totals
  --rerun-from <dir> <step>         Reset step & downstream dependents (--from, --reason)
`;

function main() {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (parsed.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (parsed.version) {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(DEFAULT_PACKAGE_ROOT, 'package.json'), 'utf8'),
    );
    console.log(pkg.version);
    return;
  }

  if (parsed.doctor) {
    const report = runDoctor();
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

  if (parsed.initRun) {
    try {
      const res = initRun(path.resolve(parsed.initRun), parsed.workflow ?? 'feature', { force: parsed.force });
      console.log(`Initialized ${res.workflow} run at ${res.runPath} (${Object.keys(res.steps).length} steps)`);
    } catch (err) {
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
    if (!roster || !roster.has(parsed.role)) {
      console.error(`Error: role "${parsed.role}" not found in team.json`);
      process.exitCode = 1;
      return;
    }
    const READ_ONLY_ROLES = new Set(['reviewer', 'security']);
    const roleCfg = roster.get(parsed.role);
    const owned = roleCfg?.paths ?? [];
    const readOnly = READ_ONLY_ROLES.has(parsed.role) && owned.length === 0;
    const gitDir = resolveRoleRepoDir(wt, roleCfg?.repo);
    try {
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
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.runStatus) {
    try {
      const status = getRunStatus(path.resolve(parsed.runStatus));
      console.log(`Workflow: ${status.workflow}`);
      for (const [id, st] of Object.entries(status.steps)) {
        const dur = st.durationMs !== undefined ? ` (${st.durationMs}ms)` : '';
        console.log(`  - ${id}: ${st.status} [attempts=${st.attempts}]${dur}`);
      }
      console.log(`Ready: ${status.readySteps.length > 0 ? status.readySteps.join(', ') : '(none)'}`);
      for (const dissent of status.dissents) {
        console.log(`  [DISSENT] ${dissent}`);
      }
      console.log(
        `Totals: ${status.totals.durationMs}ms, in ${status.totals.inputTokens} / out ${status.totals.outputTokens} tokens, $${status.totals.costUsd.toFixed(4)}`,
      );
      console.log(
        `Summary: ${status.errors.length} error(s), ${status.strikes.length} strike(s), ${status.dissents.length} dissent(s)`,
      );
      if (status.errors.length > 0) process.exitCode = 1;
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.checkRun) {
    const report = checkRun(path.resolve(parsed.checkRun));
    console.log(`sdlc-kit --check-run ${parsed.checkRun}`);
    for (const err of report.errors) {
      console.log(`  [ERROR] ${err}`);
    }
    for (const strike of report.strikes) {
      console.log(`  [STRIKE] ${strike}`);
    }
    for (const dissent of report.dissents) {
      console.log(`  [DISSENT] ${dissent}`);
    }
    console.log(
      `Summary: ${report.errors.length} error(s), ${report.strikes.length} strike(s), ${report.dissents.length} dissent(s)`,
    );
    if (report.errors.length > 0) {
      process.exitCode = 1;
    }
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

main();
