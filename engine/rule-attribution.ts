/**
 * Read-only per-rule / per-pool attribution over recorded decisions and the
 * closed-position ledger.
 *
 * New audit rows store structured rule ids and position identity. Legacy rows
 * keep their bracket tags in reasoning and use the historical pool/time match.
 * This module turns both sources into a ledger: which rules co-fired on the
 * ENTER for a position, and what that position actually realized net of costs.
 *
 * Pure module (like regime-gate.ts / fee-capture.ts): no Effect services, no
 * I/O, deterministic output. The CLI supplies rows from SQLite.
 *
 * Attribution model (deliberately conservative):
 * - A closed position is attributed to the ENTER audit row with the same
 *   position id. Legacy rows without structured identity fall back to the latest
 *   ENTER on the same pool within the lookback window.
 * - When several rules co-fire on that ENTER, each receives an EQUAL fractional
 *   share of the realized PnL — a trade is never counted twice across rules.
 * - `solo*` fields report the subset where exactly one rule fired, i.e. the
 *   uncontaminated evidence for that rule.
 * - Unpriced closes (`realized_pnl_usd` NULL) count toward `closes` but never
 *   toward PnL.
 */

import {
  classifyLedgerRow,
  emptyQuarantineByReason,
  type QuarantineReason,
} from "./ledger-classification.js";
import {
  attributionEnterIndexBatch,
  classifyLedgerRowsKernel,
  type AnalyticsKernelDeps,
  type AttributionEnterQuery,
} from "./blood-analytics-kernels.js";
import { createLogger } from "./logger.js";
import type { LpHealthKpis } from "./lp-health-kpis.js";

const logger = createLogger("blood-analytics-fallback");

/** Default window in which an ENTER audit row is considered the cause of a position. */
export const DEFAULT_ENTER_LOOKBACK_MS = 6 * 60 * 60 * 1000;

export const LEGACY_DECISION_POLICY_VERSION = "legacy-decision-chain-v1";

export function parseRuleIdsJson(json: string | null): readonly string[] | null {
  if (json === null) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return null;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- DB-sourced rule_ids_json boundary: JSON primitives only.
    if (!parsed.every((ruleId) => typeof ruleId === "string")) return null;
    // SAFETY: Array.isArray plus the string-element guard above establish string[].
    return parsed as string[];
  } catch {
    return null;
  }
}

export function resolveAuditRuleIds(
  explicit: readonly string[] | undefined,
  reasoning: string,
  riskReason: string | undefined,
): readonly string[] {
  if (explicit !== undefined) return [...new Set(explicit)];
  return extractRuleTags(`${reasoning}\n${riskReason ?? ""}`);
}

/** Clock skew tolerated between an audit timestamp and a position row. */
const CLOCK_SKEW_MS = 60_000;

/** Bracket tokens that are not rule ids (indexes, placeholders). */
const RULE_TAG_NOISE: ReadonlySet<string> = new Set(["i", "n", "x", "y", "unknown"]);

export interface AttributionDecision {
  readonly timestamp: number;
  readonly poolAddress: string;
  readonly action: string;
  readonly reasoning: string;
  readonly executed: boolean;
  /** `risk_result_json.reason` when the row carried one, else null. */
  readonly riskReason: string | null;
  /** Structured rule ids. NULL identifies a pre-v27 legacy row. */
  readonly ruleIds?: readonly string[] | null | undefined;
  readonly positionId?: string | null | undefined;
  readonly policyVersion?: string | null | undefined;
}

