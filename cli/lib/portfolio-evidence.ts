/** Closed-trade evidence: exit metadata, trade stats, units, and history fold. */
import type { PositionRecord } from "../../engine/db-service.js";
import { closedWinRatePct } from "../../engine/closed-trade-stats.js";
import { exitReasonTag as engineExitReasonTag } from "../../engine/exit-reason.js";
import { DAY_MS } from "./portfolio-common.js";

interface ClosedPnlResult {
  readonly pnlUsd: number | null;
  readonly pnlPct: number | null;
}

export function realizedPnlFor(pos: PositionRecord): ClosedPnlResult {
  if (pos.realizedPnlUsd == null || !Number.isFinite(pos.realizedPnlUsd)) {
    return { pnlUsd: null, pnlPct: null };
  }
  const pnlPct = pos.depositedUsd > 0 ? (pos.realizedPnlUsd / pos.depositedUsd) * 100 : 0;
  return { pnlUsd: pos.realizedPnlUsd, pnlPct };
}

// ─── Closed-trade evidence (net expectancy, profit factor, drawdown, exit
// reasons, entry cohorts) ────────────────────────────────────────────────────
// Win rate alone misleads (a 41% win rate can still net positive with a
// better avg-win/avg-loss ratio). These pure functions read the closed
// ledger + position events so paper staging and production report the same
// evidence shape before any strategy change is promoted.

/**
 * First `[bracket]` tag of an EXIT reasoning string, or the known untagged
 * EXIT shape it opens with (several deterministic exits predate bracket
 * tags — staging's first close recorded "High volatility ..." verbatim).
 * "unknown" only when neither matches (genuinely unclassifiable rows).
 */
export function exitReasonTag(reason: string | null | undefined): string {
  const tagged = engineExitReasonTag(reason);
  if (tagged !== "unknown") return tagged;
  if (reason == null) return "unknown";
  // Legacy dust tag alias from pre-taxonomy builds (same tag today).
  if (reason.startsWith("[dust-cleanup]")) return "dust-cleanup";
  return "unknown";
}

/** Entry evidence from an ENTER event's metadata JSON (ladder leg + pair id). */
export interface EnterEvidence {
  readonly cohort: string;
  readonly pairId: string | null;
}

/** Cohort + pair id from an ENTER event's metadata JSON ("unknown"/null on legacy rows). */
export function enterEvidenceFromMetadata(metadataJson: string | null | undefined): EnterEvidence {
  if (metadataJson == null) return { cohort: "unknown", pairId: null };
  try {
    // SAFETY: position-event metadata is written by the engine's ENTER path as a JSON object; the shape is re-validated below before use.
    const metadata = JSON.parse(metadataJson) as { ladder?: unknown; pairId?: unknown };
    const cohort =
      metadata.ladder === "tight" || metadata.ladder === "wide" ? metadata.ladder : "single";
    // SAFETY: the toString tag check establishes the asserted primitive type before this operation.
    const pairId =
      Object.prototype.toString.call(metadata.pairId) === "[object String]"
        ? (metadata.pairId as string)
        : null;
    return { cohort, pairId };
  } catch {
    return { cohort: "unknown", pairId: null };
  }
}

/** Exit reason from an EXIT event's metadata JSON (absent on legacy rows). */
export function exitReasonFromMetadata(metadataJson: string | null | undefined): string {
  if (metadataJson == null) return "unknown";
  try {
    // SAFETY: position-event metadata is written by the engine's EXIT path as a JSON object; the field is re-validated below before use.
    const metadata = JSON.parse(metadataJson) as { exitReason?: unknown };
    const reason = metadata.exitReason;
    // SAFETY: the toString tag check establishes the asserted primitive type before this operation.
    return Object.prototype.toString.call(reason) === "[object String]"
      ? exitReasonTag(reason as string)
      : "unknown";
  } catch {
    return "unknown";
  }
}

/** Exit economics from an EXIT event's metadata (spot gross + modeled costs). */
export interface ExitEconomics {
  readonly grossWithdrawnUsd: number | null;
  readonly modeledCostsUsd: number | null;
  /** Exit-sweep fees credited after realized (subset of cumulative fees). */
  readonly sweepFeesUsd: number;
}

function finiteNumberOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

