# Exit-band counterfactual replay

A read-only study surface for the exit-side loss band that PRIS-241 found in the live book:
32 `position-loss-cap` exits at **0% win rate for -$396.70** (`avg loss -$12.40`) while
`ta-exhaustion` (140 closes, 64.3% win) and `tp-target` (85.2%) carry the wins. PRIS-239
added that 62% of single-poll loss-cap exits rebounded +5.6% within 1h and 75% were higher at
+4h, and ranked a `POSITION_LOSS_CAP_CONFIRM_POLLS >= 2` gate as its #2 edge.

Nobody had tested whether the thresholds themselves are mis-specified. This surface answers
that question with a counterfactual replay over the live ledger:

- pure simulator: `engine/exit-band-policy.ts`
- read-only report: `scripts/exit-band-report.ts` (`bun run exit-band`)
- bench coverage: `bench/exit-band-policy.test.ts`

**Nothing here changes live behaviour.** The module is not imported by the exit path, reads no
environment, and changes no config default; every hard capital-protection floor (the loss cap,
its severe-breach bypass, the trailing stop) keeps its shipped value.

## What it replays

| Parameter                | Live default | Grid replayed                           |
| ------------------------ | ------------ | --------------------------------------- |
| `positionLossCapPct`     | 0.35         | 0.20, 0.25, 0.30, 0.35, 0.40, 0.50, off |
| `lossCapConfirmPolls`    | 1            | 1, 2, 3                                 |
| `trailingStopPct`        | 0.10         | 0.05, 0.075, 0.10, 0.15, off            |
| `feeDecayExitPct`        | 0.25         | 0.15, 0.25, 0.35, 0.50, off             |
| `netBleedFloorPctPerDay` | 0            | -0.5, 0, 0.5, off                       |

Each row reports win rate, expectancy, total PnL, max drawdown of the cumulative curve, the
exit mix, and how many **saved losers** (baseline losses the variant held past the observed
close) turned into winners before a further adverse move (`adverse` = dropping 5% of deposit
below the baseline exit mark PnL first).

The threshold identities mirror the live engine exactly:

- mark PnL = mark value + cumulative claimed fees + rewards - deposited USD;
- the cap fires at mark PnL `<= -(deposited * cap)`; a breach at `1.5x` the cap is severe and
  bypasses confirmation;
- confirmation counts breach observations spaced by at least 61s (the live 60s mark cache) and
  any healthy observation clears the streak;
- fee decay fires only on the normal lane, only after its minimum age, and only strictly below
  `feeDecayExitPct` of the per-position 1h-fee peak observed since entry;
- net bleed fires only for launch runners.

## Running it

```bash
bun run exit-band -- --db /path/to/prism.db
bun run exit-band -- --db /path/to/prism.db --post-close-hours 4 --adverse-band-pct 5 --json
```

The script opens the ledger with `readonly: true` and writes nothing. Default DB path is
`$PRISM_DATA_DIR` or `~/.local/share/prism/prism.db` (live: `/root/.local/share/prism/prism.db`).

## Status: sensitivity tables not yet run on live data

The live ledger was not reachable from the study thread (device worktree unavailable, no ssh
path to the production host from the fallback machine, and no ledger copy in the Captain
artifacts location). **No number in this document is a live measurement.** The script prints
its tables from the ledger the moment it is pointed at a copy:

```
ledger: <path>
priced live closes: 236 | replayable (mark path reconstructable): <n> | median observations per position: <n>
post-close continuation: 4h | saved-loser adverse band: 5.0% of deposit

| axis | value | closes | win rate | expectancy | total PnL | max drawdown | saved losers (winner / adverse / neither) | exits |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| live defaults | — | ... |
```

If the ledger holds no closed live position with a reconstructable mark path the script prints
`NOT RUN` instead of an empty table.

## Reconstruction and its limits

The ledger keeps no per-poll position marks, so the mark path is rebuilt the way the live
heuristic mark is computed:

- **mark**: `computeHodlValueUsd` over the position's recorded entry legs and each
  `pool_snapshots.current_price` between entry and `closed_at` (+4h continuation);
- **claimed fees**: `fee_claims` by `position_pubkey`, else linear accrual from entry to close;
- **fee-decay input**: snapshot datapi `fee_tvl_ratio_1h` x TVL; unmeasured rows stay null and
  never fire (fail-closed, same as live);
- **net-bleed input**: not reconstructable from snapshots, so it stays null and a net-bleed
  threshold can only be sized by the positions it keeps holding.

Caveats to hold on to when the numbers are produced:

- **Sample size.** The band is 32 loss-cap exits out of 236 priced live closes. A single-axis
  difference of a few closes moves the win rate by more than a percentage point; treat any
  curve that is not monotone across the whole grid as noise.
- **Heuristic mark, not an oracle.** The HODL-leg mark ignores bin rebalancing, out-of-range
  conversion and exit slippage, so `saved` losers are optimistic at the margin.
- **Snapshot cadence, not poll cadence.** Confirm-poll counts are replayed over pool snapshots;
  the live cycle polls more often, so a `>= 2` gate's wall-clock delay is approximated.
- **No closing costs.** Simulated exits pay no swap/withdrawal cost, so they flatter later
  exits slightly more than earlier ones.
- **Quote repricing omitted.** The live heuristic mark applies a quote-currency adjustment when a
  `valuation_anchor_*` is present; the reconstruction uses the raw HODL-leg mark, so positions
  with a quote anchor replay slightly off the live mark.
- **One loss cap for every position.** `SINGLE_SIDED_MAX_POSITION_LOSS_PCT` is not modelled: a
  deployment that pins a separate single-sided cap replays its single-sided positions under the
  general cap instead.
- **Launch-lane exits are simplified.** The trailing stop is replayed for every lane, and the
  launch lifecycle's own exits are not; treat launch-lane rows as directional only.
- **Reads are one transaction.** The script opens one read transaction so every query sees the
  same ledger snapshot, and a `fee_claims` read failure other than a missing table aborts the
  report instead of silently falling back to linear fee accrual.

## Recommendation

No lever is justified yet. Nothing was shipped as an opt-in policy: the paper-only, default-off
module pattern (`engine/cycle/paper-entry-quality-gate.ts`) is the right shape for a confirm-poll
gate **if** the replay on the live ledger shows the saved losers outnumber the adverse ones
across the sampled range, not just at one point.
