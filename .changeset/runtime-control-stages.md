---
"prism-liquidity-agent": patch
---

Move the last stateful `LiveProgramRuntime` wiring closures (shutdown handlers, route-probe cache and bin-history mutators, execution-outcome counters, blocked-token lookup) into typed stage functions over explicit narrow interfaces (`engine/cycle/shutdown-stage.ts`, `route-probe-cache-stage.ts`, `bin-history-stage.ts`, `execution-outcome-stage.ts`, `token-block-stage.ts`). Structure only, behaviour unchanged.
