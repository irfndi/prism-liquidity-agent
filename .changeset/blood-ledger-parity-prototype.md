---
"prism-liquidity-agent": minor
---

Add the read-only SQLite ledger parity prototype: a Blood `ledger-parity` subcommand that opens a committed synthetic ledger fixture with `bsqlite` (read-only) and emits the same aggregate documents as the TypeScript ledger queries for closed positions with realized PnL, settlement job status counts, event/audit drift, and fee-conversion pending counts. A TS oracle and fixture generator diff the output byte-for-byte; no runtime caller is switched and the live ledger is never written.
