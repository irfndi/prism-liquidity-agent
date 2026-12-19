---
"prism-liquidity-agent": minor
---

Wire the v0.8 profitability analytics and strategy modules into the engine, read model, report/portfolio CLI, and MCP (all strategy gates opt-in and off by default):

- Active-bin crowding ENTER gate (`engine/cycle/bin-crowding-gate.ts`) in the shared ENTER tail, using the cycle's USD-valued bins and the finalized size/range; capacity-style `[bin-crowding]` skip with warning memory, never consulted on EXIT.
- Per-pool dynamic-fee regime (`engine/cycle/dynamic-fee-regime.ts`): bounded LRU ratio ring driving a self-p95 burst damper and a confirmed `[fee-death]` signal (`DYNAMIC_FEE_REGIME_ENABLED`, `FEE_BURST_*`, `FEE_DEATH_*`); ENTERs skip on a burst/death and mature held positions take the fee-death EXIT. `PoolState.dynamicFeePct` now carries the Data API variable-fee component.
- Pair-level sibling route/vampire guard (`engine/cycle/sibling-guard.ts`) for known pair siblings, skipping a twice-dominated route (`[sibling-route]`) and warning on a lower-fee vampire (`[sibling-vamp]`).
- Holder-cluster / thin-LP RugCheck screen (`engine/cycle/holder-cluster-gate.ts`) after the blacklist/freeze gates, skipping major pairs, blocking concentrated/rugged/thin-LP tickets, and failing open outside operator-listed strict lanes.
- Execution quality: opt-in dynamic priority-fee estimator (clamped by `MAX_PRIORITY_FEE_LAMPORTS`, static fallback) and sign-once rebroadcast landing with an authoritative final status/`getTransaction` check (`expired` requires proven expiry, otherwise `unknown`).
- Fee harvest hardening: claimed-fee legs convert independently, so one failed leg no longer abandons the other; failures emit a structured warning, warning memory, and a durable `fee_conversion_failure` CLAIM event.
- Opt-in runner sell ladder (`engine/cycle/runner-sell-ladder.ts`): above-market single-sided Token-X ask bands for runner entries, reusing the existing range guard.
- Profitability report: `prism report` (markout cohorts at 15m/1h/4h, capital-time metrics, ASCII PnL charts, optional Meteora Data API GROSS history tagged `meteora-datapi-gross`), a `prism_report` MCP tool, a `portfolio history --charts` section, and an opt-in `includeAnalytics` block on the harness read model.
- Every new env key is registered in the config registry, `docs/environment.md`, and `.env.example`; runner harvest posture (`FEE_DESTINATION=accumulate-sol`) documented.
