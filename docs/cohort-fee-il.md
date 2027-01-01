# Realized fee-vs-IL cohorts and the causal entry-veto simulator

`engine/cohort-fee-il.ts` is pure, read-only evidence that sits on top of the
strategy scorecard. It answers two questions the scorecard's per-bucket table
cannot: **which closes claimed fees and still lost more to the non-fee leg**,
and **what a candidate entry veto would have been worth on this ledger**.

Nothing here arms a gate, changes a config default, or feeds sizing. The
operator reads it before asking for a default flip.

## Fee capture vs the non-fee leg

Every closed row already stores both sides of the realized identity
(`realized_pnl_usd` includes the claimed fees), so the split is exact:

```
liquidityPnlUsd = realizedPnlUsd - claimedFeesUsd
ilDominates     = claimedFeesUsd > 0 && |liquidityPnlUsd| > claimedFeesUsd   (liquidityPnlUsd < 0)
feeCoverageRatio = claimedFeesUsd / |liquidityPnlUsd|                        (when the leg lost)
```

The residual is the **non-fee leg**, not pure impermanent loss: it carries the
price move plus any farm rewards and the modeled close costs. Read the flag as
"fees were claimed and the non-fee leg lost more than they returned".

An unmeasured or negative fee claim stays `null`: it is never read as zero
fees, and a row only counts as `decomposedCloses` when both the fee claim and a
priced net PnL were measured. The IL-dominant share uses that decomposed count
as its denominator. The published LP-score calibration is the motivating shape
— the operator's own month-to-date ledger carried `fees $36.45` against
`liquidityPnl -$36.94` (`docs/lp-score-diagnostic.md`), a coverage ratio of
0.99: fees were captured and the liquidity leg still ate all of them.

## Causal entry-veto replay

`simulateCohortEntryVetoes` replays the closed ledger for four candidate rules:

| Rule | Vetoes when |
| --- | --- |
| `quote-exotic` | the quote leg is neither SOL/WSOL, USDC nor a known stable |
| `pool-prior-loss` | the pool already has a prior priced losing close (the shipped opt-in pool loss memory gate, replayed as the benchmark) |
| `pool-fee-il-memory` | the pool already produced a close that claimed fees and lost more to the non-fee leg than those fees returned |
| `pool-fee-il-coverage` | the pool's prior decomposed closes together captured less in fees than the non-fee leg lost |

Three properties keep the counterfactual honest:

- **Causality.** A rule may only read closes on the same pool that closed
  strictly before the position's own entry time (`openedAt`); a zero-duration
  close cannot read itself and a close ordered before its own open time is
  never history. An unknown pool or entry time fails open.
- **Counterfactual consistency.** A close whose own entry was vetoed by the
  rule under replay never joins the pool's retained history, so a skipped trade
  cannot change the verdict on a later entry. Pool history is carried
  incrementally in close-time order, so the replay is linear rather than
  quadratic.
- **Out-of-sample split.** Priced entries are ordered by ENTRY time and split
  into a train fold and a test fold, so a test-fold outcome can never reach a
  train-fold decision. A rule is `outOfSampleSupported` only when the test fold
  vetoes at least three priced closes, improves its net PnL, and the train fold
  does not lose PnL. Rows without a finite entry time are never fold-scored.

A veto removes the vetoed position's realized PnL from the book, so
`deltaNetPnlUsd` is the negative of the vetoed PnL; `vetoedFeesUsd` reports the
fee capture the rule gives up.

## Reading it

The block rides on the existing report:

```
prism forensics --strategy-scorecard --json
```

Each cohort (`live`, and `paper` when a paper DB is passed) carries
`vetoSimulation.byHoldDuration`, `vetoSimulation.byQuoteToken` and
`vetoSimulation.rules`. The replay scores the same economic cohort the scorecard
reports (quarantined closes never score and never write pool history), and
closes that pre-date the report window are passed as history only, so an
in-window entry still sees the pool losses that were already known at its entry
time.

A useful paper A/B arms one rule at a time (as a default-off paper-only gate)
and compares its scorecard cohort against the control, with
`outOfSampleSupported` on the simulated ledger as the precondition for arming
it at all.

## Default-off paper gate (PRIS-251)

`engine/cycle/paper-entry-fee-il-memory-gate.ts` is the paper-only ENTRY
switch that arms the two pool rules as audited skips through the shared
`skipForQualityGate` path (audited, capacity-style, applied proposal retained):

| Config key | Default | Rule |
| --- | --- | --- |
| `PAPER_ENTRY_FEE_IL_MEMORY_ENABLED` | off | pool already produced a close that claimed fees and lost more to the non-fee leg than those fees returned (`pool-fee-il-memory`) |
| `PAPER_ENTRY_FEE_IL_COVERAGE_ENABLED` | off | the pool's prior decomposed closes together captured less in fees than the non-fee leg lost (`pool-fee-il-coverage`) |

Both flags are default-off, never fire when `PAPER_TRADING !== true`, and the
startup paper-only guard disarms them on live. The causal rule is the
simulator's, shared through `evaluatePoolFeeIlHistoryVeto`
(`engine/cohort-fee-il.ts`): only closes on the same pool that closed
strictly before the entry time (and in valid order) are read, and an unknown
pool, entry time or fee claim fails open. When both flags are armed and both
rules trip, the memory rule is reported. The gate reads the pool's closed
cohort through `getPoolClosedFeeIlHistory` (`idx_positions_pool_closed_expr`,
bounded to the 200 newest pre-entry closes) and falls back to the full
`getClosedPositions` read on legacy layers; either read fails open.

Evidence: the operator's month-to-date ledger carried fees $36.45 against
liquidity PnL −$36.94 (coverage 0.99, `docs/lp-score-diagnostic.md`), and
`prism forensics --strategy-scorecard --json` reports both rules'
counterfactual (`vetoSimulation.rules`, `outOfSampleSupported`) on whatever
ledger it reads. Nothing is armed by this module: a paper A/B arms one flag at
a time (control vs armed canary) and compares the scorecard cohort (win rate,
expectancy, profit factor, `byHoldDuration`, `byQuoteToken`) over the same
window, with `outOfSampleSupported` as the precondition for promotion.
