# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.17.8] - 2026-12-22

### Fixed
- `run-engine`: final fencing hardening after another Codex review pass. Retrying a `done` or `skipped` step now fails closed at commit if any transitive dependent progressed meanwhile (attempt count, or `ver` for gates, so a gate re-approval is seen), including dependents that failed or blocked after consuming the old result; there is deliberately no `any_success` exemption there, so redo such a step with `--rerun-from <id>`. Gate readiness now sees live retries beneath a `when` step and under skipped `any_success` joins, and a skipped step run by role override counts as a live prerequisite. A retry of a failed or blocked branch is no longer treated as a first attempt. Ancestor and dependent traversals are memoized/indexed, fixing exponential time on long `when` chains under the run lock (#171, #172, #173, #174, #175, #176, #177).

## [0.17.7] - 2026-12-22

### Fixed
- `run-engine`: closes the remaining fencing races left open in 0.17.6. A worker's commit is now validated against the state it built on, not just its claim: a claim records the `done` (and looked-through skipped) prerequisites it started from, and a `done`, `failed` or `blocked` commit is refused if any of them was redone or executed since ("prerequisite was redone"); a commit is also refused when a prerequisite is being retried, or when a dependent already progressed or is claimed in flight. Direct runs fence the step as read (`runId`, `ver`, status, attempts) so a claim taken after another worker finished is rejected, and claiming a `done` step whose dependents already progressed is refused atomically with a `--rerun-from <id>` hint. Gate readiness and scheduling now see live retries of transitive ancestors and of a `when.step`, and handle `any_success` joins and skipped branches (including nested skipped joins and role-overridden skipped steps) consistently (#161, #163, #164, #165, #166, #167).
- Behaviour change: re-running a `done` step whose dependents already progressed now requires `--rerun-from <id>`.
- Documented limit: a first-attempt failure of one `any_success` branch after the join already succeeded via another branch is intended semantics and does not invalidate the join.

## [0.17.6] - 2026-12-22

### Fixed
- `run-engine`: `run.json` integrity no longer depends on the lock lease or pid liveness. Every commit is a compare-and-swap on a revision (`rev`) published as an exclusive `run.revs/<rev>.json` marker (hard link, `wx` fallback); a loser gets a conflict and retries, so a second lock holder cannot lose or supersede an update. Readers roll forward from the highest complete marker and fail closed on unreadable state. Each run has a `runId` epoch and each step a `ver` counter, so stale claims, approvals and `--run-all` selections are rejected after a reset, rerun or `--force` init. File side effects (reports, logs, board) run after the winning commit through symlink-refusing, mode-preserving staged writes. `--force` init moves an unusable `run.json` aside instead of failing (#147, #148, #149, #150, #151).
- Documented limits: a direct reader of `run.json` may briefly lag marker-aware readers; side effects outside `run.json` are best-effort fenced; a crash between publishing `done` and publishing artifacts is recovered with `--rerun-from`; a crashed `wx`-fallback writer on a filesystem without hard links fails closed with an explicit message; do not hand-edit `run.json` while an engine runs. Known open follow-ups (#161): a resumed or losing worker's `failed` commit can still land under an already-approved gate, and gate readiness does not yet consider retries of transitive ancestors or `any_success` through skipped branches.

## [0.17.5] - 2026-12-22

### Fixed
- `run-engine`: stale `run.lock` takeover no longer uses a shared mutex. Contenders claim the takeover through identity-keyed claim files (`run.lock.claim-<ino>-<mtime>-<n>`) created atomically, so no shared file is ever removed to make progress and only one contender wins each generation; lock and claim publication are atomic with the lease counted from publication (#136, #137, #138, #139, #140, #141, #142, #143, #144). Mutual exclusion holds while no process is suspended longer than the 10-minute lease inside a short section and all contenders share one PID namespace; do not run sdlc-kit <=0.17.4 concurrently on the same run during upgrade.

## [0.17.4] - 2026-12-22

### Fixed

- **run-engine**: the takeover mutex falls back to an exclusive create on filesystems without hard links, so stale locks stay recoverable there (#133).


## [0.17.3] - 2026-12-22

### Fixed

- **run-engine**: the takeover mutex is created atomically by hard link and a dead mutex is removed by verified rename, so it is never read empty or deleted while live (#130).


## [0.17.2] - 2026-12-22

### Fixed

- **run-engine**: a panel log whose name differs from a step artifact only by case is no longer skipped on case-sensitive filesystems (#125, #126).


## [0.17.1] - 2026-12-22

### Fixed
- **run-engine**: an empty takeover mutex is not mistaken for a dead taker, and a lock held by a live-but-reused pid is recoverable after 10 minutes (#123).
- **run-engine**: a stale lock is only taken over when its owner pid is dead; panel log collisions are checked case-insensitively and the log reference is omitted when no log is written (#122).
- **run-engine**: panel member logs are best-effort and never overwrite the step's own report or artifacts (#121).
- **run-engine**: stale-lock takeover is serialized by a `run.lock.takeover` mutex; takers re-verify the lock under it and unlink only the exact dead lock, with no move-and-restore step that could leave two owners (#118, #120).
- **run-engine**: panel member logs are written inside `commitStep` after the claim is verified, so a fast panelist cannot leave a log behind when a reset supersedes the step (#119).

- `run-engine`: stale `run.lock` takeover fingerprints the lock (content and mtime), re-checks before the move and restores a live lock atomically.
- `run-engine`: panel member logs are written under the run lock after the claim check.

- `run-engine`: a stale `run.lock` takeover verifies the moved lock still matches what was seen stale, so a live owner's fresh lock is never discarded.
- `run-engine`: a direct `--run-step` retry folds the failed attempt's spend into the run total instead of overwriting it.
- `run-engine`: `--run-all` no longer schedules a step that already holds a fresh claim.
- `run-engine`: worker logs, reports and board entries are written only under a verified claim, so a superseded worker leaves nothing behind.
- `check-run`: strikes are counted per attempt; `--rerun-from` writes a `# rerun:` marker to `board.md` that restarts the count.
- `run-engine`: a rejected `--role` override is refused before artifact baselines are refreshed.
- cockpit: Backspace removes a whole emoji instead of half of a surrogate pair, and `/ask` is stored in history without its free-text argument.

- Review hardening: MCP bounds unterminated headers and oversized newline frames; piped `[FAILED]`/`[BLOCKED-*]` results exit non-zero; history file is re-chmodded to 0600; `--prepare-step` rejects `--dry-run`; `--search` accepts values like `-label:x`.
- Uninstall keeps the statusline script while a preserved `statusLine` setting still runs it, and legacy statusline migration no longer redirects to an unmanaged script.
- `join: any_success` no longer runs early when one branch is skipped and another is still pending; a blocked step makes a re-run report `failed` instead of `idle`.
- Team setup gives up after three empty answers for a custom CLI model instead of looping forever (#89 C-M15).
- TUI truncation is code-point safe and non-ASCII input is accepted (#90 C-L3, C-L4).
- MCP server rejects oversized and malformed frames (#91 C-L7).
- Cockpit: quote-aware argument parsing, non-zero exit for failing piped sessions, piped answers for `/team` and `/refresh`, slash-only history merged on save with mode 0600 (#89 C-M9, C-M10, C-M16, C-L2).
- Gemini CLI commands install as TOML (`description`, `prompt`, `{{args}}`) in `~/.gemini/commands/`, migrating old kit-owned `.md` files; doctor counts `.toml` (#86 E-M1).
- Target detection ignores a kit-created `~/.agents`; a preserved user-owned Codex `SKILL.md` gets no `agents/openai.yaml` and is not counted by doctor (#86 B-M13, B-M14).
- Install and `--dry-run` report a destination blocked by a file/directory type mismatch instead of reporting success or crashing (#86 B-M15).
- Uninstall keeps shared skills only for kit-owned commands of other providers, not unrelated user files (#86 B-L2).
- `--force` no longer deletes user-owned skills in legacy migration directories (#86 B-M5).
- Doctor honors gitignore negation order (#87 B-M16).
- Bare `--uninstall` also removes a local-only install (#86 B-L1).
- QA/ship guidance now says to use `set -o pipefail` so `| tail` does not mask a failing gate (#97 E-M4).
- MCP server rejects requests before `initialize` (-32002), validates `initialize` params, answers unknown tools with -32602, honors stdout backpressure and shuts down on stream `close`/`error` as well as `end` (#91 C-M18, C-M19, C-L8).
- Doctor finds the team roster in ancestor directories, like the runtime does (#87 B-L5).
- TUI prompts restore raw mode and detach listeners when the input stream ends, and a long confirmation title no longer hides the Yes/No controls (#90 C-M13, C-M14).
- Cockpit history: Up/Down keep walking history after a recalled slash command opens the autocomplete dropdown; an input stream that ends mid-prompt restores raw mode and returns EOF. East-Asian wide characters and emoji count as two cells for truncation and row counting (#90 C-M11, C-M14, wide-character rows).
- Ctrl+C in a text prompt is reported as a normal setup cancellation, and terminal control sequences in scanned task headings and issue titles are stripped (#90 C-L5, D-L02).
- Review/QA/ship commands inspect staged diffs and tracked sensitive files, the default-branch fallback in `/sdlc-review` now works, the orchestrator demo uses `/run <slug> --all`, and orchestrator references name artifacts by step id (#97 E-M5, E-M6, E-L5, E-L6).
- Tests count physical lines (trailing newline ignored), assert manifest lists equal the shipped files, and describe 13 commands (#98 E-L1, E-L3, E-L7).


## [0.17.0] - 2026-12-21

### Fixed
- `audit` on a missing path now fails instead of reporting 100/100, and the statusline no longer crashes on `null` or array JSON input.
- TUI (#90): Ctrl+Y / Ctrl+N no longer answer a confirmation prompt. Deferred: history navigation order, long-title controls, raw-mode cleanup on stream end, non-ASCII input, wide-character truncation.
- MCP (#91): requests with a non-`2.0` JSON-RPC version or a boolean/object id get `-32600`, and non-object `tools/call` arguments get `-32602` instead of silently becoming `{}`. Deferred: initialize-before-use gating, frame size limit, stdout backpressure.
- Docs/tests (#97, #98): README token totals, suite count and `--workflow` wording corrected, `/run <slug> --all` in the orchestrator skill, `frontmatterBytes` no longer swallows a later `---` separator, and the doctor/detect-clis subprocess tests run with an isolated HOME. Deferred: shell pipeline status guidance in templates, staged-diff review wording, step-id artifact names, line-count and registry-inventory test hardening.
- Doctor (#87): `ENABLE_TOOL_SEARCH="false"` is no longer counted as an active guardrail and an unreadable `.claude/rules` entry no longer aborts the report. Deferred: ignore-order evaluation, ancestor roster lookup.
- Installer (#86): duplicate warnings (e.g. a modified skill reported twice on uninstall) are collapsed. Deferred: legacy-cleanup scoping for excluded files, provider-ownership tracking, Gemini TOML commands, shared-dir detection and destination validation in dry-run.
- Audit (#96): each existing `.env*` file is matched against `.gitignore` rules (a lone `.env.*` no longer hides `.env`, `!` negations respected), bare `TRUNCATE <table>` is flagged, and a "not backward-compatible" comment no longer suppresses a destructive-migration warning. Deferred: nested-repo reporting under a root repo and silent file-limit omissions.
- Process handling (#93): `runProcess` honors its never-reject contract for invalid arguments and ignores output arriving after timeout/abort; synchronous CLI probes and tracker calls treat a timed-out spawn as failure instead of status 0. Deferred: descendant-kill verification, output caps while collecting, and Windows `taskkill` fallbacks.
- Team setup (#94): rewriting `team.json` preserves unrelated top-level keys such as `budget`, and a role literally named like an `Object` property (`constructor`) no longer crashes CLI selection. Deferred: scope-leak of project roles into global edits, concurrent-edit merging, and probe-failure model sharing.
- Manifest (#85): a corrupt manifest is reported instead of silently reset (and deleted on uninstall), and ownership records that are not normalized absolute paths (e.g. `dir/../notes.md`) or have non-string hashes are ignored. Deferred: concurrent-install locking, legacy-command ordering, and project-only version bumps.
- Installer settings (#84): `--optimize` no longer activates a statusline script it skipped as user-owned, ignores non-object `settings.json`, and uninstall keeps a statusLine carrying user-added keys. Deferred: manifest persistence/locking rework, case-insensitive Windows keys, shell-escaping of the home path.
- Filesystem safety (#83): `writeFileAtomic` uses an unpredictable, exclusively created temp file with the final mode applied at creation, and `--setup-team` writes through it and treats a dangling symlink destination as existing. Deferred: symlink checks for project scaffolding paths in the installer.
- Retries and budget (#80): reruns carry discarded spend forward so `maxCostUsd` cannot be reset by `--rerun-from`, script steps obey the failed-twice circuit breaker, and the `stale` flag is cleared after a successful re-run.
- Run status (#75): a run whose only remaining steps are failed now reports `failed` (non-zero exit) instead of `idle`, and a completed run that spent exactly its budget is `completed`, not `blocked-budget`.
- Checks (#81): default checks are resolved from the execution directory itself (never a persisted/outdated run context), multi-repo script steps share one step deadline instead of one timeout per repo, and owner resolution understands Windows backslash paths.
- Issue scanner (#95): remote URLs are redacted of credentials in warnings, `ssh://` URLs with a port parse correctly, provider detection no longer matches any host merely containing `github`/`gitlab` (so tokens are not sent to look-alike hosts), tracker JSON is schema-checked, and the child output buffer is raised to avoid `ENOBUFS`.
- Provider dispatch (#92): Goose always pins `GOOSE_MODE` (read-only no longer inherits a permissive mode when no model is set) and resumes with `--resume --session-id`; custom CLIs given as relative paths are rejected. Deferred: agy `--dangerously-skip-permissions` for headless writes (needed for shell commands), model support per CLI, Windows prompt flattening.
- CLI validation (#88): conflicting primary actions, flag-like values (`--init-run -h`), non-integer `--limit`, `-g` with `-p`, `--dry-run` on mutating commands and a bare `--json` are rejected instead of acting; `/install --help` no longer installs. **Behavior change:** combining several primary actions now errors.
- Identifier/containment (#82): step ids must match a portable grammar (no `..`/separators), `validateWorkflow` tolerates null steps, `initRun` refuses symlinked `run.json`/`board.md`/`contracts`, and the issues scanner ignores symlinked `run.json`/`plan.md`.
- Role permissions (#78): dispatch refuses disabled/skipped roles and read-only↔write step role overrides; separation-of-duties treats an unspecified model as the CLI default; `/ask` honours a disabled tech-lead. Tech-lead default-branch guard is unchanged (deferred).
- Worktree safety (#77): `--worktree-setup` only reuses a sibling directory that is a registered git worktree of the repo; `--worktree-clean` refuses foreign or dirty worktrees (no more `--force`) and surfaces roster errors; owned-path checks use NUL-delimited git output and flag renames whose source is outside the owned paths. **Behavior change:** cleanup of a worktree with uncommitted changes now fails until they are committed or discarded.

- Worker outcomes are parsed once from the structured `Status:` line (also `**Status:** X` and `- **Status**: X`) and used for every decision. A worker that exits 0 with `Status: FAIL` or `BLOCKED` is no longer recorded `done`, and prose that merely mentions "Status: BLOCKED" no longer misclassifies a report (#79).
- A panel is `blocked`/`failed` when any panelist reports `BLOCKED`/`FAIL`, and is rejected when an enabled panelist has no configured CLI (#79).
- Panelists only receive board messages addressed to them, `all` or `tech-lead`, not each other's private messages (#79).
- `--check-run` reports an error when the same sender records two strikes in one step, invalidating that report (#79).
- A step or gate is only ready when its prerequisites are done (or skipped), so `gate-accept` can no longer be approved or `--run-step` run before the work it depends on. Behaviour change: such calls now fail with "not ready: waiting for ..." (#74).
- `--approve-gate` validates the run before recording approval and reverts it on any error, and `--run-all` stops with the validation errors instead of continuing on an invalid board. A run only completes when every step is settled and each gate is approved by the user (#74).
- `--check-run` rejects `__proto__`, `constructor` and `prototype` as step ids and rejects a skipped gate, including a conditional one (#74).
- Run mutations are serialized with a per-run `run.lock`, and each step takes a claim before a worker starts. A second worker for the same step is rejected ("already running"), and a result from a step that was reset or superseded while running is discarded instead of overwriting the new state (#76).
- A wave now waits for every sibling step and aborts them when one fails, instead of leaving workers running after the error is reported. `--init-run --force` archives the previous `board.md` as `board.<ts>.prev.md` so old messages cannot fail validation of the new run (#76).

## [0.16.5] - 2026-12-21

### Fixed

- Codex write roles (`qa`, `frontend`) now run with `sandbox_workspace_write.network_access=true`, so test suites that bind a local port (for example Nuxt/Vitest server tests) no longer fail with `EPERM` and leave QA `BLOCKED`. Read-only roles are unchanged.

## [0.16.4] - 2026-12-20

### Fixed

- Briefs for read-only roles (`reviewer`, `security`) now include a `## Check Results` section with the status and the last 40 lines of the log of each script step they depend on (for example `checks.log`). These roles run in a read-only sandbox where build tools such as Nuxt and Vitest cannot write their cache, so they used to report `BLOCKED` instead of seeing the lead's results.

## [0.16.3] - 2026-12-20

### Fixed

- `--init-run` and `--run-step` / `--run-all` now refuse a `team.json` that breaks separation of duties (for example `qa` and `reviewer` on the same CLI+model), instead of failing only at `--approve-gate` after all the work is done. The error names the fix: give the reviewer a different CLI or model (`sdlc-kit team --role <role>`). `--force` does not bypass it.
- `--run-status` now prints the text of each validation error as `[ERROR] ...`, not only the error count.

## [0.16.2] - 2026-12-10

### Fixed

- `agy` write-role dispatch now passes `--dangerously-skip-permissions` with `--mode accept-edits`: headless `accept-edits` denied every shell command (including allowlisted ones such as `go test`), which failed fix steps. Read-only roles (`--mode plan`) are unchanged.

## [0.16.1] - 2026-12-09

### Fixed

- `--run-all` no longer loses a step result when steps of the same parallel wave finish at different times: an agent step re-reads `run.json` after its CLI returns, so a sibling's `failed` or `done` status is not overwritten by a stale copy.

### Added

- A scenario test drives `--run-all`, `--approve-gate`, `--run-step` retry, and `--rerun-from` through the real CLI against a fake agent CLI in a multi-repo workspace.

## [0.16.0] - 2026-12-09

### Added

- `sdlc-kit baseline` (`--json`) measures the always-loaded (frontmatter) versus on-demand tokens of the shipped skills, commands, and subagents, and a test enforces an up-front budget.

## [0.15.5] - 2026-12-07

### Added

- Briefs now include a `## Plan` section (first 120 lines of `plan.md`) before `## Contracts`.

### Fixed

- `--run-step` and `--run-all` rebuild `<step>-brief.md` on every run, so a changed `contracts/`, board or `plan.md` reaches the next attempt instead of a stale brief.
- Board lines addressed to `owner` or to the resolved owner role now reach an `owner` step's brief, and `--check-run` accepts `owner` as a board participant.

## [0.15.4] - 2026-12-07

### Added

- `--init-run --repo <dir>` sets a nested git repo as the run-level target for roles without their own `repo` in `team.json`, so agents, the default-branch guard and `checks` run in that repo instead of the umbrella root. `--worktree-setup`, `--worktree-clean` and `--check-paths` accept the same `--repo`.

### Fixed

- The role an `owner` step actually ran as is stored in `run.json`, and script steps (`checks`) use it to find the right repo instead of falling back to the workspace root.

## [0.15.3] - 2026-12-07

### Added

- `--init-run --skip-role a,b` leaves roles out of one run (stored as `skipRoles` in `run.json`) without editing `team.json`. `tech-lead`, `reviewer` and `qa` are protected, and `--check-run` rejects a hand-edited protected or unknown entry.
- Agent steps write `<step>.log` and panel steps `<step>-<role>.log` with the raw CLI stdout and stderr (tail-capped at 256 KiB).
- Briefs now include a `## Rules` section: one shell command per tool call (no `&&`, `;`, `|`), and no commit, push or branch switch.
- `--timeout <seconds>` (1-3600) for `--run-step` and `--run-all`, replacing the fixed 300s limit. A step that hits it records `timedOut: true` and the CLI prints `TIMEOUT`.

### Fixed

- E2E config (Playwright, Cypress) is detected inside `src/web/`, `frontend/` and `app/`, not only at the repo root.
- A panelist that returns no `Status:` line now fails the panel instead of passing silently, and a timed-out panelist records `timedOut`.
- A retry after a failed or blocked step starts a fresh CLI session instead of resuming the failed one.
- Write steps refuse to run on `main`, `master` or the remote default branch unless `--force` is passed.
- A worker report whose status line is decorated with markdown (`**Status: DONE.**`, `> Status: DONE`, `## Status: DONE`) is no longer treated as having no status.
- The `feature` workflow declares `release-plan-report.md`, the file the engine actually writes, so `--check-run` no longer reports a missing `release-plan.md`.
- Script steps (`checks`) in a multi-repo workspace run in each finished role's `repo` directory instead of the workspace root, and fail if any repo fails.
- Once every gate is approved, `--check-run` reports `team.json` drift and "cannot be skipped while role is enabled" as warnings instead of errors, so restoring `team.json` after `gate-accept` does not reopen a finished run.

## [0.15.2] - 2026-12-05

### Fixed

- `audit` no longer reports `DROP`/`TRUNCATE` in rollback migrations (`*.down.sql|ts|js` or a `down/` folder) as P1.
- `audit` no longer asks every child repo of a multi-repo workspace to ignore `.claude/tasks/` when the root `.gitignore` already does.
- `--doctor` and the `team` wizard warn about owned paths that do not exist and are not role defaults.
- The `--doctor` separation-of-duties warning now says that `--check-run` treats it as an error.

## [0.15.1] - 2026-12-05

### Fixed
- Script steps run through a shell again in `--run-step`, `--run-all` and the app shell; compound commands such as `npm run lint && npm test` failed with `ENOENT`. A timeout or abort now also stops the processes the command started.
- A panelist that cannot be dispatched (for example Amp, which has no read-only mode) is reported as `Status: FAIL` and fails the step, instead of throwing after the other panelists ran.

### Changed
- Internal: one async step engine and one spawn-with-timeout helper (`runProcess`) replace the duplicated copies. Passing an already-aborted signal now returns exit code 130 instead of throwing.

## [0.15.0] - 2026-12-04

### Added
- JSON Schemas for `team.json` and workflow files (`schemas/`). `sdlc-kit team` and the bundled workflows reference them through `$schema`.

### Changed
- Internal: the read-only roles (`reviewer`, `security`) are now defined in one place.

## [0.14.0] - 2026-12-04

### Security
- Windows: arguments passed to `.cmd`/`.bat` CLI shims (including step briefs) are now fully escaped for `cmd.exe`, closing a command-injection path.
- MCP tools only accept paths inside the server workspace, or git worktrees of repositories in it, and validate argument types. **Behavior change:** paths elsewhere are now rejected.
- `--worktree-setup` / `--worktree-clean` reject role names containing path syntax, and setup requires the role to exist when a roster is present.
- Read-only dispatch to Amp is refused because Amp has no read-only mode; `--doctor` warns about it and the auto preset no longer assigns Amp to reviewer or security. **Behavior change:** assign reviewer, security and panel roles to another CLI.
- Gemini CLI is dispatched with `--approval-mode default` for read-only roles.

### Fixed
- Gemini CLI write steps can now edit files headlessly (`--approval-mode auto_edit`).
- MCP `Content-Length` framing counts bytes, so non-ASCII messages no longer desync the stream; internal errors are reported as `-32603` instead of a parse error.
- `run.json`, `~/.claude/settings.json` and the install manifest are written atomically; a corrupt `run.json` now names the file.
- Timed-out or aborted CLI runs are force-killed (process tree on Windows).
- One failing worktree removal or panel member no longer abandons the others.
- Statusline no longer abbreviates sibling directories of `$HOME`; Windows drive paths are rejected as artifact paths.

### Documentation
- `SECURITY.md` describes headless agent permissions and the workflow script trust boundary accurately.
- Fixed the module graph and test command in `AGENTS.md`, the subagent permissions and MCP path scope in `README.md`, the `/install` help text, and the CLI list in the package description. Tests now keep the test list and lockfile version in sync.

### Tests / CI
- Added coverage for the remaining MCP tools, workflow validation, route conditions, artifact paths and the non-TTY spinner; tests no longer read the developer's git or home configuration.
- CI also runs Node 24 and prints a coverage report; the release workflow smoke-tests the CLI and package before publishing.

## [0.13.0] - 2026-12-02

### Added
- **Existing Project & Multi-Repo Workspace Auditor (`lib/project-audit.ts`, `sdlc-kit audit`, cockpit `/audit`, `/sdlc-audit`, MCP `sdlc_audit`)**:
  - Zero-network, bounded deterministic workspace auditor scoring SDLC readiness (`0–100`, grade `A–D`) across single repositories and multi-repo root folders (`--repo <name>` filter, `--json`).
  - Reports prioritized `P0` / `P1` / `P2` findings across unignored `.env` files, redacted secret signatures, missing CI/CD or tests/lint/lockfiles, oversized `AGENTS.md`/`CLAUDE.md` (`>4 KB`), unpinned `curl | sh` & `:latest` container tags, and destructive SQL migrations without Expand-Contract safety notes.
  - Added `/sdlc-audit` AI slash command (`commands/sdlc-audit.md`) pairing `sdlc-kit audit --json` with targeted checklist inspection.
- **Cross-Project Issue Scanner & Triage (`lib/issues-scanner.ts`, `sdlc-kit issues`, cockpit `/issues`, `/sdlc-issues`, MCP `sdlc_issues`)**:
  - Auto-detects GitHub (`gh` + enterprise `GH_HOST`) and GitLab (`glab` + self-hosted `GITLAB_HOST`) git remotes plus local `.claude/tasks/` items across single repositories and multi-repo root directories (`--repo`, `--label`, `--milestone`, `--assignee`, `--search`, `--state`, `--limit`, `--json`).
  - Infers suggested workflow (`hotfix` / `bugfix` / `feature`) and scope (`S` / `M` / `L`), supports interactive arrow-key issue picking (`sdlc-kit issues --pick` / cockpit `/issues pick`) to initialize runs directly, and adds `/sdlc-issues` (`commands/sdlc-issues.md`; `13` total slash commands, `24` cockpit commands, `11` MCP tools).

### Fixed
- **Narrow-Terminal TUI Redraw Clamping (`lib/tui.ts`, `lib/app-shell.ts`)**:
  - Added ANSI-aware `stripAnsi`, `truncateAnsi`, and `countVisualRows` so `tuiSelect`, `tuiConfirm`, `withSpinner`, and live `/` dropdowns clamp lines to `columns - 1` (with compact `<92`-col hints) and count physical wrapped rows, eliminating header duplication on 80-column terminals.
- **Animated README SVGs (`assets/demo.svg`, `assets/app-cli-demo.svg`, `assets/orchestrator-demo.svg`)**:
  - Eliminated right-edge text clipping, `/` prompt cursor overlap, and blank `t=0` frames, and updated visuals for `v0.13.0`, `/audit`, `/issues`, `13` slash commands, `24` cockpit commands, and `11` MCP tools.

## [0.12.0] - 2026-12-01

### Added
- **Interactive App CLI Cockpit (`lib/app-shell.ts`, `sdlc` + `sdlc-kit` binaries, `app` / `--app`, `--install`)**:
  - Launching `sdlc` or `sdlc-kit` in an interactive TTY (or `sdlc-kit app` / `--app`) opens a Claude-CLI-style cockpit with a rounded status banner (`version`, `workspace`, active `team.json`, active runs) and `sdlc-kit › ` prompt.
  - Live `/` dropdown autocomplete in English (`↑`/`↓`, `Tab`, `Enter`, `Esc`, history) covering 22 built-in cockpit commands (`/init`, `/team`, `/refresh`, `/clis`, `/doctor`, `/inspect`, `/status`, `/start`, `/prepare`, `/run`, `/dag`, `/board`, `/logs`, `/stats`, `/approve`, `/rerun`, `/check`, `/ask`, `/install`, `/help`, `/clear`, `/exit`) and all 11 `/sdlc-*` workflow references.
  - Added `--install` flag for direct non-interactive/explicit installation in TTY environments while preserving automatic install in non-TTY/CI.
- **Zero-Dependency Arrow-Key TUI (`lib/tui.ts`)**:
  - Added `tuiSelect` (scrollable viewport, `PageUp`/`PageDown`, live type-to-filter, `Esc`/`Ctrl+C` handling), `tuiConfirm`, `tuiText`, `withSpinner`, `SetupCancelledError`, `createStyle` (respecting `NO_COLOR`), automatic non-TTY piped-stdin fallback, and guaranteed raw-mode + cursor restoration.
- **12 Terminal Coding Agents & Live Model/Effort Discovery (`lib/cli-discovery.ts`, `lib/team-setup.ts`)**:
  - Auto-detects 12 terminal coding agents (`claude`, `codex`, `agy`, `copilot`, `opencode`, `gemini`, `aider`, `goose`, `cline`, `roo`, `plandex`, `amp`) plus a `0) Custom CLI` fallback via `sdlc-kit clis` (`--detect-clis`), with a 10-minute `~/.sdlc-kit/cli-cache.json` TTL cache and `buildDispatchCommand` across all 12 CLIs.
  - Reads live local model caches and CLI help/lists (`~/.claude.json` + `claude --help`, `~/.codex/models_cache.json`, `agy models`, `copilot help config` + `copilot --help` + `~/.copilot/settings.json`, `opencode models`, `aider --list-models ""`, `~/.gemini/settings.json`, `~/.config/goose/config.yaml`) and restricts each model's effort prompt to its actual supported levels.
  - Interactive 4-step wizard (`role > CLI > model > effort`, `-p` / `-g`, `--role <name>` single-role edit, Auto-Preset, `--no-probe`, `--dry-run`, `--force`), async 45s read-only `PONG` probe with interactive retry on failure, separation-of-duties resolution, and existing `team.json` overwrite confirmation.
  - Added 11th slash command `/sdlc-refresh` (`commands/sdlc-refresh.md`), `refresh` / `/refresh` CLI subcommand, and `/` / `commands` interactive English slash reference palette.
- **GitHub Copilot CLI, Gemini Target, Guardrails & `effort` Support**:
  - Added `--copilot` and `--gemini` installer targets, `team-clis` `PATH` verification in `--doctor`, `--json` output (`--doctor`, `--check-run`, `--run-status`, `stats`), `budget.maxCostUsd` pause guardrail, `--worktree-setup` / `--worktree-clean`, and optional `effort` field on `RosterRole` tracked in `roleFingerprints`.
- **Biome Linting & Formatting (`biome.json`, `@biomejs/biome` dev-only)**:
  - Added `npm run lint` / `npm run format` scripts and CI/Release lint checks (0 errors, 0 warnings).
- **Autonomous Parallel DAG Engine, Streaming Cockpit, MCP Server & Broader Stack Detection**:
  - Added async `runStepAsync` (handling `role: "owner"` auto-resolution, parallel `role: "panel"` execution, stack-aware `checks` synthesis, and `routeMessagesToBoard`), `runNextWave`, `runUntilGate` (`--run-all`), and `collectRunStats` (`stats` / `/stats`).
  - Upgraded `sdlc` cockpit with non-blocking async `/run` (`--all` or single step) & `/ask` with `Ctrl+C` abort + live spinner, plus `/dag`, `/board`, `/logs`, `/stats`, and `/init` (`22` built-in cockpit commands).
  - Expanded `lib/context-inspector.ts` for monorepos (`turbo.json`, `nx.json`, `pnpm-workspace.yaml`), Java (`pom.xml`/Gradle), PHP (`composer.json`), Flutter (`pubspec.yaml`), Terraform/Helm, and `Makefile` targets.
  - Added zero-dependency stdio MCP server (`lib/mcp-server.ts`, `sdlc-kit mcp`) exposing 9 structured `sdlc_*` tools, plus `test/mcp-server.test.ts` (11 hermetic suites).

### Changed
- **Animated README Demos (`assets/demo.svg`, `assets/app-cli-demo.svg`, `assets/orchestrator-demo.svg`)**:
  - Refreshed `demo.svg` and `orchestrator-demo.svg` for `sdlc` App CLI, 11 slash commands, 12 CLIs (including GitHub Copilot CLI), effort tiers, and multi-repo workspaces, and added `app-cli-demo.svg` showcasing the interactive cockpit, live `/` dropdown, and 4-step TUI wizard.

### Fixed
- **Windows CLI Shim Resolution & Execution (`lib/cli-discovery.ts`, `lib/run-engine.ts`, `lib/app-shell.ts`)**:
  - Prioritized `PATHEXT` extensions (`.cmd`/`.bat`/`.exe`) before extensionless POSIX shims in `findExecutableInPath` on `win32`, and added `resolveSpawnCommand` (`cmd.exe /d /s /c` with `windowsVerbatimArguments: true`) so `.cmd`/`.bat` CLI shims execute cleanly across discovery, `PONG` probes, run steps, and cockpit `/ask` without Node `EINVAL`/`DEP0190` errors.

## [0.11.0] - 2026-12-01

### Added
- **Native Multi-Repo Workspace Support (`--inspect`, `team.json`, `--check-paths`, `--doctor`)**:
  - `inspectContext` (`--inspect`) now outputs `mode: "single-repo" | "multi-repo"`, scans child `.git` repositories (`repos[]` with per-repo stacks, package manager, scripts, profiles, CI, and E2E), and detects nested `frontend/package.json` (e.g. Nuxt/Vite apps).
  - `team.json` roles support optional `"repo": "<child-dir>"`, included in `roleFingerprints` and validated by `--check-run` and `--doctor` (`workspace` + `team-repos` checks).
  - `prepareStep` adds a `## Scope` block (`Repo` + `Owned paths`) to `<step>-brief.md`, and `--check-paths` resolves `role.repo` (plus `process.cwd()` `.sdlc/team.json` fallback for external worktrees).

## [0.10.0] - 2026-12-01

### Added
- **Project Context Inspector (`lib/context-inspector.ts`, `--inspect`)**: zero-dependency repo scanner detecting stacks, package manager, build/lint/typecheck/test scripts, profiles (`frontend`, `backend`, `mobile`, `db`, `infra`), CI, E2E, and key docs.
- **Deterministic Run Engine (`lib/run-engine.ts`)**: added `--init-run`, `--prepare-step`, `--rerun-from`, `--check-paths`, and `--run-status` CLI commands, plus `extractWorkerOutput` (JSON/NDJSON session/report/delta-cost extractor for `claude`, `agy`, `opencode`, `codex`) and `runScriptStep` (5-minute default timeout + `.log` capture).
- **Anti-Cheat, Conditional Routing & Workflows (`lib/check-run.ts`, `hotfix.json`, `feature.json`)**: added `artifactBaselines` stale-artifact detection, empty/placeholder (`{{...}}`) content validation, `roleFingerprints` drift detection, optional `when`/`join: "all_success" | "any_success"` conditional routing, conditional `knowledge` step (`skipReason` required when skipped) in `feature.json`, and built-in `hotfix.json` workflow.
- **Orchestrator E2E Suite (`test/orchestrator-e2e.test.ts`)**: added hermetic full-lifecycle E2E tests covering real git worktrees, `--check-paths`, panel debate/dissent, anti-cheat, `--rerun-from` send-backs, `hotfix`, and custom `when`/`join` workflows.
- **Production Hardening, Logo & Docs**: added `--init-run` overwrite guard (`--force`), orphan modifier flag rejection, read-only `--check-paths` enforcement for `reviewer`/`security`, quoted/spaced git path handling, `codex --json`/stderr extraction, 3 geometric logo concepts + light/dark lockups (`assets/logo-*.svg`), animated `assets/orchestrator-demo.svg`, and full `README.md`/docs refresh.

## [0.9.4] - 2026-12-01

### Added
- **`--check-run`**: supports project `.sdlc/workflows/<name>.json` overrides/custom workflows, validates workflow structure & DAG (acyclic `needs`, `gate` presence, `on_fail`, safe `artifacts`), merges global `~/.sdlc-kit/team.json` with project `.sdlc/team.json`, enforces separation of duties, `sessions` roster membership, `CONTRACT` routing to `tech-lead`, non-skippable gates/scripts/enabled roles, `attempts >= 1` & required `artifacts` on `done`, rejects unnormalized `lead` alias, and surfaces non-blocking `[DISSENT]` lines.
- **`--doctor`**: checks `cursor-commands`, all `PROJECT_GITIGNORE_ENTRIES`, and `team-config` separation of duties.
- **Modular architecture**: split `lib/manifest.ts` and `lib/doctor.ts` from `lib/installer.ts` for an acyclic dependency graph.
- **CI/CD & Tests**: added `npm audit --audit-level=moderate` to CI, automated GitHub Release creation from `CHANGELOG.md` in `release.yml`, and added `test/check-run.test.ts`, `test/doctor.test.ts`, secret-pattern scanning, and `tsconfig.json` unused-symbol checks.

### Changed
- **`.claude-plugin/plugin.json`**: registered `"agents": "./agents"`.
- **`agents/sdlc-reviewer.md`**: clarified read-only output contract (caller writes `review.md`).
- **`team-dispatch.md` & `team-protocol.md`**: documented `claude -p --resume <id>` and `session_id` capture, clarified JSON-mode extraction before `tail -n 50`, added `devops` to the sample `team.json` and `mobile` to write-role headers, added `git diff --name-only` path-ownership verification at `integrate`, and documented worktree reuse on `resume` / cleanup on abort.
- **`README.md`**: switched `assets/demo.svg` to raw GitHub URL so it renders on npmjs.com.

### Fixed
- **Shared `~/.agents/skills/` uninstall**: `--uninstall` preserves shared skills while another target (`codex`, `antigravity`, `opencode`) still uses them.
- **`--optimize` & `detectTargets`**: warns when `--optimize` is passed without `--claude`, and detects `~/.gemini` for `antigravity`.
- **Dead code**: removed unused `copyDirRecursive` in `lib/installer.ts`.

## [0.9.3] - 2026-11-28

### Changed
- **README demo animation**: adds a multi-model orchestration run (roster, design-review debate with `DISSENT`, `check-run`, `gate-design`, `gate-accept`) and fixes the slash command count (10).
- **README overview**: mentions `/sdlc-start-orchestration` in Why and Daily Developer Workflow.
- **README Why**: corrected `sdlc-workflow` reference count to 9.

## [0.9.2] - 2026-11-28

### Changed
- **README Multi-model team**: lists all 8 roles with access levels and separation of duties (`reviewer` and `security` must not share a CLI+model with any write role).
- **README Run lifecycle**: replaced prose with a concise bullet list covering board/contracts routing, workflows, design review and dissent, live threads, `--check-run` gates, and session reuse on resume.
- **README Included Playbooks & Docs**: added links to `skills/sdlc-orchestrator/references/` (`team-protocol.md`, `team-dispatch.md`, `team-debate.md`, `workflows/`).
- **README Troubleshooting**: added headless `agy` file-read and tier-suffixed model effort guidance.
- **README Development & Tests**: added `npm run typecheck`, CLI smoke check, and `npm pack --dry-run`.
- **`sdlc-orchestrator/SKILL.md` and `/sdlc-start-orchestration`**: documented running `--check-run` before gates and reusing recorded `sessions` from `run.json` on resume.
- **`CONTRIBUTING.md`**: documented orchestration reference line limits (`<=120`/`<=90`/`<=60`) and `lib/check-run.ts` upkeep.

## [0.9.1] - 2026-11-28

### Fixed
- **Model probe** in `team-dispatch.md` now notes that tier-suffixed `agy` models (`-low`/`-medium`/`-high`) already fix the effort, so callers must omit `--effort` or pass the matching value to avoid an "invalid model selection" error.
- **Report extraction** in `team-dispatch.md` now requires `Status:` to open the final report block and instructs keeping from the artifact's heading (and saving the artifact separately) when a worker prints its artifact before `Status:`.

## [0.9.0] - 2026-11-28

### Added
- `--check-run <dir>` validator (`lib/check-run.ts`): validates `run.json` schema, step `needs` dependencies, user-only gate approval (`approvedBy: "user"`), `sessions`, `sendbacks`, and `board.md` line format, message `TYPE` enum, roster membership, and strikes.

### Changed
- Gates in `team-protocol.md` now run `npx sdlc-kit --check-run .claude/tasks/<slug>` and fix every error before presenting a gate.
- Live-thread `board.md` lines in `team-debate.md` now use `[live-thread] <from> → <to>: <TYPE> <text>` with the message `TYPE` enum.
- `run.json` example in `team-protocol.md` documents `"approvedBy": "user (gates only)"`.

## [0.8.1] - 2026-11-28

### Fixed
- Setup **Model probe** in `team-dispatch.md` now checks each CLI's resume flag in `--help` and records `resume: false` in the roster when missing (closing the gap where `team-debate.md` Fallback referenced an undocumented probe).
- `resume <slug>` in `team-protocol.md` now reuses recorded role sessions in `sessions` (with fallback to `team-debate.md` Live Threads Fallback on failure).

## [0.8.0] - 2026-11-28

### Added
- Live Threads in `team-debate.md`: one persistent session per role per run (`run.json` `sessions`), immediate verbatim peer `QUESTION`/`OBJECTION` relay (max 2 rounds), mode preservation (`answer only, do not edit` for write roles), and fresh-session fallback.
- Per-CLI resume templates in `team-dispatch.md` for `agy` (`--conversation`), `codex` (`codex exec resume`), and `opencode` (`--session`).
- `sessions` map in the `run.json` schema in `team-protocol.md`.

### Notes
- Resume ids are captured from each CLI's first-run output (`opencode` rejects custom ids; `codex` resume takes the sandbox via `-c sandbox_mode`).

## [0.7.1] - 2026-11-27

### Fixed
- Added `Peer Messages` in `team-debate.md` and narrowed `QUESTION` routing in `team-protocol.md` so workers address owning roles directly, the lead relays peer lines verbatim (never paraphrasing) and answers only process questions, and workers may read `board.md` directly (read-only).
- Added `Lead Limits` in `team-debate.md` and clarified `Gates` in `team-protocol.md` so only the user approves a gate (non-interactive or unattended runs stop at `waiting-gate`) and every solo lead decision is recorded as `DECISION` with reason.
- Required every downstream verification step (`checks`, `review`, `security`, `qa`) to rerun by dispatching its role after any code-changing send-back; the lead may not skip a step or substitute its own judgment or a passing test suite for a role's verdict.
- Enforced in `team-debate.md` that `CONTRACT` messages from any role other than `tech-lead` must be addressed to `tech-lead` or incur a strike and re-routing.
- Enforced in `team-debate.md` that any worker report whose status line is not exactly `Status: <VALUE>` at line start incurs a strike rather than being silently normalized.

## [0.7.0] - 2026-11-27

### Added
- `design-review` panel step in `team-debate.md` and `feature.json` where `backend`, `frontend`, `mobile`, and `qa` critique `plan.md` and `contracts/api.md` in parallel before `gate-design`.
- Bounded debate threads (`#<n>`, max 2 rounds) with `tech-lead` arbitration and evidence-backed closure.
- Non-blocking `DISSENT` messages surfaced at every gate for user ruling.
- Strict `Message Enum` block pasted into every worker brief with strike tracking and invalid-report reruns.
- Design-review panelists must check backward compatibility of existing consumer surfaces they own (HTTP responses and client-library method signatures/return shapes) and state that check in their reply.

### Changed
- `feature` workflow `gate-design` now depends on `design-review`.
- `board.md` `TYPE` enum in `team-protocol.md` gains `OBJECTION` and `DISSENT`.

## [0.6.0] - 2026-11-27

### Added
- Built-in `mobile` role in `team-dispatch.md`, `/sdlc-start-orchestration` setup, and the `feature` workflow (`integrate` now depends on `backend`, `frontend`, and `mobile`).
- Owner-resolved `fix` role (`"role": "owner"`, `fix-report.md`) in the `bugfix` workflow so fixes route automatically to the role owning the failing paths.

### Changed
- Added multi-owner send-back in `team-protocol.md` to reset all owning roles in parallel, reset downstream steps, append one `sendbacks` entry per owner, and post findings as `HANDOFF` messages.
- Clarified contract drift ownership in `team-protocol.md` (deviating consumers own their `FAIL`; wrong contracts route to `tech-lead` via `CONTRACT` and reset affected roles).
- Added `skipped` step status for disabled or missing roles (satisfies `needs` like `done`).
- Updated model examples in `team-dispatch.md` and `README.md` (`gpt-astra` → `gpt-6.2-sol`).
- Clarified **Edit-only workers** in `team-dispatch.md` to allow read-only inspection commands (`cat`, `sed -n`, `rg`, `ls`, `git diff`) while reserving build, test, install, and network commands for the lead.
- Added **Downstream owner** handling in `team-protocol.md` so failures owned by a role downstream of the failing step (e.g. `qa` owning a test failing in `checks`) are dispatched out-of-band in a worktree, merged, and rerun without resetting steps that have not run yet.
- Clarified **Edit-only workers** in `team-dispatch.md` for headless CLIs that deny shell commands (e.g. `agy` `accept-edits`): briefs must instruct "file read/edit tools only, no shell", while read-only inspection commands apply to CLIs that read through their shell (e.g. `codex`).
- Extended **Model probe** in `team-dispatch.md` to handle mid-run quota or usage-limit errors by probing a fallback model, posting a `DECISION` on `board.md`, updating the roster, and rerunning the step (counting the failed attempt toward the circuit breaker).
- Added **Disputed finding** handling in `team-protocol.md`: re-reviews after a send-back inline the full changed files (not only the diff), and if the lead disputes a finding it posts an `ANSWER` with evidence (`path:line`, covering test) for the author to re-decide rather than silently overriding a `FAIL` (unresolved disputes go to the next gate).
- Extended **Edit-only workers** in `team-dispatch.md` to cover `agy` in all headless modes (`accept-edits` and `plan`), instructing read-only roles on CLIs that deny file/shell tools to "do not call any tool; answer from the inlined text".

## [0.5.2] - 2026-11-27

### Fixed
- Hardened multi-CLI worker sandboxing in `team-dispatch.md` based on findings from a real end-to-end multi-CLI run: inline `contracts/` and scoped board lines into briefs, restrict write workers to file edits while the lead runs checks, treat empty or permission-denied exit-0 outputs as `FAIL`, and extract only the final report block from the last `Status:` line.
- Added a one-line read-only model probe during `/sdlc-start-orchestration` setup before saving a role's CLI+model so unsupported models are caught early.
- Checked separation of duties on every loaded team config at the active roster confirmation step, not only during initial setup.
- Normalized inter-role messages in `team-protocol.md` (single known recipient or `all` with alias mapping/splitting, and enum `TYPE` enforcement) and resolved overlapping owner `paths` by longest matching prefix (asking the user on a tie).
- Saved full script step output to `.claude/tasks/<slug>/<step>.log` for owner routing and required rerunning non-reproducing failures once, recording passes as flaky on `board.md` for the next gate.

## [0.5.1] - 2026-11-27

### Changed
- Added owner-based send back (`on_fail: "owner"`) so failed checks, reviews, security scans, and QA route back to the role owning the failing file paths.
- Hardened the `feature` and `bugfix` workflows with an `integrate` step, deterministic `checks` before AI review, and parallel `review` + `security` steps.
- Added a `devops` `release-plan` step covering feature flags, expand/contract migrations, observability, and rollback plans.
- Enforced separation of duties (two-person review across CLI+model), untrusted worker message handling, contract verification against `contracts/api.md`, and `/sdlc-spec` / `/sdlc-adr` routing.

## [0.5.0] - 2026-11-27

### Added
- `/sdlc-start-orchestration` command to run a multi-CLI, multi-model SDLC team (`claude`, `codex`, `agy`, `opencode`) across isolated git worktrees with per-role configs in `~/.sdlc-kit/team.json` and `.sdlc/team.json`.
- `references/team-dispatch.md` in the `sdlc-orchestrator` skill documenting the role catalog, config schema, write vs read-only headless invocations, worktree isolation recipe, and safety/cost rules.
- `references/team-protocol.md` defining the file-based inter-role communication protocol (`board.md`, `contracts/`, `run.json`, message routing, and circuit breaker).
- LOOP-like built-in workflows (`references/workflows/feature.json`, `bugfix.json`, plus `.sdlc/workflows/` project overrides) with agent/script/gate steps, send back, and `resume <slug>` support.
- `## Multi-model team` section in `README.md` with an example roster and setup/usage commands.

## [0.4.2] - 2026-11-27

### Fixed
- `/sdlc-start`, `/sdlc-spec`, and `/sdlc-adr` run without an argument now ask for the task, feature, or decision and stop, instead of working on an empty placeholder.
- `/sdlc-start` stops and asks for the project path when it is not run inside a git repository, instead of scanning the home directory.
- `/sdlc-start` now points to the `sdlc-workflow` skill references for architecture, security, and DB tasks.

## [0.4.1] - 2026-11-27

### Fixed
- `--antigravity` installed no commands. It now installs the 9 commands as explicit-only skills (`disable-model-invocation: true`) in `~/.gemini/config/skills/`, run as `/sdlc-start`, `/sdlc-spec`, ...
- `--opencode` now installs commands into `~/.config/opencode/commands/` (the documented directory) instead of the legacy `command/`, and moves unedited files installed there by older releases.
- `--opencode` no longer copies the shared skills into `~/.config/opencode/skills/`; OpenCode also reads `~/.agents/skills/`, so the copy only duplicated the same skills. Old copies are removed.
- `--doctor` reports the installed Antigravity and OpenCode commands.

## [0.4.0] - 2026-11-27

### Added
- `ai-security-checklist.md` reference in the `sdlc-workflow` skill covering OWASP LLM & Agentic Top 10, prompt injection, guardrails, agent tool policy, red teaming, model supply chain, and LLM monitoring; `/sdlc-spec` and `/sdlc-review` point to it for LLM/agent features.
- SBOM (Syft / CycloneDX) and TruffleHog in the quality gates.

## [0.3.1] - 2026-11-27

### Fixed
- Codex removed custom prompts, so the 0.3.0 `~/.codex/prompts/` commands never loaded. `--codex` now installs the 9 commands as explicit-only skills in `~/.codex/skills/` (run them as `$sdlc-start`, `$sdlc-spec`, ...) and removes the old prompt files it installed.
- `--codex` no longer copies the shared skills into `~/.codex/skills/`; Codex also reads `~/.agents/skills/` and listed them twice.
- `--doctor` reports the installed Codex command skills.

## [0.3.0] - 2026-11-26

### Added
- Size routing (`S` / `M` / `L`) in `/sdlc-start`.
- Explicit approval gate in `/sdlc-spec` before proposing issues or writing code.
- Per-task gitignored artifacts in `.claude/tasks/<slug>/` and `Task | Stage | Size` resume state in `.claude/HANDOFF.md`.
- Session cost (`$0.42`) and input/output token counts in the `--optimize` statusline.
- `sdlc-reviewer` and `sdlc-tester` Claude Code subagents (`~/.claude/agents/`); size M/L tasks delegate review and QA to them.
- `--codex` now installs the 9 commands as Codex prompts in `~/.codex/prompts/`.
- `/sdlc-review` `REQUEST CHANGES` and `/sdlc-qa` `FAIL` set `Stage: IMPLEMENT` in `.claude/HANDOFF.md` so work resumes at the fix.
- `--doctor` reports installed subagents.
- Feature request issue template.

### Documentation
- README hero with an animated terminal demo (`assets/demo.svg`) and badges.
- README, skills, project and local templates, and CONTRIBUTING describe the size routing, approval gate, and task state flow.

### Fixed
- Statusline threshold hints now point to `/sdlc-handoff` instead of `/handoff`.

## [0.2.0] - 2026-11-26

### Changed
- **Breaking:** all 9 slash commands are now prefixed with `sdlc-` (`/sdlc-spec`, `/sdlc-start`, `/sdlc-handoff`, `/sdlc-pickup`, `/sdlc-handoff-pr`, `/sdlc-adr`, `/sdlc-qa`, `/sdlc-review`, `/sdlc-ship`) so they no longer clash with built-ins such as `/ship` and `/review`.
- Upgrading removes the old unprefixed command files that sdlc-kit installed and you did not edit; edited or user-owned files are kept (with a warning for edited ones), even with `--force`.

## [0.1.1] - 2026-11-25

First release published from CI via npm trusted publishing (OIDC, with provenance).

### Changed
- GitHub repository renamed from `agent-sdlc` to `sdlc-kit`; the old URL redirects. README now documents `npx sdlc-kit` as the primary install.
- Remaining `agent-sdlc` identifiers renamed to `sdlc-kit`: the Claude plugin and marketplace name (reinstall the plugin with `/plugin install sdlc-kit@sdlc-kit`), the `~/.sdlc-kit/` manifest and local prompt directory, `sdlc-kit-statusline.mjs`, and `settings.json.sdlc-kit.bak`. Installs made with 0.1.0 are migrated on the next run, and `--uninstall` and `--doctor` still recognize the old names.

### Added
- Manifest (`~/.sdlc-kit/manifest.json`) tracking installed files; `--force` flag.
- Slash commands now also install for `--cursor` (`~/.cursor/commands/`) and `--opencode` (`~/.config/opencode/command/`).
- `--doctor` detects outdated installs and plugin + npx duplicate installs.
- Release workflow (tag -> `npm publish --provenance`), macOS in CI matrix, `SECURITY.md`, issue template.

### Changed
- The npm package is published as `sdlc-kit` (the name `agent-sdlc` is taken); the installed command is `sdlc-kit`.
- Source migrated to TypeScript (`strict`), compiled to `dist/` by `tsc`; the `bin` entry is now `dist/bin/cli.js`. No runtime dependencies were added. CI runs `npm run typecheck`.
- The `--optimize` statusline is now a Node script (`~/.claude/sdlc-kit-statusline.mjs`) instead of bash, so it works on Windows without `jq`. `--uninstall` still removes the old `statusline-command.sh` and its settings entry.
- CI now also runs on Windows; `.gitattributes` forces LF line endings.
- Install never overwrites files it did not install (use `--force`); uninstall removes only unmodified managed files.
- `--optimize` keeps your existing `model`/`env`; `--uninstall` reverts only what it added.
- Minimum Node.js is now 20 (18 is EOL).
- Command references now name the `sdlc-workflow` skill explicitly instead of a bare relative path.

### Fixed
- `--doctor` frontmatter parsing on CRLF files.

## [0.1.0] - 2026-11-25

### Added
- `sdlc-workflow` skill with 8 on-demand references (`architecture-checklist.md`, `monolith-and-microservices.md`, `clean-code.md`, `quality-gates.md`, `security-checklist.md`, `database-hygiene.md`, `incident-response.md`, `developer-habits.md`).
- Token-safe `sdlc-orchestrator` multi-agent protocol skill.
- 9 slash commands (`/spec`, `/start`, `/handoff`, `/pickup`, `/handoff-pr`, `/adr`, `/qa`, `/review`, `/ship`).
- Zero-dependency CLI installer (`bin/cli.mjs`) supporting `--claude` (+ `--optimize`), `--codex`, `--antigravity`, `--cursor`, `--opencode`, `--local`, `--project`, `--doctor`, `--dry-run`, `--uninstall`.
- Claude Code plugin & marketplace manifests (`.claude-plugin/`).
