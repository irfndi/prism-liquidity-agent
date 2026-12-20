---
"prism-liquidity-agent": patch
---

Fail closed on an infeasible paper SOL deep-bid research band instead of silently funding the normal entry range (#618): `resolveRunnerEntryGeometry` now returns an explicit infeasible result (with the `[sol-bid-range]` reason) and `resolveEntryGatePlan` propagates it, so the pre-risk quality gates, the in-slot execution tail, idle redeploy, and runner rotation all skip the entry — audited, with no execution failure/backoff — rather than opening a centered range the research lane never approved. Valid research bands and all non-research runner/normal entries are unchanged. Formal coverage: new `sol_bid_entry_admitted` Lean kernel/laws ("an active research lane admits only a feasible band; no fallback") with parity vectors against `resolveSolBidBand`.
