---
"prism-liquidity-agent": patch
---

Teach the replay kernel the close-cost model so the economic-exit maturity gate compares with live.

The live economic-EXIT maturity floor is cost-aware: the age an economic exit must wait for is derived from one modeled round trip at the configured close costs against this position's own realized fee rate. The replay kernel took the verdict as a caller-supplied boolean instead, and the only driver that modelled costs restated the whole composition locally — so a replay caller without a cost model said "mature" with no cost basis, and live and replay disagreed on the fee/IL exit.

One composition now lives in `engine/hold-policy.ts` (`economicExitMatureAt` / `economicExitRoundTripCostUsd`), and both sides call it:

- live's `economicExitMature` is a thin adapter over it (its config knobs are required, so the round trip is always priced);
- the replay kernel accepts `closeCosts` plus the position age and computes the same gate from the position's accrued fees. A driver with no cost model keeps supplying `yieldMature` — an explicit caller verdict, not a second policy;
- the backtest driver passes its cost knobs to the kernel and its local `buildYieldMature` copy is deleted, so the formula exists once.

The live-vs-replay parity scenario that used to pin its cost knobs to zero now runs the production close costs on both sides and still reaches the same `[fee-il]` EXIT, and a new test set pins the maturity behaviour: an immature position holds even when the caller asserted mature, a position whose fees cover the round trip exits, and the caller's verdict still governs when no cost model is supplied.
