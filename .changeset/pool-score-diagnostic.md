---
"prism-liquidity-agent": minor
---

feat(pool-score): additive certified-data pool momentum score diagnostic (#709)

Add a pure internal pool-level score (`engine/pool-score.ts`, Fabriq-style inputs, not an official Fabriq score) over four components — recent trading activity (volume windows/turnover + acceleration, tx/uniques only when caller-supplied), LP activity proxy (snapshot TVL trend net of price moves + bin utilization, unknown under 15m/insufficient history), LP fees (fees minus protocol fees per window where plumbed, stable min/harmonic across windows, anti-outlier vs the configured base+dynamic fee ceiling from #710), and log-scaled liquidity depth — with component/known/coverage flags, integer anti-wash/anti-thin penalty tiers, and unknown components renormalized out instead of fabricated. Modeled (non-Data-API) fees never score. The Data API gross/protocol fee USD windows already present in the universe payload are now carried on `DiscoveredPool` at zero extra RPC.

`prism scan-diag` surfaces the score additively (per-pool `poolScore` in JSON, a human section, and a held > watchlist > score triage ordering with an exploration slot); `triagePoolCandidates` guarantees held/watchlist pools are never deferred. This is diagnostic only — no ENTER/EXIT gate, sizing, or System One authority changes, and no live-scan wiring pending forward-return calibration. Adds Lean penalty/final kernels + laws + parity vectors (scratch-break verified) and unit/E2E tests.
