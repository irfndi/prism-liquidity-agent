---
"prism-liquidity-agent": patch
---

perf(strategy): memoize bin-stats scan per BinArray identity (#581)

`computeBinStats` is memoized in a `WeakMap` keyed by the `BinArray` object, guarded by bins-array identity, bin count, `activeBinId`, and `reservesKnown`. `computeBinUtilization` now reuses the same single-pass scan instead of its own stocked-bin loop, so snapshot capture followed by `computeMetrics` on the same fetched array scans the bins once per cycle, and repeated sweep scoring of one loaded history hits the memo. Behavior is identical: the stocked predicate is unchanged, and replacing the bins array, moving the active bin, or flipping `reservesKnown` recomputes. Adds seeded equivalence and invalidation-guard tests.
