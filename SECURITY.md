# Security Policy

## Scope
`sdlc-kit` copies markdown skills/commands, edits `~/.claude/settings.json` (only with `--optimize`), provides an interactive App CLI (`sdlc` / `sdlc-kit`), exposes a local stdio MCP server (`sdlc-kit mcp`), performs read-only local CLI/cache discovery (`--detect-clis`, `--setup-team` with `team.json` overwrite confirmation unless `--force`), and runs local orchestration state/validation helpers (`--inspect`, `--init-run`, `--prepare-step`, `--run-step`, `--run-all`, `--approve-gate`, `--check-paths`, `--check-run`, `--run-status`, `--rerun-from`, `--stats`). It has zero runtime dependencies, makes no network calls itself (the optional model probe invokes only the user's own local CLI and can be skipped with `--no-probe`), never uses permission-bypass flags, guards `--init-run` against overwriting active runs without `--force`, rejects `baseRef` flag injection, and validates relative artifact paths.

## Reporting a vulnerability
Please open a private advisory via GitHub: **Security → Report a vulnerability** on the repository. Do not file public issues for security problems. Expect an initial response within 7 days.

## What counts
- The installer writing, overwriting, or deleting files outside the documented target directories
- Path traversal or unsafe handling of existing user settings
- Shipped templates or scripts that execute unexpected commands