/** Spot gross + modeled costs parsed from an EXIT event's metadata JSON. */
export interface ExitEconomicsMetadata {
  readonly grossWithdrawnUsd: number | null;
  readonly modeledCostsUsd: number | null;
}

/** Gross-withdrawn + modeled-costs from an EXIT event's metadata JSON. */
export function exitEconomicsFromMetadata(
  metadataJson: string | null | undefined,
): ExitEconomicsMetadata {
  if (metadataJson == null) return { grossWithdrawnUsd: null, modeledCostsUsd: null };
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") {
      return { grossWithdrawnUsd: null, modeledCostsUsd: null };
    }
    // SAFETY: The preceding branch establishes a plain JSON object at this I/O boundary.
    const metadata = parsed as { grossWithdrawnUsd?: unknown; modeledCostsUsd?: unknown };
    const gross = metadata.grossWithdrawnUsd;
    const modeled = metadata.modeledCostsUsd;
    // SAFETY: the toString tag check establishes the asserted primitive type before this operation.
    const grossNum =
      Object.prototype.toString.call(gross) === "[object Number]"
        ? finiteNumberOrNull(gross as number)
        : null;
    // SAFETY: the toString tag check establishes the asserted primitive type before this operation.
    const modeledNum =
      Object.prototype.toString.call(modeled) === "[object Number]"
        ? finiteNumberOrNull(modeled as number)
        : null;
    return { grossWithdrawnUsd: grossNum, modeledCostsUsd: modeledNum };
  } catch {
    return { grossWithdrawnUsd: null, modeledCostsUsd: null };
  }
}

/** CLAIM kind from a stored event's metadata JSON, or null when unreadable. */
function claimKindFromMetadata(metadataJson: string | null | undefined): string | null {
  if (metadataJson == null) return null;
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: The preceding branch establishes a plain JSON object at this I/O boundary.
    const kind = (parsed as { readonly kind?: unknown }).kind;
    // SAFETY: The toString tag check establishes the asserted primitive type before this operation.
    return Object.prototype.toString.call(kind) === "[object String]" ? (kind as string) : null;
  } catch {
    return null;
  }
}

/** Exit metadata shadow-hedge attribution summary (paper-only overlay). */
export interface ShadowHedgeExitSummary {
  readonly lpPnlUsd: number | null;
  readonly hedgePnlUsd: number | null;
  readonly fundingNetUsd: number | null;
  readonly hedgeCostsUsd: number | null;
  readonly hedgedNetPnlUsd: number | null;
  readonly hedgeOrderCount: number | null;
  readonly hedgeAttributionUnpriced?: boolean;
  readonly hedgeAttributionSkipped?: string;
}

interface RawExitShadowMetadata {
  readonly lpPnlUsd?: unknown;
  readonly hedgePnlUsd?: unknown;
  readonly fundingNetUsd?: unknown;
  readonly hedgeCostsUsd?: unknown;
  readonly hedgedNetPnlUsd?: unknown;
  readonly hedgeOrderCount?: unknown;
  readonly hedgeAttributionUnpriced?: unknown;
  readonly hedgeAttributionSkipped?: unknown;
}

function readMetadataNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: the [object Number] tag check above establishes a numeric primitive.
  return finiteNumberOrNull(value as number);
}

function readMetadataString<T>(value: T): string | null {
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: the [object String] tag check above establishes a string primitive.
  return value as string;
}

function parseExitShadowMetadataRecord(raw: string): RawExitShadowMetadata | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: the plain-object tag check above establishes a JSON record shape.
    return parsed as RawExitShadowMetadata;
  } catch {
    return null;
  }
}

function readHedgeOrderCount<T>(value: T): number | null {
  const numeric = readMetadataNumber(value);
  return numeric !== null && Number.isInteger(numeric) && numeric >= 0 ? numeric : null;
}

