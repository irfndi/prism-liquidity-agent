# Small-book capital/fee efficiency (#590)

This document records the small-book economics implementation, the
deterministic offline experiment, its PASS/FAIL thresholds, and the operator
recommendation. The issue's live-DB evidence table (≈$127 book, $1.19–$1.27
average entry overhead, normal-lane losses, profitable $40–60 bucket) is
**context only** — none of it is read at runtime or embedded as a trading
input.

No live config default was changed by this work. The bundled profiles and
risk/safety gates are untouched.

## What shipped

### 1. Idle capital is SOL-aware (lane already removed)

The issue's original premise (`readIdleCapitalUsd()` returning only USDC) was
already fixed in #675, and the idle-redeploy lane was subsequently removed in
#806 after a 15-minute arm produced 49 lane rows and zero dispatches. This
change does **not** resurrect the removed lane or its retired config keys.

The pure SOL-aware idle-capital valuation now lives in
`engine/book-economics.ts` (`computeIdleCapitalUsd` /
`computeIdleCapitalBreakdown`) and is tested plus consumed by the experiment
harness:

- live: USDC at par + priced SPL holdings + free native SOL (native balance
  minus `SOL_GAS_RESERVE_LAMPORTS`, reusing `freeEntrySolLamports`, or the
  remaining SOL-funded cycle budget) priced at the live SOL price;
- unknown/missing/non-positive prices contribute 0 (fail closed, never a
  fabricated USD figure);
- paper mode keeps the paper cash ledger path unchanged.

`prism status` already reports SOL-inclusive wallet equity and capital deployed
% (`capitalEfficiency.deploymentPct`), so no live sizing path was changed.

### 2. Refundable rent vs sunk entry cost

`engine/book-economics.ts` (`decomposeEntryOverhead` /
`decomposeEntryOverheadFromEvents`) decomposes entry overhead from
`position_events` ENTER/EXIT metadata without touching realized PnL or
`prism audit-pnl`:

- **Paper metadata** carries the exact split: refundable `rentLockUsd` /
  `rentLockRefundUsd`, sunk `entrySwapCostUsd`, `entryTxGasUsd`,
  `entryPriorityFeeUsd`; decomposition is `complete: true` when all resolve.
- **Live metadata** separates prep-swap slippage/fees (`prepCostUsd`, or
  summed `prepReceipts`) from the adapter SOL delta
  (`adapterOverheadUsd`, which bundles refundable rent + entry tx + wSOL wrap).
  Without an explicit rent field the adapter portion stays
  `unallocatedOverheadUsd` and `complete: false` — the helper never guesses a
  rent split. If explicit rent is present it completes the split.
- **Legacy rows** degrade to `position_only` (stored total as unallocated) or
  `unmeasured` (all null); zero/negative/non-finite legacy overheads are
  unknown, never fabricated zeros.

`prism report --json` now adds per-ticket-bucket columns
`avgRefundableRentUsd`, `avgSunkEntryCostUsd`,
`avgUnallocatedEntryOverheadUsd`, and `overheadDecompositionCompleteTrades`.
The decomposition is reporting-only: the realized identity
`finalValue + fees + rewards − basis` is unchanged.

### 3. Honest min-viable-book doctor warning

`cli/lib/doctor-book.ts` adds the `min-viable-book` doctor check (warn, never
fail; registered in `cli/doctor.ts`):

- `fixedOverheadUsd` = measured average `entry_overhead_usd` from the local
  ledger (7d closed rows, all-time fallback), else the conservative default
  $1.27 from the #590 evidence (includes refundable rent, so it is an upper
  bound on sunk drag).
- Required ticket = `max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD,
  fixedOverhead / 5%)` — fixed overhead must be at most 5% of a ticket.
- Min viable book = required ticket / `min(MAX_ENTRY_SIZE_PCT,
  MAX_PER_POOL_ALLOCATION_PCT, ENTRY_SIZE_WALLET_FRACTION)` (the binding
  equity-scaled cap), or the required ticket when all caps are off.
- Live equity comes from the local DB's last `cycle_health` heartbeat wallet
  balance plus open-position marks; paper mode uses `PAPER_PORTFOLIO_USD`.
  Unknown config/equity fails open with a pass and a note.
- Warns when equity is below the floor or when the configured bounds can never
  reach the required ticket (static cap too low, or `MIN_ENTRY_SIZE_PCT`
  above every equity cap). It never changes trading behavior.

### 4. Fee-efficiency reporting

