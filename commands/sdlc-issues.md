---
description: "Read, filter, and triage open issues across an existing project or multi-repo root workspace"
---

Read and triage issues in the current repository or across all child repositories in a multi-repo root folder (`$ARGUMENTS` — optional `--repo <name>`, `--label <tag>`, `--milestone <m>`, or search query):

1. Run `npx sdlc-kit issues --json` (forwarding any `--repo`, `--label`, `--milestone`, `--assignee`, `--state`, or `--search` filters from `$ARGUMENTS`) to fetch normalized GitHub (`gh`), GitLab (`glab`), and local `.claude/tasks/` items in one call.
2. If any repo reports a tracker warning (e.g. `gh` unauthenticated or offline), surface it clearly in 1 line without aborting other repos.
3. Group and triage discovered issues concisely (`<45` lines):
   - **Urgent (`hotfix` / `P0`)** -> **Bugs (`bugfix`)** -> **Features (`feature`)**, grouped per repository when `mode === "multi-repo"`.
   - Show `Repo | #ID | Suggested Workflow | Est. Size (S/M/L) | Title` and note any multi-PR `L` items that should start with `/sdlc-spec`.
4. If `$ARGUMENTS` names a specific issue (e.g. `api-svc#42` or `#42`), fetch its full body via `gh issue view` / `glab issue view` in that repo and summarize acceptance criteria + affected files.
5. Ask the user which issue to start next via `/sdlc-start #<id>` (inside the target child repo if multi-repo) or `/sdlc-start-orchestration "<repo> #<id>"`.