export interface AttributionPosition {
  readonly positionId: string;
  readonly poolAddress: string;
  /** Position open timestamp (ms epoch) — `positions.timestamp`. */
  readonly openedAt: number;
  readonly closedAt: number | null;
  readonly realizedPnlUsd: number | null;
  readonly depositedUsd: number;
  readonly tokenXSymbol: string | null;
  readonly tokenYSymbol: string | null;
  /** EXIT/ENTER metadata kind ("tx_history_backfill" for synthetic rows). */
  readonly provenanceKind?: string | null | undefined;
  /** EXIT metadata emptyReap (proven-empty account — non-economic). */
  readonly emptyReap?: boolean | null | undefined;
  /** ENTER fillVerified (false = unverified fill read). */
  readonly entryFillVerified?: boolean | null | undefined;
  /** Stamped by chain-ledger repair (measured deposit + realized). */
  readonly repaired?: boolean | null | undefined;
}

interface RuleAttributionRow {
  readonly ruleId: string;
  /** Closes where this rule co-fired on the ENTER (priced or not). */
  readonly closes: number;
  readonly pricedCloses: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRate: number | null;
  /** Fractional credit: `realized / coFiringRules` summed over closes. */
  readonly creditedPnlUsd: number;
  readonly avgCreditedPnlUsd: number | null;
  /** Closes where this rule was the ONLY rule on the ENTER. */
  readonly soloCloses: number;
  readonly soloNetPnlUsd: number;
  readonly soloWinRate: number | null;
}

interface PoolAttributionRow {
  readonly poolAddress: string;
  readonly tokenXSymbol: string | null;
  readonly tokenYSymbol: string | null;
  readonly closes: number;
  readonly pricedCloses: number;
  readonly netPnlUsd: number;
  readonly winRate: number | null;
  readonly avgHoldDays: number | null;
  readonly avgDepositedUsd: number | null;
}

interface RejectionRow {
  readonly action: string;
  readonly ruleId: string;
  readonly count: number;
}

export interface RuleAttributionReport {
  readonly generatedAt: number;
  /** 0 = all history. */
  readonly windowMs: number;
  readonly enterLookbackMs: number;
  readonly decisionsConsidered: number;
  readonly closes: number;
  readonly pricedCloses: number;
  readonly untaggedCloses: number;
  readonly unattributedCloses: number;
  readonly netPnlUsd: number;
  readonly winRate: number | null;
  readonly profitFactor: number | null;
  readonly rules: readonly RuleAttributionRow[];
  readonly pools: readonly PoolAttributionRow[];
  readonly rejections: readonly RejectionRow[];
  /** Non-economic closes excluded from every count above (additive). */
  readonly quarantinedCloses: number;
  readonly quarantinedByReason: Readonly<Record<QuarantineReason, number>>;
  /**
   * Measurement-only LP health KPIs over the same economic closed cohort
   * (additive, ledger-read callers only; absent from pure builders that have
   * no fee columns). See `engine/lp-health-kpis.ts` for the exact formulas.
   */
  readonly lpHealth?: LpHealthKpis | null | undefined;
}

interface RuleAccumulator {
  closes: number;
  pricedCloses: number;
  wins: number;
  losses: number;
  creditedPnlUsd: number;
  soloCloses: number;
  soloNetPnlUsd: number;
  soloWins: number;
  soloLosses: number;
}

interface PoolAccumulator {
  tokenXSymbol: string | null;
  tokenYSymbol: string | null;
  closes: number;
  pricedCloses: number;
  netPnlUsd: number;
  wins: number;
  losses: number;
  holdMsTotal: number;
  depositedTotal: number;
  depositedCount: number;
}

interface Totals {
  untaggedCloses: number;
  unattributedCloses: number;
  pricedCloses: number;
  wins: number;
  losses: number;
  netPnlUsd: number;
  grossProfitUsd: number;
  grossLossUsd: number;
}

interface CloseAttribution {
  readonly attributed: boolean;
  readonly tagged: boolean;
  readonly tags: readonly string[];
}

