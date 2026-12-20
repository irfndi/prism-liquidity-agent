---
"prism-liquidity-agent": patch
---

Fix the 2-minute `[net-bleed]` churn kill on freshly opened below-spot / support-range launch runners: realized time-in-range now requires a minimum observation window (at least 15 minutes and 5 scan intervals, capped by a shorter configured `MIN_YIELD_EXIT_AGE_MS`), and `[net-bleed]` enforces a 15-minute minimum position age (honoring a shorter configured maturity, including 0 in zero-maturity tests). An unfilled runner still exits on `[net-bleed]` once the grace elapses at 0% realized time-in-range. Hard safety exits are unchanged.
