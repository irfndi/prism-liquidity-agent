---
"prism-liquidity-agent": patch
---

DLMM Pro paper fee accrual now attributes each fee to the pool's output-token collect mode (`pool_config.collect_fee_mode`: OutputToken or OnlyY): a live-mirror dump's fee is booked as quote cash (Y) and does not depreciate with the crashing X mark, a two-sided OutputToken pump's fee is attributed to X, and an unpriced output token credits nothing instead of a fabricated fee. The DAMM v2 recorder now captures additive fee-scheduler decay metadata (`fee_rate_current_ppm` vs steady-state `fee_rate_ppm`, `fee_scheduler_has`/`active`/`mode`/activation/age/sniper-tax) and never records a transient launch sniper-tax rate as the steady-state fee, so offline venue scorecards no longer extrapolate decaying launch fees as steady-state APR.
