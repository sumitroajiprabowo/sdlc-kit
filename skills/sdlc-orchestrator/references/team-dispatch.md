# Multi-CLI Team Dispatch Reference

Dispatch each SDLC division as a fresh-context headless CLI process so every role picks the CLI and LLM (`claude`, `codex`, Antigravity `agy`, GitHub Copilot `copilot`, `opencode`) best suited to its work.

## Role Catalog

| Role | Responsibility | Write access | Default tier |
|---|---|---|---|
| `tech-lead` | Orchestrator; plan, split, ADR, integrate, final diff review | Lead branch / integration | Strongest |
| `backend` | API, domain logic, DB, unit/integration tests | Owned paths | Fast / cost |
| `frontend` | UI, 5 UI states, accessibility | Owned paths | Fast / cost |
| `mobile` | Mobile app (iOS/Android/cross-platform), consumes `contracts/api.md`, 5 UI states | Owned paths | Fast / cost |
| `qa` | SDET, test pyramid, new tests | Test files only | Fast |
| `security` | AppSec, OWASP + `ai-security-checklist.md` from `sdlc-workflow`, secrets, deps | Read-only | Strong |
| `devops` | CI/CD, IaC, observability, `release-plan` (flag, migration, observability, rollback) | Infra paths | Fast |
| `reviewer` | Independent diff review | Read-only | Strong |

Custom roles (e.g. `data`, `ml`) can be added with the same schema; disabled (`"enabled": false`) or missing roles are `skipped`.

## Team Config Schema

Loaded from global `~/.sdlc-kit/team.json`, with project `.sdlc/team.json` overriding per role (optional `"repo": "<child-dir>"` for multi-repo; optional `"effort"` passed as `--effort` / `-c model_reasoning_effort`):

```json
{
  "version": 1,
  "roles": {
    "tech-lead": { "cli": "claude", "model": "claude-opus-5-5", "enabled": true, "paths": [] },
    "backend": { "cli": "agy", "model": "gemini-4-neon-medium", "enabled": true, "paths": ["src/api/", "src/domain/"] },
    "frontend": { "cli": "codex", "model": "gpt-5.4", "enabled": true, "paths": ["src/web/"] },
    "mobile": { "cli": "agy", "model": "gemini-4-hydrogen-medium", "enabled": false, "paths": ["mobile/"] },
    "qa": { "cli": "opencode", "model": "opencode/deepseek-v4.1-flash-free", "enabled": true, "paths": ["tests/"] },
    "devops": { "cli": "copilot", "model": "gpt-5.4", "effort": "medium", "enabled": true, "paths": [".github/", "infra/"] },
    "security": { "cli": "agy", "model": "gemini-4-neon-high", "enabled": true, "paths": [] },
    "reviewer": { "cli": "claude", "model": "claude-opus-5-5", "enabled": true, "paths": [] }
  }
}
```

## Headless Invocations

Pass the brief as the prompt argument `"$(cat .claude/tasks/<slug>/<step-id>-brief.md)"` (represented below as `"<brief>"`) rather than stdin, run with the role's worktree as `cwd`, and cap output with `| tail -n 50`. For `codex`, the trailing `-` form is only needed if stdin is used; prefer passing `"<brief>"` directly. For `agy`, `-p` must be last with the prompt attached as its value:

| CLI | Write roles (`backend`, `frontend`, `mobile`, `qa`, `devops`) | Read-only roles (`reviewer`, `security`) |
|---|---|---|
| `claude` | `claude -p --model M --permission-mode acceptEdits "<brief>"` | `claude -p --model M --permission-mode plan "<brief>"` |
| `codex` | `codex exec -m M -s workspace-write "<brief>"` | `codex exec -m M -s read-only "<brief>"` |
| `agy` | `agy --model M --mode accept-edits --dangerously-skip-permissions -p "<brief>"` | `agy --model M --mode plan -p "<brief>"` |
| `copilot` | `copilot --model M --allow-tool=write -s -p "<brief>"` | `copilot --model M --mode plan -s -p "<brief>"` |
| `opencode` | `opencode run -m provider/model "<brief>"` | `opencode run -m provider/model --agent plan "<brief>"` |

Resume (same model/mode/sandbox flags as first dispatch; never permission-bypass flags):
- `claude`: `claude -p --resume <id> --model M --permission-mode <same mode> "<msg>"` (capture `session_id` via `--output-format json`)
- `agy`: `agy --conversation <id> --model M --mode <same mode> -p "<msg>"` (capture `conversation_id` via `--output-format json`)
- `codex`: `codex exec resume <id> -m M -c 'sandbox_mode="<same sandbox>"' "<msg>"` (id from `--json` `thread_id` or stderr `session id:`; resume has no `-s`, so pass the sandbox via `-c`)
- `copilot`: `copilot --resume=<id> --model M --mode <same> -s -p "<msg>"` (capture session id via `--output-format json`)
- `opencode`: `opencode run -m provider/model --session <id> "<msg>"` (capture `sessionID` (`ses_...`) via `--format json`; custom ids are rejected; add `--agent plan` for read-only)
- **Additional terminal agents** (`gemini`, `aider`, `goose`, `cline`, `roo`, `plandex`, `amp`): auto-detected by `sdlc-kit clis` / `sdlc-kit team`; dispatch using each agent's non-interactive/plan flags without permission bypasses.

