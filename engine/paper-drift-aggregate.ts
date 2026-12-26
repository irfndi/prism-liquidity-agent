/**
 * Pure paper-vs-live realism drift aggregation.
 *
 * Compares normalized paper and live closed-position ledgers over matched pools
 * and fails closed: unmatched pools, empty cohorts and unmeasured fields stay
 * `null` (unknown) and are never fabricated as zero. The report is read-only
 * calibration evidence; nothing here mutates config or execution policy.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;

const MAX_REPORT_POOLS = 50;
/** Verdict sample floor: fewer matched pools is never enough evidence. */
const MIN_MATCHED_POOLS = 5;
/** Verdict sample floor: fewer priced/closed trades per side is never enough. */
const MIN_CLOSES_PER_SIDE = 10;
/** Matched average-return gap treated as calibrated, in percentage points. */
const CALIBRATED_RETURN_TOLERANCE_PP = 1;
/** Win-rate gap used only when no comparable average return exists. */
const CALIBRATED_WIN_RATE_TOLERANCE_PP = 5;
/** Paper-fill advantage treated as realism drift, in percentage points. */
const CALIBRATED_FILL_RATE_TOLERANCE_PP = 5;
/** Live-over-paper overhead gap treated as realism drift, in basis points of capital. */
const CALIBRATED_OVERHEAD_TOLERANCE_BPS = 25;
/** DLMM Pro low-liquidity realism warning threshold. */
const LOW_TVL_THRESHOLD_USD = 20_000;

export interface PaperDriftWindow {
  /** 0 = all history. */
  readonly windowMs: number;
  readonly cutoff: number;
  readonly now: number;
}

export interface PaperDriftDecisionRow {
  readonly poolAddress: string;
  readonly executed: boolean;
}

export interface PaperDriftPositionRow {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly tokenXSymbol: string | null;
  readonly tokenYSymbol: string | null;
  readonly openedAtMs: number | null;
  readonly closedAtMs: number | null;
  readonly depositedUsd: number | null;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  readonly cumulativeFeesClaimedUsd: number | null;
  /**
   * Role-comparable execution overhead: live measured `entry_overhead_usd`
   * plus confirmed settlement `execution_cost_usd`; paper EXIT metadata
   * `modeledCostsUsd`. NULL = unmeasured, never 0.
   */
  readonly overheadUsd: number | null;
  readonly entryOverheadUsd: number | null;
  readonly settlementExecutionCostUsd: number | null;
  readonly modeledCostsUsd: number | null;
  readonly priorityFeeUsd: number | null;
  readonly slippageShortfallUsd: number | null;
  /** Ledger quarantine reason (non-economic row); excluded from every cohort. */
  readonly quarantineReason: string | null;
}

export interface PaperDriftDlmmProRow {
  readonly positionId: string;
  readonly pairName: string | null;
  readonly closedAtMs: number;
  readonly realizedPnlUsd: number | null;
  readonly entryTvlUsd: number | null;
}

export interface PaperDriftSideInput {
  readonly enterDecisions: ReadonlyArray<PaperDriftDecisionRow>;
  readonly positions: ReadonlyArray<PaperDriftPositionRow>;
}

interface PaperDriftSideStats {
  /** Economic closes only (quarantined rows are counted separately). */
  readonly closes: number;
  readonly quarantinedCloses: number;
  readonly pricedCloses: number;
  readonly unpricedCount: number;
  readonly wins: number;
  readonly winRate: number | null;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  readonly pricedSolCloses: number;
  readonly unpricedSolCount: number;
  readonly avgPnlUsd: number | null;
  /** Mean per-trade return on deposited capital, in percent. */
  readonly avgPnlPct: number | null;
  /** Aggregate priced PnL over the same-return cohort, in percent. */
  readonly returnOnCapitalPct: number | null;
  readonly avgDepositedUsd: number | null;
  readonly avgHoldHours: number | null;
  readonly holdSampleCloses: number;
  readonly feesUsd: number | null;
  readonly feeBasisUsd: number | null;
  readonly feeYieldPct: number | null;
  readonly feeSampleCloses: number;
  readonly overheadUsd: number | null;
  readonly overheadBasisUsd: number | null;
  readonly overheadPercentOfCapital: number | null;
  readonly overheadPerTradeUsd: number | null;
  readonly overheadSampleCloses: number;
  readonly nullOverheadCount: number;
  readonly entryOverheadUsd: number | null;
  readonly entryOverheadCloses: number;
  readonly settlementExecutionCostUsd: number | null;
  readonly settlementCostCloses: number;
  readonly modeledCostsUsd: number | null;
  readonly modeledCostsCloses: number;
  readonly priorityFeeUsd: number | null;
  readonly priorityFeeCloses: number;
  readonly slippageShortfallUsd: number | null;
  readonly slippageShortfallCloses: number;
  readonly enterAttempts: number;
  readonly enterExecuted: number;
  readonly fillRate: number | null;
}

