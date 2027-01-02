/**
 * Measurement-only LP health KPIs: fee retention and round-trip (give-back)
 * rate over a closed-position cohort.
 *
 * Pure module (no IO, no Effect services, no decision authority). Both
 * `prism report --json` and `prism forensics --json` expose the same numbers
 * additively; nothing here can drive ENTER/EXIT, sizing, rotation or risk.
 *
 * ## Exact formulas
 *
 * Population: every close with a finite `realizedPnlUsd` is a **priced**
 * close; a null/non-finite realized PnL is **unpriced** (usually an
 * unpriceable withdrawal). Unpriced closes are counted and disclosed but
 * cannot enter either KPI (their economics are unknown, never assumed zero).
 *
 * - `grossFeesUsd` = Σ finite `claimedFeesUsd` over PRICED closes. Swap fees
 *   only: farm rewards are excluded so this stays fee-pure and comparable to
 *   the fee-APR / `unclampedFeeRetentionPct` family. A non-positive sum makes
 *   the ratio unknown.
 * - `netRealizedPnlUsd` = Σ priced realized PnL (the numerator).
 * - `feeRetentionRatio` = `netRealizedPnlUsd / grossFeesUsd`; null when
 *   `grossFeesUsd <= 0` (never divide by zero, never fabricate a ratio).
 *   This is the true net-of-price-give-back fee retention: 1.0 means the
 *   strategy kept every gross fee dollar; the market baseline for a typical
 *   concentrated LP is ~0.18 (fees survive, most of the rest is given back to
 *   IL/price moves/costs).
 * - A **round-trip** close is a priced close where the position EARNED fee or
 *   reward income (`claimedFeesUsd + claimedRewardsUsd > 0`) and still ended
 *   net negative (`realizedPnlUsd < 0`): fees were booked, then fully given
 *   back into a net loss. Closes that never earned income are ordinary losses,
 *   not round trips; net-flat closes are not losses.
 * - `roundtripRate` = `roundtripCloses / pricedCloses`; null when the cohort
 *   has no priced closes.
 *
 * `realizedPnlUsd` is already net of modeled close costs and entry overhead in
 * the ledger (the both-legs-or-NULL identity), so both KPIs inherit that
 * convention instead of re-deriving costs.
 *
 * The intra-hold price peak is deliberately not modeled: the ledger stores no
 * tick-level mark path, so "exited above entry then gave back" is measured by
 * the observable signature (positive fee/reward income on a net-loss close),
 * never by a fabricated mark.
 */

/** One closed position's KPI inputs. Null = measured/unknown, never assumed 0. */
export interface LpHealthCloseInput {
  /** Ledger realized PnL (USD, net of modeled costs); null when unpriced. */
  readonly realizedPnlUsd: number | null;
  /** Lifetime claimed swap fees (USD); null when the column/read is unavailable. */
  readonly claimedFeesUsd: number | null;
  /** Lifetime claimed farm rewards (USD); null when unavailable. */
  readonly claimedRewardsUsd?: number | null;
}

export interface LpHealthKpis {
  /** `netRealizedPnlUsd / grossFeesUsd`; null when gross fees are not positive. */
  readonly feeRetentionRatio: number | null;
  /** `roundtripCloses / pricedCloses`; null when there are no priced closes. */
  readonly roundtripRate: number | null;
  /** Priced closes with positive fee/reward income that still ended net negative. */
  readonly roundtripCloses: number;
  /** Closes with a finite realized PnL (both KPI populations). */
  readonly pricedCloses: number;
  /** Closes with a null/non-finite realized PnL (disclosed, never assumed 0). */
  readonly unpricedCloses: number;
  /** Sum of claimed swap fees over priced closes (fee-pure; rewards excluded). */
  readonly grossFeesUsd: number;
  /** Sum of realized PnL over priced closes. */
  readonly netRealizedPnlUsd: number;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

function nonNegativeOrNull(value: number | null | undefined): number | null {
  const finite = finiteOrNull(value);
  return finite === null ? null : Math.max(0, finite);
}

/**
 * Compute the LP health KPIs for a closed cohort. A cohort with no priced
 * closes yields zero counts and null ratios (honest unknown, never 0/0).
 */
export function computeLpHealthKpis(closes: ReadonlyArray<LpHealthCloseInput>): LpHealthKpis {
  let pricedCloses = 0;
  let unpricedCloses = 0;
  let grossFeesUsd = 0;
  let netRealizedPnlUsd = 0;
  let roundtripCloses = 0;

  for (const close of closes) {
    const realized = finiteOrNull(close.realizedPnlUsd);
    if (realized === null) {
      unpricedCloses += 1;
      continue;
    }
    pricedCloses += 1;
    netRealizedPnlUsd += realized;
    const fees = nonNegativeOrNull(close.claimedFeesUsd) ?? 0;
    const rewards = nonNegativeOrNull(close.claimedRewardsUsd) ?? 0;
    grossFeesUsd += fees;
    if (realized < 0 && fees + rewards > 0) roundtripCloses += 1;
  }

  return {
    feeRetentionRatio: grossFeesUsd > 0 ? netRealizedPnlUsd / grossFeesUsd : null,
    roundtripRate: pricedCloses > 0 ? roundtripCloses / pricedCloses : null,
    roundtripCloses,
    pricedCloses,
    unpricedCloses,
    grossFeesUsd,
    netRealizedPnlUsd,
  };
}
