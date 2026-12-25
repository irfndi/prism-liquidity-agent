/**
 * Pure paper-vs-live realism drift aggregation.
 *
 * Compares normalized paper and live side ledgers over matched pools and
 * fails closed: unmatched pools, empty cohorts or unmeasured fields stay
 * `null` (unknown) and are never fabricated as zero.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REPORT_POOLS = 50;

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
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  readonly cumulativeFeesClaimedUsd: number | null;
  /** Paper EXIT metadata exitShortfallUsd (null = unmeasured/not paper). */
  readonly exitShortfallUsd: number | null;
  /** Paper EXIT metadata exitSlippageUsd (null = unmeasured/not paper). */
  readonly exitSlippageUsd: number | null;
  /** Paper ENTER/EXIT metadata entryPriorityFeeUsd. */
  readonly entryPriorityFeeUsd: number | null;
  /** Live ENTER metadata prepReceipts[].feeUsd sum (null = unmeasured). */
  readonly livePrepFeeUsd: number | null;
}

export interface PaperDriftSettlementJobRow {
  readonly poolAddress: string;
  readonly positionId: string;
  readonly confirmed: boolean;
  readonly executionCostUsd: number | null;
}

export interface PaperDriftSideInput {
  readonly enterDecisions: ReadonlyArray<PaperDriftDecisionRow>;
  readonly positions: ReadonlyArray<PaperDriftPositionRow>;
  readonly settlementJobs: ReadonlyArray<PaperDriftSettlementJobRow>;
}

interface PaperDriftPoolRow {
  readonly poolAddress: string;
  readonly paperEnterAttempts: number;
  readonly paperEnterExecuted: number;
  readonly liveEnterAttempts: number;
  readonly liveEnterExecuted: number;
  readonly paperFillRate: number | null;
  readonly liveFillRate: number | null;
  readonly fillRateDriftPctPoints: number | null;
  readonly paperFeesUsd: number | null;
  readonly liveFeesUsd: number | null;
  readonly feeAccrualErrorUsd: number | null;
  readonly feeAccrualErrorPct: number | null;
  readonly paperSlippageShortfallUsd: number | null;
  readonly liveSettlementSlippageShortfallUsd: number | null;
  readonly slippageShortfallDriftUsd: number | null;
  readonly paperPriorityFeeUsd: number | null;
  readonly livePriorityFeeUsd: number | null;
  readonly priorityFeeDragDriftUsd: number | null;
  readonly paperNetPnlSol: number | null;
  readonly liveNetPnlSol: number | null;
  readonly netPnlSolDrift: number | null;
  readonly paperClosedPositions: number;
  readonly liveClosedPositions: number;
}

interface PaperDriftCoverage {
  readonly fillRatePools: number;
  readonly feePools: number;
  readonly slippagePools: number;
  readonly priorityFeePools: number;
  readonly netSolPools: number;
}

interface PaperDriftTotals {
  readonly paperEnterAttempts: number;
  readonly paperEnterExecuted: number;
  readonly liveEnterAttempts: number;
  readonly liveEnterExecuted: number;
  readonly paperFillRate: number | null;
  readonly liveFillRate: number | null;
  readonly fillRateDriftPctPoints: number | null;
  readonly paperFeesUsd: number | null;
  readonly liveFeesUsd: number | null;
  readonly feeAccrualErrorUsd: number | null;
  readonly feeAccrualErrorPct: number | null;
  readonly paperSlippageShortfallUsd: number | null;
  readonly liveSettlementSlippageShortfallUsd: number | null;
  readonly slippageShortfallDriftUsd: number | null;
  readonly paperPriorityFeeUsd: number | null;
  readonly livePriorityFeeUsd: number | null;
  readonly priorityFeeDragDriftUsd: number | null;
  readonly paperNetPnlSol: number | null;
  readonly liveNetPnlSol: number | null;
  readonly netPnlSolDrift: number | null;
  readonly coverage: PaperDriftCoverage;
}

