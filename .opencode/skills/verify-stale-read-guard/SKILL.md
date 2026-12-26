---
name: verify-stale-read-guard
description: Check that stale live position marks never drive mark-dependent exits or adds while the chain read is failing, that only a verified mark raises the trailing-equity peak, accrues/compounds paper fees, or fires launch take-profit/drawdown/TA profit-lock (mark-independent timeboxes keep running), that mark-independent W15 fast exits (depeg/drain/session/timebox/fee-IL) still fire and are always risk-approved while stale or cooldown/ENTER-gate hostile, and that boot grace / forced-exit thresholds still hold. Use when touching engine/stale-position-read.ts, engine/pnl.ts advanceEquityPeak, recordChainReadOutcome or the `isStaleRead` / `staleForcedExitIds` / `valueMarkKnown` branches in engine/cycle/ (including the W15/timebox branches in live-exit-evaluation.ts), or the POSITION_STALE_READ_MS / POSITION_STALE_EXIT_MS config wiring.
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
stays disabled until the price is fresh). Mark-independent W15 fast exits
(depeg/drain, RWA session, launch/support/max-age timeboxes, pool-metrics
fee/IL) keep firing and are always risk-approved while stale/unknown or
cooldown/ENTER-gate hostile (`evaluateRisk` gate 1).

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
  without duplicating an existing EXIT). The W15 depeg/drain fast-exit legs,
  the RWA session EXIT, launch/support/max-age timeboxes and pool-metrics
  fee/IL are mark-independent and are not suppressed by stale/unknown marks,
  cooldowns, or ENTER-only gates.
- `engine/cycle/live-rebalance-evaluation.ts`: stale guards on adds/
  repositions (`maybeScaleInRunner`, `maybeRunnerRepositionUnlessStale`,
  `maybePhase2GenericRebalance`, `runnerBleedUnlessStale`), the
  `[stale-read]` HOLD tag in `pushDefaultHold`, and `staleReadHoldReasoning`.
- `engine/cycle/live-entry-gates.ts`: `checkEnterPoolEligibility` blocks new
  ENTERs while `poolHasStaleRead()`.
- `engine/cycle/live-claim-fees.ts`: the live auto-compound pre-check skips
  the claim while `valueMarkKnown === false` (modeled accrual boundary).
- `engine/pnl.ts`: `advanceEquityPeak` — `highestValueUsd` is returned
  unchanged for an unknown mark and seeded from `depositedUsd` otherwise. A
  verified mark also cannot raise the peak by more than 5×
  `max(priorPeak, depositedUsd)` in one step (`equityPeakSpike`; the live
  valuation and risk-watchdog callers log the rejection), so one
  glitched/reserve-desynced mark cannot poison the trailing peak (2026-12-26
  HELP/SOL 1,489× incident). A rejected spike is kept OUT of
  `currentValueUsd` (the prior accepted mark is preserved) and leaves
  `valueMarkKnown` false, so paper/live compounding — both read that field —
  cannot re-latch it into `highestValueUsd`; the risk watchdog additionally
  skips tremor / take-profit / loss-cap for that tick.
  `EquityPeakSpikeCorroborator` admits a legitimate >5× overnight step only
  after a second genuinely fresh read (>= 61 s, past the adapter's 60 s mark
  cache) agrees within 0.5×–2×; a cached repeat inside that window cannot
  confirm itself, and a normal read clears any pending candidate. The TLA
  model tracks the `valueMarkKnown` provenance dimension only; the multiplier
  and its corroboration are separate numeric guards.
- `engine/config/sections/market-scan.ts` (+ `engine/config/types-core.ts`,
  `engine/db-config.ts`): `positionStaleReadMs` (`POSITION_STALE_READ_MS`,
  default 300000, 0 disables) and `positionStaleExitMs`
  (`POSITION_STALE_EXIT_MS`, default 1800000, 0 disables forced exit);
  `engine/cycle/startup-and-hydration.ts` initializes the tracker thresholds.
- `engine/risk-service.ts`: `evaluateRisk` gate 1 approves EXIT before any
  ENTER-only gates/cooldowns.
