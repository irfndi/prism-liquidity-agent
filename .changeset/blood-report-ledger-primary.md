---
"prism-liquidity-agent": minor
---

Make the `prism report` ledger read Blood primary through the read-only `report-ledger` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns the closed/open positions, closed-position events, metadata, settlement/execution rows and the report's snapshot window/latest lookups as column/row documents, feeding the unchanged TypeScript report computation. The TypeScript DB reads stay as the fallback on kernel outage, bsqlite error, malformed document or pre-migration schema (logged at debug) and the parity oracle; no writes, no schema change, byte-identical JSON and text output. Adds parity/fallback regression coverage over the ledger fixture and documents the split (read-only report queries Blood primary, writer TypeScript).
