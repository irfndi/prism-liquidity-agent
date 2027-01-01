# SQLite ledger — Database Deslop audit

Read-only audit of the Prism SQLite ledger (schema, migrations, query code, and the
Blood read kernels) against the [Database Deslop](https://dbdeslop.com/index.md)
rule set (core guides + the SQLite dialect pack + the `better-sqlite3` /
`node:sqlite` driver notes). No schema or data was modified to produce this report;
every `EXPLAIN` and count below came from a read-only connection
(`file:.../prism.db?mode=ro`) or a scratch database built from the migrations.

## Stack Inventory

- **Engine:** SQLite via `bun:sqlite` (Bun 1.5.0). `journal_mode=WAL`,
  `synchronous=NORMAL`, `busy_timeout=5000` per connection, `journal_size_limit=32 MiB`,
  `cache_size=-4000`, `temp_store=FILE`, `mmap_size=0` — set in `engine/db.ts:247-285`.
  Extension: `sqlite-vec` (`vec_memory` virtual table).
- **Clients:** one `Database` handle per process (`createDatabase`, `engine/db.ts:235`);
  read-only tools open with `{ readonly: true }` (`engine/db/snapshots.ts:219`).
  No pool, no remote/proxy.
- **Migration tool:** custom runner `runMigrations` (`engine/db/run-migrations.ts:13`).
  One `db.transaction()` per migration (deferred `BEGIN`), version re-checked inside
  the transaction, `INSERT OR IGNORE` history row, `busy_timeout=30s` while pending
  migrations run, `MAX_SUPPORTED_DB_MIGRATION_VERSION` forward-safety guard before any
  write. Legacy databases are snapshotted before pending migrations
  (`engine/db/pre-migration-snapshot.ts`).
- **CI DB:** the same SQLite engine; tests build databases with `createDatabase()` in
  `bench/*.test.ts` (no mocked driver for constraint-dependent logic).
- **Live ledger:** `prism-new`, `/root/.local/share/prism/prism.db` (559 MB, 533 MB of
  pages), `_migrations` max **63**, `user_version` 63, `journal_mode=wal`. Audited
  read-only; no writes, no `.env` reads.
- **Tripwires observed:** `bun run check:migrations` (version contiguity/collision, max
  constant), `bun run check:pr`, forward-safety guard on open, pre-migration snapshot.

## Findings (ordered by demonstrated impact)

Verdict: the ledger is well indexed on its hot decision path (closed-ledger reads,
per-pool snapshot reads, audit tail reads all seek) and its claims are guarded
single-statement updates — the exposure is concentrated in four read paths that scan,
one delete-and-reinsert upsert, five deferred transactions that read before they write,
and a schema-wide absence of `FOREIGN KEY` / `NOT NULL` on key columns.

### 1. `getSystemOneDailyStats` scans `systemone_verdicts` twice per call (confirmed)

`engine/db/audit-and-memory.ts:996` and `:1012` (#32, #30) — on the live ledger
`EXPLAIN QUERY PLAN` prints:

```
SEARCH r USING INDEX idx_systemone_budget_reservations_reserved (reserved_at_ms>?)
CORRELATED SCALAR SUBQUERY 1
SCAN fv
UNION ALL
SCAN systemone_verdicts
```

- **Correlated `EXISTS` on an unindexed join column** — `EXISTS (SELECT 1 FROM
  systemone_verdicts fv WHERE fv.request_id = r.request_id AND LOWER(fv.provider) = ?)`.
  `systemone_verdicts` has indexes on `pool_address`, `position_id`, `timestamp` but
  **none on `request_id`**, so every reservation in the window scans the whole verdict
  table: at today's 1,724 reservations × 11,305 verdicts ≈ 19 M row visits per
  `prism status --provider/--model` call, growing as the product of two growing tables.
- **Wrapped column** — `WHERE COALESCE(budget_reserved_at_ms, timestamp) >= ?` defeats
  `idx_systemone_verdicts_timestamp`; the verdicts arm is a full `SCAN`.
- **Fix:** two additive indexes in migration v71 —
  `idx_systemone_verdicts_request (request_id)` and
  `idx_systemone_verdicts_effective_ts (COALESCE(budget_reserved_at_ms, timestamp))`.
- **Verification:** `bench/db-deslop-read-plans.test.ts` asserts the plans seek on both
  indexes and contain no `SCAN fv` / `SCAN systemone_verdicts`.

### 2. `metadata` prefix reads full-scan the table (confirmed)

`engine/db/candidates-and-ops.ts:502` (`getMetadataByPrefix`),
`engine/db/proposals.ts:47`, `:92`, `:100` (orphan/consumed proposal metadata cleanup)
(#30) — `WHERE key LIKE 'proposal_agent:%'` plans as `SCAN metadata` (live: 1,202 rows)
because SQLite's LIKE optimization needs a `NOCASE` index and `metadata.key` is the
`BINARY` primary-key index. The same predicate written as a half-open range plans as
`SEARCH metadata USING INDEX sqlite_autoindex_metadata_1 (key>? AND key<?)`.
- **Fix:** a small `metadataPrefixRange()` helper (prefix → `[prefix, prefix+1)` on the
  last byte) used by both modules; the `DELETE` predicates keep the same rows.
  Behaviour difference: `LIKE` folds ASCII case; every key is written from a lowercase
  code constant, so the range matches the same set — asserted in the bench test against
  a LIKE baseline.
- **Verification:** plan assertion + row-equality assertion.

### 3. `fee_claims` unreported-arm reads scan the table (lead)

`engine/db/candidates-and-ops.ts:591-594` (#32, #30) — `SELECT … FROM fee_claims WHERE
reported_to_api = 0 ORDER BY created_at ASC` plans as `SCAN fee_claims`; `reported_to_api`
carries no index, and the table grows with every claim (986 rows today, monotonic).
- **Fix:** partial index `idx_fee_claims_unreported ON fee_claims(created_at) WHERE
  reported_to_api = 0` (the reported side is never read, so the partial index stays tiny).

### 4. Settlement ledger list scans and sorts in a temp B-tree (lead)

`engine/db/settlements.ts:642-646` (`listSettlementJobs`) (#32, #31 · minor) —
`WHERE wallet_address = ? AND agent_instance_id = ? ORDER BY created_at ASC, id ASC`
plans as `SCAN settlement_jobs` + `USE TEMP B-TREE FOR ORDER BY`. The existing
`idx_settlement_jobs_pending (wallet_address, agent_instance_id, status, next_retry_at)`
cannot serve the `created_at` order, and the list is unbounded (374 rows today, +1 per
settlement).
- **Fix:** `idx_settlement_jobs_ledger_list (wallet_address, agent_instance_id,
  created_at, id)`. A `LIMIT` is deliberately *not* added here: the CLI settlement view
  is a ledger dump and an arbitrary cap would silently hide rows.

### 5. `INSERT OR REPLACE` on `pool_snapshots` / `raydium_pool_snapshots` (confirmed)

`engine/db/snapshots.ts:320` and `:583` (#24) — `INSERT OR REPLACE` silently deletes the
conflicting row and inserts a new one, so every re-import of an existing
`(pool_address, timestamp)` burns a new `AUTOINCREMENT` id. Live evidence:
`max(id) = 243,999` for 86,703 rows, `sqlite_sequence.seq = 243,999` — 65 % of the id
space is churn. A re-written snapshot also changes row identity for anything that
records an `id`, and doubles the WAL write per snapshot.
- **Fix:** `INSERT … ON CONFLICT(pool_address, timestamp) DO UPDATE SET …` against the
  existing `uniq_snapshots_pool_time` index (the raydium table's inline
  `UNIQUE(pool_address, timestamp)`). Same rows, same columns, rowid preserved.

### 6. Deferred transactions that read before they write (confirmed)

`engine/db/fee-conversion-queue.ts:232` (`enqueuePendingRow`) and `:371`
(`recordPendingAttempt`), `engine/db/paper.ts:64` (`savePaperPositionIfResetGeneration`),
`engine/db/signals.ts:95` (threshold read+rotate), `engine/db/settlements.ts:324`
(`finalizeSettlementGroup`) — all use the bare `db.transaction(...)()`, i.e. a deferred
`BEGIN`, and read before writing. Under WAL a deferred transaction that has taken a read
snapshot cannot upgrade once another writer commits: SQLite raises `SQLITE_BUSY`
immediately and `busy_timeout` does not retry it (reproduced locally on two connections:
`database is locked`). The daemon is the primary writer but CLI commands (`prism
proposals`, `prism db-maintenance`, ledger repairs) write the same file.
- **Sibling precedent:** `insertProposal` (`engine/db/proposals.ts:322`) and
  `approveProposalIfFresh` (`:410`) already use `.immediate()` with a comment naming this
  exact failure, so the fix is the established pattern, not a new one.
- **Fix:** `.immediate()` on the five read-then-write transactions. Nested use is safe
  (Bun turns the inner call into a savepoint) and verified by the existing store tests.

### 7. Schema-wide invariant gaps (lead · pre-existing)

No `FOREIGN KEY` exists anywhere in the ledger (0 `REFERENCES` in the 35 tables), and
SQLite's `TEXT PRIMARY KEY` does **not** imply `NOT NULL` — a scratch database accepts
`INSERT INTO systemone_budget_reservations(request_id) VALUES (NULL)` twice.

- **Orphans are real today:** `settlement_jobs.position_id` has 106 rows on the live
  ledger whose `positions` row no longer exists (`deletePosition` removes positions;
  settlement history is kept). `NOT IN` is used against
  `systemone_budget_reservations.request_id` at `engine/db/audit-and-memory.ts:1016`; a
  single NULL in that primary key would make the `NOT IN` arm return zero rows and
  silently zero the daily verdict count. Today: 0 NULL primary keys.
- **Duplicate close fact:** `positions.closed_at` and `positions.paper_exited_at` both
  mean "closed" and every read uses `COALESCE(closed_at, paper_exited_at)`; no `CHECK`
  binds them (live: 0 rows with both set).
- **Enums live only in TypeScript:** `audit.action`, `position_events.event`,
  `positions.position_mode` / `venue` / `position_kind` have no `CHECK` (unlike
  `execution_operations`, `settlement_jobs`, `token_candidates`, `fee_conversion_pending`,
  which do). The TS union has already drifted from the data: `PNL_UNSCORED`
  (`engine/pnl-unscorable.ts:31`, 136 live rows) is not in `PositionEvent`
  (`engine/contracts/db-positions.ts:13`).
- **Next step (expand-and-contract, not this slice):** adding `NOT NULL`/`CHECK`/`FOREIGN
  KEY` to an existing SQLite table is a table rebuild (foreign_keys OFF before BEGIN, copy,
  drop, rename, recreate indexes/triggers, `PRAGMA foreign_key_check`, commit) — the exact
  recipe the SQLite pack prescribes. That is a separate, staged slice: new tables adopt
  `STRICT` + `NOT NULL` keys + FKs now; existing tables need the rebuild plan and a
  backfill for the 106 orphan `settlement_jobs` rows first. Nothing in this audit's PR
  drops, renames, or tightens an existing column.

### 8. Smaller notes

- `engine/db/signals.ts:161` — `timestamp BETWEEN ? AND ?` (inclusive upper bound) while
  the snapshot readers use `>= ? AND <= ?`; consecutive windows double-count the boundary
  row. Changing it changes returned rows, so it is reported, not changed here.
- `engine/db/audit-and-memory.ts:319-320` — `deleteVecMemoryRowids` is a per-row delete
  loop (two statements per row, chunk ≤ 1000) inside a transaction; bounded, and the
  comment records that vec0 rejects the set-based form on some builds — left as is.
- `engine/db/audit-and-memory.ts:432-439` — `cacheBlacklist` loops `INSERT OR IGNORE`
  over a configured list inside one transaction; bounded by config size, and the function
  currently has no production caller. Left as is.
- Money is stored as `REAL` (`realized_pnl_usd`, `fee_x`, …). Documented in
  `docs/money-float-audit.md`; driver-side decoding is `Number` of a `REAL`, not a
  64-bit integer, so rule 7's rounding trap does not apply; atomic amounts are stored as
  `TEXT` (`amount_atomic`).
- `engine/db/snapshots.ts:420-476` and `engine/db/positions.ts:386-392` —
  `getSnapshots` / `getPaperExitedPositions` are unbounded list reads; both are CLI/report
  paths over per-pool windows or a small closed set (378 positions). No `LIMIT` added:
  an arbitrary cap would hide ledger rows from reports.

## Coverage

- **Scanned:** `engine/db.ts`, `engine/db/*.ts` (23 modules, 9.6 k lines),
  `engine/db/migrations/*.ts`, `engine/db/tail-migrations.ts`, the ledger readers in
  `engine/pnl-audit.ts`, `engine/config-epoch-attribution.ts`, `engine/paper-drift.ts`,
  `engine/db-config.ts`, `cli/forensics.ts`, plus the 14 `native/blood/*ledger*.blood`
  read kernels (SQL text only; their results are compared against the TS oracles).
- **Live inspection (read-only):** `EXPLAIN QUERY PLAN` on 15 hot statements, row counts
  for every table, orphan/NULL/enum/duplicate checks, `PRAGMA journal_mode`,
  `user_version`, `sqlite_sequence` vs `max(id)`.
- **Pending migrations:** the live ledger is at `_migrations` 63 while the repo's
  chain ends at 70, so **v64–v70 are pending** (decided by comparing the file chain
  against `_migrations` on the live database and `MAX_SUPPORTED_DB_MIGRATION_VERSION`).
  They are additive (`ALTER TABLE … ADD COLUMN`, `CREATE TABLE`, `CREATE INDEX IF NOT
  EXISTS`); each runs in its own transaction; no drop, rename, narrowing cast, or
  full-table rewrite. v65's partial index carries a `LIKE '%feeUsd%'` predicate that only
  matches the identical query predicate — that query (`engine/db/positions.ts:774`) does
  contain it, and the planner chooses the broader `idx_position_events_enter_time`; not a
  defect. v63's `UPDATE` backfill is already applied and is not re-audited.
- **Inspected & cleared:**
  - Rule 21 — every `db.transaction` callback is synchronous (bun:sqlite rejects an
    `async` callback), no outer-handle writes inside a transaction body, no
    `forEach(async …)`, nested transactions go through savepoints.
  - Rule 22 — `savePosition`'s upsert carries its precondition in the `WHERE`
    (`positions.closed_at IS NULL OR excluded.closed_at IS NOT NULL`);
    `claimFeeConversionPending`, `settlement_jobs` claims and `signal_snapshots`
    outcome writes are guarded single-statement updates with row-count checks;
    `proposals` approval binds the reviewed row's timestamps.
  - Rule 23 — proposal queue capacity counts inside an immediate transaction.
  - Rule 24 — find-or-create paths (`enqueuePendingRow`, proposal idempotency) are backed
    by `idx_fee_conversion_pending_active` (partial unique) and the `proposals` primary
    key; `ON CONFLICT` targets match their indexes.
  - Rule 26 — claims carry `claim_owner` + `claim_expires_at`; completions fence on the
    owner; expiries are compared with `now`.
  - Rule 27 — no HTTP call or `await` inside a transaction (synchronous driver).
  - Rule 28 — one handle per process, `busy_timeout` set on every open path including the
    CLI readers, `readonly: true` where no write is needed.
  - Rule 29 — the `NOT IN (SELECT rid …)` at `audit-and-memory.ts:1016` is the only
    `NOT IN` over a subquery; it is guarded by `request_id IS NULL OR …` and live data has
    no NULLs (see finding 7 for the schema-level gap).
  - Rule 30 — `LIKE '%…%'` predicates on `position_events.metadata`
    (`positions.ts:96`, `:778`) are intentional substring probes on an append-only table;
    `idx_position_events_enter_time` / `idx_position_events_exit_time` bound the scan by
    event type. `PRAGMA table_info` / `sqlite_master` lookups are not hot.
  - Rule 31 — no `OFFSET` anywhere; audit tail reads (`ORDER BY timestamp DESC LIMIT ?`)
    seek `idx_audit_timestamp`; prune uses bounded `rowid IN (SELECT … LIMIT 2000)`
    chunks (`engine/db/context.ts:196`).
  - Rule 32 — no duplicate index definitions (57 indexes compared by normalized
    `sqlite_schema.sql`); every FK-like join column has a leading index except
    `systemone_verdicts.request_id` (finding 1).
  - Rule 33 — no per-row write loops on a growing set; the two remaining loops are bounded
    (≤ 1000 vec rows, configured blacklist).
  - Rule 18 — raw SQL only interpolates code-owned table names / column expressions;
    every value is a bound parameter.
  - Rule 7 — atomic amounts are `TEXT`; ids and counts are small integers; no `Date`
    decoding of a driver timestamp.
  - Rule 14 — schema changes only through immutable versioned migrations; no
    auto-sync/`push`; guard test `bench/positions-ledger-index.test.ts` replays an upgrade.
- **Cleared by tripwire:** migration contiguity/collision → `scripts/check-migrations.ts`;
  forward-safety → `dbSchemaCompatibilityError` on open; unused exports →
  `scripts/check-unused-exports.ts`; file-size ratchet for `engine/db.ts`.
- **Pattern sweep only:** rules 16–20 (access/tenancy/RLS) — not applicable: the ledger
  is a single-user local SQLite file with no tenant column, no RLS, no `SECURITY DEFINER`
  objects; confirmed by grep for `tenant_id` / `row_level` / `policy`.
- **Unknowns that could change verdicts:** production query frequency for
  `getSystemOneDailyStats` and the settlement list (needed only to rank findings 1 and 4
  further); measured `PRAGMA page_count` change per migration is not estimated here.