export interface PaperDriftReport {
  readonly kind: "paper-live-realism-drift";
  readonly version: 1;
  readonly generatedAt: number;
  readonly windowMs: number;
  readonly status: "ok" | "no-matched-pools";
  readonly reason: string | null;
  readonly matchedPoolCount: number;
  readonly paperOnlyPoolCount: number;
  readonly liveOnlyPoolCount: number;
  readonly paperOnlyPools: ReadonlyArray<string>;
  readonly liveOnlyPools: ReadonlyArray<string>;
  readonly truncatedPools: number;
  readonly totals: PaperDriftTotals;
  readonly pools: ReadonlyArray<PaperDriftPoolRow>;
}

export function resolveWindow(options: {
  readonly all?: boolean | undefined;
  readonly windowDays?: number | undefined;
  readonly now?: number | undefined;
}): PaperDriftWindow {
  const now = options.now ?? Date.now();
  const windowMs =
    options.all === true ? 0 : Math.max(1, Math.trunc(options.windowDays ?? 30)) * DAY_MS;
  return { windowMs, cutoff: windowMs > 0 ? now - windowMs : 0, now };
}

export function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

export function nonNegativeOrNull(value: number | null | undefined): number | null {
  const finite = finiteOrNull(value);
  return finite !== null && finite >= 0 ? finite : null;
}

function sumAllFiniteOrNull(values: ReadonlyArray<number | null>): number | null {
  if (values.length === 0) return null;
  let total = 0;
  for (const value of values) {
    const finite = finiteOrNull(value);
    if (finite === null) return null;
    total += finite;
  }
  return Number.isFinite(total) ? total : null;
}

function subtractOrNull(paper: number | null, live: number | null): number | null {
  return paper !== null && live !== null ? paper - live : null;
}

function fillRate(executed: number, attempts: number): number | null {
  return attempts > 0 ? executed / attempts : null;
}

function fillRateDrift(paper: number | null, live: number | null): number | null {
  return paper !== null && live !== null ? (live - paper) * 100 : null;
}

function poolDecisions(rows: ReadonlyArray<PaperDriftDecisionRow>, pool: string) {
  const relevant = rows.filter((row) => row.poolAddress === pool);
  const executed = relevant.filter((row) => row.executed).length;
  return { attempts: relevant.length, executed };
}

function groupPositionsByPool(
  rows: ReadonlyArray<PaperDriftPositionRow>,
): Map<string, ReadonlyArray<PaperDriftPositionRow>> {
  const grouped = new Map<string, PaperDriftPositionRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.poolAddress) ?? [];
    list.push(row);
    grouped.set(row.poolAddress, list);
  }
  return grouped;
}

function groupJobsByPool(
  rows: ReadonlyArray<PaperDriftSettlementJobRow>,
): Map<string, ReadonlyArray<PaperDriftSettlementJobRow>> {
  const grouped = new Map<string, PaperDriftSettlementJobRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.poolAddress) ?? [];
    list.push(row);
    grouped.set(row.poolAddress, list);
  }
  return grouped;
}

function decisionPools(rows: ReadonlyArray<PaperDriftDecisionRow>): Set<string> {
  return new Set(rows.map((row) => row.poolAddress));
}

function sidePoolSet(side: PaperDriftSideInput): Set<string> {
  const pools = decisionPools(side.enterDecisions);
  for (const row of side.positions) pools.add(row.poolAddress);
  for (const row of side.settlementJobs) pools.add(row.poolAddress);
  return pools;
}

function paperSlippageForPool(positions: ReadonlyArray<PaperDriftPositionRow>): number | null {
  if (positions.length === 0) return null;
  return sumAllFiniteOrNull(
    positions.map((row) => {
      const shortfall = nonNegativeOrNull(row.exitShortfallUsd);
      const slippage = nonNegativeOrNull(row.exitSlippageUsd);
      return shortfall !== null && slippage !== null ? shortfall + slippage : null;
    }),
  );
}