`engine/report-book-economics.ts` + `engine/report-analytics.ts` add an
additive `feeEfficiency` report block (and per-lane / per-ticket-bucket fields
on the existing performance/cohort rows):

- `capitalDeployedPct`: average deployed capital / stored book equity × 100
  (null when equity is unknown);
- `grossFeeYieldOnDeployedPct`: claimed fees / deployed capital × 100;
- `netAfterCostPnlUsd` / `netAfterCostPnlPct`: realized PnL net of booked
  costs (explicit alias of existing `netRealizedPnlUsd`) and its return on
  deployed capital, overall, per lane, and per ticket-size bucket.

Existing JSON fields and parsers stay intact (new fields are additive/optional
in the envelope contract); `prism report` prints a concise fee-efficiency line
after the Blood frame. `prism status` already surfaces capital deployed % via
`capitalEfficiency.deploymentPct`.

### 5. Deterministic offline experiment

- Pure simulator: `engine/book-economics-experiment.ts`
  (`runSmallBookEconomicsExperiment`).
- CLI readout: `scripts/small-book-economics.ts` via
  `bun run small-book-economics` (add `--json` for machine output).
- Fixed fixture set: $127 book, 3 slots, SOL $60, 224 opportunities over ~7d
  (149 normal / 75 launch-runner) with varied deterministic spacing, measured
  fee APRs, in-range shares and mark moves. No network, wallet, clock, or env
  reads (`generatedAtMs: null`).
- Production pure functions drive sizing (`engine/entry-sizing.ts`), entry
  overhead, exit shortfall/chunking and PnL decomposition
  (`engine/execution-reality.ts`), CLMM marks (`engine/pnl.ts`), and the
  SOL-aware idle-capital helper (`engine/book-economics.ts`). Refundable rent
  is cash-locked and returned at close; only non-refundable entry costs and
  exit swap/shortfall/gas debit PnL. Hold arms assume linear in-range fee
  accrual; fees are swept at exit under the default compound destination.

PASS/FAIL thresholds (in `engine/book-economics-experiment.ts`):

- net-after-cost PnL ≥ $0;
- max drawdown ≤ 20%;
- average deployment ≥ 40%;
- max single-ticket share ≤ 40% (concentration risk cap matching the default
  `MAX_PER_POOL_ALLOCATION_PCT`).

## Deterministic readout

Produced by `bun run small-book-economics` on the fixed fixture set (not live
paper evidence):

| arm | trades (normal/runner; skips) | tickets | gross fees | net after cost | fee yield | avg deployment | max drawdown | max ticket share | idle redeploys | verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| baseline | 187 (149n/38r; 0 min, 37 slots, 0 cash) | $5262.49 | $16.45 | -$55.83 (-1.1%) | 0.3% | 72.7% | 43.8% | 40.0% | 0 | FAIL |
| floor_15 | 187 (149n/38r; 0 min, 37 slots, 0 cash) | $5262.49 | $16.45 | -$55.83 (-1.1%) | 0.3% | 72.7% | 43.8% | 40.0% | 0 | FAIL |
| floor_25 | 125 (99n/26r; 99 min, 0 slots, 0 cash) | $4954.92 | $15.60 | -$52.39 (-1.1%) | 0.3% | 66.8% | 41.2% | 40.0% | 0 | FAIL |
| floor_35 | 89 (71n/18r; 135 min, 0 slots, 0 cash) | $3789.12 | $11.73 | -$40.01 (-1.1%) | 0.3% | 49.9% | 31.4% | 40.0% | 0 | FAIL |
| slot_aware_floor_10 | 125 (99n/26r; 0 min, 0 slots, 99 cash) | $4162.30 | $13.10 | -$44.07 (-1.1%) | 0.3% | 53.4% | 34.6% | 33.0% | 0 | FAIL |
| slot_aware_floor_25 | 125 (99n/26r; 12 min, 0 slots, 87 cash) | $4162.30 | $13.10 | -$44.07 (-1.1%) | 0.3% | 53.4% | 34.6% | 33.0% | 0 | FAIL |
| slot_aware_floor_35 | 98 (78n/20r; 107 min, 0 slots, 19 cash) | $3786.53 | $11.77 | -$40.02 (-1.1%) | 0.3% | 48.9% | 31.4% | 40.0% | 0 | FAIL |
| maxpct_0.5 | 125 (99n/26r; 99 min, 0 slots, 0 cash) | $4954.92 | $15.60 | -$52.39 (-1.1%) | 0.3% | 66.8% | 41.2% | 40.0% | 0 | FAIL |
| maxpct_0.6 | 125 (99n/26r; 99 min, 0 slots, 0 cash) | $4954.92 | $15.60 | -$52.39 (-1.1%) | 0.3% | 66.8% | 41.2% | 40.0% | 0 | FAIL |
| maxpct_0.6_alloc_0.6 | 125 (99n/26r; 99 min, 0 slots, 0 cash) | $5258.50 | $16.79 | -$55.37 (-1.1%) | 0.3% | 72.2% | 43.5% | 60.0% | 0 | FAIL |
| hold_1h | 207 (138n/69r; 17 min, 0 slots, 0 cash) | $6467.07 | $11.99 | -$64.92 (-1.0%) | 0.2% | 44.2% | 51.0% | 40.0% | 0 | FAIL |
| hold_4h | 76 (38n/38r; 0 min, 0 slots, 148 cash) | $3179.23 | $26.90 | $5.07 (0.2%) | 0.8% | 59.1% | 0.4% | 33.0% | 0 | PASS |
| idle_off | 113 (75n/38r; 0 min, 111 slots, 0 cash) | $4040.32 | $25.73 | -$11.56 (-0.3%) | 0.6% | 80.0% | 9.6% | 40.0% | 0 | FAIL |
| idle_usdc_only | 113 (75n/38r; 0 min, 111 slots, 0 cash) | $4040.32 | $25.73 | -$11.56 (-0.3%) | 0.6% | 80.0% | 9.6% | 40.0% | 0 | FAIL |
| idle_sol_aware | 224 (149n/75r; 0 min, 206 slots, 0 cash) | $6722.70 | $50.37 | -$43.22 (-0.6%) | 0.7% | 86.3% | 34.2% | 40.0% | 206 | FAIL |

