# Design notes

How the sync works today. The README covers inputs and `rules.yml` keys; this note covers the decisions behind them.

## Configuration

- `rules.yml` is the only source of settings. Keys the engine reads are required unless documented as optional: `sprints` and `project.fields.sprint`, `automation.user_scope`, `project.allowedOrgs` (defaults to the project owner) and `exclusions.exclude_labels` (`[]`). Unknown keys under fixed sections are rejected.
- The engine hardcodes no user, organization, project URL or column name.
- `loadBoardRules` flattens `automation.repository_scope.repositories` into `project.repositories` and `automation.user_scope.monitored_users` into `monitoredUsers`. `project.allowedOrgs` defaults to the project owner.
- There is no rule language: behaviour comes from the plain lists in `board_columns`, `sprints` and `exclusions`.

## Discovery

- Each run searches items updated since the last successful run's watermark (with a 10-minute overlap), or `technical.update_window_hours` when there's none.
- Repository scope: open issues and PRs, plus closed unmerged PRs, in the listed repositories.
- User scope, for each monitored user across `allowedOrgs`: PRs they authored, items assigned to them, and PRs awaiting their review.
- A catch-up run (backfill) ignores the watermark, only adds missing open, merged PR, and closed issue items (skipping existing and archived board items, placing closed/merged items in `board_columns.done` with the sprint covering their merge/close date), and doesn't save the watermark.

## Board changes

- Columns follow `board_columns`: locked columns are never touched, PRs move by draft or ready state, issues a PR closes follow that PR, and new issues get `issue.no_status`. `keep` leaves an item where it is.
- Closed and merged items aren't moved by the sync; GitHub's built-in project workflows move them to Done.
- Built-in vs Sync ownership of each Status move: [builtin-status-workflows.md](builtin-status-workflows.md) ([ADR-030](https://github.com/DerekRoberts/brain/pull/63)).
- Sprints follow the item's final column through `sprints`. Normal runs (not backfill) also sweep non-archived, non-excluded board items in `sprints.assign_current` and `sprints.assign_current_if_empty` via a status-filtered `ProjectV2.items` query, so sprint rollovers, board column moves, and sprint-less items closed/merged between runs are reconciled while existing sprints in `assign_current_if_empty` are preserved.
- An item authored by a monitored user is assigned to its author unless a monitored user is already assigned. Open linked issues already on the board get the PR's author only when that's a monitored user; otherwise their assignees are left unchanged. Assigning needs admin on the repository; without it the run logs a warning and continues.
- Excluded titles and labels are skipped on every run; items already on the board aren't removed.
