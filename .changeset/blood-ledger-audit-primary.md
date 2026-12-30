---
"prism-liquidity-agent": minor
---

Make the `prism audit-pnl` / `prism audit-ledger` closed-position ledger read Blood primary through the read-only `ledger-audit` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns the closed positions with their EXIT/ENTER event legs and CLAIM sweep sums, feeding the unchanged TypeScript audit. The TypeScript query stays as the fallback on kernel outage or bsqlite error (logged at debug) and the parity oracle; no writes, no schema change, byte-identical JSON and text output. Adds a parity/fallback regression suite over the ledger fixture and documents the split (read-only queries Blood primary, writer TypeScript).