interface PaperDriftDelta {
  readonly winRateDeltaPp: number | null;
  readonly avgPnlPctDeltaPp: number | null;
  readonly feeYieldBiasRatio: number | null;
  readonly overheadDragUsdPerTrade: number | null;
  readonly overheadGapBps: number | null;
  readonly netPnlSolDelta: number | null;
  readonly fillRateDeltaPp: number | null;
  readonly feeAccrualErrorUsd: number | null;
  readonly feeAccrualErrorPct: number | null;
  readonly slippageShortfallDriftUsd: number | null;
  readonly priorityFeeDragUsd: number | null;
}

interface PaperDriftComparison {
  readonly paper: PaperDriftSideStats;
  readonly live: PaperDriftSideStats;
  readonly drift: PaperDriftDelta;
}

interface PaperDriftPoolRow {
  readonly poolAddress: string;
  readonly pair: string | null;
  readonly paperTrades: number;
  readonly liveTrades: number;
  readonly paperPricedCloses: number;
  readonly livePricedCloses: number;
  readonly paperWinRate: number | null;
  readonly liveWinRate: number | null;
  readonly paperAvgPnlPct: number | null;
  readonly liveAvgPnlPct: number | null;
  readonly paperFeeYieldPct: number | null;
  readonly liveFeeYieldPct: number | null;
  readonly paperRealizedPnlUsd: number | null;
  readonly liveRealizedPnlUsd: number | null;
  readonly paperOverheadPerTradeUsd: number | null;
  readonly liveOverheadPerTradeUsd: number | null;
  readonly winRateDeltaPp: number | null;
  readonly avgPnlPctDeltaPp: number | null;
  readonly feeYieldBiasRatio: number | null;
}

interface PaperDriftDlmmProSummary {
  readonly sampleSize: number;
  readonly pricedCloses: number;
  readonly unpricedCount: number;
  readonly wins: number;
  readonly winRate: number | null;
  readonly realizedPnlUsd: number | null;
  readonly avgEntryTvlUsd: number | null;
  readonly entryTvlSampleSize: number;
  readonly lowTvlCloses: number;
  readonly lowTvlSharePct: number | null;
  readonly lowTvlThresholdUsd: number;
}

interface PaperDriftVerdict {
  readonly status: "insufficient_sample" | "calibrated" | "paper_optimistic" | "paper_pessimistic";
  readonly reason: string;
  /**
   * Advisory only. The extra slippage/overhead haircut paper modeling should
   * apply before green-lighting a live change; never written to config.
   */
  readonly recommendedBufferBps: number | null;
  readonly returnGapBps: number | null;
  readonly overheadGapBps: number | null;
  readonly thresholds: {
    readonly minMatchedPools: number;
    readonly minClosesPerSide: number;
    readonly calibratedReturnTolerancePp: number;
    readonly calibratedWinRateTolerancePp: number;
    readonly calibratedFillRateTolerancePp: number;
    readonly calibratedOverheadToleranceBps: number;
    readonly lowTvlUsd: number;
  };
}

export interface PaperDriftReport {
  readonly schemaVersion: 1;
  readonly kind: "paper-live-realism-drift";
  readonly generatedAt: number;
  /** 0 = all history. */
  readonly windowMs: number;
  readonly windowDays: number;
  readonly matchedPoolCount: number;
  /** Matched-cohort drift summaries (same values as `matched.drift`). */
  readonly winRateDeltaPp: number | null;
  readonly avgPnlPctDeltaPp: number | null;
  readonly feeYieldBiasRatio: number | null;
  readonly overheadDragUsdPerTrade: number | null;
  readonly paperOnlyPoolCount: number;
  readonly liveOnlyPoolCount: number;
  readonly paperOnlyPools: ReadonlyArray<string>;
  readonly liveOnlyPools: ReadonlyArray<string>;
  readonly overall: PaperDriftComparison;
  readonly matched: PaperDriftComparison;
  readonly verdict: PaperDriftVerdict;
  readonly pools: ReadonlyArray<PaperDriftPoolRow>;
  readonly truncatedPools: number;
  readonly dlmmPro: PaperDriftDlmmProSummary | null;
}

