---
"prism-liquidity-agent": patch
---

Move the read-only capital-policy, derived-money and ticket-sizing derivations off `LiveProgramRuntime` into typed module functions over narrow read views (`engine/cycle/runtime-capital.ts`), shrinking the runtime field set by 14 accessors. Structure only, behaviour unchanged.
