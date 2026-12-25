# Fee realization A/B protocol (#594)

This document records the fee-realization fix and the deterministic offline
A/B harness for comparing fee-disposition arms. The harness is a **model
validation** over fixed fixtures, not live paper evidence: promotion of any
arm to shipped defaults requires a paper run with real per-arm numbers.

## Problem and code fix

The shipped defaults were `FEE_DESTINATION=compound` with
`AUTO_COMPOUND_FEES=false`. Claims moved fees into the wallet and neither
compounded nor converted them. The claim path in
`engine/cycle/live-claim-fees.ts` now guarantees that **no claimed fee is
stranded**:

- `AUTO_COMPOUND_FEES=false` + `FEE_DESTINATION=compound` claims and converts
  to SOL through the existing typed Jupiter accumulation seam
  (`accumulate-sol`), fail-closed with per-leg evidence.
- `AUTO_COMPOUND_FEES=true` runs the derived compound yield gate
  (`engine/compound-yield-gate.ts`), headroom, OOR/stale/unmeasured checks and
  the compound cost gate. Positive-yield claims compound up to the per-pool
  headroom; any un-compounded remainder converts to SOL; negative-yield claims
  settle to SOL; unmeasured/OOR/stale claims stay pending in the position.
- A post-claim gate refusal, zero top-up, failed compound rebalance or
  unpriced claim falls back to SOL conversion instead of leaving tokens idle.
- Conversion failure or an adapter without the conversion seam records a
  durable `fee_conversion_failure` / `fee_conversion_unresolved` CLAIM event
  with `pendingIdle: true`, `bookedNetFeesUsd` and a warning-memory entry; the
  claimed cumulative is not debited for tokens still in the wallet. Successful
  conversions debit the recorded shortfall exactly once
  (`cumulativeFeesClaimedUsd` / `cumulativeFeesClaimedSol`).

The bundled `profiles/default.toml` remains a conservative paper baseline:
`AUTO_COMPOUND_FEES=false` and no destination override. The four tuned
profiles named in the original issue (paper-runner.toml, paper-rotation.toml,
paper-meme.toml, live-bidask.toml) were removed from the public repo in #688;
no repo profile is added or promoted without paper evidence. Operators running
high-yield runner/hot lanes in their own profile outside the repo should set
`FEE_DESTINATION=accumulate-sol` (as `docs/environment.md` recommends).

## Visible fee-disposition tracking

Claimed fees are now visible end to end:

- Event metadata: periodic CLAIM rows carry `disposition:
  "pending_destination"` and `destination`; COMPOUND rows carry `disposition:
  "compounded"`; `fee_accumulation` rows carry `disposition: "converted_sol"`
  or `"converted_quote"`, `bookedNetFeesUsd`, `outputUsd` and
  `conversionShortfallUsd`; conversion failures carry `disposition:
  "idle_fee_tokens"` and `pendingIdle: true`.
- Pure summarizer: `engine/fee-disposition.ts` (`summarizeFeeDisposition`)
  classifies `position_events` into claimed, compounded, converted to SOL,
  converted to quote, conversion shortfall, idle fee tokens, exit-swept fees
  and failure/unresolved counts, with `feeRetentionPct` and
  `feeEfficiencyPct`.
- Report: `prism report --json` includes an additive `feeDisposition` block
  computed from the closed ledger's events (validated by the report envelope
  schema; older payloads remain valid because the field is optional).

## A/B arms

| arm | config | fee disposition |
| --- | --- | --- |
| `claim_to_wallet` | legacy pre-fix baseline (`AUTO_COMPOUND_FEES=false`, `FEE_DESTINATION=compound` before the fix) | claimed tokens stay idle in the wallet; not counted in net SOL PnL, reported as `idleFeeTokensUsd` |
| `default` | current shipped defaults (`AUTO_COMPOUND_FEES=false`, `FEE_DESTINATION=compound`) | converts to SOL via the fallback; must match `accumulate_sol` |
| `auto_compound` | `AUTO_COMPOUND_FEES=true` | compounds positive-yield claims under the derived yield gate + headroom; converts remainders and negative-yield claims to SOL; leaves OOR/stale/unmeasured claims pending |
| `accumulate_sol` | `FEE_DESTINATION=accumulate-sol` | every claim converts to SOL |