export function resolveWindow(options: {
  readonly all?: boolean | undefined;
  readonly windowDays?: number | undefined;
  readonly now?: number | undefined;
}): PaperDriftWindow {
  const now = options.now ?? Date.now();
  const windowMs =
    options.all === true ? 0 : Math.max(1, Math.trunc(options.windowDays ?? 7)) * DAY_MS;
  return { windowMs, cutoff: windowMs > 0 ? now - windowMs : 0, now };
}

export function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

export function nonNegativeOrNull(value: number | null | undefined): number | null {
  const finite = finiteOrNull(value);
  return finite !== null && finite >= 0 ? finite : null;
}

function average(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  let total = 0;
  for (const value of values) total += value;
  return Number.isFinite(total) ? total / values.length : null;
}

function subtractOrNull(paper: number | null, live: number | null): number | null {
  return paper !== null && live !== null ? paper - live : null;
}

function ratioOrNull(numerator: number | null, denominator: number | null): number | null {
  if (numerator === null || denominator === null || !(denominator > 0)) return null;
  return numerator / denominator;
}

function percentOf(numerator: number | null, denominator: number | null): number | null {
  const ratio = ratioOrNull(numerator, denominator);
  return ratio === null ? null : ratio * 100;
}

// oxlint-disable-next-line complexity -- one fold over independent PnL, fee, overhead and fill cohorts.
function buildSideStats(
  positions: ReadonlyArray<PaperDriftPositionRow>,
  decisions: ReadonlyArray<PaperDriftDecisionRow>,
): PaperDriftSideStats {
  let closes = 0;
  let quarantinedCloses = 0;
  let pricedCloses = 0;
  let unpricedCount = 0;
  let wins = 0;
  let realizedSum = 0;
  let solSum = 0;
  let pricedSolCloses = 0;
  let unpricedSolCount = 0;
  let pnlPctSum = 0;
  let pnlPctCount = 0;
  let pnlBasisSum = 0;
  let pnlBasisPnl = 0;
  let holdSum = 0;
  let holdCount = 0;
  let feeSum = 0;
  let feeBasis = 0;
  let feeCount = 0;
  let overheadSum = 0;
  let overheadBasis = 0;
  let overheadBasisCost = 0;
  let overheadCount = 0;
  let nullOverheadCount = 0;
  let entryOverheadSum = 0;
  let entryOverheadCloses = 0;
  let settlementCostSum = 0;
  let settlementCostCloses = 0;
  let modeledCostsSum = 0;
  let modeledCostsCloses = 0;
  let priorityFeeSum = 0;
  let priorityFeeCloses = 0;
  let slippageSum = 0;
  let slippageCloses = 0;

  for (const row of positions) {
    if (row.quarantineReason !== null) {
      quarantinedCloses += 1;
      continue;
    }
    closes += 1;
    const realized = finiteOrNull(row.realizedPnlUsd);
    const deposited = finiteOrNull(row.depositedUsd);
    if (realized === null) {
      unpricedCount += 1;
    } else {
      pricedCloses += 1;
      realizedSum += realized;
      if (realized > 0) wins += 1;
      if (deposited !== null && deposited > 0) {
        pnlPctSum += (realized / deposited) * 100;
        pnlPctCount += 1;
        pnlBasisSum += deposited;
        pnlBasisPnl += realized;
      }
    }

    const sol = finiteOrNull(row.realizedPnlSol);
    if (sol === null) {
      unpricedSolCount += 1;
    } else {
      pricedSolCloses += 1;
      solSum += sol;
    }

    if (
      row.openedAtMs !== null &&
      row.closedAtMs !== null &&
      Number.isFinite(row.openedAtMs) &&
      Number.isFinite(row.closedAtMs) &&
      row.closedAtMs >= row.openedAtMs
    ) {
      holdSum += (row.closedAtMs - row.openedAtMs) / 3_600_000;
      holdCount += 1;
    }

    const fees = finiteOrNull(row.cumulativeFeesClaimedUsd);
    if (fees !== null && deposited !== null && deposited > 0) {
      feeSum += fees;
      feeBasis += deposited;
      feeCount += 1;
    }

    const overhead = nonNegativeOrNull(row.overheadUsd);
    if (overhead === null) {
      nullOverheadCount += 1;
    } else {
      overheadSum += overhead;
      overheadCount += 1;
      if (deposited !== null && deposited > 0) {
        overheadBasis += deposited;
        overheadBasisCost += overhead;
      }
    }

    const entryOverhead = nonNegativeOrNull(row.entryOverheadUsd);
    if (entryOverhead !== null) {
      entryOverheadSum += entryOverhead;
      entryOverheadCloses += 1;
    }
    const settlementCost = nonNegativeOrNull(row.settlementExecutionCostUsd);
    if (settlementCost !== null) {
      settlementCostSum += settlementCost;
      settlementCostCloses += 1;
    }
    const modeledCosts = nonNegativeOrNull(row.modeledCostsUsd);
    if (modeledCosts !== null) {
      modeledCostsSum += modeledCosts;
      modeledCostsCloses += 1;
    }
    const priorityFee = nonNegativeOrNull(row.priorityFeeUsd);
    if (priorityFee !== null) {
      priorityFeeSum += priorityFee;
      priorityFeeCloses += 1;
    }
    const slippage = nonNegativeOrNull(row.slippageShortfallUsd);
    if (slippage !== null) {
      slippageSum += slippage;
      slippageCloses += 1;
    }
  }

  const enterAttempts = decisions.length;
  const enterExecuted = decisions.filter((decision) => decision.executed).length;
  return {
    closes,
    quarantinedCloses,
    pricedCloses,
    unpricedCount,
    wins,
    winRate: pricedCloses > 0 ? wins / pricedCloses : null,
    realizedPnlUsd: pricedCloses > 0 ? realizedSum : null,
    realizedPnlSol: pricedSolCloses > 0 ? solSum : null,
    pricedSolCloses,
    unpricedSolCount,
    avgPnlUsd: pricedCloses > 0 ? realizedSum / pricedCloses : null,
    avgPnlPct: pnlPctCount > 0 ? pnlPctSum / pnlPctCount : null,
    returnOnCapitalPct: pnlBasisSum > 0 ? (pnlBasisPnl / pnlBasisSum) * 100 : null,
    avgDepositedUsd: pnlPctCount > 0 ? pnlBasisSum / pnlPctCount : null,
    avgHoldHours: holdCount > 0 ? holdSum / holdCount : null,
    holdSampleCloses: holdCount,
    feesUsd: feeCount > 0 ? feeSum : null,
    feeBasisUsd: feeBasis > 0 ? feeBasis : null,
    feeYieldPct: feeBasis > 0 ? (feeSum / feeBasis) * 100 : null,
    feeSampleCloses: feeCount,
    overheadUsd: overheadCount > 0 ? overheadSum : null,
    overheadBasisUsd: overheadBasis > 0 ? overheadBasis : null,
    overheadPercentOfCapital: overheadBasis > 0 ? (overheadBasisCost / overheadBasis) * 100 : null,
    overheadPerTradeUsd: overheadCount > 0 ? overheadSum / overheadCount : null,
    overheadSampleCloses: overheadCount,
    nullOverheadCount,
    entryOverheadUsd: entryOverheadCloses > 0 ? entryOverheadSum : null,
    entryOverheadCloses,
    settlementExecutionCostUsd: settlementCostCloses > 0 ? settlementCostSum : null,
    settlementCostCloses,
    modeledCostsUsd: modeledCostsCloses > 0 ? modeledCostsSum : null,
    modeledCostsCloses,
    priorityFeeUsd: priorityFeeCloses > 0 ? priorityFeeSum : null,
    priorityFeeCloses,
    slippageShortfallUsd: slippageCloses > 0 ? slippageSum : null,
    slippageShortfallCloses: slippageCloses,
    enterAttempts,
    enterExecuted,
    fillRate: enterAttempts > 0 ? enterExecuted / enterAttempts : null,
  };
}

