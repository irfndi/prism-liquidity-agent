/**
 * Single owner for closed-trade outcome arithmetic (win rate, priced counts,
 * gross profit/loss). Every surface — CLI portfolio evidence, report
 * analytics, the companion harness read model and deploy-epoch regression —
 * must use these helpers so the same ledger yields the same numbers.
 *
 * Win rate is wins / priced trades: unpriced (NULL/non-finite) closes are
 * skipped, and exactly-zero (flat) priced closes stay in the denominator as
 * neutrals. Integer-exact flat closes are not wins and not losses.
 */
export interface ClosedTradeOutcomeRow {
  readonly realizedPnlUsd: number | null | undefined;
}

export interface ClosedTradeOutcomeSummary {
  readonly totalRows: number;
  readonly pricedTrades: number;
  readonly unpricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly neutrals: number;
  readonly grossProfitUsd: number;
  readonly grossLossUsd: number;
  readonly netRealizedPnlUsd: number | null;
  readonly winRatePct: number | null;
}

export function closedWinRatePct(wins: number, pricedTrades: number): number | null {
  return pricedTrades > 0 ? (wins / pricedTrades) * 100 : null;
}

export function summarizeClosedTradeOutcomes(
  rows: ReadonlyArray<ClosedTradeOutcomeRow>,
): ClosedTradeOutcomeSummary {
  let pricedTrades = 0;
  let wins = 0;
  let losses = 0;
  let neutrals = 0;
  let grossProfitUsd = 0;
  let grossLossUsd = 0;
  let netRealizedPnlUsd = 0;
  for (const row of rows) {
    const pnl = row.realizedPnlUsd;
    if (pnl === null || pnl === undefined || !Number.isFinite(pnl)) continue;
    pricedTrades += 1;
    netRealizedPnlUsd += pnl;
    if (pnl > 0) {
      wins += 1;
      grossProfitUsd += pnl;
    } else if (pnl < 0) {
      losses += 1;
      grossLossUsd += Math.abs(pnl);
    } else {
      neutrals += 1;
    }
  }
  return {
    totalRows: rows.length,
    pricedTrades,
    unpricedTrades: rows.length - pricedTrades,
    wins,
    losses,
    neutrals,
    grossProfitUsd,
    grossLossUsd,
    netRealizedPnlUsd: pricedTrades > 0 ? netRealizedPnlUsd : null,
    winRatePct: closedWinRatePct(wins, pricedTrades),
  };
}
