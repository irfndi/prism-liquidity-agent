---
"prism-liquidity-agent": patch
---

Wire the `scoring` and `range-stats` Blood kernel families into their live call sites: LP-score diagnostics, System One observed-event labels and promotion-readiness threshold checks now dispatch Blood primary (with the TypeScript oracles kept as fail-safe fallbacks), and the realized time-in-range counters/resolvers dispatch the min-tracked, advance and trust-guard kernels through async seams.
