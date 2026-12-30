---
name: verify-cooldown-breaker
description: Check pool cooldown/breaker invariants (OOR escalation, low-yield fee-density band monotone, low-yield exits preserve the OOR escalation count, breaker/kill-switch cooldown horizon merge is max, the two-position merge keeps the max horizon/count and a horizon TIE keeps the persisted reason, a failed existing-cooldown read defers every arm and never shrinks the persisted horizon, consecutive-loss breaker materiality floor ignores immaterial scratch closes, stale closes never retroactively arm the breaker, cooldown blocks ENTER only and never EXIT, failed ledger read blocks ENTER fail-closed) with native everystate TLA+ fixed/buggy configs, cooldown Lean kernels/parity, the Blood `cooldown-win` parity leg, and the real cooldown tests. Use when touching engine/cooldown.ts, engine/pool-pnl-kill-switch.ts, pool cooldown/breaker wiring in engine/cycle/program-policy.ts / engine/cycle/live-entry-gates.ts / engine/cycle/live-pool-signals.ts, native/tla/Cooldown*, or cooldown Lean kernels/parity.
---

# Verify cooldown & breaker

## The promise

The persisted per-pool cooldown path:

- **OOR escalation** (`computeCooldownForExit` / `nextOorExitCount("oor")`):
  the first OOR exits use `OOR_COOLDOWN_MS`; once `consecutiveOorExits + 1`
  reaches `MAX_OOR_COOLDOWN_EXITS` every subsequent OOR exit uses
  `REPEAT_OOR_COOLDOWN_MS`; only OOR exits advance the persisted counter.
- **Low-yield exits preserve the OOR count** (`nextOorExitCount("low-yield")`)
  and scale the static duration by measured fee density: high density ->
  `FEE_DENSITY_COOLDOWN_MIN_MS`, low density -> static, in between linear
  interpolation, clamped; disabled/unavailable/inverted band -> static
  (never swap/invert floor/static).
- **Every trigger duration is floored at `MIN_REENTRY_COOLDOWN_MS`**
  (`applyMinReentryFloor` in `engine/cooldown.ts`): OOR escalation, low-yield
  density band, and loss-cap durations keep the longer of trigger vs floor,
  and a disabled loss-cap falls through to the generic re-entry buffer. Live
  (`engine/cycle/live-pool-signals.ts`) and replay
  (`ops/backtest/cooldowns.ts`) share the floor so routing an exit to a
  trigger can never shorten the same-pool churn throttle.
- **Win-aware re-entry cooldown** (`resolveReentryCooldownMs` /
  `isWinReentryEligible` in `engine/cooldown.ts`): a VERIFIED profitable win
  (`realizedPnlUsd` finite and `>= WIN_REENTRY_MIN_NET_USD`) on a win-eligible
  exit tag (`ta-exhaustion`, `tp-target`, `trailing-stop`, `ta-profit-lock`,
  `volatility`) uses `min(WIN_REENTRY_COOLDOWN_MS, MIN_REENTRY_COOLDOWN_MS)`
  instead of the blanket floor. Unknown/non-finite/losing PnL and every other
  tag (`position-loss-cap`, `oor`, `il-dominance`, `low-yield`, `net-bleed`,
  `dust`, `tvl-drop`, unknown) ALWAYS fall back to the full
  `MIN_REENTRY_COOLDOWN_MS` (fail-closed). Loss-cap/OOR/low-yield/heavy-loss
  trigger cooldowns are never shortened (max-merge); a profitable `volatility`
  exit is treated as a win rotation, while OOR-grace/il-dominance exits keep
  their OOR trigger arm. TP re-arm (`TP_REARM_ENABLED`) requires a profitable
  `[tp-target]` close (`isTpRearmEligible`), so losing TP exits never bypass
  the cooldown.
- **Consecutive-loss breaker** (`findConsecutiveLossTrips`) and
  **trailing-sum kill switch** (`findPoolPnlKillSwitchTrips`) arm the same
  pool cooldown and merge horizons by **max(existing, desired)**
  (`buildKillSwitchCooldown`). The consecutive-loss breaker has a
  **materiality floor** (`POOL_PNL_KILL_SWITCH_MIN_LOSS_USD` default `0.50`,
  `POOL_PNL_KILL_SWITCH_MIN_LOSS_PCT` default `0.01` of `depositedUsd`): a
  negative close is material when `abs(loss) >= minLossUsd` (when `> 0`) OR
  `depositedUsd > 0 && abs(loss) / depositedUsd >= minLossPct` (when `> 0`);
  both floors `0` is the backward-compatible count-every-negative-close mode.
  An immaterial negative close is skipped (neither counts toward nor breaks
  the streak), matching the Lean `consec_streak` code-0 rule.
