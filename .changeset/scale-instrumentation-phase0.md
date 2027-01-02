---
"prism-liquidity-agent": minor
---

Add measurement-only Phase 0 scaling instrumentation: an append-only per-cycle `equity_snapshots` time series (migration v73) written fail-open from the scan cycle with the wallet SOL/USDC/token USD split, open-position marks, total equity, equity in SOL and cumulative realized PnL; an opt-in (`EXIT_IMPACT_LADDER_SHADOW_ENABLED`, default off) structured shadow exit-impact ladder quoting fixed $100/$250/$500/$1000 sizes on the ENTER observation path (budgeted, fire-and-forget, 30s-spaced, never feeding a gate); and terminal-action decision-provenance counters (ENTER/EXIT/REBALANCE/SKIP by Blood primary, Blood fallback-to-TS and TS-only, per S4a–S4h assembly) exposed in the cycle log and `/v1/capabilities`. No ENTER/EXIT/rebalance/sizing verdict changes.