- `native/tla/StaleRead.tla` — the TLA+ model of the tracker, threshold clamp,
  boot grace, suppression and forced-exit state machine, now also modeling
  the `markKnown` (`valueMarkKnown`) vs `stale` distinction and the
  provenance gates built on it, with `StaleReadFixed.cfg` (all invariants +
  the `ForcedEventuallyExitAttempted` PROPERTY hold) and nine negative
  controls: `StaleReadBuggy.cfg` (suppression dropped →
  `BlindMarkExitNeverFires`), `StaleReadBootBuggy.cfg` (position-age anchor →
  `BootGraceAnchorsAtFirstFailure`), `StaleReadAddBuggy.cfg` (adds allowed →
  `NoStaleAdds`), `StaleReadPeakBuggy.cfg` (peak advances on an unknown mark →
  `UnknownMarkNeverRaisesPeak`), `StaleReadAccrualBuggy.cfg` (fees
  accrue/compound on an unknown mark → `StaleNeverAccrues`),
  `StaleReadLaunchTpBuggy.cfg` (launch TP on an unknown mark →
  `LaunchTpNeverOnUnknownMark`), `StaleReadLaunchDrawdownBuggy.cfg` (launch
  drawdown on a stale/unknown mark → `LaunchDrawdownNeverOnUnknownMark`),
  `StaleReadTimeboxBuggy.cfg` (mark-independent timebox suppressed while
  stale → `TimeboxNeverSuppressedWhileStale`), and `StaleReadForcedBuggy.cfg`
  (forced-EXIT branch dropped → `NoForcedExitBlocked`).
- `native/tla/W15FastExit.tla` — the mark-independent fast-EXIT precedence
  model (`engine/cycle/live-exit-evaluation.ts` W15 depeg/drain legs, the
  RWA session EXIT, launch/support/max-age timeboxes, pool-metrics fee/IL,
  and `evaluateRisk` gate 1 in `engine/risk-service.ts`), with
  `W15FastExitFixed.cfg` (invariants + `MarkIndependentExitEventuallyAttempted`
  PROPERTY hold under every stale/unknown/cooldown/ENTER-gate combination)
  and two negative controls, both violating exactly
  `MarkIndependentExitNeverSuppressed`: `W15FastExitSuppWhileStaleBuggy.cfg`
  (blanket stale suppression applied to the mark-independent lanes) and
  `W15FastExitGateBlockBuggy.cfg` (ENTER-only gates/cooldown allowed to block
  the EXIT). Position-mark-dependent IL-dominance/trailing-stop are
  deliberately **not** in its trigger set — they early-return on
  `isStaleRead` in production and live in `StaleRead.tla`'s `MarkExit`
  abstraction.
- `scripts/tla-verify.sh` registers all `StaleRead*` and `W15FastExit*`
  configs (`run_must_pass` / `run_must_fail`) and requires each buggy run to
  violate **exactly** its named invariant.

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
ledger row persists the same cost-basis value), every `StaleRead*` line in
the TLA run reports `ok` with its nine negative controls violating exactly
`BlindMarkExitNeverFires`, `BootGraceAnchorsAtFirstFailure`, `NoStaleAdds`,
`UnknownMarkNeverRaisesPeak`, `StaleNeverAccrues`,
`LaunchTpNeverOnUnknownMark`, `LaunchDrawdownNeverOnUnknownMark`,
`TimeboxNeverSuppressedWhileStale`, and `NoForcedExitBlocked` (and
`StaleReadFixed` holds the `ForcedEventuallyExitAttempted` PROPERTY), and
every `W15FastExit*` line reports `ok` with both negative controls violating
exactly `MarkIndependentExitNeverSuppressed`.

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
   `effectiveStaleExitMs` threshold logic drifted; `UnknownMarkNeverRaisesPeak` →
   `advanceEquityPeak` lost its `valueMarkKnown` check; `StaleNeverAccrues` →
   paper accrual lost its `markInputsFresh` gate (or the live compound
   pre-check its `valueMarkKnown === false` skip in `live-claim-fees.ts`);
   `LaunchTpNeverOnUnknownMark` / `LaunchDrawdownNeverOnUnknownMark` → the
   launch TP/drawdown verified-mark guards in `live-exit-evaluation.ts`
   drifted; `TimeboxNeverSuppressedWhileStale` → a mark-independent timebox
   was wrongly gated on the stale flag; `NoForcedExitBlocked` /
   `ForcedEventuallyExitAttempted` → the phase-1 forced branch or its
   same-cycle precedence drifted; `MarkIndependentExitNeverSuppressed` → a
   stale suppression blanket was applied to W15/session/timebox legs, or an
   ENTER-only/cooldown gate was allowed to vote on an EXIT (check
   `evaluateRisk` gate 1 first).
