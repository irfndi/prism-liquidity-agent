---
"prism-liquidity-agent": patch
---

Add Blood parity families for core policy and runner integer guards

Port the high-safety Lean→Blood integer guards into two new Blood kernel families:
`policy-guards` (`cooldown_min_reentry_floor`, `active_depth_cap_cents`,
`lane_cap_allows`, `should_hold_for_supervised_approval`, `rebalance_direction_ok`,
`reshape_due`, `entry_range_compatible`; 1,385 fixture rows) and `runner-guards`
(`runner_provenance`, `scale_in_band_side`, `scale_in_topup_x` / `_y`,
`net_bleed_in_range`, `falling_knife_blocks`; 507 fixture rows), with TS oracle
generators, sibling parity modules, 17 new Blood law tests (163 total) and
documented negative controls. `prism-blood-kernels` now exposes 26 subcommands
(19 integer kernel families plus 7 renderer frames).
