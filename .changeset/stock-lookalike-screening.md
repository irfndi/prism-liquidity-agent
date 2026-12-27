---
"prism-liquidity-agent": minor
---

feat(screening): tokenized-stock vs stock-lookalike classification

Adds `engine/stock-lookalike.ts` (curated >= 3-character US stock/ETF ticker table, `$`/case/`TSLAx` normalization, official `RWA_MINTS` provenance wins over a symbol match) and wires it into live pool screening. `BLOCK_STOCK_LOOKALIKES` is opt-in and defaults to `false`: when enabled, a lookalike leg is rejected with an audited `[stock-lookalike]` decision naming the symbol, matched ticker and the `RWA_MINTS` remedy, while official tokenized-equity mints stay admitted; when left at the default the screen emits a session-once advisory warning and admission is byte-identical. `prism scan-diag --json` now carries additive per-pool `isTokenizedStock`/`isStockLookalike` flags, and `llms.txt` plus the Prism skill link the one-line `START.md` onboarding playbook.
