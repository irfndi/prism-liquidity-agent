---
"prism-liquidity-agent": minor
---

Upgrade the privacy-safe `prism report --card` SVG and add quote-mint cohorts with EURC depeg coverage.

- `engine/report-analytics.ts` adds additive performance fields: `byQuoteMint` cohorts (`SOL`/`USDC`/`USDT`/`EURC`/`PYUSD`/`OTHER`) over closed live trades with `trades`, `wins`, `losses`, `winRatePct`, `netPnlUsd`, `feesUsd`, `depositedUsd`, `unclampedFeeRetentionPct` and `avgHoldHours`; aggregate `maxWinStreak`, `currentWinStreak`, `avgHoldHours`, `unclampedFeeRetentionPct`, clamped `retainedFeePct`, `bestWinUsd`, and a privacy-safe `equityCurve` (`closedAt`, `cumulativeNetPnlUsd`, `deltaPnlUsd`, `symbol`, `quoteSymbol`; no pool/wallet addresses). The harness report contract registers the new fields as optional so older payloads still validate.
- `engine/pnl-card.ts` renders the Metina-inspired self-contained inline SVG: net PnL USD/SOL, win-rate arc with `W won / L lost`, best win, max win streak (`N in a row`), claimed fees, fee retention (`net / fees`), volume (deployed USD), positions, average hold, and a cumulative equity staircase chart with gradient fill and circular token-initial milestone badges. Privacy-safe contract preserved: no wallet/pool addresses, no scripts, no external URLs or `<image>` elements.
- `engine/depeg-liquidity-detector.ts` exports the Solana Circle EURC mint and tags it as EUR-pegged (not `$1.00` USD): same-peg pairs check the ratio against 1.00, while cross-peg pairs (EURC/USDC) fail open unless an explicit `fxRatesUsd` reference is supplied, preventing false depeg alarms on normal ~1.05–1.15 EUR/USD moves.
