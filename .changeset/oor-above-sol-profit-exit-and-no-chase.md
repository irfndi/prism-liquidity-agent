---
"prism-liquidity-agent": minor
---

Fix the prism-new top-chasing rebalance and add opt-in OOR-above single-sided SOL profit locking.

- `OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD <= 0` (or non-finite) now disables the recovery-force path entirely: the old `recoveryProb <= threshold` compare force-rebalanced at probability 0 and chased the LEAN-SOL/PILLY-SOL top. Normal min-benefit rebalances still run; no withhold telemetry for a disabled path.
- `ENTRY_MAX_1H_PUMP_PCT` now also withholds an UPWARD rebalance when the measured ~1h change exceeds the ceiling (audited HOLD `[overextension-gate] upward rebalance blocked — …`), reusing the ENTER gate's snapshot window. Downward rebalances, EXITs and unknown 1h history keep their prior behavior; `0` stays inert.
- New opt-in `SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED` (default `false`): a single-sided Y (quote/SOL) bid strictly above its upper bin holds 100% SOL + fees, so after `max(OOR_GRACE_PERIOD_MS, 5m)` out of range it EXITs with `[oor-above-profit-lock]` instead of chasing the top. Upward rebalances on the same shape are withheld while enabled; two-sided and OOR-below positions are unaffected.
- Blood `rebalance-force` parity fixtures regenerated for the threshold-disabled eligibility rule; Lean parity vectors pin the zero-threshold case.
