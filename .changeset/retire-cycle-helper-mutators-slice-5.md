---
"prism-liquidity-agent": patch
---

Retire the last three per-pool `install*Helpers(rt, frame)` mutators (`installPoolValuationHelpers`, `installPoolSignalsHelpers`, `installEntryGateHelpers`) into typed value-out `create*Helpers(rt, frame)` factories plus one runtime-side mutator (`installPoolSupportHelpers` → `createPoolSupportHelpers(rt)`), and extract the fresh route-probe budget/sweep out of `scan-universe.ts` into `universe-route-probes.ts` to keep the 2,000-line file cap clear. Structure only, behaviour unchanged.