function emptyTotals(): Totals {
  return {
    untaggedCloses: 0,
    unattributedCloses: 0,
    pricedCloses: 0,
    wins: 0,
    losses: 0,
    netPnlUsd: 0,
    grossProfitUsd: 0,
    grossLossUsd: 0,
  };
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : null;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

/**
 * Extract deduplicated rule tags from a reasoning/risk-reason string.
 * `[fee-il-gate] Fee/IL 1.1 < 1.2` → `["fee-il-gate"]`.
 */
export function extractRuleTags(text: string | null | undefined): readonly string[] {
  if (text === null || text === undefined || text.length === 0) return [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/\[([^\]\n]{1,64})\]/g)) {
    const raw = match[1]?.trim().toLowerCase();
    if (raw === undefined || raw.length < 3) continue;
    if (!/^[a-z][a-z0-9-]*$/.test(raw)) continue;
    if (RULE_TAG_NOISE.has(raw)) continue;
    seen.add(raw);
  }
  return [...seen];
}

function emptyRule(): RuleAccumulator {
  return {
    closes: 0,
    pricedCloses: 0,
    wins: 0,
    losses: 0,
    creditedPnlUsd: 0,
    soloCloses: 0,
    soloNetPnlUsd: 0,
    soloWins: 0,
    soloLosses: 0,
  };
}

function emptyPool(close: AttributionPosition): PoolAccumulator {
  return {
    tokenXSymbol: close.tokenXSymbol,
    tokenYSymbol: close.tokenYSymbol,
    closes: 0,
    pricedCloses: 0,
    netPnlUsd: 0,
    wins: 0,
    losses: 0,
    holdMsTotal: 0,
    depositedTotal: 0,
    depositedCount: 0,
  };
}

function recordIssued(
  acc: RuleAccumulator,
  realized: number | null,
  creditShare: number,
  solo: boolean,
): void {
  acc.closes += 1;
  if (solo) acc.soloCloses += 1;
  if (realized === null) return;

  acc.pricedCloses += 1;
  acc.creditedPnlUsd += realized * creditShare;
  if (solo) acc.soloNetPnlUsd += realized;
  if (realized > 0) {
    acc.wins += 1;
    if (solo) acc.soloWins += 1;
  } else if (realized < 0) {
    acc.losses += 1;
    if (solo) acc.soloLosses += 1;
  }
}

/**
 * Index of the latest legacy ENTER that caused a close, scanning newest-first
 * timestamps, or -1 when none matches. Decisions later than `openedAt + skew`
 * are skipped; the first decision older than `openedAt - lookback` stops the
 * scan because every older entry is farther still. This is the TS oracle of the
 * Blood `analytics` family's `attribution_enter_index`.
 */
export function pickAttributionEnterIndex(
  tsDesc: readonly number[],
  openedAt: number,
  lookbackMs: number,
  skewMs = CLOCK_SKEW_MS,
): number {
  for (let index = 0; index < tsDesc.length; index += 1) {
    const ts = tsDesc[index]!;
    if (ts > openedAt + skewMs) continue;
    if (openedAt - ts > lookbackMs) return -1;
    return index;
  }
  return -1;
}

/** Latest ENTER at or before `openedAt`, or null when outside the lookback. */
function findAttributionEnter(
  poolDecisions: readonly AttributionDecision[] | undefined,
  openedAt: number,
  lookbackMs: number,
): AttributionDecision | null {
  if (poolDecisions === undefined || !Number.isFinite(openedAt)) return null;
  const legacy = poolDecisions.filter(
    (decision) => decision.ruleIds === undefined || decision.ruleIds === null,
  );
  const index = pickAttributionEnterIndex(
    legacy.map((decision) => decision.timestamp),
    openedAt,
    lookbackMs,
  );
  return index < 0 ? null : (legacy[index] ?? null);
}

interface EnterIndex {
  readonly byPool: ReadonlyMap<string, readonly AttributionDecision[]>;
  readonly byPosition: ReadonlyMap<string, readonly AttributionDecision[]>;
}

function addEnter(
  index: Map<string, AttributionDecision[]>,
  key: string,
  decision: AttributionDecision,
): void {
  const bucket = index.get(key);
  if (bucket === undefined) index.set(key, [decision]);
  else bucket.push(decision);
}

