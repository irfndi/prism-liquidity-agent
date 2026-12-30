---
"prism-liquidity-agent": patch
---

Move the six daily-baseline and lane-evolution wiring closures off `LiveProgramRuntime` into typed stage functions over explicit narrow interfaces (`engine/cycle/daily-baseline-stage.ts`, `engine/cycle/lane-evolution-stage.ts`). Structure only, behaviour unchanged.
