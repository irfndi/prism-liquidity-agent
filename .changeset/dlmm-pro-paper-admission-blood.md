---
"prism-liquidity-agent": minor
---

Lift DLMM Pro Paper admission and max-hold predicates into the Blood `clmm-paper` family (`dlmm_pro_candidate_admitted`, `VENUE_DLMM_PRO`, `clmm_timebox_hit`) with the TS predicates as the documented worker-absent fallback. The scan refresh now dispatches the candidate filters (pool-age cap, SOL-quote-only, 30m/1h volume + fee/TVL floors, base-fee floor, launchpad/fee-scheduler flags) and max-hold timebox through Blood primary; float-dependent API projections stay TS. Effective config is unchanged.
