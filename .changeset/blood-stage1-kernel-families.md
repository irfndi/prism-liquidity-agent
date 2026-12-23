---
"prism-liquidity-agent": patch
---

feat(blood): widen the Blood parity lane to the cooldown and settlement-probe kernel families

Stage 1 of the Blood migration (docs/blood-migration.md). Still a second lane: nothing is
replaced, deleted, or wired into a runtime path.

- `native/blood/risk_kernels.blood` ports the OOR cooldown ladder, the escalation counter,
  the cooldown merge (max horizon, max count, tie keeps the persisted reason) and the
  consecutive-loss streak/trip. Its 103-row fixture comes from the live `engine/cooldown.ts`
  and `engine/pool-pnl-kill-switch.ts`; the streak expectation is read out of the live
  detector itself (the largest threshold it still trips on), so the rule is not reimplemented
  in the harness.
- `native/blood/probe_kernels.blood` ports the settlement dyadic probe (floor chunk,
  remainder, chunk usability, probed-size ladder) against a 76-row fixture from
  `engine/autonomous/settlement-execution.ts`.
- The Blood binary now dispatches one subcommand per family (`pool-score`, `cooldown`,
  `probe`), and `scripts/blood/parity.ts` gates every family: a stale fixture fails as well as
  a disagreeing row. 491 rows agree; the three mutation controls (tier constant, breaker
  comparison, chunk divisor) each turn the gate red.
- `native/blood/kernel_tests.blood` grows to 32 tests, replaying the Lean laws for every ported
  family plus the property bounds.
- The float boundary is recorded rather than forced: `cooldown_low_yield_ms` (fee-density
  interpolation) and `settlement_shortfall_bps` (USD-float shortfall) stay in TS/Rust because
  the production computation is floating point and the kernels are integer.