## Deterministic harness

- Pure simulator: `engine/fee-realization-ab.ts` (`runFeeRealizationAb`).
- Fixed replay fixtures: `engine/fee-realization-ab-fixtures.ts` — six
  positions across the normal, runner and hot lanes, covering positive drift,
  negative drift, decaying high-yield runner, OOR tails and a stale mark.
- CLI readout: `scripts/fee-realization-ab.ts`.
- Tests: `bench/fee-realization-ab.test.ts` proves determinism and that the
  arms are distinguished; `bench/fee-realization-fix.test.ts` covers the
  stranded-fee fix, fail-closed conversion and accounting continuity;
  `bench/fee-disposition.test.ts` covers the summarizer and report block.

The harness uses production pure decisions only: `evaluateHarvestGate`,
`measuredFeeRateUsdPerMs`, `deriveClaimIntervalMs`,
`evaluateCompoundYieldGate`, `evaluateCompoundGate`,
`compoundAllocationHeadroomUsd`, `resolveCompoundTargetUsd`,
`modelFeeConversionCost`, `modelEntryOverhead` and
`applyCompoundToCostBasis`. It has no network, wallet, clock or environment
read; `generatedAtMs` is `null`.

Run:

```bash
bun run fee-realization-ab
bun scripts/fee-realization-ab.ts --json
bun run test -- bench/fee-realization-ab.test.ts bench/fee-realization-fix.test.ts bench/fee-disposition.test.ts
```

Metrics:

- **net SOL PnL**: `(exit mark + SOL-realized fee proceeds + exit-swept fees −
  initial size − all costs) / fixture SOL price`. Idle wallet tokens in the
  legacy arm are reported separately and excluded from net SOL PnL because
  that arm never realizes them.
- **fee retention**: gross fees kept after claim + conversion + swap-tx costs.
- **fee efficiency**: share of gross fees compounded, converted to SOL/quote or
  swept at exit (idle tokens count as zero).
- **costs**: claim tx, conversion swap cost, conversion swap tx, compound gas,
  entry overhead and exit swap/tx/harvest costs, split per category.
- **drawdown**: maximum peak-to-trough of equity (position mark + realized SOL
  + idle fee tokens) over the fixture timeline.
- **turnover/day**: (claims + compounds + conversions) / position-days.

## PASS/FAIL thresholds

The harness evaluates these thresholds per arm and lane
(`FEE_REALIZATION_THRESHOLDS` in `engine/fee-realization-ab.ts`):

**`accumulate_sol` vs legacy `claim_to_wallet`** — PASS only when all hold:

- fee efficiency gain ≥ 10 percentage points;
- net SOL PnL delta ≥ $0;
- realization (claim + conversion + swap-tx) costs ≤ 25% of gross fees;
- drawdown worsening ≤ 2.0 percentage points;
- turnover ≤ 180 actions/day.

**`default` vs `accumulate_sol`** — PASS only when the fallback matches within:

- |net SOL PnL delta| ≤ $0.01;
- |fee efficiency delta| ≤ 0.1 percentage point.

**`auto_compound` vs `accumulate_sol`** — PASS only when all hold:

- net SOL PnL delta ≥ −$0.01 (compounding must not lose money after costs);
- drawdown worsening ≤ 3.0 percentage points;
- turnover ≤ 180 actions/day;
- negative-exposure compounds = 0 (the derived yield gate must never compound
  a negative fee-rate + exposure sum).

`claim_to_wallet` is always a REFERENCE row.

## Deterministic fixture readout

Produced by `bun run fee-realization-ab` on the fixed fixtures (not live paper
evidence). Absolute net SOL PnL is negative on the small fixtures because
entry/exit swap costs dominate; the arm deltas, fee efficiency and idle-token
split are the signal.

