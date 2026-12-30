---
"prism-liquidity-agent": patch
---

Retire the last five runtime-side `install*Helpers(rt)` mutators (`installStartupHelpers`, `installScanUniverseHelpers`, `installPoolScreeningHelpers`, `installPostCycleHelpers`, `installClaimFeesHelpers`) into typed value-out `create*Helpers(rt)` factories that `program-runtime.ts` Object.assigns onto the runtime. Structure only, behaviour unchanged.
