---
"prism-liquidity-agent": patch
---

Speed up `bun run verify:tla` ~14x (226s -> 16s on a 12-core host) by running the 168 everystate configs through a bounded worker pool (`TLA_JOBS`, default CPU count) and giving each search `-workers auto` (override with `TLA_EVERYSTATE_WORKERS`). Results replay in registration order and every must-pass/must-fail validation is unchanged.
