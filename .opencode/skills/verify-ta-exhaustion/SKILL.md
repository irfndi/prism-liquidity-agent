---
name: verify-ta-exhaustion
description: Check the TA-exhaustion EXIT temporal contract (profit-only, minimum-hold floor, confluence honesty, liveness) against TaExhaustion.tla, the Lean ta_* kernels/laws/parity vectors, the Blood `exit-ta-guards` and `ta-profit-floor` parity legs, and the ta-exhaustion suites. Use when touching engine/ta-exhaustion.ts, TA_EXHAUSTION_* config policy, the TA branch in engine/program.ts, native/tla/TaExhaustion*, or native/lean ta_* kernels/Laws.
---

# Verify TA-exhaustion exit

## The promise

The TA-exhaustion path may close a position **only** when all of these
hold — this is the highest-harm temporal contract in the exit chain,
because the pre-#237 build fired on price confluence alone and closed
losing positions almost immediately:

- **Profit-only:** the projected realized P&L, net of modeled close costs
  and the effective minimum buffer
  `max(TA_EXHAUSTION_MIN_NET_USD, depositedUsd × TA_EXHAUSTION_MIN_NET_PCT)`
  (default 1% relative floor, `0` disables), is known and non-negative.
  A losing **or unknown** projection can never be closed by the TA path —
  measured fee/IL is not an alternative gate. Unknown (non-finite/netted
  inputs missing) is quiet, never a vote.
- **Minimum-hold floor:** the position age is at least
  `TA_EXHAUSTION_MIN_HOLD_MS`; the floor is never bypassed.
- **Confluence:** RSI(2) strictly overbought (`>` threshold, 90 default)
  AND Bollinger %B at/above the upper band AND MACD histogram first green
  — a single signal never fires.
- **Liveness (honest gate):** a known-non-negative, mature, confluent
  position eventually closes under weak fairness — the gate must not
  become a permanent hold. Loss-side stops (loss cap, drawdown,
  trailing) remain independent and are never blocked by this gate.
- Disabled policy, cold/junk series (insufficient points, non-finite
  closes), or missing signals fail open to **no vote** (`null`), never to
  an EXIT.

## The harm if it breaks

A dropped P&L gate reinstates #237: the TA path closes losers at the top
tick, crystallizing losses the loss-cap would have managed and paying
round-trip costs on positions that were underwater by design. A dropped
hold floor closes positions before fees can cover the round trip. The
reverse break — an over-strict gate — silently disables a profit-lock
the operators rely on, so winners round-trip back to breakeven. Nothing
crashes in any of these failures; only the temporal contract notices.

## Where the property lives

- `engine/ta-exhaustion.ts`: `maybeTaExhaustionExit` (the EXIT decision:
  `taExhaustionVote` + `taExhaustionPnlGateSatisfied`),
  `taExhaustionVote` (enabled + age floor + signals + `isTaExhausted`),
  `taExhaustionPnlGateSatisfied(netPnlUsd, minNetUsd)` (finite, `>=`
  clamped-positive minimum), `taExhaustionEffectiveMinNetUsd`
  (`max(minNetUsd, depositedUsd × minNetPct)` when the relative floor is
  enabled; passed into the same integer-exact gate), `taExhaustionNetPnlUsd` (projected net incl.
  pending fees/rewards and modeled costs; `TaExhaustionNetPnlInput`
  known-flags), `taExhaustionSignals`, `isTaExhausted`, `computeRsi2`,
  `computeBollingerPercentB`/`computeBollingerUpper`,
  `computeMacdHistogram`, `resolveTaExhaustionPolicy`,
  `TA_EXHAUSTION_DEFAULT_POLICY` / `TA_EXHAUSTION_MIN_POINTS`.
- `engine/program.ts`: the TA branch placement (after the TP ladder,
  before loss-side exits) and the caller-side net-P&L projection
  (rebalance cost + pending-fee reads only run when the pure vote fires);
  stale-read suppression of this mark-dependent exit lives in
  `verify-stale-read-guard`.
