# Realized fee-vs-IL cohorts and the causal entry-veto simulator

`engine/cohort-fee-il.ts` is pure, read-only evidence that sits on top of the
strategy scorecard. It answers two questions the scorecard's per-bucket table
cannot: **which closes claimed fees and still lost more to the price move**, and
**what a candidate entry veto would have been worth on this ledger**.

Nothing here arms a gate, changes a config default, or feeds sizing. The
operator reads it before asking for a default flip.

## Fee capture vs the liquidity leg

Every closed row already stores both sides of the realized identity
(`realized_pnl_usd` includes the claimed fees), so the split is exact:

```
liquidityPnlUsd = realizedPnlUsd - claimedFeesUsd
ilDominates     = claimedFeesUsd > 0 && |liquidityPnlUsd| > claimedFeesUsd   (liquidityPnlUsd < 0)
feeCoverageRatio = claimedFeesUsd / |liquidityPnlUsd|                        (when the leg lost)
```

An unmeasured or negative fee claim stays `null`: it is never read as zero fees.
The published LP-score calibration is the motivating shape — the operator's own
month-to-date ledger carried `fees $36.45` against `liquidityPnl -$36.94`
(`docs/lp-score-diagnostic.md`), a coverage ratio of 0.99: fees were captured
and the liquidity leg still ate all of them.

## Causal entry-veto replay

`simulateCohortEntryVetoes` replays the closed ledger for four candidate rules:

| Rule | Vetoes when |
| --- | --- |
| `quote-exotic` | the quote leg is neither SOL/WSOL, USDC nor a known stable |
| `pool-prior-loss` | the pool already has a prior priced losing close (the shipped opt-in pool loss memory gate, replayed as the benchmark) |
| `pool-fee-il-memory` | the pool already produced a close that claimed fees and lost more to the liquidity leg than those fees returned |
| `pool-fee-il-coverage` | the pool's prior priced closes together captured less in fees than the liquidity leg lost |

Two properties keep the counterfactual honest:

- **Causality.** A rule may only read closes on the same pool whose close time
  is at or before the position's own entry time (`openedAt`). A close cannot
  veto the position that produced it, and cannot veto a position that was
  already open when it closed. An unknown pool or entry time fails open.
- **Out-of-sample split.** Priced closes are ordered by close time and split
  into a train fold and a test fold. A rule is `outOfSampleSupported` only when
  the test fold vetoes at least three priced closes, improves its net PnL, and
  the train fold does not lose PnL.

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
`vetoSimulation.rules`. A useful paper A/B arms one rule at a time (as a
default-off paper-only gate) and compares its scorecard cohort against the
control, with `outOfSampleSupported` on the simulated ledger as the precondition
for arming it at all.
