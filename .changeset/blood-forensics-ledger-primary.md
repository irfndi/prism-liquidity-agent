---
"prism-liquidity-agent": minor
---

Make the `prism forensics` ledger read Blood primary through the read-only `forensics-ledger` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns the `audit` rows plus the closed `positions` rows with their EXIT/ENTER event metadata (provenance kind, quarantine flags, market stage), feeding the unchanged attribution, hold-bucket and market-stage reports. The TypeScript ledger reads stay as the fallback on kernel outage or bsqlite error (logged at debug) and the parity oracle; no writes, no schema change, byte-identical JSON and text output. Adds a parity/fallback regression suite over the ledger fixture and documents the split (read-only queries Blood primary, writer TypeScript).