/** Parse shadow-hedge attribution from an EXIT event's metadata (null = absent). */
export function shadowHedgeExitFromMetadata(
  metadataJson: string | null | undefined,
): ShadowHedgeExitSummary | null {
  if (metadataJson == null) return null;
  const record = parseExitShadowMetadataRecord(metadataJson);
  if (record === null) return null;
  const keys: ReadonlyArray<keyof RawExitShadowMetadata> = [
    "lpPnlUsd",
    "hedgePnlUsd",
    "fundingNetUsd",
    "hedgeCostsUsd",
    "hedgedNetPnlUsd",
    "hedgeOrderCount",
  ];
  if (!keys.some((key) => Object.prototype.hasOwnProperty.call(record, key))) return null;
  const skipped = readMetadataString(record.hedgeAttributionSkipped);
  return {
    lpPnlUsd: readMetadataNumber(record.lpPnlUsd),
    hedgePnlUsd: readMetadataNumber(record.hedgePnlUsd),
    fundingNetUsd: readMetadataNumber(record.fundingNetUsd),
    hedgeCostsUsd: readMetadataNumber(record.hedgeCostsUsd),
    hedgedNetPnlUsd: readMetadataNumber(record.hedgedNetPnlUsd),
    hedgeOrderCount: readHedgeOrderCount(record.hedgeOrderCount),
    ...(record.hedgeAttributionUnpriced === true ? { hedgeAttributionUnpriced: true } : undefined),
    ...(skipped !== null ? { hedgeAttributionSkipped: skipped } : undefined),
  };
}

export interface ClosedTradeStats {
  /** Number of closed rows with a finite realized outcome. */
  readonly count: number;
  /** Number of rows in the closed-position ledger. */
  readonly totalRows: number;
  /** Closed rows whose realized outcome is unknown/unpriced. */
  readonly missingOutcomes: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRatePct: number | null;
  /** Net realized PnL across priced rows; null when none are priced. */
  readonly netPnlUsd: number | null;
  /** Net SOL-denominated realized PnL across rows carrying a SOL figure
   *  (filtered independently of USD priced-ness); null when none do. */
  readonly netPnlSol: number | null;
  /** Mean realized PnL per priced closed trade (null when no closes). */
  readonly expectancyUsd: number | null;
  readonly avgWinUsd: number | null;
  readonly avgLossUsd: number | null;
  /** Gross wins / gross losses; null when there are no losses (never divide by zero). */
  readonly profitFactor: number | null;
  /** Peak-to-trough decline; null when no realized outcome is priced. */
  readonly maxDrawdownUsd: number | null;
}

/**
 * Closed-trade statistics over realized PnL (recorded value; rows with NULL
 * realized — unpriced exits — are SKIPPED, never booked as 0, so an
 * unpriceable close cannot masquerade as breakeven).
 */
export function computeClosedTradeStats(
  positions: ReadonlyArray<
    Pick<PositionRecord, "realizedPnlUsd" | "realizedPnlSol" | "closedAt" | "paperExitedAt">
  >,
): ClosedTradeStats {
  const closes = positions.filter(
    (p): p is typeof p & { realizedPnlUsd: number } =>
      p.realizedPnlUsd !== null && Number.isFinite(p.realizedPnlUsd),
  );
  const totalRows = positions.length;
  const missingOutcomes = totalRows - closes.length;
  if (closes.length === 0) {
    return {
      count: 0,
      totalRows,
      missingOutcomes,
      wins: 0,
      losses: 0,
      winRatePct: null,
      netPnlUsd: null,
      netPnlSol: null,
      expectancyUsd: null,
      avgWinUsd: null,
      avgLossUsd: null,
      profitFactor: null,
      maxDrawdownUsd: null,
    };
  }
  const pnls = closes.map((p) => p.realizedPnlUsd);
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p < 0);
  const grossWin = wins.reduce((sum, p) => sum + p, 0);
  const grossLoss = losses.reduce((sum, p) => sum + p, 0);
  const netPnlUsd = pnls.reduce((sum, p) => sum + p, 0);
  const ordered = [...closes].sort(
    (a, b) => (a.closedAt ?? a.paperExitedAt ?? 0) - (b.closedAt ?? b.paperExitedAt ?? 0),
  );
  let peak = 0;
  let running = 0;
  let maxDrawdownUsd = 0;
  for (const pos of ordered) {
    running += pos.realizedPnlUsd;
    if (running > peak) peak = running;
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - running);
  }
  const solValues = positions
    .map((p) => p.realizedPnlSol)
    .filter((v): v is number => v != null && Number.isFinite(v));
  return {
    count: closes.length,
    totalRows,
    missingOutcomes,
    wins: wins.length,
    losses: losses.length,
    winRatePct: closedWinRatePct(wins.length, closes.length),
    netPnlUsd,
    netPnlSol: solValues.length > 0 ? solValues.reduce((sum, v) => sum + v, 0) : null,
    expectancyUsd: netPnlUsd / closes.length,
    avgWinUsd: wins.length > 0 ? grossWin / wins.length : null,
    avgLossUsd: losses.length > 0 ? grossLoss / losses.length : null,
    profitFactor: grossLoss < 0 ? grossWin / Math.abs(grossLoss) : null,
    maxDrawdownUsd,
  };
}