function overheadGapBps(paper: PaperDriftSideStats, live: PaperDriftSideStats): number | null {
  if (paper.overheadPerTradeUsd === null || live.overheadPerTradeUsd === null) return null;
  const deposits = [paper.avgDepositedUsd, live.avgDepositedUsd].filter(
    (value): value is number => value !== null && value > 0,
  );
  const basis = average(deposits);
  if (basis === null || !(basis > 0)) return null;
  const gap = ((live.overheadPerTradeUsd - paper.overheadPerTradeUsd) / basis) * 10_000;
  return Number.isFinite(gap) ? gap : null;
}

function buildDrift(paper: PaperDriftSideStats, live: PaperDriftSideStats): PaperDriftDelta {
  return {
    winRateDeltaPp:
      paper.winRate !== null && live.winRate !== null ? (paper.winRate - live.winRate) * 100 : null,
    avgPnlPctDeltaPp:
      paper.avgPnlPct !== null && live.avgPnlPct !== null ? paper.avgPnlPct - live.avgPnlPct : null,
    feeYieldBiasRatio:
      paper.feeYieldPct !== null && live.feeYieldPct !== null && live.feeYieldPct > 0
        ? paper.feeYieldPct / live.feeYieldPct
        : null,
    overheadDragUsdPerTrade: subtractOrNull(paper.overheadPerTradeUsd, live.overheadPerTradeUsd),
    overheadGapBps: overheadGapBps(paper, live),
    netPnlSolDelta: subtractOrNull(paper.realizedPnlSol, live.realizedPnlSol),
    fillRateDeltaPp:
      paper.fillRate !== null && live.fillRate !== null
        ? (paper.fillRate - live.fillRate) * 100
        : null,
    feeAccrualErrorUsd: subtractOrNull(paper.feesUsd, live.feesUsd),
    feeAccrualErrorPct: percentOf(subtractOrNull(paper.feesUsd, live.feesUsd), live.feesUsd),
    slippageShortfallDriftUsd: subtractOrNull(
      paper.slippageShortfallUsd,
      live.settlementExecutionCostUsd,
    ),
    priorityFeeDragUsd: subtractOrNull(paper.priorityFeeUsd, live.priorityFeeUsd),
  };
}

