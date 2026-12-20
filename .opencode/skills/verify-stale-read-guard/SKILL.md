---
name: verify-stale-read-guard
description: Check that stale live position marks never drive mark-dependent exits or adds while the chain read is failing, that only a verified mark raises the trailing-equity peak, accrues/compounds paper fees, or fires launch take-profit/drawdown/TA profit-lock (mark-independent timeboxes keep running), and that boot grace / forced-exit thresholds still hold. Use when touching engine/stale-position-read.ts, engine/pnl.ts advanceEquityPeak, recordChainReadOutcome or the `isStaleRead` / `staleForcedExitIds` / `valueMarkKnown` branches in engine/cycle/, or the POSITION_STALE_READ_MS / POSITION_STALE_EXIT_MS config wiring.
---

# Verify stale-read guard

## The promise

Once live `getPositionValueUsd` failures persist past the stale threshold, the
fallback (blind) mark must never vote on mark-dependent EXITs (loss cap,
TA-exhaustion, TA profit-lock, dust, IL-dominance, launch drawdown, equity
trailing stop) and adds are blocked; the grace window anchors at the **first
observed failure** (`since = 0`), a success resets it, and the forced
confidence-1 EXIT fires only after the position has been stale for at least
`max(positionStaleExitMs, positionStaleReadMs)`.

State DERIVED from a mark follows the same provenance rule: only a verified
current mark may raise the trailing-equity peak, accrue/compound paper fees,
or fire launch take-profit/drawdown or TA profit-lock. A paper mark is priced
from `pool.currentPrice`, so cached/snapshot pool inputs (`poolStateFresh =
false`) leave `valueMarkKnown` false and the same mark-based EXIT guards
suppress it immediately (TA profit-lock and loss-cap/dust included).
Mark-independent lanes — launch timebox and the support-range age timebox —
keep evaluating during the same degraded cycle (support-price invalidation
stays disabled until the price is fresh).

## The harm if it breaks

This is the 2026-12-14 field incident (CLAUDIA/USDC): reads failed cycle
after cycle, the HODL-anchored fallback mark kept sitting at ~$23.90 while the
executable gross was ~$17.33, and the loss cap never engaged. A dropped
suppression guard lets TA-exhaustion, trailing stop, loss cap, dust or launch
drawdown exit on a fiction (or skip a real loss cut); a position-age boot
anchor force-exits the whole book right after a restart during an RPC outage;
an unblocked add puts fresh capital on a blind mark.

## Where the property lives

- `engine/stale-position-read.ts`: `effectiveStaleExitMs` (0 when either
  threshold is `<= 0`, else `max(staleExitMs, staleMs)`) and
  `StalePositionReadTracker` (`recordFailure` anchors `lastSuccessAtMs` at
  `nowMs` on the first failure; `status` recomputes
  `stale = since >= staleMs`, `forcedExit = stale && due`; `recordSuccess`
  resets the anchor and warn-once episode).
- `engine/cycle/live-pool-valuation.ts`: `recordChainReadOutcome` (live-only
  recording; warn-once `[stale-read]` memory), `refreshPositionValue` stamps
  `valueMarkKnown = realMark !== null || (paper && markInputsFresh)` and
  gates `advanceEquityPeak` (only a verified mark raises the trailing peak),
  `accruePaperPositionFees(markInputsFresh)` (no fee accrual or compounding
  from cached pool inputs), and `updatePaperShadowHedge` (skipped on
  non-fresh inputs); `buildDegradedEntryGates` supplies
  `poolStateFresh = false` for cached/snapshot fallback pool states.
- `engine/cycle/live-evaluate-pool.ts`: per-cycle stale set derived from
  `status()` (`stalePositionIds`, `staleForcedExitIds`,
  `staleSinceMsByPosition`) after `refreshPositionValue`; calls
  `refreshPositionValue(pos, frame.pool, frame.poolStateFresh)`.
- `engine/cycle/live-pool-signals.ts`: `frame.isStaleRead(pos)` /
  `frame.poolHasStaleRead()` definitions.