## Readout and recommendation

- **Ticket floor**: $15 is inert on this fixture (sizing skips below $25 or
  lands above it); $25/$35 skip min-ticket entries and reduce churn, losses
  and drawdown, but do not reach net-positive on their own. Slot-aware sizing
  cuts max ticket share from 40% to 33% and improves drawdown/losses versus
  the wallet-fraction baseline.
- **`MAX_ENTRY_SIZE_PCT`**: raising it 0.4 → 0.5/0.6 alone is inert while
  `MAX_PER_POOL_ALLOCATION_PCT` at 0.4 binds (identical trades/net to the $25
  wallet-fraction arm). Raising both to 0.6 lifts concentration to 60% of
  equity (fails the 40% risk threshold) and worsens net PnL and drawdown.
- **Hold horizon**: 4h holds amortize round-trip swap/shortfall costs over
  more fee accrual and are the only arm clearing all thresholds on the fixed
  fixture (net +$5.07, drawdown 0.4%, deployment 59.1%). 1h churns 207 trades
  and loses $64.92 with 51% drawdown. This is fixture-model evidence only.
- **Idle redeploy**: the SOL-aware idle-capital arm redeploys 206 queued
  candidates and lifts deployment to 86.3%, but also adds churn/losses and
  raises drawdown to 34.2% (>20% threshold). USDC-only idle capital sees $0 on
  a SOL-funded wallet (identical to idle-off). Keep idle redeploy removed/off;
  it is not a free deployment win.
- **Dominant drag**: the full-cost model charges round-trip swap/shortfall
  costs that exceed fee accrual on most short holds; ticket size alone does
  not fix small-book profitability.

**Operator recommendation (no defaults changed):** keep the conservative
shipped defaults and do not raise `MAX_ENTRY_SIZE_PCT` or
`MAX_PER_POOL_ALLOCATION_PCT` above 0.4. If tuning is desired, test on a real
paper profile first: `MIN_ENTRY_SIZE_USD=25` (or a slot-aware sizing mode),
a longer hold horizon via `EXPECTED_PROFIT_HOLDING_MS` with a matching
`EXPECTED_PROFIT_MIN_NET_USD` calibration, and keep idle redeploy disabled.
The doctor `min-viable-book` warning is the advisory signal for books below
the conservative floor, not a trading gate.

## Verification

- `bun run test -- bench/book-economics.test.ts bench/doctor-book.test.ts bench/report-fee-efficiency.test.ts bench/small-book-economics.test.ts`
- `bun run small-book-economics` (deterministic; `--json` supported)
- Related suites: `bench/pnl*.test.ts`, `bench/report*.test.ts`,
  `bench/v08-report.test.ts`, `bench/harness-envelopes-golden.test.ts`,
  `bench/e2e-backtest.test.ts`.
