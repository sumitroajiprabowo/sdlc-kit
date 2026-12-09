# sdlc-kit — Project Instructions

## Stack & Commands
- **Runtime**: Node.js >=20 ESM, written in TypeScript and compiled with `tsc` to `dist/` (`0` runtime dependencies)
- **Typecheck**: `npm run typecheck`
- **Lint / Format**: `npm run lint` / `npm run format` (Biome)
- **Test**: `npm test` (builds, then runs the explicit `dist/test/*.test.js` list in `package.json`; Node 20 has no `--test` globs, so add new test files there)
- **CLI Smoke**: `node dist/bin/cli.js --help && node dist/bin/cli.js --inspect && node dist/bin/cli.js --doctor`
- **Package Check**: `npm pack --dry-run`

## Conventions
- Keep all `lib/*.ts` modules dependency-free (`node:*` built-ins only) and the import graph acyclic. Layers, each importing only from layers above it:
  1. `fs-utils.ts`, `proc.ts`, `context-inspector.ts`, `tui.ts`, `statusline.ts` (no local imports; `statusline.ts` is standalone)
  2. `manifest.ts`, `cli-discovery.ts`, `project-audit.ts`
  3. `check-run.ts`, `issues-scanner.ts`, `token-baseline.ts`
  4. `doctor.ts`, `run-engine.ts`, `team-setup.ts`
  5. `installer.ts`, `mcp-server.ts`
  6. `app-shell.ts` (imports `installer.ts`, not `mcp-server.ts`)
  7. `bin/cli.ts` (imports `app-shell.ts`, `mcp-server.ts`, and lower layers)
- All tests in `test/*.test.ts` (`cli`, `cli-discovery`, `project-audit`, `issues-scanner`, `mcp-server`, `check-run`, `doctor`, `context-inspector`, `run-engine`, `tui`, `team-setup`, `app-shell`, `orchestrator-e2e`, `run-scenario`, `robustness`, `schemas`, `token-baseline`) must use `fs.mkdtempSync` temp dirs with `after()` cleanup — never touch real `~/.claude` or `~/.agents`.
- New subagents must be added to `AGENT_FILES` in `lib/manifest.ts` (re-exported by `lib/installer.ts`; files in `agents/`, <=30 lines) and counted in `README.md` / `bin/cli.ts`.
- Keep `skills/*/SKILL.md` under 100 lines and compliant with `agentskills.io` frontmatter rules.
- New slash commands must be added to `COMMAND_FILES` in `lib/manifest.ts` (re-exported by `lib/installer.ts`) and counted in `README.md` / `bin/cli.ts`.
- Never commit private/internal references; the leakage and secret-scan tests enforce this automatically.
