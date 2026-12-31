---
"prism-liquidity-agent": minor
---

Add the pure integer Lean 4 kernels `wave_riding_step` (Issue #554 wave-riding exit state machine: security-breach sovereignty, hard stop, 0..3 TP ladder with ratcheting trailing floor, stagnant time stop, fail-closed invalid config) and `net_ev_verdict` (PR #1319 Net-EV entry scorer: fail-closed `unknown-ev`, negative net-EV rejection, exact integer fee/cost ratio cross-multiplication with zero-cost subcase) with `prism-kernels` probe subcommands, zero-`sorry` safety/monotonicity laws, and the additive TypeScript projections `stepWaveRidingExitInteger` (`engine/wave-riding-exit-integer.ts`) and `evaluateNetEvInteger` (`engine/net-ev-entry-integer.ts`) pinned by Lean parity tests (`bench/wave-riding-net-ev-lean-parity.test.ts`). No behaviour change to existing `stepWaveRidingExit` / `scoreNetEvEntry` callers.