2. **Confirm against the code, not just the model.** Open
   `engine/stale-position-read.ts` and the cited `engine/cycle` guards and
   check the failing transition in the model mirrors the code (clock, anchor,
   thresholds). If the failure is a paper cached-mark provenance gap, check
   `valueMarkKnown` in `engine/cycle/live-exit-evaluation.ts` and
   `live-pool-valuation.ts`.
3. **A real break = restore the guard.** Do not weaken the TLA invariant or
   the program test. If the guard list or threshold semantics genuinely
   changed, update `StaleRead.tla` / `W15FastExit.tla`, the configs, and
   `scripts/tla-verify.sh` together, and state the new promise here.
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
revert. The TLA negative controls are already run on every `verify:tla`: all
nine `StaleRead*Buggy.cfg` and both `W15FastExit*Buggy.cfg` must exit 12 with
exactly their named invariant violated.

## Scope and limits

- **Modeled (TLA+)**: `since = now - anchor`; `stale = staleMs > 0 ∧ since ≥
  staleMs`; `forcedExit = stale ∧ effectiveExitMs > 0 ∧ since ≥ effectiveExitMs`
  with `effectiveExitMs = max(exitMs, staleMs)` (0 if either disabled); first
  failure anchors at its own observation clock; success resets; mark-dependent
  EXIT and add guards; clock bounded at 5 cycles, failures at 3, thresholds
  2/3. `StaleRead.tla` additionally models `markKnown` as distinct from
  `~stale` (a failed read clears it immediately; `Tick` alone can stale a
  previously verified mark), the peak/accrual/launch-TP provenance gates and
  the launch-drawdown `markKnown ∧ ~stale` gate, the mark-independent
  timebox firing while stale/unknown, and forced-exit liveness
  (`[](forced => <>exitAttempted)` under `WF(ForcedExit)` with no later read
  clearing `forced` first — phase-1 same-cycle precedence).
  `W15FastExit.tla` models one position under every stale/unknown-mark/
  cooldown/ENTER-gate combination: any depeg/drain/session/timebox/pool-fee-IL
  trigger emits the EXIT and it is always approved (liveness under
  `WF(EvaluateExit)`), with phantom-exit exclusion.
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
  mark-dependent leg in `engine/cycle/` beyond the modeled `MarkExit`
  abstraction (the model checks the guard shape, not each leg's arithmetic),
  the actual on-chain exit path that re-reads fresh state, exact equity/fee
  amounts behind the peak/accrual abstractions, the live on-chain `claimFees`
  sweep itself (the modeled gate is the paper accrual and the live compound
  pre-check skip, not the real-fee claim), `poolStateFresh` nuances beyond the
  `markKnown` abstraction, W15 signal arithmetic and alert delivery,
  settlement of the fast exits, and per-leg ordering among the mark-independent
  triggers (the model checks none is suppressed, not which reason string wins).

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/stale-position-read.ts` | `effectiveStaleExitMs`, `StalePositionReadTracker` (`recordFailure`, `recordSuccess`, `status`, `prune`, `forget`) |
| `engine/cycle/live-pool-valuation.ts` | `recordChainReadOutcome`, `refreshPositionValue` `markInputsFresh` → `valueMarkKnown`, `buildDegradedEntryGates` (`poolStateFresh = false`), `accruePaperPositionFees`, shadow-hedge skip on non-fresh |
| `engine/cycle/live-evaluate-pool.ts` | per-cycle stale set derivation (`stalePositionIds`, `staleForcedExitIds`, `staleSinceMsByPosition`), `poolStateFresh` refresh loop |
| `engine/cycle/live-pool-signals.ts` | `isStaleRead`, `poolHasStaleRead` |
| `engine/cycle/live-exit-evaluation.ts` | `isStaleRead`/`valueMarkKnown` guards on `computeIlDominance`, `checkTaExhaustionExit`, `maybeTaProfitLockExit`, `checkLossCapOrDustExit`, `checkTrailingStopExit`, `evaluateLaunchTpExit`, `launchExitEvaluation`, non-fresh `resolvePoolStateExitContext`, forced-EXIT branch in `runPhase1ExitEvaluation`; W15 depeg/drain branch, launch timebox, phase-1 forced/RWA precedence |
| `engine/cycle/live-rebalance-evaluation.ts` | stale guards on adds/repositions and `[stale-read]` HOLD in `pushDefaultHold` |
| `engine/cycle/live-entry-gates.ts` | `checkEnterPoolEligibility` stale-read ENTER block |
| `engine/cycle/live-claim-fees.ts` | compound pre-check `valueMarkKnown === false` skip (modeled accrual boundary) |
| `engine/risk-service.ts` | `evaluateRisk` gate 1 (EXIT always approved before ENTER-only gates) |
| `engine/pnl.ts` | `advanceEquityPeak`, `equityPeakSpike`, `EquityPeakSpikeCorroborator`, `equityPeakCorroboratorFor` |
| `engine/config/sections/market-scan.ts`, `engine/config/types-core.ts`, `engine/db-config.ts`, `engine/cycle/startup-and-hydration.ts` | `positionStaleReadMs`, `positionStaleExitMs` parsing/wiring and tracker thresholds |
| `native/tla/StaleRead.tla`, `StaleReadFixed.cfg`, `StaleReadBuggy.cfg`, `StaleReadBootBuggy.cfg`, `StaleReadAddBuggy.cfg`, `StaleReadPeakBuggy.cfg`, `StaleReadAccrualBuggy.cfg`, `StaleReadLaunchTpBuggy.cfg`, `StaleReadLaunchDrawdownBuggy.cfg`, `StaleReadTimeboxBuggy.cfg`, `StaleReadForcedBuggy.cfg` | tracker/threshold/suppression invariants, `markKnown` provenance gates (peak/accrual/launch TP+drawdown), mark-independent timebox, forced-exit liveness PROPERTY, and nine negative controls |
| `native/tla/W15FastExit.tla`, `W15FastExitFixed.cfg`, `W15FastExitSuppWhileStaleBuggy.cfg`, `W15FastExitGateBlockBuggy.cfg` | mark-independent depeg/drain/session/timebox/fee-IL exits never suppressed by stale/unknown marks, cooldowns, or ENTER-only gates; liveness PROPERTY; two negative controls |
| `scripts/tla-verify.sh` | `StaleRead*` + `W15FastExit*` fixed-pass and buggy-must-fail entries |
| `bench/stale-position-read.test.ts` | tracker unit + live program-loop scenarios |
| `bench/mark-provenance-gates.test.ts` | peak/accrual/launch TP+drawdown+TA profit-lock+stale fee/IL/support-range timebox provenance |
| `bench/support-range-program.test.ts` | support-range timebox during a pool-read outage settles at cost basis (`price: null`, `markInvalid`, no cached-mark PnL) |
| `bench/everystate-trace-conformance.test.ts` | real TS tracker JSONL trace → `everystate conform -trace` against `StaleRead.tla` (positive + mutated negative control) |

Last confirmed in sync at commit: `4f1d7be4` (rechecked the full
`bun run verify:tla` registry — 176 configs, 0 Java, all fixed models pass and
all buggy controls fail — plus the stale-read/mark-provenance/support-range
vitest suites, docs audit, and the trace-conformance test).

Move that commit forward only after re-running the check **and** reading
`engine/stale-position-read.ts` plus the `isStaleRead`/`valueMarkKnown` guards
in `engine/cycle/` (including the W15/timebox branches in
`live-exit-evaluation.ts`) and `evaluateRisk` gate 1 in
`engine/risk-service.ts` to confirm the models still describe them. If the
guard list, thresholds, or a new lane (for example a new mark-dependent exit
or a new mark-independent fast exit) was added, update `StaleRead.tla` /
`W15FastExit.tla` and the cfgs first. The runtime trace conformance test
(`bench/everystate-trace-conformance.test.ts`) is part of the coverage record
and must be kept in step with tracker state/action names (including the
`markKnown`/provenance counters and the `ForcedExit` step).

For bringing this back in line after changes that did not recheck it, use the
`/maintain-formal-verification-skill` skill.