function liveSlippageForPool(jobs: ReadonlyArray<PaperDriftSettlementJobRow>): number | null {
  if (jobs.length === 0) return null;
  if (jobs.some((job) => !job.confirmed)) return null;
  return sumAllFiniteOrNull(jobs.map((job) => nonNegativeOrNull(job.executionCostUsd)));
}

function paperPriorityForPool(positions: ReadonlyArray<PaperDriftPositionRow>): number | null {
  if (positions.length === 0) return null;
  return sumAllFiniteOrNull(positions.map((row) => nonNegativeOrNull(row.entryPriorityFeeUsd)));
}

function livePriorityForPool(positions: ReadonlyArray<PaperDriftPositionRow>): number | null {
  if (positions.length === 0) return null;
  return sumAllFiniteOrNull(positions.map((row) => nonNegativeOrNull(row.livePrepFeeUsd)));
}

function feesForPool(positions: ReadonlyArray<PaperDriftPositionRow>): number | null {
  if (positions.length === 0) return null;
  return sumAllFiniteOrNull(
    positions.map((row) => nonNegativeOrNull(row.cumulativeFeesClaimedUsd)),
  );
}

function netSolForPool(positions: ReadonlyArray<PaperDriftPositionRow>): number | null {
  if (positions.length === 0) return null;
  return sumAllFiniteOrNull(positions.map((row) => finiteOrNull(row.realizedPnlSol)));
}

function feeErrorPct(paperFees: number | null, liveFees: number | null): number | null {
  if (paperFees === null || liveFees === null || !(liveFees > 0)) return null;
  return ((paperFees - liveFees) / liveFees) * 100;
}

interface PoolSides {
  readonly paperDecisions: { readonly attempts: number; readonly executed: number };
  readonly liveDecisions: { readonly attempts: number; readonly executed: number };
  readonly paperPositions: ReadonlyArray<PaperDriftPositionRow>;
  readonly livePositions: ReadonlyArray<PaperDriftPositionRow>;
  readonly liveJobs: ReadonlyArray<PaperDriftSettlementJobRow>;
}

function buildPoolRow(poolAddress: string, sides: PoolSides): PaperDriftPoolRow {
  const paperFill = fillRate(sides.paperDecisions.executed, sides.paperDecisions.attempts);
  const liveFill = fillRate(sides.liveDecisions.executed, sides.liveDecisions.attempts);
  const paperFees = feesForPool(sides.paperPositions);
  const liveFees = feesForPool(sides.livePositions);
  const paperSlippage = paperSlippageForPool(sides.paperPositions);
  const liveSlippage = liveSlippageForPool(sides.liveJobs);
  const paperPriority = paperPriorityForPool(sides.paperPositions);
  const livePriority = livePriorityForPool(sides.livePositions);
  const paperNetSol = netSolForPool(sides.paperPositions);
  const liveNetSol = netSolForPool(sides.livePositions);
  return {
    poolAddress,
    paperEnterAttempts: sides.paperDecisions.attempts,
    paperEnterExecuted: sides.paperDecisions.executed,
    liveEnterAttempts: sides.liveDecisions.attempts,
    liveEnterExecuted: sides.liveDecisions.executed,
    paperFillRate: paperFill,
    liveFillRate: liveFill,
    fillRateDriftPctPoints: fillRateDrift(paperFill, liveFill),
    paperFeesUsd: paperFees,
    liveFeesUsd: liveFees,
    feeAccrualErrorUsd: subtractOrNull(paperFees, liveFees),
    feeAccrualErrorPct: feeErrorPct(paperFees, liveFees),
    paperSlippageShortfallUsd: paperSlippage,
    liveSettlementSlippageShortfallUsd: liveSlippage,
    slippageShortfallDriftUsd: subtractOrNull(paperSlippage, liveSlippage),
    paperPriorityFeeUsd: paperPriority,
    livePriorityFeeUsd: livePriority,
    priorityFeeDragDriftUsd: subtractOrNull(paperPriority, livePriority),
    paperNetPnlSol: paperNetSol,
    liveNetPnlSol: liveNetSol,
    netPnlSolDrift: subtractOrNull(paperNetSol, liveNetSol),
    paperClosedPositions: sides.paperPositions.length,
    liveClosedPositions: sides.livePositions.length,
  };
}

