---
"prism-liquidity-agent": patch
---

feat(measurement): expose LP health KPIs and close the backtest/audit-replay survivorship gap.

Strictly measurement/reporting: no ENTER/EXIT, sizing, rotation, risk or
settlement behavior changes.

- **LP health KPIs.** `prism report --json` now adds optional
  `performance.feeRetentionRatio` / `performance.roundtripRate`
  (+ `roundtripTrades`) and `prism forensics --json` adds a top-level
  `lpHealth` block. Both use the new pure `engine/lp-health-kpis.ts`:
  `feeRetentionRatio = Σ realized / Σ claimed swap fees` over priced closes
  (null when gross fees are not positive; rewards stay out of the fee-pure
  denominator — the market baseline is ~0.18); `roundtripRate = round-trip
  closes / priced closes`, where a round-trip close earned fee/reward income
  and still ended net negative (fees fully given back). Unpriced closes are
  counted and disclosed, never assumed to be zero PnL. The frozen report
  envelope gains optional fields only, and the Blood `report`/`forensics`
  frames ignore the additive document fields.
- **Backtest survivorship.** A requested replay pool with no snapshots (a
  dead/collapsed/rugged pool) used to return `null` and silently vanish from
  `prism backtest --json`. Every requested pool is now retained: unreplayable
  pools appear in `skippedPools` with `requested: true` and an explicit reason
  (`db-missing` / `read-error` / `no-snapshots`), and the report carries an
  additive `survivorship` block (requested/analyzed/skipped counts,
  `coverageRatio`, `complete`, and a disclosure note) so aggregate ROI / win
  rate / PF can never pretend to cover a universe it dropped. Reading replay
  thresholds no longer creates a missing ledger as a side effect.
- **End-of-strip mark.** A position still open when the replay strip ends is
  now marked to the final tick in `finalValueUsd` / `netPnlUsd` instead of
  being left at its booked size (which silently omitted a collapsed pool's
  last mark-down). It is disclosed as `openPositionAtEnd` +
  `openPositionMarkDeltaUsd` and deliberately stays out of the realized-exit
  win-rate/profit-factor census.
- **Audit-replay survivorship.** `prism audit-replay --json` now adds
  `unpricedCount` / `unpricedDepositedUsd` to each cohort and a `survivorship`
  block with `worstCaseNetPnlUsd` / `worstCaseWinRate` /
  `worstCaseProfitFactor`, treating every unpriced close as a full-deposit
  loss and counting unpriced-without-deposit rows separately. A collapsed pool
  whose withdrawal could not be priced can no longer improve measured
  fidelity by disappearing from the cohort.

Tests: new `bench/lp-health-kpis.test.ts`,
`bench/backtest-survivorship.test.ts`, `bench/audit-replay-survivorship.test.ts`
(E2E CLI runs writing artifacts under `bench/tmp-e2e/`), plus the updated
seeded backtest golden whose open-position mark is now included.
