---
"prism-liquidity-agent": minor
---

Add the `launch-exit` Blood kernel family (`launch_exit_kernels.blood`) porting the five-rule launch-mode exit predicate from `engine/launch-position.ts` (timebox > volume-decay > drawdown > fee-il > stale-no-fee) with integer cents/bps/ms inputs and reason codes, a full Lean twin with laws, a 352-row generated fixture, parity module and tests. The family shipped fixture-covered and unwired at that time: the live `launchExitEvaluation` call site still computed float USD inputs, so `launchPositionExit` remained the production predicate until the Blood-primary wiring.