function computePoolRow(
  poolAddress: string,
  paper: PaperDriftSideInput,
  live: PaperDriftSideInput,
  paperPositions: Map<string, ReadonlyArray<PaperDriftPositionRow>>,
  livePositions: Map<string, ReadonlyArray<PaperDriftPositionRow>>,
  liveJobs: Map<string, ReadonlyArray<PaperDriftSettlementJobRow>>,
): PaperDriftPoolRow {
  return buildPoolRow(poolAddress, {
    paperDecisions: poolDecisions(paper.enterDecisions, poolAddress),
    liveDecisions: poolDecisions(live.enterDecisions, poolAddress),
    paperPositions: paperPositions.get(poolAddress) ?? [],
    livePositions: livePositions.get(poolAddress) ?? [],
    liveJobs: liveJobs.get(poolAddress) ?? [],
  });
}

interface MetricAccumulator {
  paperSum: number;
  liveSum: number;
  count: number;
}

function addMetric(acc: MetricAccumulator, paper: number | null, live: number | null): boolean {
  if (paper === null || live === null) return false;
  acc.paperSum += paper;
  acc.liveSum += live;
  acc.count += 1;
  return true;
}

function emptyMetricAccumulator(): MetricAccumulator {
  return { paperSum: 0, liveSum: 0, count: 0 };
}

function metricValue(
  acc: MetricAccumulator,
): { readonly paper: number; readonly live: number } | null {
  return acc.count > 0 ? { paper: acc.paperSum, live: acc.liveSum } : null;
}

interface FillAggregate {
  readonly attempts: readonly [number, number];
  readonly executed: readonly [number, number];
  readonly values: readonly [number | null, number | null, number | null];
  readonly pools: number;
}

function aggregateFillRate(rows: ReadonlyArray<PaperDriftPoolRow>): FillAggregate {
  let paperAttempts = 0;
  let paperExecuted = 0;
  let liveAttempts = 0;
  let liveExecuted = 0;
  let pools = 0;
  for (const row of rows) {
    if (row.paperEnterAttempts === 0 || row.liveEnterAttempts === 0) continue;
    pools += 1;
    paperAttempts += row.paperEnterAttempts;
    paperExecuted += row.paperEnterExecuted;
    liveAttempts += row.liveEnterAttempts;
    liveExecuted += row.liveEnterExecuted;
  }
  const paperFill = fillRate(paperExecuted, paperAttempts);
  const liveFill = fillRate(liveExecuted, liveAttempts);
  return {
    attempts: [paperAttempts, liveAttempts],
    executed: [paperExecuted, liveExecuted],
    values: [paperFill, liveFill, fillRateDrift(paperFill, liveFill)],
    pools,
  };
}