/**
 * One closed-trade unit for the split-vs-single comparison: a ladder pair
 * (tight+wide legs sharing a pairId — one $10+$10 split unit) or a lone
 * position. Dollar averages mislead across sizes ($10 legs vs $20 singles),
 * so every unit reports capital-normalized expectancyPct (net / deployed).
 */
export interface ClosedTradeUnit {
  readonly unitId: string;
  /** "split" for a paired tight+wide unit, else the leg cohort (or "unknown"). */
  readonly kind: string;
  readonly legs: number;
  readonly deployedUsd: number;
  /** Net PnL is null until every expected leg has a priced outcome. */
  readonly netPnlUsd: number | null;
  /** Net return on deployed capital, percent (null when incomplete or undeployed). */
  readonly expectancyPct: number | null;
  /** False for a partial pair or any unit with an unknown outcome. */
  readonly complete: boolean;
  /** Expected leg outcomes that are missing or unpriced. */
  readonly missingOutcomes: number;
  /** Maximum leg exposure duration, null until the unit is complete. */
  readonly exposureTimeDays: number | null;
}

function closedTradeUnitKey(
  pos: PositionRecord,
  enterByPositionId: ReadonlyMap<string, EnterEvidence>,
): string {
  const pairId = enterByPositionId.get(pos.positionId)?.pairId;
  return pairId != null && pairId !== pos.positionId ? pairId : pos.positionId;
}

function closedTradeUnitIsPair(
  unitId: string,
  legs: ReadonlyArray<PositionRecord>,
  enterByPositionId: ReadonlyMap<string, EnterEvidence>,
): boolean {
  return legs.some((leg) => {
    const pairId = enterByPositionId.get(leg.positionId)?.pairId;
    return pairId === unitId && pairId !== leg.positionId;
  });
}

function closedTradeUnitExposureTimeDays(legs: ReadonlyArray<PositionRecord>): number | null {
  let maxAgeMs = 0;
  for (const leg of legs) {
    const exitedAt = leg.closedAt ?? leg.paperExitedAt;
    if (
      exitedAt == null ||
      !Number.isFinite(exitedAt) ||
      !Number.isFinite(leg.timestamp) ||
      exitedAt < leg.timestamp
    ) {
      return null;
    }
    maxAgeMs = Math.max(maxAgeMs, exitedAt - leg.timestamp);
  }
  return maxAgeMs / DAY_MS;
}

function hasKnownClosedPnl(
  pos: PositionRecord,
): pos is PositionRecord & { realizedPnlUsd: number } {
  return pos.realizedPnlUsd !== null && Number.isFinite(pos.realizedPnlUsd);
}

function closedTradeUnitHasExpectedLegs(
  legs: ReadonlyArray<PositionRecord>,
  cohorts: ReadonlySet<string>,
  paired: boolean,
): boolean {
  if (!paired) return legs.length === 1;
  return legs.length === 2 && cohorts.has("tight") && cohorts.has("wide");
}

function closedTradeUnitPnl(
  priced: ReadonlyArray<PositionRecord & { realizedPnlUsd: number }>,
  complete: boolean,
  deployedUsd: number,
) {
  if (!complete) return { netPnlUsd: null, expectancyPct: null };
  const netPnlUsd = priced.reduce((sum, leg) => sum + leg.realizedPnlUsd, 0);
  return {
    netPnlUsd,
    expectancyPct: deployedUsd > 0 ? (netPnlUsd / deployedUsd) * 100 : null,
  };
}

