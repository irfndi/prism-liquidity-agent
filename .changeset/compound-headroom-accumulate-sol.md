---
"prism-liquidity-agent": patch
---

Fix dead auto-compound when a position is at its per-pool allocation cap: `claimPositionFees` previously skipped the swap-fee claim entirely when compound headroom was ≤ 0 (`[compound-wait]`, live evidence: 1 COMPOUND event / 67 exit-sweep claims in 7 days). It now claims normally and converts the claimed fees to SOL via `accumulate-sol` instead of leaving them pending/idle until exit. OOR/stale-mark/below-threshold compound prechecks still defer claims as before.