- `engine/cycle/live-exit-evaluation.ts`: `isStaleRead(pos)` and
  `valueMarkKnown` guards on mark-dependent EXIT legs — `computeIlDominance`,
  `checkTaExhaustionExit`, `maybeTaProfitLockExit`, `checkLossCapOrDustExit`,
  `checkTrailingStopExit`; `valueMarkKnown` on `evaluateLaunchTpExit` /
  `launchExitEvaluation` (launch TP/drawdown); `resolvePoolStateExitContext`'s
  non-fresh branch (support-range timebox still evaluates with an unavailable
  price; support invalidation does not); and the forced-EXIT branch in
  `runPhase1ExitEvaluation` (confidence 1, before the hot-window skip and
  without duplicating an existing EXIT).
- `engine/cycle/live-rebalance-evaluation.ts`: stale guards on adds/
  repositions (`maybeScaleInRunner`, `maybeRunnerRepositionUnlessStale`,
  `maybePhase2GenericRebalance`, `runnerBleedUnlessStale`), the
  `[stale-read]` HOLD tag in `pushDefaultHold`, and `staleReadHoldReasoning`.
- `engine/cycle/live-entry-gates.ts`: `checkEnterPoolEligibility` blocks new
  ENTERs while `poolHasStaleRead()`.
- `engine/pnl.ts`: `advanceEquityPeak` — `highestValueUsd` is returned
  unchanged for an unknown mark and seeded from `depositedUsd` otherwise.
- `engine/config/sections/market-scan.ts` (+ `engine/config/types-core.ts`,
  `engine/db-config.ts`): `positionStaleReadMs` (`POSITION_STALE_READ_MS`,
  default 300000, 0 disables) and `positionStaleExitMs`
  (`POSITION_STALE_EXIT_MS`, default 1800000, 0 disables forced exit);
  `engine/cycle/startup-and-hydration.ts` initializes the tracker thresholds.
- `native/tla/StaleRead.tla` — the TLA+ model of the tracker, threshold clamp,
  boot grace, suppression and forced-exit state machine, with
  `StaleReadFixed.cfg` (all invariants hold) and three negative controls:
  `StaleReadBuggy.cfg` (suppression dropped → `BlindMarkExitNeverFires`),
  `StaleReadBootBuggy.cfg` (position-age anchor → `BootGraceAnchorsAtFirstFailure`),
  `StaleReadAddBuggy.cfg` (adds allowed → `NoStaleAdds`).
- `scripts/tla-verify.sh` registers all four configs (`run_must_pass` /
  `run_must_fail`) and requires each buggy run to violate **exactly** its
  named invariant.

## Run the check

```bash
bun run test -- bench/stale-position-read.test.ts bench/mark-provenance-gates.test.ts bench/support-range-program.test.ts && bun run verify:tla
```

Pass: the tracker + live program-loop tests pass (loss-cap suppressed on the
blind mark, forced confidence-1 EXIT past the hard limit, TA-exhaustion silent
while stale, adds blocked, paper unaffected), the mark-provenance gates pass
(peak/accrual/launch TP+drawdown/TA profit-lock/stale fee/IL from a cached
mark stay silent while the support-range timebox still fires and a fresh mark
still votes), the support-range outage test settles the paper close at cost
basis (no cached-price mark, `price: null`, `markInvalid`, and the closed
ledger row persists the same cost-basis value), and every `StaleRead*` line in
the TLA run reports `ok` with the three negative controls violating exactly
`BlindMarkExitNeverFires`, `BootGraceAnchorsAtFirstFailure`, and `NoStaleAdds`.

Read every TLA+ result with everystate's native diagnostics (zero Java): run
`node_modules/.bin/everystate -json -config native/tla/StaleReadFixed.cfg native/tla/StaleRead.tla`
for the machine-readable verdict/counterexample, and add
`-dump projected:VAR <out>` to inspect the reachable state graph projected on a
variable (`since`, `stale`, `forced`, `firstFailAt`, …) as JSON. The runtime
trace conformance test `bench/everystate-trace-conformance.test.ts` records a
real `StalePositionReadTracker` JSONL trace and runs
`node_modules/.bin/everystate conform -trace ... -config ... StaleRead.tla`
(exit 0 conforms, exit 20 does not conform).