- `engine/ta-signals.ts`: the ENTER-side `[ta-gate]` (`taEnterBlocked`
  analogue) — related indicators, separate contract; do not conflate.
- `engine/config-service.ts`: `TA_EXHAUSTION_*` policy wiring
  (enabled, `minHoldMs`, `minNetUsd`, `minNetPct`, RSI threshold).
- Formal:
  - `native/tla/TaExhaustion.tla` — invariants `NoLossTaClose`
    (`closedByTa => PnlOk`), `NoImmatureTaClose`
    (`closedByTa => age >= HoldFloor`), `EventuallyTaClose` (weak
    fairness), `TypeInvariant`; configs `TaExhaustionFixed`,
    `TaExhaustionWin` (profitable liveness), `TaExhaustionToxic`
    (profit-only blocks the losing close) must pass;
    `TaExhaustionBuggy` (`HonestGate = FALSE` → `NoLossTaClose`) and
    `TaExhaustionHoldBuggy` (`HonestHold = FALSE` → `NoImmatureTaClose`)
    must fail exactly those invariants. Registered in `scripts/tla-verify.sh`.
  - `native/lean/PrismFormal/Kernels.lean`: `ta_exhausted`,
    `ta_enter_blocked`, `ta_income_c`/`ta_outgo_c`/`ta_gain_c`/`ta_loss_c`,
    `ta_known`, `ta_label`, `ta_nonnegative`, `ta_pnl_gate`,
    `ta_signed_loss_c`, `ta_pnl_gate_min`, `ta_hold_ok`, `ta_rsi_trips`,
    `ta_vote`, `ta_maturity_*`; 55 `ta_*` laws in `Laws.lean` (confluence
    table, known-flag conjunction, label honesty, hold floor, RSI strict
    boundary, vote conjunction including the `minNetUsd` buffer
    `ta_pnl_gate_min` laws, maturity break-even). W13 adds the relative
    profit floor kernels `ta_min_net_pct_cents` (nearest-cent
    `round_div(deployedCents × minNetBps, 10_000)`),
    `ta_effective_min_net_cents` (`max(minNetUsdCents, pct floor)`) and
    `ta_pnl_gate_relative` (exact cent cross-multiply so sub-cent floors fail
    closed) with monotonicity / `>= minNetUsdCents` / zero-clamp / gate-safety
    laws and pins.
  - `bench/lean-parity.test.ts`: `ta_pnl_gate` vectors (incl. NaN →
    unknown/false) and `ta_pnl_gate_min` buffer vectors against the real
    `taExhaustionNetPnlUsd`/`taExhaustionPnlGateSatisfied`.
  - Blood leg (three-way parity, W9): `native/blood/exit_ta_guard_kernels.blood`
    — all 19 integer-exact `ta_*` kernels (`ta_exhausted`, `ta_enter_blocked`,
    `ta_income_c`/`ta_outgo_c`/`ta_gain_c`/`ta_loss_c`, `ta_known`, `ta_label`,
    `ta_nonnegative`, `ta_pnl_gate`, `ta_hold_ok`, `ta_rsi_trips`, `ta_vote`,
    `ta_maturity_rt_h`/`ta_maturity_dynamic_h`/`ta_maturity_ge`/`ta_maturity_h`,
    `ta_signed_loss_c`, `ta_pnl_gate_min`) against the live TS oracles
    (`isTaExhausted`, `isTaEnterBlocked`, `taExhaustionNetPnlUsd`/
    `taExhaustionReasoning`/`taExhaustionPnlGateSatisfied`/`taExhaustionVote`/
    `taExhaustionSignals`, `maybeTaExhaustionExit`, `resolveExitMaturityMs`/
    `resolveTaMaturityFloorMs`); fixtures in
    `native/blood/fixtures/exit-ta-guard-cases.json` via
    `scripts/blood/gen-exit-ta-guard-fixtures.ts` and
    `scripts/blood/parity-exit-ta-guards.ts`; the Lean laws are replayed in
    `native/blood/kernel_tests.blood`. W13 companion family `ta-profit-floor`
    (`native/blood/ta_profit_floor_kernels.blood`) ports the relative floor
    `ta_min_net_pct_cents`, `ta_effective_min_net_cents` and
    `ta_pnl_gate_relative` against `taExhaustionEffectiveMinNetUsd` /
    `taExhaustionPnlGateSatisfied` (1,453 rows: 845 floor + 608 gate in
    `native/blood/fixtures/ta-profit-floor-cases.json` via
    `scripts/blood/gen-ta-profit-floor-fixtures.ts`, parity in
    `scripts/blood/parity-ta-profit-floor.ts`, 3 Blood law replays).
