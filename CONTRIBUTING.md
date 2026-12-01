# Contributing to `sdlc-kit`

Keep this project small, with no runtime dependencies.

## Rules
1. **Zero runtime dependencies**: use Node.js >=20 built-ins only (`node:*`). `typescript` and `@types/node` are dev-only.
2. **Follow `agentskills.io` spec**:
   - `skills/*/SKILL.md` must stay `<= 100` lines (use `references/` for deep guides).
   - Quote YAML `description:` values and avoid `<` / `>` characters.
   - Include `license: MIT` and `"Use when ..."` triggers in `description`.
3. **No private references**: never add company-specific or machine-local paths; a test enforces this.
4. **Tests required**: run `npm test` before opening a PR; all tests must run hermetically in temporary directories.

## Workflow
- Branch from `main`, open a pull request, keep it to one concern. Fill in the PR template.
- Run before pushing: `npm run typecheck && npm test && node dist/bin/cli.js --help && node dist/bin/cli.js --inspect && node dist/bin/cli.js --doctor && npm pack --dry-run`.

## Adding or changing things
- **New subagent**: add `agents/<name>.md` (frontmatter `name`, quoted `description`, `tools`; <=30 lines) **and** list it in `AGENT_FILES` in `lib/manifest.ts` (re-exported by `lib/installer.ts`); update the counts in `README.md` and `bin/cli.ts`.
- **New slash command**: add `commands/<name>.md` (with a `description:` frontmatter line, <=30 lines) **and** list it in `COMMAND_FILES` in `lib/manifest.ts` (re-exported by `lib/installer.ts`); update the command counts in `README.md` and `bin/cli.ts`.
- **New skill reference**: add it under `skills/<skill>/references/` and link it from that skill's `SKILL.md` and the README.
- **Orchestration references**: `team-protocol.md` <=120 lines, `team-dispatch.md` <=90, `team-debate.md` <=60 (tests enforce). A new workflow step type, run status, routing field, or board `TYPE` must also update `lib/check-run.ts`, `lib/run-engine.ts`, and their tests (`feature.json`, `bugfix.json`, `hotfix.json`).
- **Installer & Doctor changes**: shared constants/manifest helpers live in `lib/manifest.ts`, audit checks in `lib/doctor.ts`, and repo inspection in `lib/context-inspector.ts`; files go through `installManagedFile` / `uninstallManagedFile` so the manifest stays accurate, with hermetic `fs.mkdtempSync` tests. A new project gitignore entry goes in `PROJECT_GITIGNORE_ENTRIES` (`lib/manifest.ts`) and in `lib/doctor.ts`. `lib/statusline.ts` must stay self-contained (it is copied to `~/.claude/` as-is).
- **Releases**: bump `version` in `package.json`, `package-lock.json`, and `.claude-plugin/plugin.json`, add a matching `## [x.y.z]` section to `CHANGELOG.md` (a test checks sync), then push a `vx.y.z` tag. The release workflow publishes to npm through trusted publishing (OIDC, no token) and creates the GitHub Release from `CHANGELOG.md` (skipping if already published/created).
- **README demos & logos**: `assets/demo.svg` and `assets/orchestrator-demo.svg` are hand-edited CSS-animated SVGs (`<15 KB`, `@media (prefers-reduced-motion: reduce)`); `assets/logo-*.svg` are pure geometric `<path>`/`<rect>` SVGs with zero live `<text>` (`<15 KB`).
