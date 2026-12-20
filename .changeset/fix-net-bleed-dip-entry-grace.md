---
"prism-liquidity-agent": patch
---

Upgrade the runner `[net-bleed]` EXIT to Model 1: it now requires measured fees, a really in-range position (above-range unfilled dip bids / round-tripped SOL and below-range directional positions never fire), a genuine realized in-range observation window with strictly positive time-in-range (never the empirical pool fallback or 0%/unobserved), known inputs, and strictly negative unfloored signed net daily carry. The signed net velocity is computed without the 0 floor (ENTER/rotation keep `RUNNER_NET_FLOOR_PCT` via the floored wrapper unchanged), so clamped `0.00%/day < 1%/day` can no longer kill a position; the 15-minute minimum age grace stays capped by a shorter explicit `MIN_YIELD_EXIT_AGE_MS` (including 0 in tests). Backed by Lean kernels/laws and a native everystate TLA+ model with fixed, liveness, and four negative-control configs.
