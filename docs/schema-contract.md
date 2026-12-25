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