function buildComparison(
  paperPositions: ReadonlyArray<PaperDriftPositionRow>,
  paperDecisions: ReadonlyArray<PaperDriftDecisionRow>,
  livePositions: ReadonlyArray<PaperDriftPositionRow>,
  liveDecisions: ReadonlyArray<PaperDriftDecisionRow>,
): PaperDriftComparison {
  const paper = buildSideStats(paperPositions, paperDecisions);
  const live = buildSideStats(livePositions, liveDecisions);
  return { paper, live, drift: buildDrift(paper, live) };
}

function groupByPool(
  rows: ReadonlyArray<PaperDriftPositionRow>,
): Map<string, PaperDriftPositionRow[]> {
  const grouped = new Map<string, PaperDriftPositionRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.poolAddress) ?? [];
    list.push(row);
    grouped.set(row.poolAddress, list);
  }
  return grouped;
}

function groupDecisionsByPool(
  rows: ReadonlyArray<PaperDriftDecisionRow>,
): Map<string, PaperDriftDecisionRow[]> {
  const grouped = new Map<string, PaperDriftDecisionRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.poolAddress) ?? [];
    list.push(row);
    grouped.set(row.poolAddress, list);
  }
  return grouped;
}

function economicPools(rows: ReadonlyArray<PaperDriftPositionRow>): Set<string> {
  const pools = new Set<string>();
  for (const row of rows) {
    if (row.quarantineReason === null) pools.add(row.poolAddress);
  }
  return pools;
}

function sortedIntersection(
  paperPools: ReadonlySet<string>,
  livePools: ReadonlySet<string>,
): string[] {
  return [...paperPools].filter((pool) => livePools.has(pool)).sort();
}

function poolPairLabel(rows: ReadonlyArray<PaperDriftPositionRow>): string | null {
  for (const row of rows) {
    if (row.tokenXSymbol !== null && row.tokenYSymbol !== null) {
      return `${row.tokenXSymbol}/${row.tokenYSymbol}`;
    }
    if (row.tokenXSymbol !== null) return row.tokenXSymbol;
    if (row.tokenYSymbol !== null) return row.tokenYSymbol;
  }
  return null;
}