## If it fails

1. **Read which invariant broke.** `BlindMarkExitNeverFires` → a
   mark-dependent EXIT guard (`isStaleRead(pos)` / `valueMarkKnown`) is
   missing or bypassed; `NoStaleAdds` → an add/scale-in/REBALANCE guard is
   missing; `BootGraceAnchorsAtFirstFailure` / `SinceConsistent` /
   `ForcedOnlyAtEffectiveExit` → `recordFailure` / `status` /
   `effectiveStaleExitMs` threshold logic drifted.
2. **Confirm against the code, not just the model.** Open
   `engine/stale-position-read.ts` and the cited `engine/cycle` guards and
   check the failing transition in the model mirrors the code (clock, anchor,
   thresholds). If the failure is a paper cached-mark provenance gap, check
   `valueMarkKnown` in `engine/cycle/live-exit-evaluation.ts` and
   `live-pool-valuation.ts`.
3. **A real break = restore the guard.** Do not weaken the TLA invariant or
   the program test. If the guard list or threshold semantics genuinely
   changed, update `StaleRead.tla`, the configs, and `scripts/tla-verify.sh`
   together, and state the new promise here.
4. If only the real-code test fails while TLA passes, the model has drifted
   from the code: re-sync the model transition and add any new config needed
   for the new behavior before trusting a green TLA run.

## Prove the check still works

On a scratch change, break the real guard: delete the `isStaleRead(pos)`
early-return in the loss-cap / dust check in
`engine/cycle/live-exit-evaluation.ts` (`checkLossCapOrDustExit`), then run
the command above. The stale-read program-loop test must fail (a
`[position-loss-cap]` EXIT appears on a blind mark); revert and confirm it
passes again. For the paper mark-provenance twin, remove the
`position.valueMarkKnown !== true` guard in `maybeTaProfitLockExit` and the
mark-provenance test must fail (cached paper mark fires `[ta-profit-lock]`);
revert. The TLA negative controls are already run on every `verify:tla`:
`StaleReadBuggy.cfg`, `StaleReadBootBuggy.cfg`, and `StaleReadAddBuggy.cfg`
must exit 12 with exactly their named invariant violated.

## Scope and limits

- **Modeled (TLA+)**: `since = now - anchor`; `stale = staleMs > 0 ∧ since ≥
  staleMs`; `forcedExit = stale ∧ effectiveExitMs > 0 ∧ since ≥ effectiveExitMs`
  with `effectiveExitMs = max(exitMs, staleMs)` (0 if either disabled); first
  failure anchors at its own observation clock; success resets; mark-dependent
  EXIT and add guards; clock bounded at 5 cycles, failures at 3, thresholds
  2/3.
- **Grace-window semantics (intentional, modeled)**: before `staleMs`
  elapses after the last success/first failure, `stale` is false and the live
  fallback mark may still vote; the guard suppresses mark-dependent exits and
  blocks adds once `since >= staleMs`, and forces EXIT once `since >= effectiveExitMs`.
  The paper `valueMarkKnown` provenance gates are immediate for cached pool
  inputs (no stale-timer grace).
- **Real code covered** by `bench/stale-position-read.test.ts`,
  `bench/mark-provenance-gates.test.ts`,
  `bench/support-range-program.test.ts`, and
  `bench/everystate-trace-conformance.test.ts`: the tracker unit behavior
  (including `recordSuccess`, `status` peek, `prune`/`forget`, backwards-clock
  clamp), effective threshold clamp, episode warn-once, live program-loop
  loss-cap suppression, stale HOLD tag, adds blocked, forced confidence-1 EXIT
  (including hot-window positions and no duplicate of an existing EXIT),
  TA-exhaustion silence, paper no-op, paper mark provenance (a cached/snapshot
  pool price never fires a mark-based EXIT while a fresh crash print still
  does), the trailing peak refusing an unknown mark, paper fee accrual/
  compounding skipped on cached pool inputs, launch take-profit/drawdown
  requiring a verified mark, TA profit-lock requiring a verified mark, and the
  support-range timebox firing during a pool-read outage.
