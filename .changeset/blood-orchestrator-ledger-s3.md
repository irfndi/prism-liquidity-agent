---
"prism-liquidity-agent": patch
---

Add Blood orchestration slice S3: the default-off shadow orchestrator gains a
reader-only SQLite input path. When the TypeScript supervisor sends a resolved
`ledgerPath` in `scheduler_config`, Blood's `orchestrate` child opens the
Prism ledger through `bsqlite` pinned to `PRAGMA query_only = ON` (verified
before every read, never a write handle) and echoes the ledger inputs back in
`tick_decisions.decisions.ledgerInputs` — active/pending-close/closed position
counts, the closed realized USD total in micro-dollars, the schema version and
the `cycle_health` heartbeat timestamp. The TypeScript oracle in
`engine/blood-orchestrator-ledger.ts` drives the generated parity fixture and
the shadow comparison of every tick; a missing or unreadable ledger simply
omits `ledgerInputs`. Single-writer duty, migrations and backups stay in
TypeScript, `PRISM_BLOOD_ORCHESTRATOR=shadow` is still the only opt-in and no
live behaviour changes.