- **Stale-close arm guard**: a consecutive-loss arm horizon is anchored to
  the newest material losing close — `min(now + cooldownMs, latestLossClosedAt +
  cooldownMs)` — and a close already older than `cooldownMs` (`latestLossClosedAt
  + cooldownMs <= now`) skips the arm entirely. This prevents widening the
  breaker or lowering `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` from retroactively banning a pool
  from week-old historical closes; missing/zero `closedAt` (legacy callers)
  safely falls back to `now`.
- Exit cooldown writes (OOR / low-yield / re-entry churn throttle) use the
  same horizon merge (`mergePoolCooldown`): a shorter later exit write never
  shortens an active cooldown, the persisted OOR count is monotonic by max
  too, and the stored REASON follows the horizon winner — a horizon TIE keeps
  the reason already persisted, so two positions exiting one pool in one cycle
  cannot relabel an active OOR cooldown (e.g. as low-yield via its static
  fallback duration) and erase the escalation history the merge exists to
  protect.
- **Read-failure arms defer, never shrink**: when the existing-row read at
  an arm site fails (trailing kill switch, consecutive-loss breaker, exit
  cooldown), the arm is deferred — no `setPoolCooldown` write fires against
  a presumed-empty row (which would INSERT OR REPLACE-shrinks a longer
  active horizon) — and the pool latches in the in-process fail-closed set
  (`poolCooldownWriteFailures`) so ENTER stays blocked until a merged arm
  persists (breaker arms retry each cycle and latch-clear on a readable
  covering row; the ENTER gate's own read failure also blocks ENTER).
- **Cooldown blocks ENTER only**: the ENTER cooldown gate
  (`checkEnterCooldownGate` / cooldown lookup) skips ENTER while active, and
  EXIT is always allowed while cooling (capital protection precedes gates);
  a failed cooldown-ledger read rejects ENTER fail-closed (a readable empty
  ledger permits it) while EXIT stays free.
- Unknown/non-finite realized closes (code 0) and immaterial scratch losses
  projected to code 0 neither count toward the consecutive-loss streak nor
  break it (priced non-loss resets it).

If this breaks, a pool either re-enters while cooling (churn bleed), loses its
OOR escalation history (demoted to base cooldown), gets an inverted density
band, has a kill-switch horizon replaced/shorter than existing, has a longer
persisted horizon shrunk by a transient read failure at arm time, gets
retroactively banned from stale historical closes by the breaker, burns its
breaker on dust/scratch closes, or has its EXIT blocked by a cooldown gate.

## Where the property lives

- `native/tla/Cooldown.tla` — temporal model: `RecordOorExit`,
  `LowYieldExit(class)`, `RecordPricedClose(code)` (code 0 = unknown/immaterial
  scratch, 1 = material loss recording `latestLossAt`, 2 = priced non-loss),
  `BreakerScan` (stale-close guarded: anchors to `latestLossAt`, skips when
  `latestLossAt + BreakerCooldownMs <= clock`, or arms from `clock` under
  defect `IgnoreStaleCloseGuard`), `KillSwitchScan` (via
  `ArmCooldown(desiredUntil)`), plus the read-failure
  arm actions `SeedExistingCooldown`, `OorExitOnReadError`,
  `LowYieldExitOnReadError`, `ArmCooldownOnReadError` (enabled only under
  `CooldownReadError`); `AttemptEnter`, `AttemptExit`, `Tick`; invariants
  `TypeInvariant`, `OorEscalationEscalates`, `LowYieldPreservesOorCount`,
  `FeeDensityBandMonotone`, `HorizonMergeIsMax` (readable arms only),
  `ArmNeverShrinksOnReadError`, `StaleCloseNeverArms`, `CooldownBlocksEnter`,
  `CooldownNeverBlocksExit`, `UnreadableLedgerBlocksEnter`.
- `native/tla/CooldownMergeTie.tla` — the two-positions-one-pool merge
  (`Write1` verbatim first write, `Write2` = `MergeUntil` / `MergeReason` /
  `MergeCount`, `Finish`); invariants `HorizonIsMax`,
  `TieKeepsPersistedReason`, `HorizonExtensionWinsReason`,
  `ShorterCandidateCannotRelabel`, `CountIsMax`, `TypeInvariant`. Defect
  constants `TieOverwritesReason` (narrow: only an exact tie takes the
  candidate reason) and `ShorterHorizonReplaces`.
- Configs under `native/tla/` (seventeen):
  - must pass: `CooldownFixed.cfg`, `CooldownLedgerFixed.cfg`,
    `CooldownReadFailFixed.cfg`, `CooldownStaleCloseFixed.cfg`;
  - negative controls (must fail exactly one invariant):
    `CooldownOorEscalationBuggy.cfg` (`OorEscalationEscalates`),
    `CooldownLowYieldResetBuggy.cfg` (`LowYieldPreservesOorCount`),
    `CooldownDensityBandBuggy.cfg` (`FeeDensityBandMonotone`),
    `CooldownHorizonBuggy.cfg` (`HorizonMergeIsMax`),
    `CooldownExitHorizonBuggy.cfg` (`HorizonMergeIsMax`),
    `CooldownEnterBuggy.cfg` (`CooldownBlocksEnter`),
    `CooldownExitBuggy.cfg` (`CooldownNeverBlocksExit`),
    `CooldownLedgerBuggy.cfg` (`UnreadableLedgerBlocksEnter`),
    `CooldownReadFailBuggy.cfg` (`ArmNeverShrinksOnReadError`),
    `CooldownStaleCloseBuggy.cfg` (`StaleCloseNeverArms`);
  - `CooldownMergeTieFixed.cfg` (must pass) plus
    `CooldownMergeTieBuggy.cfg` (`TieKeepsPersistedReason`) and
    `CooldownMergeTieShrinkBuggy.cfg` (`HorizonIsMax`).
- `scripts/tla-verify.sh` registers the model and all fourteen Cooldown
  configs; the registry check fails on any unregistered `.cfg` under
  `native/tla/`.
- Engine source the model mirrors (read alongside any change):
  `engine/cooldown.ts` `computeCooldownForExit`,
  `computeLowYieldCooldownMs`, `applyMinReentryFloor`, `nextOorExitCount`,
  `mergePoolCooldown`, `resolveReentryCooldownMs`, `isWinReentryEligible`;
  `engine/tp-rearm.ts` `isTpRearmEligible`;
  `engine/pool-pnl-kill-switch.ts`
  `findConsecutiveLossTrips` (materiality floor: `minLossUsd` OR
  `minLossPct` of `depositedUsd`, immaterial negatives skipped; returns
  `latestLossClosedAt`), `findPoolPnlKillSwitchTrips`;
  `engine/cycle/program-policy.ts` `buildKillSwitchCooldown`,
  `armTrailingPnlCooldowns` / `armConsecutiveLossCooldowns` (stale-close arm
  guard: cap at `latestLossClosedAt + cooldownMs`, skip if stale, fallback
  now on missing `closedAt`), `readExistingCooldownForArm` (defer on
  read error + fail-closed latch), `classifyExitCooldownTrigger`,
  `resolveFeeDensityPerDay`; `engine/cycle/live-pool-signals.ts`
  `resolveExitCooldown` (merged writes via `mergePoolCooldown`, trigger
  durations floored at `minReentryCooldownMs`, defer on read error);
  `ops/backtest/cooldowns.ts` `createReplayCooldowns` (same floor, replay
  parity); `engine/cycle/live-entry-gates.ts` `checkEnterCooldownGate`
  (including the write-failure fail-closed set and ledger-read failure
  branch); `engine/risk-service.ts` EXIT precedence (gate 1).
- Complementary Lean kernels + laws + parity:
  `native/lean/PrismFormal/Kernels.lean` — `cooldown_low_yield_ms`,
  `cooldown_ms`, `cooldown_min_reentry_floor`, `cooldown_win_reentry_ms`,
  `next_oor_exit_count`, `cooldown_merge_until`, `cooldown_merge_oor_count`,
  `cooldown_merge_keeps_existing_reason`, `consec_streak`, `consec_trip`,
  `halt_blocks_enter`, `capital_exit`; laws in `Laws.lean`
  (`cooldown_low_yield_monotone_density`, OOR escalation/first-principles,
  `cooldown_min_reentry_floor_ge_trigger`,
  `cooldown_min_reentry_floor_ge_min_reentry`,
  `cooldown_min_reentry_floor_keeps_longer_trigger`,
  `cooldown_min_reentry_floor_raises_short_trigger`,
  `cooldown_win_reentry_ineligible_full_floor`,
  `cooldown_win_reentry_eligible_is_min`,
  `cooldown_win_reentry_never_lengthens_floor`,
  `cooldown_win_reentry_default_pin`,
  `cooldown_win_reentry_shorter_floor_pin`,
  `cooldown_win_reentry_ineligible_pin`,
  `next_oor_exit_count_low_yield_preserves`, `cooldown_merge_until_ge_existing`,
  `cooldown_merge_until_ge_candidate`, `cooldown_merge_until_never_shortens`,
  `cooldown_merge_oor_count_ge_existing`,
  `cooldown_merge_oor_count_ge_candidate`,
  `cooldown_merge_reason_tie_keeps_existing`,
  `cooldown_merge_reason_longer_takes_candidate`,
  `cooldown_merge_reason_follows_horizon_winner`); differential parity in
  `bench/lean-parity.test.ts` (the merge vectors assert
  `merged.reason === "existing"` against the kernel for every horizon pair;
  the floor vectors compare `applyMinReentryFloor` against
  `cooldown_min_reentry_floor`).
- Blood leg (three-way parity, W8/W9/W10): `native/blood/policy_guard_kernels.blood` —
  `cooldown_min_reentry_floor` (vs `applyMinReentryFloor`); fixtures from
  `scripts/blood/gen-policy-guard-fixtures.ts`
  (`native/blood/fixtures/policy-guard-cases.json`, 159 cooldown-floor rows in
  the `policy-guards` family); the Lean max laws are replayed in
  `native/blood/kernel_tests.blood`. `native/blood/ops_market_guard_kernels.blood`
  — `halt_armed` and `halt_armed_since` (Blood primary; the retired TS predicate
  lives in the frozen `scripts/blood/oracle-replay-ops-market-guards.ts`, and
  `trailingRealizedPnlSumUsd` keeps the override-baseline window sum; 176 + 73 rows
  in `native/blood/fixtures/ops-market-guard-cases.json` via
  `scripts/blood/parity-ops-market-guards.ts`), with the Lean halt laws
  replayed in `native/blood/kernel_tests.blood`. W10 `cooldown-win` family:
  `native/blood/cooldown_win_kernels.blood` — `cooldown_win_reentry_ms` (vs
  `resolveReentryCooldownMs` / `isWinReentryEligible`, host-projected
  `win_eligible`); fixtures from `scripts/blood/gen-cooldown-win-fixtures.ts`
  (`native/blood/fixtures/cooldown-win-cases.json`, 547 rows covering every
  win-eligible/ineligible tag, PnL boundary/null/loss, and win/min duration
  grid); parity in `scripts/blood/parity-cooldown-win.ts` registered as
  `cooldown-win` in `scripts/blood/parity.ts`; the Lean win-reentry laws are
  replayed as 3 Blood tests in `native/blood/kernel_tests.blood`.
- Real-code tests: `bench/cooldown-density.test.ts`,
  `bench/property-cooldown.test.ts`, `bench/pool-pnl-kill-switch.test.ts`,
  `bench/cooldown-read-failure.test.ts` (read-failure deferral at all
  three arm sites), `bench/exit-cooldown-write-failure.test.ts`,
  `bench/backtest-cooldowns.test.ts` (replay floor/escalation),
  `bench/il-protection.test.ts` (live IL-dominance floor + live/replay
  parity), `bench/win-aware-reentry.test.ts` (profitable TP exit win-aware
  horizon, TP re-arm profitability gate, losing TP exit keeps the full floor,
  loss-cap cooldown never shortened with `WIN_REENTRY_COOLDOWN_MS=0`).

## Tool and why

TLA+ checked by the native **everystate** model checker (single Rust binary
from the lockfile-pinned dev dependency; **zero Java**, no TLC/JDK/mutable
jar). Cooldown gating, exit-kind interleavings, breaker/trailing scans and
horizon merge are temporal/state-machine properties, so bounded TLA+
exploration covers every ordering in scope. The pure cooldown arithmetic
(escalation threshold, density band monotonicity/bounds, count persistence,
consecutive-loss streak semantics) is also kernelized in Lean 4 and checked by
differential parity vectors against the real TS functions.

## Run the check

```bash
bun run verify:tla
```

Pass:

- `CooldownFixed`, `CooldownLedgerFixed`, `CooldownReadFailFixed` and
  `CooldownStaleCloseFixed` report `ok: … holds`;
- each of the ten negative controls exits 12 and violates **exactly** its
  named invariant;
- the script reports the complete `.cfg` registry (count at time of writing;
  the registry check is authoritative) and all other TLA+ models still pass.
- For the Lean twin:
  `bun run verify:lean && LEAN_BIN=native/lean/.lake/build/bin/prism-kernels LEAN_PARITY_REQUIRED=1 bun run test -- bench/lean-parity.test.ts`
  passes (cooldown parity vectors included).
- For the Blood twin:
  `PATH="$HOME/.blood/bin:$PATH" bun run verify:blood` agrees on the
  `cooldown-win` family (547 rows) plus `policy-guards`/`ops-market-guards`
  and all other families/frames; `blood test` passes 195 tests including the
  3 cooldown-win law replays.

Diagnose with native everystate output (no Java):

```bash
node_modules/.bin/everystate -json -config native/tla/CooldownFixed.cfg native/tla/Cooldown.tla
node_modules/.bin/everystate -json -config native/tla/CooldownFixed.cfg native/tla/Cooldown.tla -dump projected:cooldownUntil /tmp/cooldown-horizon
```

`-json` prints one JSON result/counterexample; `-dump projected:VAR FILE`
writes the reachable state graph merged on `VAR` as JSON.

## If it fails

1. **Read the failing invariant/test name.**
   - `OorEscalationEscalates` → `computeCooldownForExit` OOR threshold
     `consecutiveOorExits + 1 >= maxOorCooldownExits` drifted, or
     `nextOorExitCount` stopped advancing on OOR.
   - `LowYieldPreservesOorCount` → `nextOorExitCount("low-yield", n)` no longer
     returns `n` (or the low-yield persistence site writes `0`).
   - `FeeDensityBandMonotone` → fee-density band inverted/collapsed, floor ≥
     static normalized instead of guarded, or interpolation/clamp direction
     drifted in `computeLowYieldCooldownMs`.
   - `HorizonMergeIsMax` → `buildKillSwitchCooldown` / breaker arm writes
     desired instead of `Math.max(existing?.cooldownUntil ?? 0, desiredUntil)`.
   - `ArmNeverShrinksOnReadError` → an arm site catches a failed
     existing-row read as `null` and merges/writes against it instead of
     deferring (`readExistingCooldownForArm` in `program-policy.ts` /
     `live-pool-signals.ts`); the persisted longer horizon is replaced.
   - `StaleCloseNeverArms` → `armConsecutiveLossCooldowns` stopped anchoring
     its horizon to `latestLossClosedAt` / stopped skipping closes older than
     the cooldown (e.g. reverted to `now + cooldownMs`), so tightening the
     breaker retroactively bans a pool from stale historical closes.
   - Materiality tests in `bench/pool-pnl-kill-switch.test.ts` /
     `bench/lean-parity.test.ts` → the consecutive-loss floor stopped ignoring
     immaterial scratch negatives (below `minLossUsd` AND `minLossPct`), or
     stopped applying the OR across both floors, or a skipped scratch close
     broke a live streak instead of being ignored like a NULL close.
   - `CooldownBlocksEnter` → `checkEnterCooldownGate` no longer skips ENTER
     when `Date.now() < cooldown.cooldownUntil`.
   - `CooldownNeverBlocksExit` → a cooldown gate moved above/into the EXIT
     path (capital protection must remain ungated).
   - `TieKeepsPersistedReason` → `mergePoolCooldown` took the candidate reason
     on an exact horizon tie (`keepExistingHorizon` changed to `>` or the
     reason sourced from the candidate), so a second same-duration exit
     relabelled the persisted cooldown.
   - `HorizonIsMax` (merge-tie model) → `mergePoolCooldown` replaced the
     horizon instead of `Math.max(existing, candidate)`.
   - `UnreadableLedgerBlocksEnter` → `checkEnterCooldownGate` treats a failed
     `getPoolCooldown` read as "no cooldown" instead of rejecting ENTER
     fail-closed; a readable empty ledger must still permit entry.
   - A buggy config passing (exit 0) → the model stopped detecting its defect;
     fix the model/config before trusting green.
2. **Confirm against real code**, not only the model. Open `engine/cooldown.ts`,
   `engine/pool-pnl-kill-switch.ts`, and the cited `engine/cycle` cooldown/
   gate branches; check `Cooldown.tla` still describes them. If behavior changed on purpose, update
   model + fixed/buggy configs + script registrations + Lean kernels/laws/
   parity together with the code and state the new promise here.
3. **Real bug = restore the guard/arithmetic.** Never weaken an invariant,
   delete a negative control, or lower a Lean law to get green.

## Prove the check still works

The negative controls run on every `verify:tla`. On a scratch edit:

1. Change `nextOorExitCount` to always return 0 (or `existing + 1`) →
   `bench/cooldown-density.test.ts` fails (`LowYieldPreservesOorCount` class).
2. Change `buildKillSwitchCooldown` merge from `Math.max(existing, desired)` to
   `desired` → breaker/kill-switch tests fail (`HorizonMergeIsMax` class).
3. Swap `feeDensityHighPct`/`lowPct` scaling or invert `minMs`/static →
   `bench/cooldown-density.test.ts` fails (`FeeDensityBandMonotone` class).
4. Make an arm site catch a failed existing-row read as `null` again →
   `bench/cooldown-read-failure.test.ts` fails (`ArmNeverShrinksOnReadError`
   class: a write fires and the seeded longer horizon shrinks).
5. Replace the stale-close guard's `latestLossClosedAt + cooldownMs` horizon
   with `now + cooldownMs` (and remove the stale skip) →
   `CooldownStaleCloseBuggy`-style behavior: `bench/pool-pnl-kill-switch.test.ts`
   stale-arm test fails and the TLA+ `StaleCloseNeverArms` control fires.
6. Drop the materiality floor or make an immaterial scratch close count/break →
   `bench/pool-pnl-kill-switch.test.ts` and `bench/lean-parity.test.ts`
   materiality vectors fail.
7. Revert and re-run the command above.

A check you have never seen fail proves nothing.

## Scope and limits

- **Modeled (TLA+)**: single pool, bounded clock 2, bounded closes 3, OOR
  count 0..3, loss streak/trailing sum outcomes code 0/1/2 (code 0 includes
  immaterial scratch losses) with `RealLoss=60`/`RealWin=100`,
  `MaxConsecLosses=2`, trailing threshold -150, breaker/kill-switch arms,
  stale-close breaker arm guard (`latestLossAt` anchor + skip-when-stale,
  negative control `IgnoreStaleCloseGuard`; `CooldownStaleCloseFixed/Buggy`
  use `BreakerCooldownMs=1` so a stale close is reachable), exit cooldown
  horizon merge (`mergePoolCooldown`),
  read-failure arms at every arm site (fixed: defer with the persisted
  horizon untouched; `ArmOnReadErrorBug`: write desired over a horizon
  seeded by `SeedExistingCooldown` before the outage),
  density classes {low, mid, high} with Static=100 / Floor=40 / mid=70,
  ENTER/EXIT attempts, failed closed-ledger read (`LedgerReadError`) and
  ghost violation flags. Detection rules are modeled by updating the
  streak/sum on priced closes and scanning; the real
  `findConsecutiveLossTrips`/`findPoolPnlKillSwitchTrips` array/sort/NULL/
  materiality filtering logic is covered by TS tests + Lean parity vectors.
- **Modeled (Lean, pure)**: `computeCooldownForExit` OOR/low-yield integer
  kernels, `applyMinReentryFloor`, `cooldown_win_reentry_ms`
  (`resolveReentryCooldownMs`: eligible win = `min(win, floor)`, ineligible =
  full floor; eligibility/PnL comparison is host-projected into the Bool),
  `nextOorExitCount`, `mergePoolCooldown` horizon/count max merges, density
  monotonicity/bounds, consecutive-loss streak/trip/provenance laws
  (materiality host projection maps immaterial scratch negatives to code 0,
  covered by parity vectors); exact-division parity vectors against the real
  TS functions (floor division = documented cent/ms quantization band).
- **Not modeled**: DB persistence (`pool_cooldowns` UPSERT), wall-clock
  timestamps vs cycle abstraction (the stale guard uses logical `clock` /
  `latestLossAt` in TLA and real `Date.now()` / `closedAt` in TS),
  the in-process fail-closed latch set
  (`poolCooldownWriteFailures`) and its clear-on-success/covering-row
  transitions, `MIN_REENTRY_COOLDOWN_MS` churn throttle
  exact duration (every-exit cooldown beyond the kernelized floor), the
  live-only win-aware tag/trigger routing (`isWinReentryEligible` tag set and
  the live `resolveExitCooldown` trigger precedence; replay
  `ops/backtest/cooldowns.ts` keeps its existing floor/trigger mapping), TP
  re-arm profitability gate, rotation arms, hourly/daily drawdown pauses, and
  multi-pool concurrency.
  Covered by `bench/property-cooldown.test.ts`,
  `bench/cooldown-density.test.ts`, `bench/oor-cooldown-rotation.tear.ts`,
  `bench/pool-pnl-kill-switch.test.ts`, `bench/cooldown-read-failure.test.ts`,
  `bench/exit-cooldown-write-failure.test.ts`,
  `bench/backtest-cooldowns.test.ts`, `bench/il-protection.test.ts`, and
  `bench/win-aware-reentry.test.ts`.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `native/tla/Cooldown.tla` | `RecordOorExit`, `LowYieldExit`, `RecordPricedClose`, `BreakerScan` (stale-close guard: `latestLossAt` anchor, skip-when-stale, `IgnoreStaleCloseGuard` defect), `KillSwitchScan`, `ArmCooldown`, `SeedExistingCooldown`, `OorExitOnReadError`, `LowYieldExitOnReadError`, `ArmCooldownOnReadError`, `AttemptEnter`, `AttemptExit`, `Tick`; invariants `OorEscalationEscalates`, `LowYieldPreservesOorCount`, `FeeDensityBandMonotone`, `HorizonMergeIsMax`, `ArmNeverShrinksOnReadError`, `StaleCloseNeverArms`, `CooldownBlocksEnter`, `CooldownNeverBlocksExit`, `UnreadableLedgerBlocksEnter`, `TypeInvariant` |
| `native/tla/CooldownMergeTie.tla` | `Write1`, `Write2` (`MergeUntil`/`MergeReason`/`MergeCount`), `Finish`; invariants `HorizonIsMax`, `TieKeepsPersistedReason`, `HorizonExtensionWinsReason`, `ShorterCandidateCannotRelabel`, `CountIsMax`, `TypeInvariant` |
| `native/tla/Cooldown*.cfg` | four fixed + thirteen negative-control constant sets (including `CooldownExitHorizonBuggy.cfg`, `CooldownReadFailBuggy.cfg`, `CooldownStaleCloseBuggy.cfg`, `CooldownMergeTieBuggy.cfg`, `CooldownMergeTieShrinkBuggy.cfg`) |
| `scripts/tla-verify.sh` | registration, `run_must_pass`/`run_must_fail`, `.cfg` registry completeness check |
| `engine/cooldown.ts` | `computeCooldownForExit`, `computeLowYieldCooldownMs`, `applyMinReentryFloor`, `resolveReentryCooldownMs`, `isWinReentryEligible`, `nextOorExitCount`, `mergePoolCooldown`, `ExitCooldownConfig` |
| `engine/tp-rearm.ts` | `isTpRearmEligible` (profitable `[tp-target]` required for the re-arm bypass) |
| `engine/cycle/live-pool-signals.ts` | `resolveExitCooldown` (exit cooldown writes merged via `mergePoolCooldown`, trigger durations floored at `minReentryCooldownMs`, disabled loss-cap falls through to the generic buffer, win-aware profitable-win duration + trigger precedence, profitable-only TP re-arm), `readExistingCooldownForArm` (defer on read error + fail-closed latch) |
| `ops/backtest/cooldowns.ts` | `createReplayCooldowns` (same `applyMinReentryFloor`, `il-dominance` → `oor` trigger mapping) |
| `engine/pool-pnl-kill-switch.ts` | `findConsecutiveLossTrips` (materiality floor + `latestLossClosedAt`), `findPoolPnlKillSwitchTrips` |
| `engine/cycle/program-policy.ts` | reviewed target: `buildKillSwitchCooldown`, `armTrailingPnlCooldowns`, `armConsecutiveLossCooldowns` (stale-close anchor/skip + materiality args), `readExistingCooldownForArm`, `classifyExitCooldownTrigger`, `resolveFeeDensityPerDay` |
| `engine/cycle/live-entry-gates.ts`, `engine/risk-service.ts` | reviewed target: `checkEnterCooldownGate` (read-failure and write-failure fail-closed), EXIT precedence gate 1 |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `native/lean/Main.lean`, `bench/lean-parity.test.ts` | `cooldown_low_yield_ms`, `cooldown_ms`, `cooldown_min_reentry_floor`, `cooldown_win_reentry_ms`, `next_oor_exit_count`, `cooldown_merge_until`, `cooldown_merge_oor_count`, `consec_streak`, `consec_trip` + laws + parity (incl. materiality projection vectors and win-reentry eligibility vectors) |
| `native/blood/policy_guard_kernels.blood`, `scripts/blood/gen-policy-guard-fixtures.ts`, `native/blood/fixtures/policy-guard-cases.json`, `scripts/blood/parity-policy-guards.ts` | Blood twin: `cooldown_min_reentry_floor` vs `applyMinReentryFloor` + Lean max-law replay (159 cooldown-floor rows in the `policy-guards` family) |
| `native/blood/ops_market_guard_kernels.blood`, `scripts/blood/gen-ops-market-guard-fixtures.ts`, `native/blood/fixtures/ops-market-guard-cases.json`, `scripts/blood/parity-ops-market-guards.ts` | Blood-primary (W9, wired Phase 4 batch 23): `halt_armed` + `halt_armed_since` vs the frozen `scripts/blood/oracle-replay-ops-market-guards.ts` oracle + `trailingRealizedPnlSumUsd` (176 + 73 rows in the `ops-market-guards` family) + Lean halt-law replays |
| `native/blood/cooldown_win_kernels.blood`, `scripts/blood/gen-cooldown-win-fixtures.ts`, `native/blood/fixtures/cooldown-win-cases.json`, `scripts/blood/parity-cooldown-win.ts` | Blood twin (W10): `cooldown_win_reentry_ms` vs `resolveReentryCooldownMs`/`isWinReentryEligible` (547 rows in the `cooldown-win` family) + Lean win-reentry law replays (3 Blood tests) |
| `bench/cooldown-density.test.ts`, `bench/property-cooldown.test.ts`, `bench/pool-pnl-kill-switch.test.ts`, `bench/cooldown-read-failure.test.ts`, `bench/exit-cooldown-write-failure.test.ts`, `bench/backtest-cooldowns.test.ts`, `bench/il-protection.test.ts`, `bench/win-aware-reentry.test.ts` | real-code companion tests (not formal) |

Last confirmed in sync at commit: `3dc919a2` (materiality floor + stale-close
guard: `bun run verify:lean`, full `bun run verify:tla` (168 configs, 0 Java),
targeted cooldown/kill-switch/lean-parity/config suites (280 tests) + related
decision-loop/systemone/db suites (88 tests), `bun run lint`,
`bun run typecheck:tsc`, `bun run docs:audit`, `bun run format:check` and
`bun run check:file-size` all green; full `bun run test` not re-run for this
change; `Cooldown.tla` re-read against the cited cooldown/breaker code —
materiality is host-projected to code 0 and the stale-close guard is modeled
with `StaleCloseNeverArms`).

Win-aware re-entry recheck (2026-12-25, branch
`feat/win-aware-reentry-and-tp-gate`): `resolveReentryCooldownMs` /
`isWinReentryEligible` (`WIN_REENTRY_COOLDOWN_MS` default 5 min,
`WIN_REENTRY_MIN_NET_USD` default $0.05) added with Lean twin
`cooldown_win_reentry_ms` + laws + parity vectors, and live wiring in
`resolveExitCooldown` / `maybeArmTpRearm` (profitable-only re-arm via
`isTpRearmEligible`; profitable `volatility` treated as win rotation; all
other trigger arms unchanged). Verified: `bun run verify:lean`,
`LEAN_BIN=native/lean/.lake/build/bin/prism-kernels LEAN_PARITY_REQUIRED=1
bun run test -- bench/lean-parity.test.ts` (143 tests),
`PATH="$HOME/.blood/bin:$PATH" bun run verify:blood`, targeted
cooldown/kill-switch/TP/config suites (`bench/il-protection.test.ts`,
`bench/property-cooldown.test.ts`, `bench/backtest-cooldowns.test.ts`,
`bench/take-profit-lane.test.ts`, `bench/position-loss-cap.test.ts`,
`bench/win-aware-reentry.test.ts`, `bench/config-service.test.ts`,
`bench/exit-cooldown-write-failure.test.ts`,
`bench/cooldown-read-failure.test.ts`, `bench/cooldown-density.test.ts`,
`bench/loss-cluster-gates.test.ts`), `bun run typecheck:tsc`,
`bun run lint`, `bun run docs:audit`, `bun run format:check`,
`bun run check:unused-exports`, `bun run check:boundaries`,
`bun run check:file-size`; all 17 Cooldown/CooldownMergeTie TLA+ configs
(4 fixed + 11 negative controls + merge-tie fixed + 2 merge-tie negative
controls) passed via `everystate` (full `bun run verify:tla` was terminated at
the 300 s shell budget mid-run after ProposalsFixed, with no failing config
reported); `Cooldown.tla` re-read — trigger/density/merge rules unchanged,
win-aware duration is additive and live-only (not modeled in TLA+; Lean
kernel covers the duration math with host-projected eligibility).

Blood W8 recheck (2026-12-25): the `policy-guards` family ports
`cooldown_min_reentry_floor` (159 cooldown-floor rows); `verify:blood` was
green across all nineteen kernel families and seven frames, `blood test` passed
163 tests, and the inclusive lane-cap negative control (unrelated family) was
verified separately; Lean and TLA+ sources were unchanged by W8.

Blood W9 recheck (2026-12-25): the `ops-market-guards` family ports
`halt_armed` and `halt_armed_since` (176 + 73 rows); `verify:blood` is green
across all twenty-one kernel families and seven frames, and `blood test` passes
188 tests. The inclusive `halt_armed` threshold control failed 9
ops-market-guards rows. Lean and TLA+ sources were unchanged by W9.

Blood W10 recheck (2026-12-25): the `cooldown-win` family ports
`cooldown_win_reentry_ms` (547 rows); `verify:blood` is green across all
twenty-two kernel families and seven frames (13,388 rows), `blood check`/
`blood lint` are clean, and `blood test` passes 195 tests. Mutating the
ineligible branch of `cooldown_win_reentry_ms` to return 0 failed 360
cooldown-win rows (negative control verified). The cooldown Lean and TLA+
sources were unchanged by W10 — the `cooldown_win_reentry_ms` kernel + laws
already existed and are now replayed in Blood too.

Move that commit forward only after re-running `bun run verify:tla` (and the
Lean parity command) — or, for a cooldown-scoped change, the targeted
Cooldown configs plus the cooldown TS suites, recording which ran — and
reading `Cooldown.tla` against the cited cooldown/breaker code to confirm
the model still describes it. If a trigger, density rule, horizon merge,
ledger-read failure rule, or counter persistence changes, update the model,
Lean kernels/laws/parity, and a negative control first.

For bringing this back in line after changes that did not recheck it, use the
user-level `/maintain-formal-verification-skill` skill.

Config-units Phase 2 recheck (2026-12-25, branch
`feat/config-layers-phase2-units`): the OOR grace / recovery lookback cycle
knobs consumed by `live-pool-signals.ts` / `live-rebalance-evaluation.ts` /
`live-decision-risk.ts` / `startup-and-hydration.ts` now derive effective
cycles from wall-clock ms (`OOR_GRACE_PERIOD_MS` / `OOR_RECOVERY_LOOKBACK_MS`)
against `SCAN_INTERVAL_MS`, with explicit legacy `*_CYCLES` overrides preserved
verbatim. Cooldown trigger/density/merge rules and `Cooldown.tla`/
`CooldownMergeTie.tla` are unchanged; Lean `effective_cycles_for_duration` +
laws/parity + the Blood `config-units` family and `bench/config-units-phase2.test.ts`
cover the derivation. See `verify-config-units`.