// oxlint-disable-next-line complexity -- report totals fold over five independent metric cohorts.
function aggregateTotals(rows: ReadonlyArray<PaperDriftPoolRow>): PaperDriftTotals {
  const fill = aggregateFillRate(rows);
  const feeAcc = emptyMetricAccumulator();
  const slipAcc = emptyMetricAccumulator();
  const priorityAcc = emptyMetricAccumulator();
  const netSolAcc = emptyMetricAccumulator();
  for (const row of rows) {
    addMetric(feeAcc, row.paperFeesUsd, row.liveFeesUsd);
    addMetric(slipAcc, row.paperSlippageShortfallUsd, row.liveSettlementSlippageShortfallUsd);
    addMetric(priorityAcc, row.paperPriorityFeeUsd, row.livePriorityFeeUsd);
    addMetric(netSolAcc, row.paperNetPnlSol, row.liveNetPnlSol);
  }
  const fees = metricValue(feeAcc);
  const slippage = metricValue(slipAcc);
  const priority = metricValue(priorityAcc);
  const netSol = metricValue(netSolAcc);
  return {
    paperEnterAttempts: fill.attempts[0],
    paperEnterExecuted: fill.executed[0],
    liveEnterAttempts: fill.attempts[1],
    liveEnterExecuted: fill.executed[1],
    paperFillRate: fill.values[0],
    liveFillRate: fill.values[1],
    fillRateDriftPctPoints: fill.values[2],
    paperFeesUsd: fees?.paper ?? null,
    liveFeesUsd: fees?.live ?? null,
    feeAccrualErrorUsd: fees === null ? null : fees.paper - fees.live,
    feeAccrualErrorPct: fees === null ? null : feeErrorPct(fees.paper, fees.live),
    paperSlippageShortfallUsd: slippage?.paper ?? null,
    liveSettlementSlippageShortfallUsd: slippage?.live ?? null,
    slippageShortfallDriftUsd: slippage === null ? null : slippage.paper - slippage.live,
    paperPriorityFeeUsd: priority?.paper ?? null,
    livePriorityFeeUsd: priority?.live ?? null,
    priorityFeeDragDriftUsd: priority === null ? null : priority.paper - priority.live,
    paperNetPnlSol: netSol?.paper ?? null,
    liveNetPnlSol: netSol?.live ?? null,
    netPnlSolDrift: netSol === null ? null : netSol.paper - netSol.live,
    coverage: {
      fillRatePools: fill.pools,
      feePools: feeAcc.count,
      slippagePools: slipAcc.count,
      priorityFeePools: priorityAcc.count,
      netSolPools: netSolAcc.count,
    },
  };
}

function sortedPools(set: ReadonlySet<string>): string[] {
  return [...set].sort();
}

/** Pure aggregation: compares matched pools across two normalized ledgers. */
export function buildPaperDriftReport(input: {
  readonly paper: PaperDriftSideInput;
  readonly live: PaperDriftSideInput;
  readonly window: PaperDriftWindow;
  readonly top?: number;
}): PaperDriftReport {
  const paperPools = sidePoolSet(input.paper);
  const livePools = sidePoolSet(input.live);
  const matched = sortedPools(paperPools).filter((pool) => livePools.has(pool));
  const paperOnly = sortedPools(paperPools).filter((pool) => !livePools.has(pool));
  const liveOnly = sortedPools(livePools).filter((pool) => !paperPools.has(pool));
  const paperPositions = groupPositionsByPool(input.paper.positions);
  const livePositions = groupPositionsByPool(input.live.positions);
  const liveJobs = groupJobsByPool(input.live.settlementJobs);
  const rows = matched.map((pool) =>
    computePoolRow(pool, input.paper, input.live, paperPositions, livePositions, liveJobs),
  );
  const cap = Math.max(1, Math.min(MAX_REPORT_POOLS, Math.trunc(input.top ?? 20)));
  const visible = rows.slice(0, cap);
  const status = matched.length === 0 ? "no-matched-pools" : "ok";
  return {
    kind: "paper-live-realism-drift",
    version: 1,
    generatedAt: input.window.now,
    windowMs: input.window.windowMs,
    status,
    reason:
      status === "no-matched-pools"
        ? "No pool has both paper and live activity in the selected window."
        : null,
    matchedPoolCount: matched.length,
    paperOnlyPoolCount: paperOnly.length,
    liveOnlyPoolCount: liveOnly.length,
    paperOnlyPools: paperOnly.slice(0, MAX_REPORT_POOLS),
    liveOnlyPools: liveOnly.slice(0, MAX_REPORT_POOLS),
    truncatedPools: Math.max(0, rows.length - visible.length),
    totals: aggregateTotals(rows),
    pools: visible,
  };
}
