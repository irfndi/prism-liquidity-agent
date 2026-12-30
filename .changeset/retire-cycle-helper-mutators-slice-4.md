---
"prism-liquidity-agent": patch
---

Retire three more cycle `install*Helpers(rt, frame)` mutators (`installExitEvaluationHelpers`, `installRebalanceEvaluationHelpers`, `installDecisionRiskHelpers`) into typed value-out `create*Helpers(rt, frame)` factories, and split the normal-lane maker-unwind wiring out of `live-rebalance-evaluation.ts` into `live-maker-unwind-wiring.ts`. Structure only, behaviour unchanged.