Example write dispatch (`.claude/tasks/` is gitignored and lives only in the main checkout, so use an absolute path):

```bash
TASKS="$PWD/.claude/tasks/<slug>"
(cd ../<repo>-backend && agy --model gemini-4-neon-medium --mode accept-edits --dangerously-skip-permissions -p "$(cat "$TASKS/backend-brief.md")") \
  | tail -n 50 > "$TASKS/backend-report.md"
```

## Worker Sandbox Rules

- **Inline context**: inline the relevant `contracts/` files and the scoped board lines into `<step-id>-brief.md`. Some headless CLIs deny reads outside the worktree, so never rely on paths into the main checkout.
- **agy write roles** pass `--dangerously-skip-permissions` because headless `accept-edits` denies every shell command (even allowlisted ones); read-only roles stay on `--mode plan` without it, so keep write briefs scoped and let the lead's checks and the reviewer catch drift.
- **Edit-only workers**: write roles edit files and may run read-only inspection commands (`cat`, `sed -n`, `rg`, `ls`, `git diff`); only build/test/install/network commands are reserved for the lead, which runs lint/typecheck/test in the worktree after the worker returns. For CLIs whose headless modes deny shell or file tools (e.g. agy `accept-edits` and `plan`), write-role briefs must say "file read/edit tools only, no shell", and read-only roles on such CLIs get "do not call any tool; answer from the inlined text"; read-only inspection commands apply to CLIs that read through their shell (e.g. codex). Headless CLIs may deny shell commands, and some sandboxes block network `listen`.
- **Empty means FAIL**: treat an exit code 0 with no `Status:` line, or a "no output produced" / permission-denied message, as `FAIL` (it counts toward the circuit breaker).
- **Report extraction**: every brief requires `Status:` to open the final report block; keep from the last `Status:` line to the end in `<step-id>-report.md`, but if the worker printed its artifact before `Status:` (e.g. a release plan), keep from the artifact's heading instead and save the artifact separately. When capturing a session ID with `--output-format json` / `--format json`, parse the raw JSON to extract the session ID and report text first, then apply `tail -n 50` to the extracted text (never pipe raw JSON through `tail`).
- **Model probe**: before saving a role, probe its CLI+model with a one-line read-only call (e.g. reply `PONG`). On error, ask the user for another model. Account plans may not support every model. For `agy`, a tier-suffixed model (`-low`/`-medium`/`-high`) already fixes the effort, so omit `--effort` or pass the matching value; a mismatch fails as "invalid model selection" (the probe catches it). On a quota or usage-limit error mid-run, probe a fallback model, post a `DECISION` on the board, update the roster, and rerun the step (the failed attempt still counts toward the circuit breaker). Also check the CLI's resume flag exists in its `--help` (`--resume` for claude/copilot/gemini, `--conversation` for agy, `exec resume` for codex, `--session` for opencode); if missing, record `resume: false` for that role in the roster so its threads fall back to next-wave relay (see `team-debate.md` Live Threads).

## Worktree Isolation Recipe
1. Create a worktree per write role (`npx sdlc-kit --worktree-setup <dir> --role <role>` or `git -C <repo> worktree add ../<repo>-<role> -b <branch>-<role>`; reuse if present on `resume <slug>`).
2. Run the role's headless CLI with `../<repo>-<role>` as the working directory and save its `<30-line` report to `.claude/tasks/<slug>/<step-id>-report.md`.
3. Verify each role's `git diff --name-only` stays within its owned `paths` (`npx sdlc-kit --check-paths <wt> --role <role>`), merge verified role branches into the integration branch, run `reviewer` → `security` → `qa`, then clean up via `npx sdlc-kit --worktree-clean <dir>` or `git worktree remove ../<repo>-<role>` (also remove worktrees on abort/cancel).

## Safety & Cost Rules
- **No permission bypasses**: Never pass permission-bypass or auto-approve-all flags to any worker CLI.
- **Blocked escalation**: If a worker is blocked by permissions, it must return `Status: BLOCKED` so the lead can ask the user.
- **Fresh context only**: Never forward the lead's conversation history; send only `.claude/tasks/<slug>/<step-id>-brief.md`.
- **Bounded output**: Always pipe worker stdout through `| tail -n 50` (after JSON extraction) and enforce a 5-minute default timeout guard on worker/script steps.
- **Cost tiering**: Reserve the strongest model for `tech-lead`, `reviewer`, and `security`; use fast, cost-effective models for write workers.
- **Checks before AI review**: Run deterministic lint/typecheck/test checks before dispatching `reviewer` or `security`.
