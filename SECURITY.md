# Security Policy

## Scope
`sdlc-kit` copies markdown skills/commands, edits `~/.claude/settings.json` (only with `--optimize`), provides an interactive App CLI (`sdlc` / `sdlc-kit`), exposes a local stdio MCP server (`sdlc-kit mcp`), performs read-only local CLI/cache/issue/audit discovery (`--detect-clis`, `audit`, `issues`, `--setup-team` with `team.json` overwrite confirmation unless `--force`), and runs local orchestration state/validation helpers (`--inspect`, `--init-run`, `--prepare-step`, `--run-step`, `--run-all`, `--approve-gate`, `--check-paths`, `--check-run`, `--run-status`, `--rerun-from`, `--stats`). It has zero runtime dependencies, makes no network calls itself (the optional model probe and `issues` invoke only the user's own local CLI tools such as `gh`/`glab` and can be skipped), redacts secret values in `audit` findings, never passes flags that disable all permission checks (such as `--dangerously-skip-permissions`), guards `--init-run` against overwriting active runs without `--force`, rejects `baseRef` flag injection, and validates relative artifact paths.

## Supported versions
Only the latest minor release (currently `0.17.x`) receives fixes. Upgrade with `npm i -g sdlc-kit@latest`.

## Orchestration trust boundaries
- **Headless agent permissions** (`lib/cli-discovery.ts`): write steps pre-approve edits using each CLI's own option, for example Claude `--permission-mode acceptEdits`, Copilot `--allow-tool=write`, Aider `--yes` and Goose `GOOSE_MODE=auto` (set when a model is given). Read-only roles request the CLI's plan, ask or chat mode where it has one. Gemini CLI uses `--approval-mode default` for read-only roles and `auto_edit` for write steps; headless runs deny tools that still need approval, subject to the user's own Gemini policy settings. Amp has no read-only mode, so read-only dispatch to Amp (reviewer, security, design-review panel and `/ask`) is refused and `--doctor` warns about such assignments.
- **Script steps**: a workflow step's `run` command is executed through the shell. Workflow files can be supplied by the repository you are working in, so review them like any other code before running a pipeline in a repository you do not trust.

## Reporting a vulnerability
Please open a private advisory via GitHub: **Security → Report a vulnerability** on the repository. Do not file public issues for security problems. Expect an initial response within 7 days.

## What counts
- The installer writing, overwriting, or deleting files outside the documented target directories
- Path traversal or unsafe handling of existing user settings
- Shipped templates or scripts that execute unexpected commands
