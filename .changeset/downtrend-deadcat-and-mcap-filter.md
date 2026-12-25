---
"prism-liquidity-agent": minor
---

Add the chart-proven micro-cap floor and dead-cat-bounce / macro-downtrend market-gate entry guard (`engine/downtrend-entry-guard.ts`, wired through `engine/market-gate.ts`).

- `evaluateDowntrendAndMcapGuard` rejects a non-major leg when a known market cap/FDV sits below `MARKET_SCAN_MIN_TOKEN_MCAP_USD` (`[mcap-floor]`), when it trades ≥35% below its 24h high with a ≤-15% 24h change (`[macro-downtrend]`), or when a ≥+12% 1h bounce fires inside a ≤-10% 24h bleed (`[dead-cat-bounce]`).
- `DEAD_CAT_BOUNCE_GUARD_ENABLED` defaults to `true`; major pairs are always exempt and missing/NaN chart or mcap metadata fails open. The integer-bps kernel (`downtrendGuardVerdictBps`) and micro-USD floor kernel (`mcapFloorVerdictMicro`) are pure and Lean/Blood-portable.
- `DiscoveredPool` carries optional per-leg chart metadata (`tokenX/YPriceChange1hPct`, `tokenX/YPriceChange24hPct`, `tokenX/YDrawdownFrom24hHighPct`, `tokenX/YHigh24hUsd`) with zero extra RPC; absent fields never fabricate a rejection.
