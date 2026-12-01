---
description: "Refresh detected AI CLIs, model caches, and team.json roster config (with overwrite confirmation)"
---

Refresh the multi-CLI orchestration roster (`$ARGUMENTS` — optional `--project`, `--global`, or `--force`):

1. Run `sdlc-kit clis` to re-detect all installed terminal coding agents, live model caches, and per-model effort tiers.
2. Compare against existing `.sdlc/team.json` or `~/.sdlc-kit/team.json` and summarize any new/missing CLIs, models, or separation-of-duties warnings.
3. Run `sdlc-kit refresh` (pass `-p` for project or `-g` for global; confirm before overwriting an existing `team.json`, or pass `--force` to overwrite directly).
4. Finish with `sdlc-kit doctor` to confirm `team-config`, `team-clis`, and `team-repos` report `[OK]`.
