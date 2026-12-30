---
"prism-liquidity-agent": minor
---

Make the harness read model's position-ledger snapshot (`prism status`, `prism mcp` and the `/v1/summary`, `/v1/positions`, `/v1/decisions`, `/v1/settlements` endpoints) Blood primary through the read-only `harness-ledger-snapshot` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns the active positions, pending-close positions, and the closed-ledger realized PnL totals in USD and SOL, with lossless `printf('%!.17g', ...)` numeric projection. The TypeScript `readHarnessPositionSnapshot` read stays as the fail-safe fallback on any kernel outage/error/malformed document (logged at debug) and the parity oracle; `:memory:` databases skip Blood. No writes, no schema change, byte-identical read-model output. Adds a parity/fallback regression suite over the ledger fixture (including the HTTP outage path) and documents the split (read-only queries Blood primary, writer TypeScript).