function buildClosedTradeUnit(
  unitId: string,
  legs: ReadonlyArray<PositionRecord>,
  enterByPositionId: ReadonlyMap<string, EnterEvidence>,
): ClosedTradeUnit {
  const paired = closedTradeUnitIsPair(unitId, legs, enterByPositionId);
  const cohorts = new Set(
    legs.map((leg) => enterByPositionId.get(leg.positionId)?.cohort ?? "unknown"),
  );
  const priced = legs.filter(hasKnownClosedPnl);
  const deployedUsd = legs.reduce(
    (sum, leg) => (Number.isFinite(leg.depositedUsd) ? sum + leg.depositedUsd : sum),
    0,
  );
  const expectedLegs = paired ? 2 : 1;
  const complete =
    closedTradeUnitHasExpectedLegs(legs, cohorts, paired) && priced.length === legs.length;
  const pnl = closedTradeUnitPnl(priced, complete, deployedUsd);
  return {
    unitId,
    kind: paired ? "split" : ([...cohorts][0] ?? "unknown"),
    legs: legs.length,
    deployedUsd,
    ...pnl,
    complete,
    missingOutcomes: Math.max(expectedLegs - priced.length, 0),
    exposureTimeDays: complete ? closedTradeUnitExposureTimeDays(legs) : null,
  };
}

/**
 * Group closed positions into paired units (pairId from the ENTER event;
 * legacy rows without one stand alone). Units with NULL realized outcomes are
 * explicitly incomplete and expose null PnL/expectancy instead of treating an
 * unpriced exit as breakeven.
 */
export function groupClosedTradeUnits(
  positions: ReadonlyArray<PositionRecord>,
  enterByPositionId: ReadonlyMap<string, EnterEvidence>,
): ReadonlyArray<ClosedTradeUnit> {
  const legsByUnit = new Map<string, PositionRecord[]>();
  for (const pos of positions) {
    const key = closedTradeUnitKey(pos, enterByPositionId);
    const legs = legsByUnit.get(key) ?? [];
    legs.push(pos);
    legsByUnit.set(key, legs);
  }
  const units: ClosedTradeUnit[] = [];
  for (const [unitId, legs] of legsByUnit) {
    units.push(buildClosedTradeUnit(unitId, legs, enterByPositionId));
  }
  return units.sort((a, b) => a.unitId.localeCompare(b.unitId));
}

export interface HistoryEvidenceContext {
  readonly enterByPositionId?: ReadonlyMap<string, EnterEvidence>;
  readonly exitReasonByPositionId?: ReadonlyMap<string, string>;
  readonly exitEconomicsByPositionId?: ReadonlyMap<string, ExitEconomics>;
  readonly shadowHedgeByPositionId?: ReadonlyMap<string, ShadowHedgeExitSummary>;
}

/**
 * Per-pool reconciliation between engine realized PnL and a principal-only
 * (externally-aggregated, e.g. Meteora UI) view. Principal-only counts spot
 * gross withdrawals at exit pricing plus prior (pre-sweep) fees/rewards
 * minus deposits; engine realized additionally subtracts entry overhead and
 * modeled/actualized close costs. The identity
 * `engine = principalOnly − (overhead + modeledCosts)` holds exactly over
 * the principal rows, so the visible gap is fully explained.
 */
export interface PoolReconciliation {
  readonly poolAddress: string;
  readonly poolName: string;
  readonly trades: number;
  readonly pricedCount: number;
  readonly unpricedCount: number;
  /** $0-basis rows closed unpriced (adopted/dust empty reaps, no PnL booked). */
  readonly reapedZeroCount: number;
  readonly depositsUsd: number;
  readonly feesClaimedUsd: number;
  readonly rewardsClaimedUsd: number;
  /** Engine realized over priced rows (null when none priced). */
  readonly engineRealizedUsd: number | null;
  /** Engine realized over principal rows only (matched population; null when none). */
  readonly engineRealizedOnPrincipalRowsUsd: number | null;
  /** Rows with complete exit economics (gross + modeled + overhead finite). */
  readonly principalRows: number;
  /** Priced rows excluded from principal-only for missing economics. */
  readonly principalExcludedPriced: number;
  readonly principalOnlyPnlUsd: number | null;
  readonly overheadUsd: number | null;
  readonly modeledCostsUsd: number | null;
  /** overhead + modeledCosts over principal rows (negative = sale beat spot). */
  readonly overheadPlusModeledUsd: number | null;
}