- **Not covered**: multi-position isolation, real wall-clock cadence, the
  hot-window lane's own mark-dependent rules while stale, exact list of every
  mark-dependent leg beyond the modeled `MarkExit` abstraction (the model
  checks the guard shape, not each leg's arithmetic), and the actual on-chain
  exit path that re-reads fresh state.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/stale-position-read.ts` | `effectiveStaleExitMs`, `StalePositionReadTracker` (`recordFailure`, `recordSuccess`, `status`, `prune`, `forget`) |
| `engine/cycle/live-pool-valuation.ts` | `recordChainReadOutcome`, `refreshPositionValue` `markInputsFresh` → `valueMarkKnown`, `buildDegradedEntryGates` (`poolStateFresh = false`), `accruePaperPositionFees`, shadow-hedge skip on non-fresh |
| `engine/cycle/live-evaluate-pool.ts` | per-cycle stale set derivation (`stalePositionIds`, `staleForcedExitIds`, `staleSinceMsByPosition`), `poolStateFresh` refresh loop |
| `engine/cycle/live-pool-signals.ts` | `isStaleRead`, `poolHasStaleRead` |
| `engine/cycle/live-exit-evaluation.ts` | `isStaleRead`/`valueMarkKnown` guards on `computeIlDominance`, `checkTaExhaustionExit`, `maybeTaProfitLockExit`, `checkLossCapOrDustExit`, `checkTrailingStopExit`, `evaluateLaunchTpExit`, `launchExitEvaluation`, non-fresh `resolvePoolStateExitContext`, forced-EXIT branch in `runPhase1ExitEvaluation` |
| `engine/cycle/live-rebalance-evaluation.ts` | stale guards on adds/repositions and `[stale-read]` HOLD in `pushDefaultHold` |
| `engine/cycle/live-entry-gates.ts` | `checkEnterPoolEligibility` stale-read ENTER block |
| `engine/pnl.ts` | `advanceEquityPeak` |
| `engine/config/sections/market-scan.ts`, `engine/config/types-core.ts`, `engine/db-config.ts`, `engine/cycle/startup-and-hydration.ts` | `positionStaleReadMs`, `positionStaleExitMs` parsing/wiring and tracker thresholds |
| `native/tla/StaleRead.tla`, `StaleReadFixed.cfg`, `StaleReadBuggy.cfg`, `StaleReadBootBuggy.cfg`, `StaleReadAddBuggy.cfg` | tracker/threshold/suppression invariants and negative controls |
| `scripts/tla-verify.sh` | `StaleRead*` fixed-pass and buggy-must-fail entries |
| `bench/stale-position-read.test.ts` | tracker unit + live program-loop scenarios |
| `bench/mark-provenance-gates.test.ts` | peak/accrual/launch TP+drawdown+TA profit-lock+stale fee/IL/support-range timebox provenance |
| `bench/support-range-program.test.ts` | support-range timebox during a pool-read outage settles at cost basis (`price: null`, `markInvalid`, no cached-mark PnL) |
| `bench/everystate-trace-conformance.test.ts` | real TS tracker JSONL trace → `everystate conform -trace` against `StaleRead.tla` (positive + mutated negative control) |

Last confirmed in sync at commit: `f65eac5`.

Move that commit forward only after re-running the check **and** reading
`engine/stale-position-read.ts` plus the `isStaleRead`/`valueMarkKnown` guards
in `engine/cycle/` to confirm the model still describes them. If the guard
list, thresholds, or a new lane (for example a new mark-dependent exit) was
added, update `StaleRead.tla` and the cfgs first. The runtime trace conformance
test (`bench/everystate-trace-conformance.test.ts`) is part of the coverage
record and must be kept in step with tracker state/action names.

For bringing this back in line after changes that did not recheck it, use the
`/maintain-formal-verification-skill` skill.