function indexEnters(decisions: readonly AttributionDecision[]): EnterIndex {
  const byPool = new Map<string, AttributionDecision[]>();
  const byPosition = new Map<string, AttributionDecision[]>();
  for (const decision of decisions) {
    // Only an EXECUTED enter created the position being attributed. A rejected
    // or shadow-skipped ENTER is recorded in the same window and would
    // otherwise be credited with a later close's PnL.
    if (decision.action !== "ENTER" || decision.executed !== true) continue;
    addEnter(byPool, decision.poolAddress, decision);
    if (decision.positionId !== undefined && decision.positionId !== null) {
      addEnter(byPosition, decision.positionId, decision);
    }
  }
  for (const bucket of [...byPool.values(), ...byPosition.values()]) {
    bucket.sort((a, b) => b.timestamp - a.timestamp);
  }
  return { byPool, byPosition };
}

function collectRejections(
  decisions: readonly AttributionDecision[],
): ReadonlyMap<string, RejectionRow> {
  const rejections = new Map<string, RejectionRow>();
  for (const decision of decisions) {
    if (decision.executed) continue;
    const tags = new Set(
      decision.ruleIds === undefined || decision.ruleIds === null
        ? [...extractRuleTags(decision.reasoning), ...extractRuleTags(decision.riskReason)]
        : decision.ruleIds,
    );
    for (const ruleId of tags) {
      const key = `${decision.action}\u0000${ruleId}`;
      const existing = rejections.get(key);
      rejections.set(key, {
        action: decision.action,
        ruleId,
        count: (existing?.count ?? 0) + 1,
      });
    }
  }
  return rejections;
}

const UNATTRIBUTED_CLOSE: CloseAttribution = { attributed: false, tagged: false, tags: [] };

function closeAttributionForEnter(enter: AttributionDecision): CloseAttribution {
  const tags =
    enter.ruleIds === undefined || enter.ruleIds === null
      ? extractRuleTags(enter.reasoning)
      : enter.ruleIds;
  return { attributed: true, tagged: tags.length > 0, tags };
}

function exactAttributionEnter(
  close: AttributionPosition,
  enters: EnterIndex,
): AttributionDecision | undefined {
  return close.positionId === undefined || close.positionId === null
    ? undefined
    : enters.byPosition.get(close.positionId)?.[0];
}

function legacyPoolEnters(
  enters: EnterIndex,
  poolAddress: string,
): readonly AttributionDecision[] | undefined {
  const pool = enters.byPool.get(poolAddress);
  if (pool === undefined) return undefined;
  return pool.filter((decision) => decision.ruleIds === undefined || decision.ruleIds === null);
}

function resolveCloseAttribution(
  close: AttributionPosition,
  enters: EnterIndex,
  lookbackMs: number,
): CloseAttribution {
  const exact = exactAttributionEnter(close, enters);
  const enter =
    exact ?? findAttributionEnter(enters.byPool.get(close.poolAddress), close.openedAt, lookbackMs);
  if (enter === undefined || enter === null) return UNATTRIBUTED_CLOSE;
  return closeAttributionForEnter(enter);
}

function applyCloseToPool(acc: PoolAccumulator, close: AttributionPosition): void {
  acc.closes += 1;
  if (Number.isFinite(close.depositedUsd) && close.depositedUsd > 0) {
    acc.depositedTotal += close.depositedUsd;
    acc.depositedCount += 1;
  }
  if (close.closedAt !== null && Number.isFinite(close.openedAt)) {
    const holdMs = close.closedAt - close.openedAt;
    if (holdMs > 0) acc.holdMsTotal += holdMs;
  }
}