- Tests: `bench/ta-exhaustion.test.ts`, `bench/ta-exhaustion-exit.test.ts`,
  `bench/ta-signals.test.ts`.

## Run the check

```bash
bun run test -- bench/ta-exhaustion.test.ts bench/ta-exhaustion-exit.test.ts bench/ta-signals.test.ts bench/lean-parity.test.ts && bun run verify:tla && bun run verify:lean
```

Pass: the TA suites pass (losing/unknown projections stay silent, hold
floor enforced, single-signal quiet, profitable confluent mature
position closes), every `TaExhaustion*` config reports `ok` with the two
buggy controls violating exactly `NoLossTaClose` / `NoImmatureTaClose`,
and Lean builds with the parity vectors green.

One config: `node_modules/.bin/everystate -json -config native/tla/TaExhaustionFixed.cfg native/tla/TaExhaustion.tla`.

## If it fails

1. **Read the invariant.** `NoLossTaClose` → `taExhaustionPnlGateSatisfied`
   (or the caller's projection) no longer requires known non-negative
   net — the #237 regression. `NoImmatureTaClose` → the `ageMs >=
   minHoldMs` check in `taExhaustionVote` drifted. `EventuallyTaClose` →
   a gate became unsatisfiable (e.g. RSI `>=` flipped the wrong way, or
   the buffer sign inverted).
2. **Confirm against the code.** The TLA abstracts `PnlOk` as the
   projected non-negativity; verify the real projection in
   `taExhaustionNetPnlUsd` (pending fees/rewards credited once, rebalance
   + close costs debited, unknown inputs → non-finite/unknown) still
   feeds a finite number into the gate.
3. **Real break = restore the gate.** Never weaken `NoLossTaClose`/`NoImmatureTaClose`,
   delete a buggy config, or lower a Lean law. A genuine policy change
   (new buffer semantics, new floor) updates TLA + Lean + parity + tests
   together, with the new promise stated here.

## Prove the check still works

The negative controls run on every `verify:tla`. Scratch breaks the
suites must catch (revert after): return `true` unconditionally from
`taExhaustionPnlGateSatisfied`; drop the age check in `taExhaustionVote`;
make `isTaExhausted` fire on RSI alone; treat NaN net P&L as passing in
the parity vector path.

## Scope and limits

- **Modeled (TLA+)**: the temporal contract over repeated cycles (age,
  closed/closedByTa) with the P&L projection abstracted to a Boolean;
  weak fairness on Tick + TaExit proves liveness only inside that
  abstraction. Indicator arithmetic is out of the TLA model.
- **Modeled (Lean)**: cents kernels for income/outgo/gain/loss, the
  known-flag conjunction, labels, the profit gate incl. the
  `minNetUsd` buffer, hold/RSI/vote tables, and break-even maturity —
  55 laws plus parity vectors. Parity is exact on the tested vectors;
  float indicator computation (RSI/BB/MACD) is covered by TS tests, not
  kernels.
- **Not covered**: the ENTER-side `[ta-gate]` damper (separate property,
  Lean `ta_enter_blocked`), stale-read suppression of this exit (see
  `verify-stale-read-guard`), and the caller's cost-projection reads
  beyond their pure-function tests.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/ta-exhaustion.ts` | `maybeTaExhaustionExit`, `taExhaustionVote`, `taExhaustionPnlGateSatisfied`, `taExhaustionEffectiveMinNetUsd`, `taExhaustionNetPnlUsd`, `taExhaustionSignals`, `isTaExhausted`, RSI/BB/MACD helpers, `resolveTaExhaustionPolicy` |
| `engine/program.ts`, `engine/config-service.ts` | TA branch placement, net-P&L projection inputs, `TA_EXHAUSTION_*` wiring |
| `native/tla/TaExhaustion.tla` + 5 configs, `scripts/tla-verify.sh` | `NoLossTaClose`, `NoImmatureTaClose`, `EventuallyTaClose`; fixed/win/toxic pass, 2 buggy controls |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `bench/lean-parity.test.ts` | `ta_*` kernels, 55 laws, `ta_pnl_gate`/`ta_pnl_gate_min` parity vectors |
| `bench/ta-exhaustion.test.ts`, `bench/ta-exhaustion-exit.test.ts`, `bench/ta-signals.test.ts` | real-code companion tests |
| `native/blood/exit_ta_guard_kernels.blood`, `scripts/blood/gen-exit-ta-guard-fixtures.ts`, `native/blood/fixtures/exit-ta-guard-cases.json`, `scripts/blood/parity-exit-ta-guards.ts` | Blood twin (W9): all 19 `ta_*` kernels vs the live TS oracles (1,623 TA rows in the `exit-ta-guards` family) + Lean `ta_*` law replays |
| `native/blood/ta_profit_floor_kernels.blood`, `scripts/blood/gen-ta-profit-floor-fixtures.ts`, `native/blood/fixtures/ta-profit-floor-cases.json`, `scripts/blood/parity-ta-profit-floor.ts` | Blood twin (W13): `ta_min_net_pct_cents`, `ta_effective_min_net_cents`, `ta_pnl_gate_relative` vs `taExhaustionEffectiveMinNetUsd` / `taExhaustionPnlGateSatisfied` (1,453 rows: 845 floor + 608 gate) + 3 Lean law replays |

Last confirmed in sync at commit: `66e6640`. Move that marker forward
only after re-running the check and reading `maybeTaExhaustionExit` plus
the projection that feeds it. Any change to gate order, the hold floor,
or the buffer semantics must move TLA, Lean, and parity together.

Blood W9 recheck (2026-12-25): the `exit-ta-guards` family ports all 19
integer-exact `ta_*` kernels (1,623 TA rows: 8 exhausted, 16 enter-blocked, 63
income, 63 outgo, 74 pnl, 16 known, 10 label, 14 nonnegative, 14 pnl-gate,
105 hold, 45 RSI, 16 vote, 6/12/506/575 maturity rt/dynamic/ge/h, 10 signed
loss, 70 pnl-gate-min); `verify:blood` was green across all twenty-one kernel
families and seven frames, and `blood test` passed 188 tests. The inclusive
RSI-threshold negative control (`threshold < rsi` → `<=`) failed 13
exit-ta-guards rows as expected. Lean/TLA sources unchanged.

Blood W13 recheck (2026-12-26): the `ta-profit-floor` family ports the PR #945
relative profit floor (`ta_min_net_pct_cents`, `ta_effective_min_net_cents`,
`ta_pnl_gate_relative`) with Lean laws proving floor monotonicity and
`effective >= minNetUsdCents`; `verify:blood` is green across all twenty-eight
kernel families and seven frames (28,160 rows), `blood check`/`blood lint` are
clean, and `blood test` passes 225 tests including the 3 W13 ta-profit-floor law
replays. Mutating `ta_min_net_pct_cents` to floor instead of nearest-cent
rounding failed 338 of 1,453 rows (negative control verified, reverted).