function buildPoolRow(
  poolAddress: string,
  paperRows: ReadonlyArray<PaperDriftPositionRow>,
  paperDecisions: ReadonlyArray<PaperDriftDecisionRow>,
  liveRows: ReadonlyArray<PaperDriftPositionRow>,
  liveDecisions: ReadonlyArray<PaperDriftDecisionRow>,
): PaperDriftPoolRow {
  const paper = buildSideStats(paperRows, paperDecisions);
  const live = buildSideStats(liveRows, liveDecisions);
  const drift = buildDrift(paper, live);
  return {
    poolAddress,
    pair: poolPairLabel(paperRows) ?? poolPairLabel(liveRows),
    paperTrades: paper.closes,
    liveTrades: live.closes,
    paperPricedCloses: paper.pricedCloses,
    livePricedCloses: live.pricedCloses,
    paperWinRate: paper.winRate,
    liveWinRate: live.winRate,
    paperAvgPnlPct: paper.avgPnlPct,
    liveAvgPnlPct: live.avgPnlPct,
    paperFeeYieldPct: paper.feeYieldPct,
    liveFeeYieldPct: live.feeYieldPct,
    paperRealizedPnlUsd: paper.realizedPnlUsd,
    liveRealizedPnlUsd: live.realizedPnlUsd,
    paperOverheadPerTradeUsd: paper.overheadPerTradeUsd,
    liveOverheadPerTradeUsd: live.overheadPerTradeUsd,
    winRateDeltaPp: drift.winRateDeltaPp,
    avgPnlPctDeltaPp: drift.avgPnlPctDeltaPp,
    feeYieldBiasRatio: drift.feeYieldBiasRatio,
  };
}

function insufficientVerdict(reason: string): PaperDriftVerdict {
  return {
    status: "insufficient_sample",
    reason,
    recommendedBufferBps: null,
    returnGapBps: null,
    overheadGapBps: null,
    thresholds: {
      minMatchedPools: MIN_MATCHED_POOLS,
      minClosesPerSide: MIN_CLOSES_PER_SIDE,
      calibratedReturnTolerancePp: CALIBRATED_RETURN_TOLERANCE_PP,
      calibratedWinRateTolerancePp: CALIBRATED_WIN_RATE_TOLERANCE_PP,
      calibratedFillRateTolerancePp: CALIBRATED_FILL_RATE_TOLERANCE_PP,
      calibratedOverheadToleranceBps: CALIBRATED_OVERHEAD_TOLERANCE_BPS,
      lowTvlUsd: LOW_TVL_THRESHOLD_USD,
    },
  };
}

// oxlint-disable-next-line complexity -- ordered verdict thresholds across return, win, overhead and fill gaps.
function classifyVerdict(
  matchedPoolCount: number,
  matched: PaperDriftComparison,
): PaperDriftVerdict {
  if (matchedPoolCount < MIN_MATCHED_POOLS) {
    return insufficientVerdict(
      `Matched pool sample is ${matchedPoolCount}; at least ${MIN_MATCHED_POOLS} pools need paper and live closes in the window.`,
    );
  }
  if (
    matched.paper.closes < MIN_CLOSES_PER_SIDE ||
    matched.live.closes < MIN_CLOSES_PER_SIDE ||
    matched.paper.pricedCloses < MIN_CLOSES_PER_SIDE ||
    matched.live.pricedCloses < MIN_CLOSES_PER_SIDE
  ) {
    return insufficientVerdict(
      `Matched close sample is paper ${matched.paper.pricedCloses}/${matched.paper.closes} priced / live ${matched.live.pricedCloses}/${matched.live.closes} priced; at least ${MIN_CLOSES_PER_SIDE} economic closes (and ${MIN_CLOSES_PER_SIDE} priced) per side are required.`,
    );
  }
  const returnGap = matched.drift.avgPnlPctDeltaPp;
  const winRateGap = matched.drift.winRateDeltaPp;
  if (returnGap === null && winRateGap === null) {
    return insufficientVerdict(
      "Matched closes have no comparable priced PnL; realism drift cannot be judged.",
    );
  }

  const overheadGap = matched.drift.overheadGapBps;
  const fillGap = matched.drift.fillRateDeltaPp;
  let status: PaperDriftVerdict["status"] = "calibrated";
  if (returnGap !== null && returnGap > CALIBRATED_RETURN_TOLERANCE_PP) {
    status = "paper_optimistic";
  } else if (returnGap !== null && returnGap < -CALIBRATED_RETURN_TOLERANCE_PP) {
    status = "paper_pessimistic";
  } else if (
    returnGap === null &&
    winRateGap !== null &&
    winRateGap > CALIBRATED_WIN_RATE_TOLERANCE_PP
  ) {
    status = "paper_optimistic";
  } else if (
    returnGap === null &&
    winRateGap !== null &&
    winRateGap < -CALIBRATED_WIN_RATE_TOLERANCE_PP
  ) {
    status = "paper_pessimistic";
  } else if (overheadGap !== null && overheadGap > CALIBRATED_OVERHEAD_TOLERANCE_BPS) {
    status = "paper_optimistic";
  } else if (overheadGap !== null && overheadGap < -CALIBRATED_OVERHEAD_TOLERANCE_BPS) {
    status = "paper_pessimistic";
  } else if (fillGap !== null && fillGap > CALIBRATED_FILL_RATE_TOLERANCE_PP) {
    status = "paper_optimistic";
  } else if (fillGap !== null && fillGap < -CALIBRATED_FILL_RATE_TOLERANCE_PP) {
    status = "paper_pessimistic";
  }

  const returnGapBps = returnGap === null ? null : returnGap * 100;
  const recommendedBufferBps =
    status === "paper_optimistic"
      ? Math.max(0, Math.ceil(Math.max(returnGapBps ?? 0, overheadGap ?? 0)))
      : 0;
  return {
    status,
    reason: verdictReason(status, returnGap, winRateGap, overheadGap, fillGap),
    recommendedBufferBps,
    returnGapBps,
    overheadGapBps: overheadGap,
    thresholds: {
      minMatchedPools: MIN_MATCHED_POOLS,
      minClosesPerSide: MIN_CLOSES_PER_SIDE,
      calibratedReturnTolerancePp: CALIBRATED_RETURN_TOLERANCE_PP,
      calibratedWinRateTolerancePp: CALIBRATED_WIN_RATE_TOLERANCE_PP,
      calibratedFillRateTolerancePp: CALIBRATED_FILL_RATE_TOLERANCE_PP,
      calibratedOverheadToleranceBps: CALIBRATED_OVERHEAD_TOLERANCE_BPS,
      lowTvlUsd: LOW_TVL_THRESHOLD_USD,
    },
  };
}