function applyRealized(realized: number | null, totals: Totals, poolAcc: PoolAccumulator): void {
  if (realized === null) return;
  totals.pricedCloses += 1;
  totals.netPnlUsd += realized;
  poolAcc.pricedCloses += 1;
  poolAcc.netPnlUsd += realized;
  if (realized > 0) {
    totals.wins += 1;
    totals.grossProfitUsd += realized;
    poolAcc.wins += 1;
  } else if (realized < 0) {
    totals.losses += 1;
    totals.grossLossUsd += Math.abs(realized);
    poolAcc.losses += 1;
  }
}

function creditRules(
  tags: readonly string[],
  realized: number | null,
  rules: Map<string, RuleAccumulator>,
): void {
  const creditShare = 1 / tags.length;
  const solo = tags.length === 1;
  for (const ruleId of tags) {
    const existing = rules.get(ruleId);
    if (existing === undefined) {
      const created = emptyRule();
      rules.set(ruleId, created);
      recordIssued(created, realized, creditShare, solo);
    } else {
      recordIssued(existing, realized, creditShare, solo);
    }
  }
}

function toRuleRows(rules: ReadonlyMap<string, RuleAccumulator>): readonly RuleAttributionRow[] {
  const rows: RuleAttributionRow[] = [];
  for (const [ruleId, acc] of rules) {
    rows.push({
      ruleId,
      closes: acc.closes,
      pricedCloses: acc.pricedCloses,
      wins: acc.wins,
      losses: acc.losses,
      winRate: ratio(acc.wins, acc.wins + acc.losses),
      creditedPnlUsd: acc.creditedPnlUsd,
      avgCreditedPnlUsd: ratio(acc.creditedPnlUsd, acc.pricedCloses),
      soloCloses: acc.soloCloses,
      soloNetPnlUsd: acc.soloNetPnlUsd,
      soloWinRate: ratio(acc.soloWins, acc.soloWins + acc.soloLosses),
    });
  }
  return rows.sort(
    (a, b) => a.creditedPnlUsd - b.creditedPnlUsd || a.ruleId.localeCompare(b.ruleId),
  );
}

function toPoolRows(pools: ReadonlyMap<string, PoolAccumulator>): readonly PoolAttributionRow[] {
  const rows: PoolAttributionRow[] = [];
  for (const [poolAddress, acc] of pools) {
    rows.push({
      poolAddress,
      tokenXSymbol: acc.tokenXSymbol,
      tokenYSymbol: acc.tokenYSymbol,
      closes: acc.closes,
      pricedCloses: acc.pricedCloses,
      netPnlUsd: acc.netPnlUsd,
      winRate: ratio(acc.wins, acc.wins + acc.losses),
      avgHoldDays: acc.closes > 0 ? acc.holdMsTotal / acc.closes / 86_400_000 : null,
      avgDepositedUsd: ratio(acc.depositedTotal, acc.depositedCount),
    });
  }
  return rows.sort(
    (a, b) => a.netPnlUsd - b.netPnlUsd || a.poolAddress.localeCompare(b.poolAddress),
  );
}

interface QuarantinePartition {
  readonly closes: AttributionPosition[];
  readonly quarantinedCloses: number;
  readonly quarantinedByReason: Record<QuarantineReason, number>;
}

function partitionQuarantinedCloses(
  closesIn: ReadonlyArray<AttributionPosition>,
): QuarantinePartition {
  const quarantinedByReason = emptyQuarantineByReason();
  let quarantinedCloses = 0;
  const closes: AttributionPosition[] = [];
  for (const close of closesIn) {
    const classification = classifyLedgerRow({
      depositedUsd: close.depositedUsd,
      realizedPnlUsd: close.realizedPnlUsd,
      provenanceKind: close.provenanceKind,
      emptyReap: close.emptyReap,
      entryFillVerified: close.entryFillVerified,
      repaired: close.repaired,
    });
    if (!classification.economic && classification.quarantineReason !== null) {
      quarantinedCloses += 1;
      quarantinedByReason[classification.quarantineReason] += 1;
    } else {
      closes.push(close);
    }
  }
  return { closes, quarantinedCloses, quarantinedByReason };
}

