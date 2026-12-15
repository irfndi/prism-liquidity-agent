---
"prism-liquidity-agent": minor
---

Add the pool-kind foundation for multi-venue/multi-chain expansion: a pure `engine/pool-kind.ts` taxonomy (DLMM, DLMM Pro, Orca Whirlpool, Raydium CLMM, Uniswap v3/v4, CPMM) with exact program-id classification, unified `spacingBps`, scheduled-fee maths (`feePctAt` / closed-form `expectedAverageFeePct`), and a fail-closed ENTER-eligibility guard for tick venues (activation + circuit-breaker state must be known-open). `PoolState` and `DiscoveredPool` now carry optional `poolKind`/`spacingBps` (the live adapter tags `dlmm`; no behaviour change), and the market gate rejects known non-dlmm pools as shadow-only until a venue adapter exists. Design and phased roadmap in `docs/plan/2026-12-15-multi-venue-poolkind.md`.
