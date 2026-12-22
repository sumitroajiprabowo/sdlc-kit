# Contributing to `sdlc-kit`

Keep this project small, with no runtime dependencies. By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Development setup
```bash
git clone https://github.com/sumitroajiprabowo/sdlc-kit.git && cd sdlc-kit
npm ci          # dev dependencies only (TypeScript, Biome, @types/node)
npm test        # builds to dist/ and runs the hermetic test suite
node dist/bin/cli.js --help
```
Requires Node.js >=20.

## Rules
1. **Zero runtime dependencies**: use Node.js >=20 built-ins only (`node:*`). `typescript`, `@types/node`, and `@biomejs/biome` are dev-only.
2. **Follow `agentskills.io` spec**:
   - `skills/*/SKILL.md` must stay `<= 100` lines (use `references/` for deep guides).
   - Quote YAML `description:` values and avoid `<` / `>` characters.
   - Include `license: MIT` and `"Use when ..."` triggers in `description`.
3. **No private references**: never add company-specific or machine-local paths; a test enforces this.
4. **Lint & tests required**: run `npm run lint`, `npm run typecheck`, and `npm test` before opening a PR (`npm run format` auto-formats via Biome); all tests must run hermetically in temporary directories.

## Workflow
- Branch from `main`, open a pull request, keep it to one concern. Fill in the PR template.
- Run before pushing: `npm run lint && npm run typecheck && npm test && node dist/bin/cli.js --help && node dist/bin/cli.js --inspect && node dist/bin/cli.js --doctor && npm pack --dry-run`.

## Commit & PR conventions
- Use [Conventional Commits](https://www.conventionalcommits.org) as in the history, e.g. `fix(run-engine): ...`, `docs: ...`, `chore(release): x.y.z`.
- One concern per PR; PRs are squash-merged.
- Close each issue explicitly: `Fixes #1, Fixes #2`. A range such as `Fixes #1-#3` closes only the first issue.

## Adding or changing things
- **New subagent**: add `agents/<name>.md` (frontmatter `name`, quoted `description`, `tools`; <=30 lines) **and** list it in `AGENT_FILES` in `lib/manifest.ts` (re-exported by `lib/installer.ts`); update the counts in `README.md` and `bin/cli.ts`.
- **New slash command**: add `commands/<name>.md` (with a `description:` frontmatter line, <=30 lines) **and** list it in `COMMAND_FILES` in `lib/manifest.ts` (re-exported by `lib/installer.ts`); update the command counts in `README.md` and `bin/cli.ts`.
- **New skill reference**: add it under `skills/<skill>/references/` and link it from that skill's `SKILL.md` and the README.
- **Orchestration references**: `team-protocol.md` <=120 lines, `team-dispatch.md` <=90, `team-debate.md` <=60 (tests enforce). A new workflow step type, run status, routing field, or board `TYPE` must also update `lib/check-run.ts`, `lib/run-engine.ts`, and their tests (`feature.json`, `bugfix.json`, `hotfix.json`).
- **Installer, TUI, Audit, Issues, MCP & App CLI changes**: shared constants/manifest helpers live in `lib/manifest.ts`, CLI/model discovery & dispatch builders in `lib/cli-discovery.ts`, audit checks in `lib/doctor.ts`, repo inspection in `lib/context-inspector.ts`, brownfield/multi-repo SDLC readiness auditor in `lib/project-audit.ts`, up-front token measurement in `lib/token-baseline.ts` (frontmatter growth is capped by `TOKEN_BASELINE_BUDGET`; raise it deliberately, never to silence a test), cross-project GitHub/GitLab/local issue scanner in `lib/issues-scanner.ts`, arrow-key TUI primitives & spinner in `lib/tui.ts`, team wizard in `lib/team-setup.ts`, zero-dependency stdio MCP server in `lib/mcp-server.ts`, and the interactive cockpit in `lib/app-shell.ts`; files go through `installManagedFile` / `uninstallManagedFile` so the manifest stays accurate, with hermetic `fs.mkdtempSync` tests. A new project gitignore entry goes in `PROJECT_GITIGNORE_ENTRIES` (`lib/manifest.ts`); `lib/doctor.ts` reads that list. `lib/statusline.ts` must stay self-contained (it is copied to `~/.claude/` as-is).
- **Releases**: bump `version` in `package.json`, `package-lock.json`, and `.claude-plugin/plugin.json`, add a matching `## [x.y.z]` section to `CHANGELOG.md` (a test checks sync), then push a `vx.y.z` tag. The release workflow publishes to npm through trusted publishing (OIDC, no token) and creates the GitHub Release from `CHANGELOG.md` (skipping if already published/created).
- **README demos & logos**: `assets/demo.svg`, `assets/app-cli-demo.svg`, and `assets/orchestrator-demo.svg` are hand-edited CSS-animated SVGs (`<15 KB`, `@media (prefers-reduced-motion: reduce)`); `assets/logo-*.svg` are pure geometric `<path>`/`<rect>` SVGs with zero live `<text>` (`<15 KB`).