interface AttributionContext {
  readonly now: number;
  readonly windowMs: number;
  readonly enterLookbackMs: number;
  readonly decisions: readonly AttributionDecision[];
  readonly allCloses: readonly AttributionPosition[];
}

function prepareAttributionContext(input: {
  readonly decisions: readonly AttributionDecision[];
  readonly positions: readonly AttributionPosition[];
  readonly now?: number;
  /** 0 (default) = all history. */
  readonly windowMs?: number;
  readonly enterLookbackMs?: number;
}): AttributionContext {
  const now = input.now ?? Date.now();
  const windowMs = input.windowMs ?? 0;
  const enterLookbackMs = input.enterLookbackMs ?? DEFAULT_ENTER_LOOKBACK_MS;
  const cutoff = windowMs > 0 ? now - windowMs : Number.NEGATIVE_INFINITY;
  const decisions = input.decisions.filter((decision) => decision.timestamp >= cutoff);
  const allCloses = input.positions.filter(
    (position) => position.closedAt !== null && position.closedAt >= cutoff,
  );
  return { now, windowMs, enterLookbackMs, decisions, allCloses };
}

function aggregateRuleAttribution(
  context: AttributionContext,
  partition: QuarantinePartition,
  resolve: (close: AttributionPosition, index: number) => CloseAttribution,
): RuleAttributionReport {
  const { now, windowMs, enterLookbackMs, decisions } = context;
  const { closes, quarantinedCloses, quarantinedByReason } = partition;
  const rejections = collectRejections(decisions);
  const rules = new Map<string, RuleAccumulator>();
  const pools = new Map<string, PoolAccumulator>();
  const totals = emptyTotals();

  closes.forEach((close, index) => {
    const poolAcc = pools.get(close.poolAddress) ?? emptyPool(close);
    pools.set(close.poolAddress, poolAcc);
    applyCloseToPool(poolAcc, close);

    const realized = finiteOrNull(close.realizedPnlUsd);
    applyRealized(realized, totals, poolAcc);

    const attribution = resolve(close, index);
    if (!attribution.attributed) {
      totals.unattributedCloses += 1;
    } else if (!attribution.tagged) {
      totals.untaggedCloses += 1;
    } else {
      creditRules(attribution.tags, realized, rules);
    }
  });

  return {
    generatedAt: now,
    windowMs,
    enterLookbackMs,
    decisionsConsidered: decisions.length,
    closes: closes.length,
    pricedCloses: totals.pricedCloses,
    untaggedCloses: totals.untaggedCloses,
    unattributedCloses: totals.unattributedCloses,
    netPnlUsd: totals.netPnlUsd,
    winRate: ratio(totals.wins, totals.wins + totals.losses),
    profitFactor: totals.grossLossUsd > 0 ? totals.grossProfitUsd / totals.grossLossUsd : null,
    rules: toRuleRows(rules),
    pools: toPoolRows(pools),
    rejections: [...rejections.values()].sort(
      (a, b) =>
        b.count - a.count || a.action.localeCompare(b.action) || a.ruleId.localeCompare(b.ruleId),
    ),
    quarantinedCloses,
    quarantinedByReason,
  };
}

export function buildRuleAttribution(input: {
  readonly decisions: readonly AttributionDecision[];
  readonly positions: readonly AttributionPosition[];
  readonly now?: number;
  /** 0 (default) = all history. */
  readonly windowMs?: number;
  readonly enterLookbackMs?: number;
}): RuleAttributionReport {
  const context = prepareAttributionContext(input);
  // Non-economic ledger history (synthetic backfill / empty reap / zero
  // basis) is excluded from closes, pools, rules and totals alike; the
  // report carries its count and reasons instead.
  const partition = partitionQuarantinedCloses(context.allCloses);
  const enters = indexEnters(context.decisions);
  return aggregateRuleAttribution(context, partition, (close) =>
    resolveCloseAttribution(close, enters, context.enterLookbackMs),
  );
}

