---
"prism-liquidity-agent": minor
---

Capital-efficiency and compounding pass: add a `capitalEfficiency` block (deployed/idle cash, deployment %, slot utilization, largest-position share) to `prism status` JSON/human output; add `compoundAllocationHeadroomUsd`/`resolveCompoundTargetUsd` and a live auto-compound pre-check that keeps below-threshold, out-of-range, stale-mark, or headroom-exhausted fees pending and caps top-ups at per-pool headroom (with a paper auto-compound simulation whose compounded fees are excluded from liquid exit cash credit so they are never double-counted); add normal-lane challenger rotation with persisted real time-in-range arm revalidation and slot-aware replacement sizing; add configurable `ENTRY_SIZE_WALLET_FRACTION` / `ENTRY_SIZE_TVL_FRACTION` (threaded through wallet-fraction and slot-aware sizing); and add `NORMAL_LANE_ROTATION_ENABLED` / `NORMAL_LANE_ROTATION_APR_MULT`.
