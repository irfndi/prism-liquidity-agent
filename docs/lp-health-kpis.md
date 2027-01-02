# LP health KPIs (measurement only)

`engine/lp-health-kpis.ts` computes two closed-cohort diagnostics and both
`prism report --json` and `prism forensics --json` expose them additively.
Nothing here has ENTER/EXIT, sizing, rotation, risk or settlement authority —
the KPIs are evidence, never decision inputs.

## Fields

| Surface | Field | Type |
| --- | --- | --- |
| `prism report --json` | `performance.feeRetentionRatio` | number \| null |
| `prism report --json` | `performance.roundtripRate` | number \| null |
| `prism report --json` | `performance.roundtripTrades` | integer |
| `prism forensics --json` | `lpHealth.feeRetentionRatio` | number \| null |
| `prism forensics --json` | `lpHealth.roundtripRate` | number \| null |
| `prism forensics --json` | `lpHealth` (counts, `grossFeesUsd`, `netRealizedPnlUsd`) | object |

All report fields are **optional** in the frozen harness envelope
(`engine/harness-contracts.ts`), so pre-change payloads and the committed
golden fixtures still validate. The Blood `report` / `forensics` renderers
read named fields only; the additive block never changes a rendered frame.

## Exact formulas

Population: a **priced** close is a closed position with a finite
`realized_pnl_usd`; a null/non-finite realized PnL is **unpriced** (usually an
unpriceable withdrawal, e.g. a collapsed/rugged pool). Unpriced closes are
counted (`unpricedCloses`) and disclosed, never treated as zero PnL.

- `grossFeesUsd` = Σ finite `cumulative_fees_claimed_usd` over priced closes.
  Swap fees only: claimed farm rewards are excluded so the denominator stays
  fee-pure and comparable to fee APR / `unclampedFeeRetentionPct`.
- `netRealizedPnlUsd` = Σ priced `realized_pnl_usd` (already net of modeled
  close costs and entry overhead).
- `feeRetentionRatio = netRealizedPnlUsd / grossFeesUsd`; **null** when
  `grossFeesUsd <= 0` (never divide by zero, never fabricate a ratio). This is
  true net-of-price-give-back fee retention: `1.0` keeps every gross fee
  dollar; the market baseline for concentrated LP is ~`0.18`.
- A **round-trip** close is a priced close with
  `cumulative_fees_claimed_usd + cumulative_rewards_claimed_usd > 0` **and**
  `realized_pnl_usd < 0`: fee/reward income was booked, then fully given back
  into a net loss. A fee-less loss is an ordinary loss, not a round trip.
- `roundtripRate = roundtripCloses / pricedCloses`; null when there are no
  priced closes.

The intra-hold price peak is not modeled: the ledger stores no tick-level mark
path, so the give-back signature is measured from observable close fields,
never from a fabricated mark.

## Forensics cohort

`prism forensics` computes the KPIs over the same **economic** closed cohort
the attribution totals use (quarantined non-economic rows excluded), inside
the selected `--window` / `--all` range. Fee columns are read separately so
the Blood `forensics-ledger` transport document is unchanged; a pre-v17
ledger without the fee columns reports a null retention ratio (unknown, never
zero-filled).

## Backtest / audit-replay survivorship

Related measurement fixes in the same change:

- `prism backtest --json` retains every requested pool. Pools that cannot be
  replayed appear in `skippedPools` with `reason` (`db-missing`, `read-error`,
  `no-snapshots`) and `requested: true`; a top-level `survivorship` block
  reports requested/analyzed/skipped counts, `coverageRatio` and `complete`.
  Aggregate ROI / win rate / PF over `pools` are explicitly bounded by that
  coverage instead of silently excluding dead/collapsed pools.
- A position still open when a replay strip ends is marked to the final tick
  in `netPnlUsd` and disclosed as `openPositionAtEnd` /
  `openPositionMarkDeltaUsd`. It stays out of the realized-exit win-rate /
  profit-factor census by design.
- `prism audit-replay --json` adds `unpricedCount` /
  `unpricedDepositedUsd` per cohort and a `survivorship` block with
  `worstCaseNetPnlUsd`, `worstCaseWinRate` and `worstCaseProfitFactor`, which
  treat every unpriced close as a full-deposit loss
  (`unpricedWithoutDepositCount` names the rows whose loss bound is
  unknowable because no deposit was recorded).