| arm | lane | gross fees | net SOL PnL | fee retention | fee efficiency | claim/swap/conv costs | compound costs | drawdown | turnover/day | idle tokens | compounds | conversions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claim_to_wallet | normal | $0.9589 | -0.166322 SOL | 98.3% | 0.0% | $0.0160 | $0.0000 | 3.89% | 48.00 | $0.9589 | 0 | 0 |
| claim_to_wallet | runner | $0.9989 | -0.128856 SOL | 99.0% | 0.0% | $0.0100 | $0.0000 | 17.63% | 68.57 | $0.9989 | 0 | 0 |
| claim_to_wallet | hot | $0.4971 | -0.009760 SOL | 98.6% | 8.7% | $0.0070 | $0.0000 | 2.33% | 84.00 | $0.4538 | 0 | 0 |
| default | normal | $0.9589 | -0.160356 SOL | 91.7% | 100.0% | $0.0799 | $0.0000 | 3.89% | 96.00 | $0.0000 | 0 | 16 |
| default | runner | $0.9989 | -0.122597 SOL | 93.0% | 100.0% | $0.0699 | $0.0000 | 17.63% | 137.14 | $0.0000 | 0 | 10 |
| default | hot | $0.4971 | -0.006933 SOL | 92.6% | 100.0% | $0.0367 | $0.0000 | 2.33% | 168.00 | $0.0000 | 0 | 7 |
| auto_compound | normal | $0.9590 | -0.160186 SOL | 95.3% | 100.0% | $0.0454 | $0.0090 | 3.89% | 60.00 | $0.0000 | 2 | 8 |
| auto_compound | runner | $1.0004 | -0.122413 SOL | 97.5% | 100.0% | $0.0248 | $0.0180 | 17.70% | 96.00 | $0.0000 | 4 | 3 |
| auto_compound | hot | $0.4978 | -0.006872 SOL | 96.4% | 100.0% | $0.0180 | $0.0090 | 2.33% | 120.00 | $0.0000 | 2 | 3 |
| accumulate_sol | normal | $0.9589 | -0.160356 SOL | 91.7% | 100.0% | $0.0799 | $0.0000 | 3.89% | 96.00 | $0.0000 | 0 | 16 |
| accumulate_sol | runner | $0.9989 | -0.122597 SOL | 93.0% | 100.0% | $0.0699 | $0.0000 | 17.63% | 137.14 | $0.0000 | 0 | 10 |
| accumulate_sol | hot | $0.4971 | -0.006933 SOL | 92.6% | 100.0% | $0.0367 | $0.0000 | 2.33% | 168.00 | $0.0000 | 0 | 7 |

Fixture verdicts: `accumulate_sol`, `default` and `auto_compound` PASS on all
three lanes; `claim_to_wallet` is REFERENCE. The fixture result validates the
mechanism and the threshold logic only — it does not establish live
expectancy.

## Live paper protocol before promoting defaults

The deterministic harness cannot replace a real paper run:

1. Run one paper instance per arm with the same watchlist/universe, snapshot
   cadence and duration, changing only `AUTO_COMPOUND_FEES` /
   `FEE_DESTINATION`. The four named tuned profiles no longer exist; use a
   user-owned profile outside the repo.
2. Avoid the two traps from the issue triage:
   - Claim cadence starts at entry (`FEE_CLAIM_INTERVAL_MS` is the ceiling,
     and the derived cadence can still be short). Run long enough that
     positions cross the claim interval, or use a shorter ceiling in the
     experiment, and verify the event stream contains periodic CLAIM rows
     plus `fee_accumulation` / COMPOUND / `fee_conversion_failure` rows.
   - Sweep `MIN_COMPOUND_FEES_USD` down to the measured fee-per-close if
     needed; otherwise arm `auto_compound` never reaches the compound gate and
     looks identical to `accumulate_sol` for an unrelated reason.
3. Measure the same metrics from `prism report --json` (closed ledger,
   `performance`, `feeDisposition`) plus `position_events`: net SOL PnL, fee
   retention/efficiency, claim/swap/compound costs, drawdown and turnover.
4. Apply the PASS/FAIL thresholds above to each lane's paper cohorts. Promote
   a profile/default change only after the live paper evidence clears them
   across normal/runner/hot lanes; until then keep bundled defaults unchanged.
   Paper mode cannot execute live swap/compound transactions, so live paper
   evidence still has to be complemented by the deterministic harness and
   measured on-chain claim/compound receipts before changing live defaults.