// oxlint-disable-next-line complexity -- one explanation per verdict family.
function verdictReason(
  status: PaperDriftVerdict["status"],
  returnGap: number | null,
  winRateGap: number | null,
  overheadGap: number | null,
  fillGap: number | null,
): string {
  if (status === "paper_optimistic") {
    if (returnGap !== null && returnGap > CALIBRATED_RETURN_TOLERANCE_PP) {
      return `Paper matched return exceeds live by ${returnGap.toFixed(2)}pp (tolerance ${CALIBRATED_RETURN_TOLERANCE_PP}pp).`;
    }
    if (
      returnGap === null &&
      winRateGap !== null &&
      winRateGap > CALIBRATED_WIN_RATE_TOLERANCE_PP
    ) {
      return `Paper win rate exceeds live by ${winRateGap.toFixed(2)}pp.`;
    }
    if (overheadGap !== null && overheadGap > CALIBRATED_OVERHEAD_TOLERANCE_BPS) {
      return `Paper understates live execution overhead by ${overheadGap.toFixed(0)}bps of capital.`;
    }
    return `Paper fill rate exceeds live by ${(fillGap ?? 0).toFixed(2)}pp.`;
  }
  if (status === "paper_pessimistic") {
    if (returnGap !== null && returnGap < -CALIBRATED_RETURN_TOLERANCE_PP) {
      return `Paper matched return trails live by ${Math.abs(returnGap).toFixed(2)}pp (tolerance ${CALIBRATED_RETURN_TOLERANCE_PP}pp).`;
    }
    if (winRateGap !== null && winRateGap < -CALIBRATED_WIN_RATE_TOLERANCE_PP) {
      return `Paper win rate trails live by ${Math.abs(winRateGap).toFixed(2)}pp.`;
    }
    return "Paper models more cost or fewer fills than live.";
  }
  return `Paper and live matched metrics are within the calibration tolerances (return ±${CALIBRATED_RETURN_TOLERANCE_PP}pp, win rate ±${CALIBRATED_WIN_RATE_TOLERANCE_PP}pp, overhead ±${CALIBRATED_OVERHEAD_TOLERANCE_BPS}bps, fill rate ±${CALIBRATED_FILL_RATE_TOLERANCE_PP}pp).`;
}

