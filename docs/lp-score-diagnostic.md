# LP score diagnostic (`prism report`)

`engine/lp-score.ts` computes an internal, deterministic five-dimension LP score
diagnostic over the local SQLite ledger. It mirrors the facts Fabriq publishes
(weights, closed-position eligibility, currency toggle, coverage/evidence) so
operators can see why a Fabriq card looks the way it does. It is **not** an
official Fabriq score (`official: false`, `modelVersion: "prism-lp-diagnostic-v2"`),
and it has **no trading, risk-gate, sizing, or System One authority**.

## What is documented vs inferred

Mirrored facts (from Fabriq's public LP-score docs):

- 0–100 absolute score, weighted: `profit_earned` 30%, `capital_efficiency` 20%,
  `fee_efficiency` 20%, `consistency` 15%, `loss_control` 15%.
- Closed positions only by default, ≥ $10 known deposits, complete history and
  prices, valued in the requested currency (`usd` or `sol`).
- Neutral result within 0.01% of deposits gets half win credit.
- PnL includes withdrawals, claimed fees, claimed rewards, current value and
  unclaimed fees/rewards minus deposits; network fees are excluded on Fabriq,
  while Prism net PnL includes modeled costs (entry overhead, slippage, gas).
- Fabriq excludes pools under its quality policy (one token Jupiter-verified
  and the other organic score > 30) and reports
  `excluded_ineligible` / `excluded_unverifiable_quality`.

Heuristic v2 curves (Fabriq does not publish exact formulas; confidence is
`heuristic`):

| Dimension | v2 input and curve |
| --- | --- |
| `profit_earned` | `100 · (1 − e^(−grossProfit / reference))`, reference $100 / 1 SOL. Positive gross profit (sum of winning closes) keeps partial credit in net-negative months. |
| `capital_efficiency` | Same saturating curve over `grossProfit / capitalAtWork · 100`, reference 10%. `capitalAtWork` is the time-weighted average deposits in the scoring window; rows without open timestamps fall back to total deposits. |
| `fee_efficiency` | `100 · retainedFees / (fees + positive non-fee profit)`, where `retainedFees = max(0, fees + min(liquidityPnl, 0))`. Rewards-only or IL-erased fees score 0; fees surviving a small IL drag get partial credit. |
| `consistency` | `100 · raw^0.45` where `raw = 0.6 · winRate + 0.2 · poolEvenness + 0.2 · dayEvenness` (neutral half credit, normalized Herfindahl evenness across positive pools/days). |
| `loss_control` | `100 · e^(−worstDepthPct / 3.5)` where `worstDepthPct` is the larger of worst single loss and realized drawdown as a percentage of total deposits. |

Calibration profile `fabriq-snapshot-2026-12-21` records the external anchors in
the report block (`calibration.anchors` / `calibration.notes`):

- External manual Fabriq snapshot (USD, month-to-date): score 44; profit 1,
  capital 48, fee 49, consistency 83, loss 78. Fabriq showed partial credit
  where Prism v1 zeroed profit/capital/fee on a net-negative month.
- Prism v1 on the same ledger: score 23.67; consistency 65.81 and loss 91.97.
  The concave consistency curve maps 65.81 to ~82.8; the 3.5% loss-depth
  reference maps a ~0.84% worst depth (91.97 v1) to ~78.8.
- A public Fabriq example (~60–62 overall; profit ~19–21, capital ~87,
  fee ~58–63, consistency ~86) is kept as a secondary sanity anchor.

These curves remain heuristics: re-calibrate against imported snapshots before
treating deltas as formula error. Prism's ledger includes modeled close costs
that Fabriq excludes, and coverage cohorts can differ.

## Lever report (what moves each dimension)

`prism report` also emits `lpScore.levers.{usd,sol}` — an additive, read-only,
explicitly non-official audit of the five curves:

- **Gap basis.** Missing points are measured against the latest external Fabriq
  snapshot (`lpScore.levers.*.externalSnapshot`: 2026-12-23, total 24/100 —
  profit <0.01, capital 8, fee 1, consistency 76, loss 73) and the public
  healthy-LP example (profit ~20, capital 87, fee ~60.5, consistency 86, loss
  78), NOT against Prism's own curve alone. The two disagree on this ledger
  (Prism's v2 capital-efficiency curve saturates at 100 because its denominator
  is window capital-at-work, while Fabriq reports 8 for the same account), and
  the external number is what the score is actually judged by. A
  cross-implementation gap is a direction-and-magnitude proxy: Fabriq does not
  publish its curves.
- **Sensitivity.** `pointsPerDriverUnit` is the exact derivative of the Prism
  v2 curve (weighted by the Fabriq dimension weight) evaluated at the level
  Fabriq reports, so it cannot drift from the score it claims to move, and a
  curve that saturates at 100 while Fabriq reads 8 does not flatten the lever.
  `driver.requiredForBenchmark` inverts the same curve at the target score.
- **Backlog.** Ranked items name real config keys / gates / lanes
  (`FEE_DECAY_EXIT_*`, `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES`,
  `MAX_ENTRY_SIZE_PCT`, `MIN_ENTRY_SIZE_USD`, `TRAILING_STOP_PCT`,
  `LAUNCH_EXIT_DRAWDOWN_PCT`, `ENTRY_VOLUME_AUTH_MIN`,
  `MARKET_SCAN_MIN_FEE_APR`, `SETTLEMENT_MAX_IMPACT_PCT`, …) and label every
  item `measured`, `heuristic` or `speculative`; `expectedPoints` is null
  whenever the input delta is not measurable, never guessed. Nothing in the
  engine reads this block: it changes no trading behaviour.

## Coverage, active scope, and policy coverage

- **Closed-only default.** `scope: "closed-only"` is the Fabriq-documented
  scope. Open positions are counted in `coverage.excludedOpen` and summarized
  in `activeScope` (positions, pools, deposited/current value, claimed
  fees/rewards, unrealized PnL in USD and SOL) but never silently folded into
  the score.
- **Open-inclusive diagnostic.** `prism report --lp-include-open` switches to
  `scope: "closed-plus-open-diagnostic"`, sets `coverage.includedOpen`, and
  values open rows as `currentValueUsd + cumulative claimed fees + rewards −
  depositedUsd` as of the report `toMs`. Unclaimed fees/rewards are not
  persisted per row and stay excluded; open rows without a current mark are
  excluded. SOL open values use the row's entry SOL price for the mark and
  exact event-time per-flow SOL claims when recorded (migration v52), falling
  back explicitly to USD/SOL conversion for legacy rows — unknown SOL is never
  zero-filled.
- **Local coverage vs Fabriq policy coverage.** `prism report` always includes
  `policyCoverage: { estimated: false, status: "unavailable", rule,
  excludedIneligible: null, excludedUnverifiableQuality: null, note }`.
  Prism does not persist per-position Jupiter verification / organic-score
  snapshots, so Fabriq policy exclusions cannot be estimated locally. Import a
  snapshot to compare its policy counters with Prism's local ledger coverage.
- **Honest exclusions.** Live rows closed on/after the 2026-08-09 rent epoch
  without measured entry overhead are excluded as rent-unaccounted; unknown or
  non-positive deposits count as incomplete (only a known positive deposit under
  $10 is dust); >25% untrustworthy cohort holds status at `provisional`.
- **Qualifying profit.** `evidence.qualifyingProfitThreshold` exposes Fabriq's
  $100 / 1 SOL 30-day comparison floor and `qualifyingProfitMet` reports whether
  net PnL reaches it. It is diagnostic only and never gates status or trading.

## Manual Fabriq snapshot import

No network, payment, scraping, or wallet addresses are used. Save a consented
API response or manually transcribed card as a local JSON or CSV fixture and
pass it to `prism report`:

```bash
prism report --fabriq-snapshot fabriq-2026-12-21.json
prism report --json --fabriq-snapshot fabriq-2026-12-21.json
prism report --json --lp-include-open --fabriq-snapshot fabriq-2026-12-21.json
```

The comparison is attached as `lpScore.snapshotComparisons` (additive to the
frozen report envelope): per-snapshot Prism score/dimensions/metrics/coverage/
evidence, `scoreDelta`, `dimensionDeltas`, `periodComparison.overlaps`,
`coverageComparison` (local coverage, snapshot coverage, policy note),
`activeScopeComparison`, and explanatory `notes`. Multiple dated snapshots
(single JSON object, JSON array, `{ "snapshots": [...] }`, or multi-row CSV)
produce multiple comparisons so calibration drift across fixtures is visible
run to run. Nothing is persisted; fixtures stay operator-owned local files.

### JSON fields

All fields are optional except `currency` (`"usd"` or `"sol"`). Both snake_case
API names and camelCase aliases are accepted; dimensions may be an object of
numbers or `{score|value|dimensionScore}` objects, or a list of
`{name|key|dimension, score|value|dimensionScore}` items.

```json
{
  "source": "fabriq-manual-2026-12-21",
  "captured_at": "2026-12-21T10:00:00Z",
  "period": { "from": "2026-12-01", "to": "2026-12-21", "label": "this-month-utc" },
  "currency": "usd",
  "status": "ready",
  "model_version": "lp-v9",
  "score": 44,
  "dimensions": {
    "profit_earned": 1,
    "capital_efficiency": 48,
    "fee_efficiency": 49,
    "consistency": 83,
    "loss_control": 78
  },
  "coverage": {
    "positions_scored": 24,
    "excluded_incomplete": 0,
    "excluded_unverifiable_quality": 0,
    "excluded_ineligible": 3,
    "excluded_dust": 2,
    "excluded_empty": 0
  },
  "active_positions": {
    "positions": 1,
    "pools": 1,
    "deposited_usd": 50.04,
    "current_value_usd": 50.32,
    "withdrawn_usd": 0,
    "claimed_fees_usd": 0,
    "pending_fees_usd": 0
  },
  "notes": "manual transcription; no wallet address"
}
```

Also accepted: `evidence`, `profitability`, `fee_breakdown`, `from`/`to`/
`fromMs`/`toMs`, `periodLabel`, and `officialScore`/`lpScore` aliases. Dates may
be ISO timestamps or `YYYY-MM-DD` (end dates include the full UTC day).

### CSV format

First non-empty, non-`#` row is a header; each following row is one snapshot.
Columns match the JSON names above in snake_case or camelCase; nested fields
use either dotted names (`dimensions.profit_earned`,
`active_positions.deposited_usd`) or the documented short aliases. A common
flat header:

```csv
currency,source,capturedAt,from,to,score,modelVersion,profit_earned,capital_efficiency,fee_efficiency,consistency,loss_control,positions_scored,excluded_incomplete,excluded_unverifiable_quality,excluded_ineligible,active_positions,active_pools,active_deposited_usd,active_current_value_usd
usd,fabriq-csv,2026-12-21,2026-12-01,2026-12-21,44,lp-v9,1,48,49,83,78,24,0,0,3,1,1,50.04,50.32
```

Empty cells, `n/a`, and `null` parse as unknown (`null`); a non-numeric value in
a numeric column or a missing/unknown `currency` fails the report command with
a validation error. Cells are comma-split without embedded-comma quoting
support (manual fixtures only).

## Known limitations and follow-ups

- Fabriq quality-policy cohort parity needs a per-position token-quality
  snapshot (Jupiter verified + organic score/proxy) before Prism can estimate
  `excluded_ineligible` / `excluded_unverifiable_quality`; until then
  `policyCoverage` stays honestly `unavailable`.
- SOL-denominated expectancy/ranking objectives are not changed here; the
  diagnostic consumes exact event-time per-flow SOL legs from migration v52
  where present. Any SOL objective/gate change requires paper calibration.
- Chain-evidence ledger cleanup/adoption improves Prism's net ledger coverage
  versus Meteora/Fabriq gross scope; recalibrate curves only after that cleanup
  and with dated external snapshots.
- `bench/lp-score.test.ts` and `bench/lp-score-calibration.test.ts` pin the
  curves, scope semantics, snapshot parsing, comparison math, and CLI integration
  with sanitized fixtures (no live network).
