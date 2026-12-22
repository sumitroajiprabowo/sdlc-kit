<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sumitroajiprabowo/sdlc-kit/main/assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/sumitroajiprabowo/sdlc-kit/main/assets/logo-light.svg">
  <img src="https://raw.githubusercontent.com/sumitroajiprabowo/sdlc-kit/main/assets/logo-light.svg" alt="sdlc-kit" width="340">
</picture>

**Ship features with AI agents without burning tokens: audit → triage → plan → code → QA → ship, in 13 slash commands.**

[![npm](https://img.shields.io/npm/v/sdlc-kit?color=cb3837&logo=npm)](https://www.npmjs.com/package/sdlc-kit)
[![CI](https://github.com/sumitroajiprabowo/sdlc-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/sumitroajiprabowo/sdlc-kit/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/sdlc-kit)](LICENSE)
[![node](https://img.shields.io/node/v/sdlc-kit)](package.json)
![dependencies](https://img.shields.io/badge/runtime%20deps-0-brightgreen)

<img src="https://raw.githubusercontent.com/sumitroajiprabowo/sdlc-kit/main/assets/demo.svg" alt="sdlc-kit demo: interactive App CLI cockpit, 13 slash commands, project audit, cross-repo issues, autonomous parallel DAG, and MCP server" width="800">

`sdlc` / `npx sdlc-kit` · works with Claude Code, Codex, Antigravity, GitHub Copilot CLI, Cursor, OpenCode, Gemini CLI, Aider, Goose, Cline, Roo Code, Plandex, Amp & local LLMs

⭐ If this saves you tokens, a star helps others find it.

</div>

Interactive SDLC App CLI (`sdlc`), workflow skills, 13 slash commands, existing-project auditor, cross-repo issue scanner, and multi-agent handoff protocol for an end-to-end SDLC (audit, triage, plan, code, QA, ship, incident response). Installs into Claude Code, Codex, Antigravity, GitHub Copilot CLI, Cursor, OpenCode, Gemini CLI, or any local LLM, and orchestrates across 12 terminal coding agents. TypeScript, zero runtime dependencies.

## Why

Long sessions, bloated global instructions, full test logs, and whole chat histories passed between subagents all burn tokens. This package keeps the always-loaded part small and moves the detail into files that load only when needed:

- **Small baseline**: each skill loads only its YAML frontmatter up front; the full playbook and its 9 `references/` load when the task calls for them. Slash commands load their one-line description until you invoke them.
- **2 subagents** (Claude Code): `sdlc-reviewer` (independent read-only review) and `sdlc-tester` (independent QA that may edit and write files), used by size M/L tasks.
- **13 slash commands**: `/sdlc-audit`, `/sdlc-issues`, `/sdlc-spec`, `/sdlc-start`, `/sdlc-handoff`, `/sdlc-pickup`, `/sdlc-handoff-pr`, `/sdlc-adr`, `/sdlc-qa`, `/sdlc-review`, `/sdlc-ship`, `/sdlc-start-orchestration`, `/sdlc-refresh`.
- **Existing-project & multi-repo root readiness**: `sdlc-kit audit` (`/sdlc-audit`) scores brownfield repos or multi-repo root folders (`0–100`, `P0`/`P1`/`P2` across secrets/`.env`, CI/CD, tests, lockfiles, SQL migrations, and `>4 KB` instruction bloat), while `sdlc-kit issues` (`/sdlc-issues`) reads & triages GitHub (`gh`), GitLab (`glab`), and local `.claude/tasks/` issues across single or multi-repo workspaces.
- **Covers repo setup to production**: milestone slicing, 5-state frontend checklist, QA pyramid, bugfix vs production hotfix, CI/CD, and Expand & Contract database migrations.
- **Size routing, spec gates, and resumable state**: `/sdlc-start` classifies tasks as S/M/L, `/sdlc-spec` pauses at an explicit approval gate before issue breakdown, and `.claude/HANDOFF.md` (`Task | Stage | Size`) plus gitignored `.claude/tasks/<slug>/` artifacts resume cleanly across `/clear`.
- **Orchestrator protocol (Multi-LLM per division)**: fresh-context worker briefings and `<30-line` reports, plus `/sdlc-start-orchestration` and the interactive App CLI (`sdlc` / `sdlc-kit`) let **each SDLC division pick its own CLI, model & reasoning effort** across **12 terminal coding agents (+ Custom CLI)** (`Claude Code`, `Codex`, `Antigravity (agy)`, `GitHub Copilot CLI`, `OpenCode`, `Gemini CLI`, `Aider`, `Goose`, `Cline`, `Roo Code`, `Plandex`, `Amp`) in isolated git worktrees. Includes a zero-dependency arrow-key TUI (`role > CLI > model > effort`), live local model & effort discovery, `team.json` overwrite confirmation with `/refresh` (`/sdlc-refresh`), live `/` English slash palette, streaming cockpit commands (`/init`, `/audit`, `/issues`, `/dag`, `/board`, `/logs`, `/stats`), autonomous parallel DAG execution (`--run-all`, `--run-step`, `--approve-gate`), stdio MCP server (`sdlc-kit mcp`, 11 tools), design-review panel, user-only gates, conditional routing (`when`/`join`), anti-cheat artifact baselines, and deterministic CLI helpers (`clis`, `team`, `refresh`, `/`, `inspect`, `audit`, `issues`, `stats`, `mcp`, `--init-run`, `--prepare-step`, `--check-paths`, `--check-run`, `--run-status`, `--rerun-from`) (see [Multi-LLM team](#multi-llm-team-pick-your-model-per-division)).

---

## Quick Start

```bash
# Install globally to get the `sdlc` / `sdlc-kit` interactive App CLI cockpit
npm install -g sdlc-kit
sdlc

# Or auto-detect installed AI agents and install skills + 13 commands directly
npx sdlc-kit --install
```

> Bare `npx sdlc-kit` opens the interactive cockpit in a terminal (TTY) and auto-runs the installer in non-TTY / CI environments or whenever target flags (`--claude`, `--all`, etc.) are passed. Keep a copied command on one line: if it is split, the bare `node cli.js` half runs the installer and overwrites installed skills.

The package is published on npm as [`sdlc-kit`](https://www.npmjs.com/package/sdlc-kit), with provenance, from this repository's CI. To run straight from GitHub instead: `npx github:sumitroajiprabowo/sdlc-kit`.

### Install for Specific Agents

```bash
# Claude Code only (skills + 13 slash commands + 2 subagents)
npx sdlc-kit --claude

# Claude Code + token-saving preset: adds opusplan (only if you have no model set),
# 200k context cap, tool search, auto-compact, and a statusline (ctx %, cost, tokens). Existing values are kept.
npx sdlc-kit --claude --optimize

# Codex only
npx sdlc-kit --codex

# Antigravity (skills + 13 slash commands)
npx sdlc-kit --antigravity

# Cursor, OpenCode, GitHub Copilot CLI, or Gemini CLI (skills + 13 slash commands)
npx sdlc-kit --cursor
npx sdlc-kit --opencode
npx sdlc-kit --copilot
npx sdlc-kit --gemini

# Local LLMs (Ollama / OpenCode / Aider / Cline) -> <800-token prompt
npx sdlc-kit --local

# Scaffold a project repository (docs/INDEX.md, ADR template, PR template, AGENTS.md + CLAUDE.md bridge, .gitignore)
npx sdlc-kit --project

# Audit an existing project or multi-repo root folder & scan open issues across repos
npx sdlc-kit audit
npx sdlc-kit issues

# Run a read-only health & token-efficiency audit
npx sdlc-kit --doctor

# Install to all agents at once
npx sdlc-kit --all
```

### Alternative Install Methods

```bash
# Via skills CLI
npx skills add sumitroajiprabowo/sdlc-kit

# Via Claude Code plugin marketplace
/plugin marketplace add sumitroajiprabowo/sdlc-kit
/plugin install sdlc-kit@sdlc-kit
```

> Formerly `agent-sdlc`. Installs made with 0.1.0 are migrated automatically the next time you run `sdlc-kit`. If you installed the Claude plugin, reinstall it under the new name.

---

## Interactive App CLI (`sdlc` / `sdlc-kit`)

Run `sdlc` or `sdlc-kit` in any interactive terminal (or `sdlc-kit app` / `sdlc-kit --app`) to open the Claude-CLI-style SDLC cockpit:

<p align="center">
  <img src="https://raw.githubusercontent.com/sumitroajiprabowo/sdlc-kit/main/assets/app-cli-demo.svg" alt="sdlc-kit interactive App CLI cockpit: status banner, live slash command autocomplete (24 built-in + 13 /sdlc-*), 4-step arrow-key team setup wizard, and parallel /run --all" width="800">
</p>

- **Rounded status banner**: displays the active `version`, `workspace` (`single-repo` or `multi-repo` with child repo count), active `team.json` path & role count, and active orchestration runs.
- **Live `/` slash dropdown autocomplete**: type `/` at the `sdlc-kit › ` prompt to browse and filter commands with `↑` / `↓`, `Tab` (complete), `Enter` (run), `Esc` (close), plus command history.
- **24 built-in cockpit commands + 13 AI workflow references**:

| Command | Description |
|---|---|
| `/init` | One-command onboarding: install skills, scaffold project, configure team & run doctor |
| `/audit` | Audit existing project or multi-repo workspace SDLC readiness, security & CI/CD (`/audit [repo] [--json]`) |
| `/issues` | List & triage open GitHub/GitLab/local issues across single or multi-repo workspace (`/issues [pick\|--repo <name>\|--label <tag>]`) |
| `/team` | Configure multi-CLI `team.json` roster (`/team show`, `/team edit <role>`, `-p\|-g`, `--no-probe`, `--force`) |
| `/refresh` | Refresh detected AI CLIs, model caches & `team.json` (confirms before overwriting) |
| `/clis` | Show installed terminal coding agents (12 CLIs), model counts & effort tiers |
| `/doctor` | Run read-only health, separation-of-duties, `PATH` binary, multi-repo & token audit |
| `/inspect` | Inspect workspace stacks (Node, Go, Python, Rust, Java, PHP, Flutter, monorepo, infra), scripts & repos |
| `/status` | Show active orchestration runs, DAG status, ready steps & totals (`/status [slug]`) |
| `/start` | Initialize a new orchestration run (`/start <slug> [feature\|bugfix\|hotfix]`) |
| `/prepare` | Record baselines and generate step brief (`/prepare <slug> <step>`) |
| `/run` | Execute a step or autonomous parallel DAG wave until gate (`/run <slug> [step\|--all]`) |
| `/dag` | Render visual DAG pipeline, step statuses, dissents & cost (`/dag <slug>`) |
| `/board` | View colorized inter-role `board.md` messages (`/board <slug>`) |
| `/logs` | View worker report or script log (`/logs <slug> [step]`) |
| `/stats` | Show cumulative runs, tokens, cost & sendbacks across `.claude/tasks/` |
| `/approve` | Validate run and record user approval on a gate (`/approve <slug> <step>`) |
| `/rerun` | Reset a step and downstream dependents (`/rerun <slug> <step> [reason]`) |
| `/check` | Validate an orchestration run (`/check <slug>`) |
| `/ask` | Ask the configured `tech-lead` CLI a read-only question (`/ask <prompt>`) |
| `/install` | Install or update skills & 13 slash commands (`--claude\|--codex\|--copilot\|--gemini\|--all`) |
| `/help` | Show all CLI and AI workflow slash commands (English reference) |
| `/clear` | Clear screen and redraw status banner |
| `/exit` | Exit `sdlc-kit` interactive mode |

> Typing `/sdlc-` in the cockpit (or running `sdlc-kit /` / `sdlc-kit commands`) opens the English reference and usage for all 13 AI workflow commands (`/sdlc-audit`, `/sdlc-issues`, `/sdlc-spec`, `/sdlc-start`, `/sdlc-handoff`, `/sdlc-pickup`, `/sdlc-handoff-pr`, `/sdlc-adr`, `/sdlc-qa`, `/sdlc-review`, `/sdlc-ship`, `/sdlc-start-orchestration`, `/sdlc-refresh`).

---

## CLI Options

| Flag | Description |
|---|---|
| `--install` | Run installer directly (auto-runs in non-TTY or when target flags are passed) |
| `--claude` | Install skills, 13 slash commands & 2 subagents into `~/.claude/` |
| `--codex` | Install skills into `~/.agents/skills/` and the 13 commands as explicit-only skills in `~/.codex/skills/` |
| `--antigravity` | Install skills into `~/.agents/skills/` and the 13 commands as explicit-only skills in `~/.gemini/config/skills/` |
| `--cursor` | Install skills into `~/.cursor/skills/` and commands into `~/.cursor/commands/` |
| `--opencode` | Install skills into `~/.agents/skills/` and commands into `~/.config/opencode/commands/` |
| `--copilot` | Install skills into `~/.agents/skills/` and commands into `~/.copilot/commands/` |
| `--gemini` | Install skills into `~/.agents/skills/` and commands into `~/.gemini/commands/` |
| `--local` | Install a compact prompt (`<800` tokens) to `~/.sdlc-kit/LOCAL_PROMPT.md` |
| `--project` | Scaffold non-destructive project templates (`docs/`, PR template, `AGENTS.md`, `CLAUDE.md -> @AGENTS.md`, `.gitignore`) |
| `--all` | Install across `claude`, `codex`, `antigravity`, `cursor`, `opencode`, `copilot`, `gemini`, and `local` |
| `--optimize` | With `--claude`: backs up `~/.claude/settings.json` (the original `.bak` is never overwritten), then adds only the keys you haven't set: `opusplan` model, 200k context cap, tool search, auto-compact at 70%, bounded outputs, and a statusline showing context %, session cost, and token counts. Run `--claude --uninstall` to revert just those keys |
| `--doctor` | Run a read-only health & token-efficiency audit |
| `--json` | Emit machine-readable JSON for `--doctor`, `audit`, `issues`, `--check-run`, `--run-status`, and `stats` |
| `app` / `--app` | Launch interactive SDLC App CLI cockpit (`sdlc` or `sdlc-kit` in TTY) with live `/` slash autocomplete |
| `inspect` / `--inspect` | Inspect current repository (or multi-repo umbrella workspace) stack, scripts, profiles, CI & E2E |
| `audit` / `--audit [dir]` | Score (`0–100`) an existing project or multi-repo root folder across security/`.env`, CI/CD, tests, lockfiles, migrations & docs (`--repo <name>`, `--json`) |
| `issues` / `--issues [dir]` | List & triage open/closed GitHub (`gh`), GitLab (`glab`) & local issues across single or multi-repo folders (`--repo`, `--label`, `--milestone`, `--assignee`, `--search`, `--state`, `--limit`, `--pick`, `--json`) |
| `clis` / `--detect-clis` | Detect installed AI CLIs (12 terminal coding agents) & live models/efforts as JSON |
| `team` / `--setup-team` | Interactive 4-step wizard (`role > CLI > model > effort`) to configure `team.json` (`-p` / `--project`, `-g` / `--global`, `--no-probe`, `--dry-run`, `--force`) |
| `refresh` / `/refresh` / `--refresh` | Refresh detected AI CLIs, live model caches & `team.json` with overwrite confirmation (`-p`\|`-g`, `--force`) |
| `/` / `commands` / `/help` | Open interactive English slash command reference palette |
| `--check-run <dir>` | Validate an orchestration run (`run.json` + `board.md`) including DAG, anti-cheat baselines/placeholders, role drift, `when`/`join`, and `[DISSENT]` |
| `--init-run <dir>` | Initialize orchestration workspace (`--workflow <name>`, default `feature`) with `roleFingerprints` & repo `context` (refuses overwrite unless `--force` is passed). `--skip-role a,b` leaves roles out of this run only (never edits `team.json`; `tech-lead`, `reviewer` and `qa` cannot be skipped). `--repo <dir>` sets a nested git repo as the run's default target for roles without their own `repo` (agent working dir, branch guard, `checks`) |
| `--prepare-step <dir> <step>` | Record `artifactBaselines` (`sha256`) and generate a scoped `<step>-brief.md` with contracts & Message Enum |
| `--run-step <dir> <step>` | Execute a script, `owner`, parallel `panel`, or agent step, extract session/tokens, enforce 2x circuit breaker & `budget.maxCostUsd` (`--role`, `--force`, `--timeout <sec>`). Raw CLI output goes to `<step>.log` (`<step>-<role>.log` for panels); a panelist without a `Status:` line fails the panel; a retry after a failure starts a fresh session; write roles refuse to run on `main`/`master`/the default branch unless `--force` |
| `--run-all <dir>` | Autonomously execute ready DAG waves in parallel until reaching a human gate or completion (`--timeout <sec>` per step) |
| `--approve-gate <dir> <step>` | Validate via `--check-run` and record human approval (`approvedBy: "user"`) + board `DECISION` |
| `stats` / `--stats` | Aggregate cumulative runs, tokens, cost & sendbacks across `.claude/tasks/` (`--json`) |
| `mcp` / `--mcp` | Start zero-dependency stdio MCP server exposing 11 structured `sdlc_*` tools |
| `--worktree-setup <dir>` | Create or reuse a role git worktree (`--role <role>`, optional `--base <ref>`, optional `--repo <dir>` for roles without their own `repo`) |
| `--worktree-clean <dir>` | Remove managed role git worktrees (optional `--repo <dir>`) |
| `--rerun-from <dir> <step>` | Reset a step and all transitive downstream dependents to `pending` (`--from <step>`, `--reason <text>`) |
| `--check-paths <wt>` | Verify `git diff` in a worktree (or `role.repo` child repo) stays within owned `paths` (`--role <role>`, `--base <ref>`, optional `--repo <dir>`); enforces read-only (`0` changes) for `reviewer`/`security` with `paths: []` |
| `--run-status <dir>` | Show orchestration DAG status, ready steps, `[DISSENT]` lines, and duration/token/cost totals |
| `--workflow <name>` | Modifier for `--init-run`: select workflow (`feature`, `bugfix`, `hotfix`, or a name defined in `.sdlc/workflows/<name>.json`) |
| `--from <step>` / `--reason <text>` | Modifiers for `--rerun-from`: record send-back source and reason in `run.json` |
| `--role <role>` / `--base <ref>` | Modifiers for `--check-paths`, `team` (single-role edit), and `--worktree-setup` / `--worktree-clean` (orphan modifiers error safely) |
| `--no-orchestrator` | Skip installing `sdlc-orchestrator` (single-agent workflow only) |
| `--dry-run` | Preview actions without writing any files |
| `--force` | Overwrite or remove files even if they were not installed (or were edited after install) |
| `--uninstall` | Remove only files `sdlc-kit` installed and you haven't edited; reverts the settings `--optimize` added |

---

## Daily Developer Workflow

```text
[0] Audit/Repo   -> /sdlc-audit (existing project / multi-repo score) + Thin AGENTS.md (<4 KB) + docs/INDEX.md
[0b] Team/Triage -> sdlc -> /team -> /issues (or /sdlc-issues across repos) -> pick next issue
[1] Plan         -> /sdlc-spec (big features, approval gate) -> /sdlc-start #123 (size S/M/L; 1 Issue = 1 PR)
[2] Code         -> Planner designs -> Executor codes + targeted tests
[2b] Team        -> /sdlc-start-orchestration "<task>": roles on own CLI/model, design-review, gates (check-run first)
[3] Handoff      -> ctx >=70%: /sdlc-handoff -> /clear -> /sdlc-pickup   (team: /sdlc-handoff-pr)
                    HANDOFF.md keeps `Task | Stage | Size`; artifacts live in .claude/tasks/<slug>/
[4] Ship & QA    -> (S: tests only) /sdlc-qa -> /sdlc-review -> /sdlc-ship -> CI gate -> SemVer release -> Prod
[5] Incident     -> Bug: fix/#id + regression test | Prod outage: hotfix/ from tag, minimal diff, back-merge
```

### Usage by Agent

- **Claude Code**: Use `/sdlc-audit`, `/sdlc-issues`, `/sdlc-spec` (for big features), `/sdlc-start #123`, `/sdlc-handoff`, `/sdlc-pickup`, `/sdlc-handoff-pr`, `/sdlc-adr`, `/sdlc-qa`, `/sdlc-review`, `/sdlc-ship`, `/sdlc-start-orchestration`, and `/sdlc-refresh` directly. Task state is saved in `.claude/HANDOFF.md` and `.claude/tasks/<slug>/`. With `--optimize`, press `Shift+Tab` twice for Plan Mode (Opus) and approve to execute on Sonnet (`opusplan`).
- **Codex**: Run the 13 commands as skills: `$sdlc-audit`, `$sdlc-issues`, `$sdlc-start #123`, `$sdlc-spec`, `$sdlc-ship`, and so on (Codex removed custom prompts, so `/prompts:` no longer works). They load only when invoked. `$sdlc-workflow` and `$sdlc-orchestrator` are also available.
- **Antigravity**: Skills in `~/.agents/skills/` are discovered automatically; reference `sdlc-workflow` during `/plan` or `sdlc-orchestrator` for `/swarm` and subagents. The 13 commands (`/sdlc-audit`, `/sdlc-issues`, `/sdlc-start #123`, ...) are explicit-only skills in `~/.gemini/config/skills/` and load only when invoked.
- **Cursor**: Skills in `~/.cursor/skills/` are discovered automatically and the 13 commands are available from `~/.cursor/commands/`.
- **OpenCode**: Skills in `~/.agents/skills/` are discovered automatically; the 13 commands are in `~/.config/opencode/commands/`.
- **GitHub Copilot CLI**: Skills in `~/.agents/skills/` are discovered automatically; the 13 commands are in `~/.copilot/commands/`.
- **Gemini CLI**: Skills in `~/.agents/skills/` are discovered automatically; the 13 commands are in `~/.gemini/commands/`.
- **Local LLMs**: Load `~/.sdlc-kit/LOCAL_PROMPT.md` as your system prompt or project instruction.

---

## Multi-LLM Team (Pick Your Model per Division)

Assign **any CLI and LLM model independently per SDLC division** (`tech-lead`, `backend`, `frontend`, `mobile`, `qa`, `devops`, `security`, `reviewer`, plus custom roles like `data` or `ml`) across isolated git worktrees:

<p align="center">
  <img src="https://raw.githubusercontent.com/sumitroajiprabowo/sdlc-kit/main/assets/orchestrator-demo.svg" alt="sdlc-kit multi-LLM orchestrator pipeline: 12 terminal coding agents, effort tiers, multi-repo worktrees, parallel --run-all waves, design-review panel, check-paths, checks, two-person review, qa, gate-accept, and MCP server" width="880">
</p>

| Division / Role | Provider (CLI) | Example LLM Model | Effort | Access |
|---|---|---|---|---|
| `tech-lead` | Claude Code (`claude`) | `claude-opus-5-5` | `high` | lead branch / integration |
| `backend` | Antigravity (`agy`) | `gemini-4-neon-medium` | `medium` | write (owned paths) |
| `frontend` | Codex (`codex`) | `gpt-5.4` | `medium` | write (owned paths) |
| `mobile` (optional) | Antigravity (`agy`) | `gemini-4-hydrogen-medium` | `medium` | write (owned paths) |
| `qa` | OpenCode (`opencode`) | `opencode/deepseek-v4.1-flash-free` | `—` | test files only |
| `devops` | GitHub Copilot CLI (`copilot`) | `gpt-5.4` | `medium` | infra paths |
| `security` | Antigravity (`agy`) | `gemini-4-neon-high` | `high` | read-only |
| `reviewer` | Claude Code (`claude`) | `claude-opus-5-5` | `high` | read-only |

- **12 supported terminal coding agents + Custom CLI**: `sdlc-kit clis` (`--detect-clis`) auto-detects `claude` (Claude Code), `codex` (Codex CLI), `agy` (Antigravity), `copilot` (GitHub Copilot CLI), `opencode` (OpenCode), `gemini` (Gemini CLI), `aider` (Aider), `goose` (Goose), `cline` (Cline CLI), `roo` (Roo Code CLI), `plandex` (Plandex), and `amp` (Amp), plus a `0) Custom CLI` option for any other binary. Amp has no read-only mode, so it cannot take read-only dispatch (reviewer, security, design-review panel, `/ask`).
- **Live system model & effort discovery**: reads your local CLI caches and model commands (`~/.claude.json` + `claude --help`, `~/.codex/models_cache.json`, `agy models`, `copilot help config` + `copilot --help` + `~/.copilot/settings.json`, `opencode models`, `aider --list-models ""`, `~/.gemini/settings.json`, `~/.config/goose/config.yaml`) so every model only offers its actual supported reasoning efforts.
- **4-step arrow-key TUI wizard (`sdlc-kit team`)**: guides each role through **Role → CLI → Model → Effort** (skipping effort when a model has none or bakes it into the model name), optional multi-repo child `repo` & owned `paths`, separation-of-duties checks, a 45-second read-only `PONG` probe with interactive retry on failure, and overwrite confirmation when `team.json` already exists (`--force` bypasses). Optional `"effort"` per role is tracked in `roleFingerprints`.
- **Separation of duties**: `reviewer` and `security` must not share a CLI+model with any write division (setup warns, `--doctor` / `--check-run` enforce, and `--init-run` / `--run-step` / `--run-all` refuse to start until it is fixed).
- **Multi-repo workspaces**: when running from an umbrella directory with multiple child git repos, `--inspect` reports `mode: "multi-repo"` with each child repo's stack/scripts, and roles in `.sdlc/team.json` can set `"repo": "<child-dir>"` so `.claude/tasks/<slug>/` (`board.md`, `contracts/`, `run.json`) stays shared at root while worktrees, `--check-paths`, and PRs target each role's child repo.

```bash
sdlc                                  # launch interactive App CLI (/team, /refresh, /clis)
sdlc-kit clis                         # inspect 12 CLIs, live models & per-model effort tiers
sdlc-kit team -p                      # interactive wizard -> .sdlc/team.json (-g for global)
sdlc-kit refresh -p                   # re-scan CLIs/models and update team.json (confirms overwrite)
sdlc-kit /                            # open interactive English slash command reference
/sdlc-start-orchestration "<task>"    # run orchestration across the configured team
```

Configs live in global `~/.sdlc-kit/team.json` and per-project `.sdlc/team.json` (overrides per role). See [team-dispatch.md](skills/sdlc-orchestrator/references/team-dispatch.md) for the full role catalog and headless invocations.

**Run lifecycle**

- **Board & contracts**: roles communicate only through the lead via `.claude/tasks/<slug>/board.md` and shared `contracts/` (such as `api.md`, `events.md`, `schema.md`).
- **Workflows & conditional routing**: built-in `feature`, `bugfix`, and `hotfix` graphs run agent, script, and human `gate` steps in dependency order. Steps support optional `when: { step, route }`, `join: "all_success" | "any_success"`, and `conditional: true` (such as `knowledge` in `feature.json`, which requires `skipReason` when skipped); override or add project workflows in `.sdlc/workflows/<name>.json` and run with `workflow=<name>`.
- **Design review & debate**: before `gate-design`, a parallel `design-review` panel critiques `contracts/api.md` using bounded debate threads, a strict message enum, and non-blocking `DISSENT` surfaced at gates (see [team-debate.md](skills/sdlc-orchestrator/references/team-debate.md)).
- **Live threads**: roles keep per-run sessions in `run.json` so peer `QUESTION`/`OBJECTION` threads resume live instead of waiting for the next wave.
- **Anti-cheat validation & gates**: `--prepare-step` records `artifactBaselines` (`sha256`), `--check-paths` verifies worktree `git diff` stays inside owned `paths` before `integrate`, and `--check-run` rejects empty/placeholder (`{{...}}`) artifacts, stale unchanged artifacts, `roleFingerprints` drift, skipped gates/scripts/enabled roles, and unnormalized `lead` aliases. Before presenting a gate, run `npx sdlc-kit --check-run .claude/tasks/<slug>`, fix every error, and list open `[DISSENT]`; only the user approves (`approvedBy: "user"`), reruns with context, or sends back (`--rerun-from`).
- **Resume & timeouts**: run state is saved in `run.json`, so `/sdlc-start-orchestration resume <slug>` (or `--run-status`) continues from the next ready step, reuses recorded sessions and existing worktrees, and applies a 5-minute default timeout guard on worker/script steps.

**Deterministic Orchestration CLI**

```bash
npx sdlc-kit audit                                                       # score existing project or multi-repo root
npx sdlc-kit issues --pick                                               # list & pick issues across single/multi-repo
npx sdlc-kit clis                                                        # detect 12 CLIs, models & efforts (JSON)
npx sdlc-kit team -p                                                     # interactive 4-step team.json wizard
npx sdlc-kit refresh -p                                                  # refresh CLIs/models & confirm overwrite
npx sdlc-kit --inspect                                                   # detect stack, scripts, profiles, CI/E2E
npx sdlc-kit --init-run .claude/tasks/<slug> --workflow feature          # init run.json, board.md, roleFingerprints
npx sdlc-kit --prepare-step .claude/tasks/<slug> clarify                 # record artifact baseline + build brief
npx sdlc-kit --run-step .claude/tasks/<slug> backend                     # run single step (script/owner/panel/agent)
npx sdlc-kit --run-all .claude/tasks/<slug>                              # run parallel DAG waves until human gate
npx sdlc-kit --approve-gate .claude/tasks/<slug> gate-design             # validate & record user approval
npx sdlc-kit --check-paths ../<repo>-backend --role backend --base main  # verify worktree diff stays in owned paths
npx sdlc-kit --check-run .claude/tasks/<slug>                            # validate DAG, artifacts, board, dissents
npx sdlc-kit --run-status .claude/tasks/<slug>                           # show steps, ready queue, totals
npx sdlc-kit --rerun-from .claude/tasks/<slug> backend --from qa --reason "fix edge case"
npx sdlc-kit stats --json                                                # aggregate runs, tokens, cost & sendbacks
```

### Concurrency & safety

`--run-all` and `--run-step` are safe to run from several processes at once:

- `run.json` is revision-checked; a stale writer is rejected instead of overwriting newer state.
- A step claim fences the worker: if the step was reset, superseded, or its dependents already progressed, the stale worker's commit is refused.
- A gate cannot be approved while one of its prerequisites (direct or transitive) is being retried.
- Re-running a `done` step whose dependents already progressed fails closed with a hint; use `--rerun-from` to reset the step and everything downstream.

### MCP Server (`sdlc-kit mcp`)

Expose all 11 structured orchestration & workspace tools (`sdlc_inspect`, `sdlc_doctor`, `sdlc_audit`, `sdlc_issues`, `sdlc_list_clis`, `sdlc_init_run`, `sdlc_prepare_step`, `sdlc_run_status`, `sdlc_check_paths`, `sdlc_check_run`, `sdlc_rerun_from`) over stdio JSON-RPC 2.0 with zero runtime dependencies:

```json
{
  "mcpServers": {
    "sdlc-kit": {
      "command": "npx",
      "args": ["-y", "sdlc-kit", "mcp"]
    }
  }
}
```

Path arguments (`cwd`, `taskDir`) must stay inside the directory the server was started in, or in a git worktree of a repository inside it. Paths elsewhere are rejected, so start the server from the workspace you want it to act on.

See [team-protocol.md](skills/sdlc-orchestrator/references/team-protocol.md) for the board format, routing rules, and workflow schema.

### Editor validation

JSON Schemas for `team.json` and workflow files ship in [`schemas/`](schemas/). `sdlc-kit team` adds the reference to the `team.json` it writes; add it by hand to existing or custom files to get completion and typo warnings:

```json
{ "$schema": "https://unpkg.com/sdlc-kit/schemas/team.schema.json" }
```

```json
{ "$schema": "https://unpkg.com/sdlc-kit/schemas/workflow.schema.json" }
```

---

## Included Playbooks & Docs

- **[sdlc-workflow](skills/sdlc-workflow/SKILL.md)** — 0 → Production SDLC playbook with 9 on-demand references:
  - [architecture-checklist.md](skills/sdlc-workflow/references/architecture-checklist.md) — Idempotency, failure design, backward compatibility, data integrity
  - [monolith-and-microservices.md](skills/sdlc-workflow/references/monolith-and-microservices.md) — Modular monolith boundaries, service extraction, outbox, tracing, sagas
  - [clean-code.md](skills/sdlc-workflow/references/clean-code.md) — Coding discipline, layer boundaries, error handling, simplicity
  - [quality-gates.md](skills/sdlc-workflow/references/quality-gates.md) — Auto-detect format, lint, vulncheck, secret scan, API QA & load/stress testing
  - [security-checklist.md](skills/sdlc-workflow/references/security-checklist.md) — Multi-tenant isolation, session hygiene, OWASP, PII masking, audit logs
  - [ai-security-checklist.md](skills/sdlc-workflow/references/ai-security-checklist.md) — LLM/agent security: OWASP LLM & Agentic Top 10, prompt injection, guardrails, red teaming, model supply chain
  - [database-hygiene.md](skills/sdlc-workflow/references/database-hygiene.md) — Query plans, lock-safe migrations, pooling, short transactions, backups
  - [incident-response.md](skills/sdlc-workflow/references/incident-response.md) — SEV1–SEV4 tiers, 5-minute mitigation rule, comms, post-mortems
  - [developer-habits.md](skills/sdlc-workflow/references/developer-habits.md) — Observability, blameless post-mortems, code deletion, tech debt budget, DoD
- **[sdlc-orchestrator](skills/sdlc-orchestrator/SKILL.md)** — Token-safe multi-agent briefing & handoff protocol:
  - [team-protocol.md](skills/sdlc-orchestrator/references/team-protocol.md) — Board format, routing, gates, `run.json`, resume
  - [team-dispatch.md](skills/sdlc-orchestrator/references/team-dispatch.md) — Role catalog, roster, model probe, headless CLI invocations, report extraction
  - [team-debate.md](skills/sdlc-orchestrator/references/team-debate.md) — Design review, threads, dissent, live threads, message enum
  - [workflows/](skills/sdlc-orchestrator/references/workflows/) — Built-in `feature`, `bugfix`, and `hotfix` step graphs
- **[CHANGELOG.md](CHANGELOG.md)** & **[CONTRIBUTING.md](CONTRIBUTING.md)**

---

## What gets installed

| Target | Skills | Slash commands |
|---|---|---|
| `--claude` | `~/.claude/skills/` | `~/.claude/commands/` (+ subagents in `~/.claude/agents/`) |
| `--codex` | `~/.agents/skills/` | `~/.codex/skills/sdlc-*/` (invoke as `$sdlc-start`) |
| `--antigravity` | `~/.agents/skills/` | `~/.gemini/config/skills/sdlc-*/` (invoke as `/sdlc-start`) |
| `--cursor` | `~/.cursor/skills/` | `~/.cursor/commands/` |
| `--opencode` | `~/.agents/skills/` | `~/.config/opencode/commands/` |
| `--copilot` | `~/.agents/skills/` | `~/.copilot/commands/` |
| `--gemini` | `~/.agents/skills/` | `~/.gemini/commands/` |
| `--local` | `~/.sdlc-kit/LOCAL_PROMPT.md` | none |

Every installed file is recorded with a hash in `~/.sdlc-kit/manifest.json`. The installer skips files it didn't create, and `--uninstall` removes only files that are unchanged since install.

## Troubleshooting

- **"Skipped ... not installed by sdlc-kit"**: a file with that name already exists (e.g. your own `review.md`). Keep it, rename ours, or pass `--force` to overwrite.
- **Slash command name clashes**: every command carries the `sdlc-` prefix so it cannot collide with built-ins such as `/ship` or `/review` (a test enforces this). Installed commands never overwrite existing files. Old unprefixed commands (`/ship`, `/review`, ...) installed by 0.1.x are removed automatically on upgrade if you never edited them; edited ones are kept with a warning. Plugin installs are namespaced (`/sdlc-kit:sdlc-review`).
- **Task files show up in git**: `.claude/tasks/` and `.claude/HANDOFF.md` are local state. `--project` adds both to `.gitignore` and `--doctor` warns if either is missing.
- **Skills load twice**: you have both the Claude plugin and `npx --claude`. `--doctor` flags this; remove one with `npx sdlc-kit --claude --uninstall`.
- **Uninstall left a file**: it was edited after install. Delete it manually or use `--uninstall --force`.
- **Windows, macOS, Linux**: all three are tested in CI on Node 20 and 22. The installer and the `--optimize` statusline need only Node.js (no `bash` or `jq`). Windows `.cmd`/`.bat` CLI shims (e.g. npm-installed `claude.cmd`, `copilot.cmd`, `opencode.cmd`) are automatically resolved via `PATHEXT` and invoked through `cmd.exe`. Paths use your home directory (`%USERPROFILE%` on Windows). The Cursor and OpenCode directories are unverified on Windows.
- **Headless `agy` denies file reads**: inline the needed files in the brief. For read-only roles add "do not call any tool; answer from the inlined text". Never use permission-bypass flags.
- **`agy` "invalid model selection"**: tier-suffixed models (`-low`/`-medium`/`-high`) already fix the effort. Omit `--effort` or pass the matching value.
- **`--init-run` "run.json already exists"**: active runs are protected against accidental overwrites. Pass `--force` to re-initialize, or use `--run-status` / `resume <slug>` to continue.
- **`codex` session ID & `opencode` worktrees**: pass `--json` to `codex exec` (emits `thread_id` and `usage` on stdout; plain-text mode prints `session id:` on stderr), and run `opencode run` inside a subshell `(cd ../<repo>-<role> && opencode run ...)` so it binds to that worktree.
- **Running the installer directly in a terminal**: bare `sdlc` / `npx sdlc-kit` opens the interactive cockpit in a TTY. Pass `--install` (`npx sdlc-kit --install`) or explicit target flags (`--claude`, `--all`) to run the installer directly.
- **Existing `team.json` overwrite prompt**: `sdlc-kit team` and `refresh` confirm before overwriting an existing `~/.sdlc-kit/team.json` or `.sdlc/team.json`. Pass `--force` to skip the prompt, or use `/refresh` inside the cockpit to re-scan CLIs and models.
- **Model probe failed or timed out**: `team` runs a 45-second read-only `PONG` probe per role and lets you retry with another model/effort on failure. Verify the model is enabled on your CLI account plan or pass `--no-probe` to skip probing.
- **Requires Node.js >=20.**

## Verifying the token savings yourself

`npx sdlc-kit baseline` (`--json` for scripts) measures what the kit loads up-front versus on demand. Only the YAML frontmatter of each skill, command and subagent is always loaded; skill bodies, `references/` and command/agent bodies load only when invoked. Tokens are estimated as bytes / 4 (the total is rounded once, so it can differ by 1 from the sum of the rows).

| Part | Files | Up-front (~tokens) | Full (~tokens) |
|------|------:|-------------------:|---------------:|
| Skills | 2 | 175 | 2,715 |
| Slash commands | 13 | 365 | 4,738 |
| Subagents | 2 | 109 | 530 |
| References | 12 | 0 | 9,985 |
| **Total** | 29 | **648** | **17,968** |

About 3.6% of the kit loads up-front. A test fails if the up-front total grows past its budget. This is a size estimate, not a measured model bill. To confirm in a real session, in Claude Code run `/context` in a fresh session before and after `npx sdlc-kit --claude` and compare the "Skills" and "Slash commands" rows (only frontmatter loads up-front). Run `npx sdlc-kit --doctor` for a baseline audit.

## Development & Tests

```bash
npm run lint                                                                                       # Biome lint + format check
npm run format                                                                                     # Biome auto-format
npm run typecheck
node dist/bin/cli.js --help && node dist/bin/cli.js / | cat && node dist/bin/cli.js --inspect >/dev/null && node dist/bin/cli.js --doctor  # CLI smoke
npm pack --dry-run                                                                               # package contents
npm test                                                                                         # 17 hermetic suites in temp dirs
node dist/bin/cli.js --dry-run --all                                                             # preview install without writing
```

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md); report vulnerabilities via [SECURITY.md](SECURITY.md).

## License

MIT
