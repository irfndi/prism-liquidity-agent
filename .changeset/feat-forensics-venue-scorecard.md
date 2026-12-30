---
"prism-liquidity-agent": minor
---

Add read-only `prism forensics --venue-scorecard [--damm-db <path>] [--json]`: one side-by-side table comparing the Meteora DLMM Classic paper closes, the isolated Meteora DLMM Pro, Raydium CLMM and Orca Whirlpool paper books, and an optional offline DAMM v2 recorder capture (closes, priced, win rate, net PnL, gross fees, fee retention, profit factor, max drawdown, average hold and promotion readiness; unknown/unpriced metrics render `n/a`, never `$0.00`). The paper-book and DAMM recorder reads are Blood-primary read-only `bsqlite` subcommands (`venue-scorecard-ledger` / `venue-scorecard-damm-ledger`) with schema-aware TS fallback and parity oracle, and the text report is a Blood frame.
