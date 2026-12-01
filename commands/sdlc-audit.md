---
description: "Audit an existing repository or multi-repo root folder for SDLC readiness, security, CI/CD, and architecture gaps"
---

Audit the existing project or multi-repo root workspace (`$ARGUMENTS` — optional child repo name or focus area) without burning tokens:

1. Run `npx sdlc-kit audit --json` (add `--repo <name>` if `$ARGUMENTS` names a child repo) to collect deterministic scores (`0–100`) and `P0`/`P1`/`P2` findings across secrets/ `.env`, CI/CD, tests, lockfiles, migrations, and instruction bloat.
2. Open ONLY the relevant `sdlc-workflow` checklists (`references/architecture-checklist.md`, `references/security-checklist.md`, `references/database-hygiene.md`, `references/quality-gates.md`) matching the detected stacks/profiles.
3. Inspect at most 3–5 high-risk entrypoints per flagged repo using targeted `grep` / line ranges (never dump whole directories):
   - **Security & Auth**: authN/authZ middleware, tenant isolation, input validation, secret handling.
   - **Architecture & Data**: layer boundaries, timeouts/idempotency, lock-safe DB migrations, N+1 hazards.
   - **Frontend & QA** (if applicable): 5 UI states (Default, Loading, Empty, Error, A11y) and test pyramid coverage.
4. Output a concise `<50-line` **SDLC Audit Report**:
   - **Score & Summary** per repository (`A`/`B`/`C`/`D`)
   - **P0 Blockers** (must fix immediately, `file:line` + fix)
   - **P1 High Priority** (CI/tests/security/DB gaps)
   - **P2 Improvements** (lint, E2E, docs, token hygiene)
   - **Recommended Next Issues** (ordered `1 Issue = 1 PR` slices ready for `/sdlc-start` or `gh issue create`)
5. Do NOT modify project files unless the user explicitly asks to apply fixes.
