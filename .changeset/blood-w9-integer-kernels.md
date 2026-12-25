---
"prism-liquidity-agent": patch
---

Add Blood parity families for exit/TA and ops/market-guard integer kernels

Port the next two cohesive families of integer-exact Lean→Blood kernels: `exit-ta-guards` (`exit_order`, `capital_exit`, `loss_magnitude_fires`, `dust_exit_fires` plus all 19 integer-exact `ta_*` kernels; 1,970 fixture rows) and `ops-market-guards` (`halt_blocks_enter`, `pool_count_blocks_enter`, `halt_armed`, `halt_armed_since`, `rwa_market_hours_blocks_enter`/`rwa_market_hours_exits`, `volume_auth_fee_rate_ceiling_bps`/`volume_auth_fee_rate_outlier`, `resolve_probe_aux`, `settlement_retry_state`; 1,042 fixture rows), with TS oracle generators, sibling parity modules, 25 new Blood law tests (188 total) and documented negative controls. `prism-blood-kernels` now exposes 28 subcommands (21 integer kernel families plus 7 renderer frames), covering 12,434 fixture rows across twenty-one families.
