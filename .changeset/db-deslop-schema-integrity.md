---
"prism-liquidity-agent": minor
---

BREAKING: `settlement_jobs.position_id` is now NULL for synthetic (`orphan:`/`rollback:`) and pruned-position jobs; those keys live in the new `settlement_jobs.attribution_key` (and `/v1/settlements` exposes both `positionId: string | null` and `attributionKey: string | null`). Foreign readers must switch their synthetic classifier from `position_id` to `attribution_key`.

Enforce the SQLite ledger's invariants in migration v72: `settlement_jobs.position_id` and `systemone_verdicts.position_id` become nullable `ON DELETE SET NULL` foreign keys to `positions` (with orphan links quarantined in `schema_orphan_references` and synthetic `orphan:`/`rollback:` keys moved to `settlement_jobs.attribution_key`), `positions.position_id` / `settlement_jobs.id` / `systemone_budget_reservations.request_id` become `TEXT PRIMARY KEY NOT NULL`, and the canonical close timestamp is exposed by the `positions_closed_fact` view (`COALESCE(closed_at, paper_exited_at)`) instead of a mutual-exclusion CHECK, since the paper close path writes both markers. Connections enable `PRAGMA foreign_keys = ON` after migrations.