function finiteOrZero(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) ? value : 0;
}

interface PrincipalContribution {
  readonly positionId: string;
  readonly principalUsd: number;
  readonly overheadUsd: number;
  readonly modeledCostsUsd: number;
}

/** Principal-only contribution of one priced row, or null when economics are incomplete. */
function principalContribution(
  pos: PositionRecord,
  econ: ExitEconomics | undefined,
): PrincipalContribution | null {
  const overhead = finiteNumberOrNull(pos.entryOverheadUsd);
  if (
    econ === undefined ||
    econ.grossWithdrawnUsd === null ||
    econ.modeledCostsUsd === null ||
    overhead === null
  ) {
    return null;
  }
  const priorFees = Math.max(0, finiteOrZero(pos.cumulativeFeesClaimedUsd) - econ.sweepFeesUsd);
  return {
    positionId: pos.positionId,
    principalUsd:
      econ.grossWithdrawnUsd +
      priorFees +
      finiteOrZero(pos.cumulativeRewardsClaimedUsd) -
      finiteOrZero(pos.depositedUsd),
    overheadUsd: overhead,
    modeledCostsUsd: econ.modeledCostsUsd,
  };
}

function sumFiniteField(
  rows: ReadonlyArray<PositionRecord>,
  pick: (p: PositionRecord) => number | null | undefined,
): number {
  return rows.reduce((sum, p) => sum + finiteOrZero(pick(p)), 0);
}

function buildPoolReconciliation(
  poolAddress: string,
  rows: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext,
): PoolReconciliation {
  const priced = rows.filter(hasKnownClosedPnl);
  const contributions = priced
    .map((pos) =>
      principalContribution(pos, evidence.exitEconomicsByPositionId?.get(pos.positionId)),
    )
    .filter((c): c is PrincipalContribution => c !== null);
  const principalOnly = contributions.reduce((sum, c) => sum + c.principalUsd, 0);
  const overheadSum = contributions.reduce((sum, c) => sum + c.overheadUsd, 0);
  const modeledSum = contributions.reduce((sum, c) => sum + c.modeledCostsUsd, 0);
  const principalIds = new Set(contributions.map((c) => c.positionId));
  const engineOnPrincipal =
    contributions.length > 0
      ? priced
          .filter((p) => principalIds.has(p.positionId))
          .reduce((sum, p) => sum + p.realizedPnlUsd, 0)
      : null;
  const hasPrincipal = contributions.length > 0;
  const first = rows[0]!;
  return {
    poolAddress,
    poolName: `${first.tokenXSymbol}/${first.tokenYSymbol}`,
    trades: rows.length,
    pricedCount: priced.length,
    unpricedCount: rows.length - priced.length,
    reapedZeroCount: rows.filter((p) => p.depositedUsd === 0 && !hasKnownClosedPnl(p)).length,
    depositsUsd: sumFiniteField(rows, (p) => p.depositedUsd),
    feesClaimedUsd: sumFiniteField(rows, (p) => p.cumulativeFeesClaimedUsd),
    rewardsClaimedUsd: sumFiniteField(rows, (p) => p.cumulativeRewardsClaimedUsd),
    engineRealizedUsd:
      priced.length > 0 ? priced.reduce((sum, p) => sum + p.realizedPnlUsd, 0) : null,
    engineRealizedOnPrincipalRowsUsd: engineOnPrincipal,
    principalRows: contributions.length,
    principalExcludedPriced: priced.length - contributions.length,
    principalOnlyPnlUsd: hasPrincipal ? principalOnly : null,
    overheadUsd: hasPrincipal ? overheadSum : null,
    modeledCostsUsd: hasPrincipal ? modeledSum : null,
    overheadPlusModeledUsd: hasPrincipal ? overheadSum + modeledSum : null,
  };
}

/** Group closed rows by pool with engine-vs-principal-only reconciliation. */
export function computePoolReconciliation(
  positions: ReadonlyArray<PositionRecord>,
  evidence: HistoryEvidenceContext = {},
): PoolReconciliation[] {
  const byPool = new Map<string, PositionRecord[]>();
  for (const pos of positions) {
    const group = byPool.get(pos.poolAddress) ?? [];
    group.push(pos);
    byPool.set(pos.poolAddress, group);
  }
  return [...byPool.entries()]
    .map(([poolAddress, rows]) => buildPoolReconciliation(poolAddress, rows, evidence))
    .sort((a, b) => b.depositsUsd - a.depositsUsd);
}

