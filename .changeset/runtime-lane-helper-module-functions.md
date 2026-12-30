---
"prism-liquidity-agent": patch
---

Move 13 read-only lane-threshold, signal-weight, time-in-range and day/baseline helper closures off `LiveProgramRuntime` into typed module functions over narrow views (`engine/cycle/runtime-lane-helpers.ts`). Structure only, behaviour unchanged.