// oxlint-disable-next-line complexity -- priced-PnL and TVL cohorts are independent passes.
function buildDlmmProSummary(
  rows: ReadonlyArray<PaperDriftDlmmProRow> | null | undefined,
): PaperDriftDlmmProSummary | null {
  if (rows === null || rows === undefined) return null;
  let pricedCloses = 0;
  let wins = 0;
  let realizedSum = 0;
  let tvlSum = 0;
  let tvlCount = 0;
  let lowTvlCloses = 0;
  for (const row of rows) {
    const realized = finiteOrNull(row.realizedPnlUsd);
    if (realized === null) {
      continue;
    }
    pricedCloses += 1;
    realizedSum += realized;
    if (realized > 0) wins += 1;
  }
  for (const row of rows) {
    const tvl = finiteOrNull(row.entryTvlUsd);
    if (tvl === null || tvl < 0) continue;
    tvlCount += 1;
    tvlSum += tvl;
    if (tvl < LOW_TVL_THRESHOLD_USD) lowTvlCloses += 1;
  }
  return {
    sampleSize: rows.length,
    pricedCloses,
    unpricedCount: rows.length - pricedCloses,
    wins,
    winRate: pricedCloses > 0 ? wins / pricedCloses : null,
    realizedPnlUsd: pricedCloses > 0 ? realizedSum : null,
    avgEntryTvlUsd: tvlCount > 0 ? tvlSum / tvlCount : null,
    entryTvlSampleSize: tvlCount,
    lowTvlCloses,
    lowTvlSharePct: tvlCount > 0 ? (lowTvlCloses / tvlCount) * 100 : null,
    lowTvlThresholdUsd: LOW_TVL_THRESHOLD_USD,
  };
}

/** Pure aggregation: compares matched pools across two normalized ledgers. */
export function buildPaperDriftReport(input: {
  readonly paper: PaperDriftSideInput;
  readonly live: PaperDriftSideInput;
  readonly dlmmProRows?: ReadonlyArray<PaperDriftDlmmProRow> | null | undefined;
  readonly window: PaperDriftWindow;
  readonly top?: number;
}): PaperDriftReport {
  const paperPools = economicPools(input.paper.positions);
  const livePools = economicPools(input.live.positions);
  const matched = sortedIntersection(paperPools, livePools);
  const matchedSet = new Set(matched);
  const paperOnly = [...paperPools].filter((pool) => !livePools.has(pool)).sort();
  const liveOnly = [...livePools].filter((pool) => !paperPools.has(pool)).sort();
  const paperPoolRows = groupByPool(input.paper.positions);
  const paperPoolDecisions = groupDecisionsByPool(input.paper.enterDecisions);
  const livePoolRows = groupByPool(input.live.positions);
  const livePoolDecisions = groupDecisionsByPool(input.live.enterDecisions);

  const overall = buildComparison(
    input.paper.positions,
    input.paper.enterDecisions,
    input.live.positions,
    input.live.enterDecisions,
  );
  const matchedRows = buildComparison(
    input.paper.positions.filter((row) => matchedSet.has(row.poolAddress)),
    input.paper.enterDecisions.filter((row) => matchedSet.has(row.poolAddress)),
    input.live.positions.filter((row) => matchedSet.has(row.poolAddress)),
    input.live.enterDecisions.filter((row) => matchedSet.has(row.poolAddress)),
  );
  const poolRows = matched.map((pool) =>
    buildPoolRow(
      pool,
      paperPoolRows.get(pool) ?? [],
      paperPoolDecisions.get(pool) ?? [],
      livePoolRows.get(pool) ?? [],
      livePoolDecisions.get(pool) ?? [],
    ),
  );
  const cap = Math.max(1, Math.min(MAX_REPORT_POOLS, Math.trunc(input.top ?? 20)));
  const visible = poolRows.slice(0, cap);
  return {
    schemaVersion: 1,
    kind: "paper-live-realism-drift",
    generatedAt: input.window.now,
    windowMs: input.window.windowMs,
    windowDays: input.window.windowMs > 0 ? Math.round(input.window.windowMs / DAY_MS) : 0,
    matchedPoolCount: matched.length,
    winRateDeltaPp: matchedRows.drift.winRateDeltaPp,
    avgPnlPctDeltaPp: matchedRows.drift.avgPnlPctDeltaPp,
    feeYieldBiasRatio: matchedRows.drift.feeYieldBiasRatio,
    overheadDragUsdPerTrade: matchedRows.drift.overheadDragUsdPerTrade,
    paperOnlyPoolCount: paperOnly.length,
    liveOnlyPoolCount: liveOnly.length,
    paperOnlyPools: paperOnly.slice(0, MAX_REPORT_POOLS),
    liveOnlyPools: liveOnly.slice(0, MAX_REPORT_POOLS),
    overall,
    matched: matchedRows,
    verdict: classifyVerdict(matched.length, matchedRows),
    pools: visible,
    truncatedPools: Math.max(0, poolRows.length - visible.length),
    dlmmPro: buildDlmmProSummary(input.dlmmProRows),
  };
}