/**
 * Join closed positions to their ENTER/EXIT events (one pass per pool,
 * fail-open per pool): entry cohort (tight/wide/single ladder leg) for the
 * split-vs-single comparison and exit-reason tags for the breakdown.
 */
interface HistoryEvidenceAccumulator {
  readonly enterByPositionId: Map<string, EnterEvidence>;
  readonly exitReasonByPositionId: Map<string, string>;
  readonly exitEconomicsByPositionId: Map<string, ExitEconomics>;
  readonly shadowHedgeByPositionId: Map<string, ShadowHedgeExitSummary>;
  /** Sweep fees accumulated independently of EXIT arrival (CLAIM may precede EXIT). */
  readonly sweepFeesByPositionId: Map<string, number>;
}

export interface HistoryEventView {
  readonly positionId: string | null;
  readonly event: string;
  readonly metadata: string | null;
  readonly feesUsd: number | null;
}

function recordEnterEvent(
  acc: HistoryEvidenceAccumulator,
  e: HistoryEventView & { positionId: string },
): void {
  if (e.event === "ENTER" && !acc.enterByPositionId.has(e.positionId)) {
    acc.enterByPositionId.set(e.positionId, enterEvidenceFromMetadata(e.metadata));
  }
}

function recordExitEvent(
  acc: HistoryEvidenceAccumulator,
  e: HistoryEventView & { positionId: string },
): void {
  if (e.event !== "EXIT" || acc.exitReasonByPositionId.has(e.positionId)) return;
  acc.exitReasonByPositionId.set(e.positionId, exitReasonFromMetadata(e.metadata));
  const econ = exitEconomicsFromMetadata(e.metadata);
  acc.exitEconomicsByPositionId.set(e.positionId, {
    ...econ,
    sweepFeesUsd: acc.sweepFeesByPositionId.get(e.positionId) ?? 0,
  });
  const shadowHedge = shadowHedgeExitFromMetadata(e.metadata);
  if (shadowHedge !== null) acc.shadowHedgeByPositionId.set(e.positionId, shadowHedge);
}

function recordSweepEvent(
  acc: HistoryEvidenceAccumulator,
  e: HistoryEventView & { positionId: string },
): void {
  if (e.event !== "CLAIM" || claimKindFromMetadata(e.metadata) !== "exit_sweep") return;
  const fee = finiteNumberOrNull(e.feesUsd);
  if (fee === null) return;
  const total = (acc.sweepFeesByPositionId.get(e.positionId) ?? 0) + fee;
  acc.sweepFeesByPositionId.set(e.positionId, total);
  const existing = acc.exitEconomicsByPositionId.get(e.positionId);
  if (existing !== undefined) {
    acc.exitEconomicsByPositionId.set(e.positionId, { ...existing, sweepFeesUsd: total });
  }
}

/** Fold one stored event into the history-evidence maps (first ENTER/EXIT wins). */
function recordHistoryEvent(acc: HistoryEvidenceAccumulator, e: HistoryEventView): void {
  const positionId = e.positionId;
  if (positionId == null) return;
  const identified = { ...e, positionId };
  recordEnterEvent(acc, identified);
  recordExitEvent(acc, identified);
  recordSweepEvent(acc, identified);
}

/** Fold stored events (any pool order) into the history-evidence maps. */
export function foldHistoryEvents(events: ReadonlyArray<HistoryEventView>): HistoryEvidenceContext {
  const acc: HistoryEvidenceAccumulator = {
    enterByPositionId: new Map<string, EnterEvidence>(),
    exitReasonByPositionId: new Map<string, string>(),
    exitEconomicsByPositionId: new Map<string, ExitEconomics>(),
    shadowHedgeByPositionId: new Map<string, ShadowHedgeExitSummary>(),
    sweepFeesByPositionId: new Map<string, number>(),
  };
  for (const e of events) recordHistoryEvent(acc, e);
  return acc;
}
