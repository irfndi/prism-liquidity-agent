# SQLite schema contract (foreign readers)

Prism keeps its state in one local SQLite database (`$PRISM_DATA_DIR/prism.db`).
Foreign readers — dashboards, exporters, audit scripts, the Blood lane — can
detect the schema revision without reading internal tables.

## Version marker

- `PRAGMA user_version` returns the schema contract version: a non-negative
  integer equal to the highest applied migration in `_migrations`. Prism sets
  it on every database open after migrations run, so a database created before
  the contract existed picks the version up on its next open.
- `_migrations.version` (max) is the authoritative ledger and equals
  `user_version`; `_migrations.name` labels the change. `_migrations` holds one
  row per migration, so the row count equals the version.
- `MAX_SUPPORTED_DB_MIGRATION_VERSION` (`engine/harness-contracts.ts`) is the
  highest version a binary understands. An older binary refuses to open a
  database whose max `_migrations` version is higher (`SchemaVersionMismatchError`)
  without writing to it.

```sql
PRAGMA user_version;                       -- integer schema contract version
SELECT MAX(version) FROM _migrations;      -- same number, plus migration names
```

## What the version promises

- Migrations are additive within the 1.x contract: new tables, columns, and
  indexes may appear; existing column names, types, and meanings do not change.
  A breaking change bumps the version and is called out in this file.
- NULL means unknown, never zero. Legacy rows are not backfilled to fabricated
  values, so a reader must treat an absent column or NULL field as unknown.
- `positions` and `position_events` are never pruned (the ledger). Bounded
  retention applies to `audit`, `pool_snapshots`, `signal_snapshots`,
  `equity_snapshots` (per-cycle equity instrumentation, migration v73),
  `systemone_verdicts`, and closed venue paper-book rows; `vec_memory` has
  category TTLs plus a 30-day max age and a 5000-row cap.
- Readers should key on `user_version` and ignore unknown tables/columns.

## Reading it safely

Prefer a copy (`prism backup`, or SQLite's backup API) over a write handle on
the live file: the running engine owns the write connection. Read-only opens
are fine for small queries.

## Index scope

`position_events` carries partial indexes for the two access shapes reports
use: `idx_position_events_enter_time` for recent ENTER samples and
`idx_position_events_exit_time` for EXIT events in a time window. A query that
filters `event = 'EXIT'` with a `created_at` range (close-reason rollups) turns
into an index range seek instead of scanning the append-only log.

`positions` carries closed-ledger indexes (migration v56):
`idx_positions_closed_expr` on
`(COALESCE(closed_at, paper_exited_at), timestamp)` for newest-first closed
reads and rolling-halt windows, `idx_positions_pool_closed_expr` on
`(pool_address, COALESCE(closed_at, paper_exited_at), timestamp)` for bounded
per-pool kill-switch reads, and partial covering indexes
`idx_positions_closed_realized_usd` / `idx_positions_closed_realized_sol` for
the per-cycle realized-PnL sums. Readers filtering a closed-ledger window
should use `COALESCE(closed_at, paper_exited_at)` predicates so SQLite can
match the expression index.

## Schema integrity (migration v72)

Deslop phase 2 (`docs/db-deslop-audit.md` finding 7) tightened the
existing tables through SQLite's table-rebuild recipe. The schema version
promise is unchanged — names and meanings stay — but three invariants are now
enforced by the database, not by TypeScript.

- **Foreign keys.** `settlement_jobs.position_id` and
  `systemone_verdicts.position_id` are nullable `REFERENCES
  positions(position_id) ON DELETE SET NULL` links, and every Prism connection
  opens with `PRAGMA foreign_keys = ON`. Deleting a position never erases
  settlement or verdict history; it clears the link instead. A legacy link
  whose position row was already pruned before v72 is preserved in
  `schema_orphan_references` (`table_name`, `row_id`, `column_name`,
  `ref_value`, `reason`, `row_payload`, `quarantined_at`) before the link is
  set to NULL. `row_payload` is the full pre-transform row as JSON (the
  integer `rowid` stripped — `row_id`/`ref_value` already carry the identity),
  so a forensic operator can recover what SQLite's rebuilt constraints cannot
  keep. The column is added idempotently (`CREATE TABLE` + a guarded
  `ALTER TABLE … ADD COLUMN`), so a partial or repeated run is safe.
- **Attribution keys are not position ids.** Settlement jobs that exist
  without a position row (orphan wallet sweeps and failed-entry rollbacks) used
  to overload `position_id` with `orphan:…` / `rollback:…` strings. They now
  live in `settlement_jobs.attribution_key` (`CHECK` the two namespaces), and
  the row's `position_id` is NULL. Readers that classify synthetic groups read
  `attribution_key`; `position_id` is always a real foreign key or NULL.
- **NOT NULL keys.** `positions.position_id`, `settlement_jobs.id`, and
  `systemone_budget_reservations.request_id` are `TEXT PRIMARY KEY NOT NULL`.
  The reservation key is the one referenced by a `NOT IN` arm, so a NULL there
  would have silently zeroed the daily verdict count. The remaining
  `TEXT PRIMARY KEY` tables gain `NOT NULL` as each is rebuilt in a later
  slice; rows with a NULL key that predate v72 are quarantined in
  `schema_orphan_references`, never dropped silently.
- **One close fact.** `positions.closed_at` is the canonical close timestamp;
  `positions.paper_exited_at` is the legacy paper-lane marker and stays for
  compatibility (the paper close path stamps both, so a mutual-exclusion
  `CHECK` is deliberately not added). Every reader derives the close time as
  `COALESCE(closed_at, paper_exited_at)`, which is what the expression indexes
  are built on, and the `positions_closed_fact` view exposes that one derived
  fact (`position_id`, `pool_address`, `close_ts`, `close_source`) for new
  readers. The column is not dropped.
- **Still staged.** Enum value domains (`audit.action`, `position_events.event`,
  `positions.position_mode` / `venue` / `position_kind`) are not `CHECK`ed in
  SQL yet: their full live value set must be audited against the TypeScript
  unions first (the `PositionEventRow` union still omits `PNL_UNSCORED`, which
  is already written to the ledger — reconciling those domains is part of the
  enum slice).