function ledgerInputOf(close: AttributionPosition) {
  return {
    depositedUsd: close.depositedUsd,
    realizedPnlUsd: close.realizedPnlUsd,
    provenanceKind: close.provenanceKind,
    emptyReap: close.emptyReap,
    entryFillVerified: close.entryFillVerified,
    repaired: close.repaired,
  };
}

/**
 * Blood-primary rule attribution: the legacy-ENTER window pick and the
 * closed-ledger classification dispatch to the `analytics` kernel family; the
 * float PnL aggregation stays TypeScript.
 */
export async function buildRuleAttributionKernelPrimary(
  input: {
    readonly decisions: readonly AttributionDecision[];
    readonly positions: readonly AttributionPosition[];
    readonly now?: number;
    readonly windowMs?: number;
    readonly enterLookbackMs?: number;
  },
  deps: AnalyticsKernelDeps = {},
): Promise<RuleAttributionReport> {
  try {
    return await buildRuleAttributionWithKernels(input, deps);
  } catch (error) {
    logger.debug(
      `[analytics] Blood rule-attribution kernel unavailable (${error instanceof Error ? error.message : String(error)}); using the TypeScript oracle`,
    );
    return buildRuleAttribution(input);
  }
}

async function buildRuleAttributionWithKernels(
  input: {
    readonly decisions: readonly AttributionDecision[];
    readonly positions: readonly AttributionPosition[];
    readonly now?: number;
    readonly windowMs?: number;
    readonly enterLookbackMs?: number;
  },
  deps: AnalyticsKernelDeps,
): Promise<RuleAttributionReport> {
  const context = prepareAttributionContext(input);
  const classifications = await classifyLedgerRowsKernel(
    context.allCloses.map(ledgerInputOf),
    deps,
  );
  const quarantinedByReason = emptyQuarantineByReason();
  let quarantinedCloses = 0;
  const closes: AttributionPosition[] = [];
  context.allCloses.forEach((close, index) => {
    const classification = classifications[index] ?? {
      economic: true,
      quarantineReason: null,
    };
    if (!classification.economic && classification.quarantineReason !== null) {
      quarantinedCloses += 1;
      quarantinedByReason[classification.quarantineReason] += 1;
    } else {
      closes.push(close);
    }
  });
  const partition: QuarantinePartition = { closes, quarantinedCloses, quarantinedByReason };
  const enters = indexEnters(context.decisions);

  const queryIndexByClose = new Map<number, number>();
  const queries: AttributionEnterQuery[] = [];
  closes.forEach((close, index) => {
    if (exactAttributionEnter(close, enters) !== undefined) return;
    if (!Number.isFinite(close.openedAt)) return;
    const legacy = legacyPoolEnters(enters, close.poolAddress);
    if (legacy === undefined) return;
    queryIndexByClose.set(index, queries.length);
    queries.push({
      tsDesc: legacy.map((decision) => decision.timestamp),
      openedAtMs: close.openedAt,
      lookbackMs: context.enterLookbackMs,
      skewMs: CLOCK_SKEW_MS,
    });
  });
  const picks = await attributionEnterIndexBatch(queries, deps);

  return aggregateRuleAttribution(context, partition, (close, index) => {
    const exact = exactAttributionEnter(close, enters);
    if (exact !== undefined) return closeAttributionForEnter(exact);
    const legacy = legacyPoolEnters(enters, close.poolAddress);
    if (legacy === undefined || !Number.isFinite(close.openedAt)) return UNATTRIBUTED_CLOSE;
    const queryIndex = queryIndexByClose.get(index);
    const pick = queryIndex === undefined ? -1 : (picks[queryIndex] ?? -1);
    const enter = pick < 0 ? undefined : legacy[pick];
    return enter === undefined ? UNATTRIBUTED_CLOSE : closeAttributionForEnter(enter);
  });
}
