---
"prism-liquidity-agent": patch
---

Dedupe the live entry-gate result union into named types (`LiveEntryGateContext`, `LiveEntryGateRunResult`, `DegradedEntryGateResult`, `LiveEntryGateResult`, `HaltEntryGateResult`) and move 19 read-only pool-frame helper closures off `LivePoolFrame` into typed module functions over narrow views (`engine/cycle/pool-frame-helpers.ts`). Structure only, behaviour unchanged.
