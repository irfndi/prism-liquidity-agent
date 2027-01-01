---
"prism-liquidity-agent": patch
---

Ledger read-path hardening from the Database Deslop audit (`docs/db-deslop-audit.md`): migration v71 adds four additive indexes for the daily-stats verdict join, the unreported fee-claim arm and the settlement ledger list; the metadata prefix reads switch from a full-scan `LIKE` to an index-usable key range; `pool_snapshots` / `raydium_pool_snapshots` upserts use `ON CONFLICT DO UPDATE` instead of `INSERT OR REPLACE` so a re-imported row keeps its id; and five read-then-write transactions open with `BEGIN IMMEDIATE` so a concurrent CLI writer cannot turn them into `SQLITE_BUSY`. No returned rows, schema columns, or defaults change.
