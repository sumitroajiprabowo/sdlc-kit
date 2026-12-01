# Security Policy

## Scope
`sdlc-kit` copies markdown skills/commands, edits `~/.claude/settings.json` (only with `--optimize`), provides an interactive App CLI (`sdlc` / `sdlc-kit`), exposes a local stdio MCP server (`sdlc-kit mcp`), performs read-only local CLI/cache/issue/audit discovery (`--detect-clis`, `audit`, `issues`, `--setup-team` with `team.json` overwrite confirmation unless `--force`), and runs local orchestration state/validation helpers (`--inspect`, `--init-run`, `--prepare-step`, `--run-step`, `--run-all`, `--approve-gate`, `--check-paths`, `--check-run`, `--run-status`, `--rerun-from`, `--stats`). It has zero runtime dependencies, makes no network calls itself (the optional model probe and `issues` invoke only the user's own local CLI tools such as `gh`/`glab` and can be skipped), redacts secret values in `audit` findings, never uses permission-bypass flags, guards `--init-run` against overwriting active runs without `--force`, rejects `baseRef` flag injection, and validates relative artifact paths.

## Reporting a vulnerability
Please open a private advisory via GitHub: **Security → Report a vulnerability** on the repository. Do not file public issues for security problems. Expect an initial response within 7 days.

## What counts
- The installer writing, overwriting, or deleting files outside the documented target directories
- Path traversal or unsafe handling of existing user settings
- Shipped templates or scripts that execute unexpected commands
