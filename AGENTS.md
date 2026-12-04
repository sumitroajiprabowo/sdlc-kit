# sdlc-kit — Project Instructions

## Stack & Commands
- **Runtime**: Node.js >=20 ESM, written in TypeScript and compiled with `tsc` to `dist/` (`0` runtime dependencies)
- **Typecheck**: `npm run typecheck`
- **Lint / Format**: `npm run lint` / `npm run format` (Biome)
- **Test**: `npm test` (builds, then `node --test dist/test/*.test.js`)
- **CLI Smoke**: `node dist/bin/cli.js --help && node dist/bin/cli.js --inspect && node dist/bin/cli.js --doctor`
- **Package Check**: `npm pack --dry-run`

## Conventions
- Keep all `lib/*.ts` modules dependency-free (`node:*` built-ins only; acyclic graph: `fs-utils.ts`, `proc.ts` ← `manifest.ts`, `context-inspector.ts`, `tui.ts`, `cli-discovery.ts` ← `project-audit.ts`, `issues-scanner.ts`, `check-run.ts` ← `doctor.ts` / `run-engine.ts` / `team-setup.ts` ← `mcp-server.ts` & `installer.ts` ← `app-shell.ts` ← `bin/cli.ts`).
- All tests in `test/*.test.ts` (`cli`, `cli-discovery`, `project-audit`, `issues-scanner`, `mcp-server`, `check-run`, `doctor`, `context-inspector`, `run-engine`, `tui`, `team-setup`, `app-shell`, `orchestrator-e2e`, `robustness`) must use `fs.mkdtempSync` temp dirs with `after()` cleanup — never touch real `~/.claude` or `~/.agents`.
- New subagents must be added to `AGENT_FILES` in `lib/manifest.ts` (re-exported by `lib/installer.ts`; files in `agents/`, <=30 lines) and counted in `README.md` / `bin/cli.ts`.
- Keep `skills/*/SKILL.md` under 100 lines and compliant with `agentskills.io` frontmatter rules.
- New slash commands must be added to `COMMAND_FILES` in `lib/manifest.ts` (re-exported by `lib/installer.ts`) and counted in `README.md` / `bin/cli.ts`.
- Never commit private/internal references; the leakage and secret-scan tests enforce this automatically.
