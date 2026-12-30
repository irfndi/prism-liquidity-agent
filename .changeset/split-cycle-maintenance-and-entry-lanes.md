---
"prism-liquidity-agent": patch
---

Cycle maintenance and ENTER-lane refactor (structure only, behaviour unchanged): `post-cycle-maintenance.ts` is split into five focused helper modules and `live-entry-lanes.ts` into lane modules, and the first `install*Helpers(rt, frame)` mutator (`installDecisionExecutionHelpers`) is now a typed value-returning stage factory.
