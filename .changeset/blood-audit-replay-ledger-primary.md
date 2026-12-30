---
"prism-liquidity-agent": minor
---

Make the `prism audit-replay` ledger read Blood primary through the read-only `audit-replay-ledger` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns every closed position (live `closed_at` or paper `paper_exited_at`) with the calibration columns and the first EXIT event's value and metadata, feeding the unchanged TypeScript window filter and fidelity calibration report. The TypeScript ledger read stays as the fallback on kernel outage or bsqlite error (logged at debug) and the parity oracle; no writes, no schema change, byte-identical JSON and text output. Adds a parity/fallback regression suite over the ledger fixture and documents the split (read-only queries Blood primary, writer TypeScript).
