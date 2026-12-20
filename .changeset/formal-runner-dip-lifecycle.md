---
"prism-liquidity-agent": patch
---

Extract the realized time-in-range observation-window floor (`resolveRealizedTimeInRangeMinTrackedMs`) and the `[net-bleed]` minimum-age clamp (`resolveNetBleedMinAgeMs`) into pure helpers shared with Lean parity kernels, and formalize the runner dip-entry lifecycle (fill evidence, net-bleed/chase-up/relist gates) with a native everystate TLA+ model (fixed + three negative controls), Lean kernels/theorems, and fast-check property tests.
