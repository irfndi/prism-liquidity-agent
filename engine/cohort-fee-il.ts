/**
 * Realized fee-vs-IL decomposition and a causal entry-veto simulator over the
 * closed ledger (pure, read-only evidence).
 *
 * The strategy scorecard already slices closed cohorts by hold duration and
 * quote leg, but it reports claimed fees and net PnL side by side, so a close
 * that earned fees AND lost more to the price move reads the same as a close
 * that simply earned nothing. Every closed row carries both numbers
 * (`cumulative_fees_claimed_usd` and `realized_pnl_usd`, where the realized
 * identity already includes the claimed fees), so the fee capture and the
 * residual non-fee leg can be separated exactly:
 *
 *   liquidityPnlUsd = realizedPnlUsd − claimedFeesUsd
 *
 * The residual is NOT pure impermanent loss: it also carries farm rewards and
 * the modeled close costs, so it is reported as the liquidity leg and the
 * IL-dominance flag reads "claimed fees, and the non-fee leg lost more than
 * those fees returned".
 *
 * The simulator then replays the closed ledger CAUSALLY to price candidate
 * entry vetoes: a rule may only read closes on the same pool that were already
 * closed before the position's own entry time (`openedAt`), and a close whose
 * own entry was vetoed never enters the counterfactual history. Entries are
 * split chronologically by ENTRY time into a train fold and a test fold so a
 * test-fold outcome can never inform a train-fold decision. Any candidate that
 * vetoes a position's ENTER removes that position's realized PnL from the book,
 * so the measured effect of a veto is the negative of the vetoed PnL.
 *
 * Nothing here feeds a live strategy knob, config default, risk gate or sizing
 * decision: it is evidence the operator reads before flipping a default.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** Minimum test-fold priced closes a veto must refuse before it can be called supported. */
const COHORT_VETO_MIN_TEST_CLOSES = 3;

interface FeeIlBucketDefinition {
  readonly key: string;
  readonly label: string;
}

/** Same hold-duration buckets the strategy scorecard reports. */
const HOLD_DURATION_BUCKETS: ReadonlyArray<FeeIlBucketDefinition> = [
  { key: "under-15m", label: "<15m" },
  { key: "15m-1h", label: "15m-1h" },
  { key: "1h-4h", label: "1h-4h" },
  { key: "4h-12h", label: "4h-12h" },
  { key: "12h-plus", label: ">=12h" },
  { key: "unknown", label: "unknown" },
];

/** Same quote-leg buckets the strategy scorecard reports. */
const QUOTE_TOKEN_BUCKETS: ReadonlyArray<FeeIlBucketDefinition> = [
  { key: "sol", label: "SOL" },
  { key: "usdc", label: "USDC" },
  { key: "stable-other", label: "stable-other" },
  { key: "exotic", label: "exotic" },
  { key: "unknown", label: "unknown" },
];

export interface CohortFeeIlRow {
  readonly positionId?: string | null | undefined;
  readonly poolAddress?: string | null | undefined;
  readonly openedAt?: number | null | undefined;
  readonly closedAt?: number | null | undefined;
  readonly realizedPnlUsd?: number | null | undefined;
  readonly cumulativeFeesClaimedUsd?: number | null | undefined;
  readonly tokenYSymbol?: string | null | undefined;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

/** Fees are only usable as a measured quantity when finite and non-negative. */
function feesOrNull(value: number | null | undefined): number | null {
  const fees = finiteOrNull(value);
  return fees === null || fees < 0 ? null : fees;
}

export function holdDurationBucketKey(row: CohortFeeIlRow): string {
  const openedAt = finiteOrNull(row.openedAt);
  const closedAt = finiteOrNull(row.closedAt);
  if (openedAt === null || closedAt === null || openedAt < 0 || closedAt < 0) return "unknown";
  if (closedAt < openedAt) return "unknown";
  const durationMs = closedAt - openedAt;
  if (durationMs < 15 * MINUTE_MS) return "under-15m";
  if (durationMs < HOUR_MS) return "15m-1h";
  if (durationMs < 4 * HOUR_MS) return "1h-4h";
  if (durationMs < 12 * HOUR_MS) return "4h-12h";
  return "12h-plus";
}

export function quoteTokenBucketKey(row: CohortFeeIlRow): string {
  const symbol = (row.tokenYSymbol ?? "").trim().toUpperCase();
  if (symbol.length === 0) return "unknown";
  if (symbol === "SOL" || symbol === "WSOL") return "sol";
  if (symbol === "USDC") return "usdc";
  if (symbol === "USDT" || symbol === "PYUSD" || symbol === "EURC") return "stable-other";
  return "exotic";
}

interface FeeIlDecomposition {
  readonly claimedFeesUsd: number | null;
  readonly liquidityPnlUsd: number | null;
  readonly netPnlUsd: number | null;
  /** Claimed fees were positive and the non-fee leg lost more than they returned. */
  readonly ilDominates: boolean;
  /** `claimedFeesUsd / |liquidityPnlUsd|` when the non-fee leg lost money, else null. */
  readonly feeCoverageRatio: number | null;
  /** Both the fee claim and a priced net PnL were measured. */
  readonly complete: boolean;
}

function liquidityLossOf(liquidityPnlUsd: number | null): number | null {
  return liquidityPnlUsd !== null && liquidityPnlUsd < 0 ? Math.abs(liquidityPnlUsd) : null;
}

/**
 * Split one closed row into fee capture and the residual non-fee leg. Unknown
 * inputs stay null — an unmeasured fee claim is never read as zero fees, and a
 * row is only `complete` when both sides were measured.
 */
function decomposeFeeVsIl(row: CohortFeeIlRow): FeeIlDecomposition {
  const netPnlUsd = finiteOrNull(row.realizedPnlUsd);
  const claimedFeesUsd = feesOrNull(row.cumulativeFeesClaimedUsd);
  const liquidityPnlUsd =
    netPnlUsd !== null && claimedFeesUsd !== null ? netPnlUsd - claimedFeesUsd : null;
  const liquidityLossUsd = liquidityLossOf(liquidityPnlUsd);
  const ilDominates =
    claimedFeesUsd !== null &&
    claimedFeesUsd > 0 &&
    liquidityLossUsd !== null &&
    liquidityLossUsd > claimedFeesUsd;
  const feeCoverageRatio =
    claimedFeesUsd !== null && liquidityLossUsd !== null && liquidityLossUsd > 0
      ? claimedFeesUsd / liquidityLossUsd
      : null;
  return {
    claimedFeesUsd,
    liquidityPnlUsd,
    netPnlUsd,
    ilDominates,
    feeCoverageRatio,
    complete: claimedFeesUsd !== null && netPnlUsd !== null,
  };
}

interface FeeIlCohortRow {
  readonly key: string;
  readonly label: string;
  readonly closes: number;
  readonly pricedCloses: number;
  /** Closes whose fee claim and priced net PnL were both measured. */
  readonly decomposedCloses: number;
  readonly claimedFeesUsd: number;
  readonly liquidityPnlUsd: number | null;
  readonly netPnlUsd: number | null;
  readonly ilDominantCloses: number;
  readonly ilDominantSharePct: number | null;
  /** Aggregate fee capture divided by the aggregate non-fee loss (null when no loss). */
  readonly feeCoverageRatio: number | null;
}

function summarizeFeeIlBuckets(
  definitions: ReadonlyArray<FeeIlBucketDefinition>,
  rows: ReadonlyArray<CohortFeeIlRow>,
  keyOf: (row: CohortFeeIlRow) => string,
): FeeIlCohortRow[] {
  const accumulators = new Map(
    definitions.map((definition) => [
      definition.key,
      {
        closes: 0,
        pricedCloses: 0,
        decomposedCloses: 0,
        claimedFeesUsd: 0,
        liquidityPnlUsd: 0,
        netPnlUsd: 0,
        ilDominantCloses: 0,
      },
    ]),
  );
  const fallbackKey = definitions[definitions.length - 1]!.key;
  for (const row of rows) {
    const bucketKey = keyOf(row);
    const bucket = accumulators.get(bucketKey) ?? accumulators.get(fallbackKey)!;
    bucket.closes += 1;
    const decomposition = decomposeFeeVsIl(row);
    if (decomposition.claimedFeesUsd !== null)
      bucket.claimedFeesUsd += decomposition.claimedFeesUsd;
    if (decomposition.netPnlUsd !== null) {
      bucket.pricedCloses += 1;
      bucket.netPnlUsd += decomposition.netPnlUsd;
    }
    if (decomposition.complete) {
      bucket.decomposedCloses += 1;
      bucket.liquidityPnlUsd += decomposition.liquidityPnlUsd ?? 0;
    }
    if (decomposition.ilDominates) bucket.ilDominantCloses += 1;
  }
  return definitions.map((definition) => {
    const bucket = accumulators.get(definition.key)!;
    const liquidityKnown = bucket.decomposedCloses > 0;
    const liquidityLossUsd =
      liquidityKnown && bucket.liquidityPnlUsd < 0 ? Math.abs(bucket.liquidityPnlUsd) : null;
    return {
      key: definition.key,
      label: definition.label,
      closes: bucket.closes,
      pricedCloses: bucket.pricedCloses,
      decomposedCloses: bucket.decomposedCloses,
      claimedFeesUsd: bucket.claimedFeesUsd,
      liquidityPnlUsd: liquidityKnown ? bucket.liquidityPnlUsd : null,
      netPnlUsd: bucket.pricedCloses > 0 ? bucket.netPnlUsd : null,
      ilDominantCloses: bucket.ilDominantCloses,
      ilDominantSharePct:
        bucket.decomposedCloses > 0
          ? (bucket.ilDominantCloses / bucket.decomposedCloses) * 100
          : null,
      feeCoverageRatio:
        liquidityLossUsd !== null && liquidityLossUsd > 0
          ? bucket.claimedFeesUsd / liquidityLossUsd
          : null,
    };
  });
}

type CohortVetoRuleId =
  | "quote-exotic"
  | "pool-prior-loss"
  | "pool-fee-il-memory"
  | "pool-fee-il-coverage";

interface CohortVetoRule {
  readonly id: CohortVetoRuleId;
  readonly label: string;
  readonly description: string;
}

const COHORT_VETO_RULES: ReadonlyArray<CohortVetoRule> = [
  {
    id: "quote-exotic",
    label: "exotic quote leg",
    description:
      "veto when the quote leg (tokenY) is neither SOL/WSOL, USDC nor a known stable — the shape the default-on quote allowlist already refuses",
  },
  {
    id: "pool-prior-loss",
    label: "pool prior loss",
    description:
      "veto when this pool already has a prior PRICED losing close — the shipped opt-in pool loss memory gate, replayed here as the benchmark",
  },
  {
    id: "pool-fee-il-memory",
    label: "pool fee-vs-IL memory",
    description:
      "veto when this pool already produced a PRICED close that claimed fees and still lost more to the non-fee leg than those fees returned",
  },
  {
    id: "pool-fee-il-coverage",
    label: "pool fee-vs-IL coverage",
    description:
      "veto when this pool's prior decomposed PRICED closes together captured less in fees than the non-fee leg lost",
  },
];

export interface CohortVetoSimulationRule {
  readonly id: CohortVetoRuleId;
  readonly label: string;
  readonly description: string;
  readonly vetoedCloses: number;
  readonly vetoedPricedCloses: number;
  readonly vetoedNetPnlUsd: number | null;
  readonly vetoedFeesUsd: number;
  /** Improvement to the closed book's net PnL had every vetoed ENTER been skipped. */
  readonly deltaNetPnlUsd: number | null;
  readonly trainDeltaUsd: number | null;
  readonly testDeltaUsd: number | null;
  readonly testVetoedPricedCloses: number;
  readonly outOfSampleSupported: boolean;
}

export interface CohortVetoSimulation {
  readonly note: string;
  readonly closes: number;
  readonly pricedCloses: number;
  readonly allNetPnlUsd: number | null;
  readonly trainPricedCloses: number;
  readonly testPricedCloses: number;
  readonly byHoldDuration: ReadonlyArray<FeeIlCohortRow>;
  readonly byQuoteToken: ReadonlyArray<FeeIlCohortRow>;
  readonly rules: ReadonlyArray<CohortVetoSimulationRule>;
}

export interface CohortVetoSimulationOptions {
  /**
   * Closes used ONLY as prior pool history (for example closes that pre-date
   * the report window). They are never scored, and they are assumed to have
   * executed.
   */
  readonly historyRows?: ReadonlyArray<CohortFeeIlRow> | undefined;
}

const COHORT_VETO_SIMULATION_NOTE =
  "diagnostic evidence only: no veto is armed and no strategy default changes. " +
  "The non-fee leg is realizedPnlUsd − claimedFeesUsd, so it carries the price move, farm rewards and the modeled close costs — not pure impermanent loss. " +
  "Each rule is replayed CAUSALLY: a rule may only read the counterfactual's still-retained closes on the same pool that closed strictly before the position's own entry time, " +
  "a vetoed close never becomes later history, and rows whose entry time or fee measurement is unknown fail open. " +
  "Entries are split chronologically by ENTRY time into a train and a test fold; a rule is outOfSampleSupported only when the test fold vetoes at least " +
  String(COHORT_VETO_MIN_TEST_CLOSES) +
  " priced closes, improves net PnL there, and does not lose PnL on the train fold";

type Fold = "train" | "test";

interface ReplayClose {
  readonly index: number;
  readonly poolAddress: string | null;
  readonly openedAt: number | null;
  readonly closedAt: number | null;
  readonly realizedPnlUsd: number | null;
  readonly claimedFeesUsd: number | null;
  readonly liquidityPnlUsd: number | null;
  readonly ilDominates: boolean;
  readonly complete: boolean;
  readonly quoteBucket: string;
  readonly fold: Fold | null;
  /** A close time earlier than its own open time is never usable as history. */
  readonly validOrder: boolean;
}

function normalizeClose(row: CohortFeeIlRow, index: number, fold: Fold | null): ReplayClose {
  const decomposition = decomposeFeeVsIl(row);
  const pool = (row.poolAddress ?? "").trim();
  const openedAt = finiteOrNull(row.openedAt);
  const closedAt = finiteOrNull(row.closedAt);
  return {
    index,
    poolAddress: pool.length > 0 ? pool : null,
    openedAt,
    closedAt,
    realizedPnlUsd: decomposition.netPnlUsd,
    claimedFeesUsd: decomposition.claimedFeesUsd,
    liquidityPnlUsd: decomposition.liquidityPnlUsd,
    ilDominates: decomposition.ilDominates,
    complete: decomposition.complete,
    quoteBucket: quoteTokenBucketKey(row),
    fold,
    validOrder: openedAt === null || closedAt === null || closedAt >= openedAt,
  };
}

/**
 * Assign each priced entry to a chronological fold by ENTRY time, so a
 * test-fold outcome can never reach a train-fold decision. Entries without a
 * finite entry time, and unpriced rows, are never fold-scored.
 */
function assignFolds(rows: ReadonlyArray<CohortFeeIlRow>): (Fold | null)[] {
  const entries = rows
    .map((row, index) => ({
      index,
      openedAt: finiteOrNull(row.openedAt),
      priced: finiteOrNull(row.realizedPnlUsd) !== null,
    }))
    .filter((entry) => entry.priced && entry.openedAt !== null)
    .sort((left, right) => {
      if (left.openedAt !== right.openedAt) return left.openedAt! - right.openedAt!;
      return left.index - right.index;
    })
    .map((entry) => entry.index);
  const cut = Math.ceil(entries.length / 2);
  const folds: (Fold | null)[] = rows.map(() => null);
  entries.forEach((index, position) => {
    folds[index] = position < cut ? "train" : "test";
  });
  return folds;
}

/** Aggregate fee coverage over the decomposed closes only; unknown rows abstain. */
function coverageVeto(history: ReadonlyArray<ReplayClose>): boolean {
  let fees = 0;
  let liquidityPnl = 0;
  let decomposed = 0;
  for (const close of history) {
    if (!close.complete) continue;
    decomposed += 1;
    fees += close.claimedFeesUsd ?? 0;
    liquidityPnl += close.liquidityPnlUsd ?? 0;
  }
  return decomposed > 0 && liquidityPnl < 0 && fees < Math.abs(liquidityPnl);
}

function vetoedBy(
  rule: CohortVetoRuleId,
  row: ReplayClose,
  history: ReadonlyArray<ReplayClose>,
): boolean {
  switch (rule) {
    case "quote-exotic":
      return row.quoteBucket === "exotic";
    case "pool-prior-loss":
      return history.some((close) => (close.realizedPnlUsd ?? 0) < 0);
    case "pool-fee-il-memory":
      return history.some((close) => close.ilDominates);
    case "pool-fee-il-coverage":
      return coverageVeto(history);
  }
}

export type PoolFeeIlVetoRule = "pool-fee-il-memory" | "pool-fee-il-coverage";

export interface PoolFeeIlHistoryVeto {
  readonly rule: PoolFeeIlVetoRule;
  /** The prior close that tripped the memory rule; null for the aggregate coverage rule. */
  readonly offendingPositionId: string | null;
  readonly claimedFeesUsd: number;
  readonly liquidityPnlUsd: number;
  readonly decomposedCloses: number;
}

/**
 * Causal pool fee-vs-IL history verdict for one prospective entry, shared by
 * the default-off paper ENTRY gate so the armed rule is the simulated rule.
 * Only closes on the same pool that closed strictly before the entry time and
 * in valid order count; an unknown pool, entry time or fee claim fails open.
 *
 * `allClosedHistory` must be the complete closed ledger (every pool, every
 * time); the function applies the pool and causal filters itself. When both
 * rules are enabled and both trip, `pool-fee-il-memory` takes precedence.
 */
export function evaluatePoolFeeIlHistoryVeto(input: {
  readonly poolAddress: string | null | undefined;
  readonly entryOpenedAt: number | null | undefined;
  readonly allClosedHistory: ReadonlyArray<CohortFeeIlRow>;
  readonly memoryEnabled: boolean;
  readonly coverageEnabled: boolean;
}): PoolFeeIlHistoryVeto | null {
  if (!input.memoryEnabled && !input.coverageEnabled) return null;
  const pool = (input.poolAddress ?? "").trim();
  const entryOpenedAt = finiteOrNull(input.entryOpenedAt);
  if (pool.length === 0 || entryOpenedAt === null) return null;
  const prior = causalPoolHistory(input.allClosedHistory, pool, entryOpenedAt);
  if (prior.length === 0) return null;
  return (
    (input.memoryEnabled ? memoryHistoryVeto(prior) : null) ??
    (input.coverageEnabled ? coverageHistoryVeto(prior) : null)
  );
}

interface DecomposedPriorClose {
  readonly row: CohortFeeIlRow;
  readonly decomposition: ReturnType<typeof decomposeFeeVsIl>;
}

/** Closes on this pool that closed strictly before the entry, in valid order. */
function causalPoolHistory(
  history: ReadonlyArray<CohortFeeIlRow>,
  pool: string,
  entryOpenedAt: number,
): DecomposedPriorClose[] {
  return history
    .filter((row) => {
      if ((row.poolAddress ?? "").trim() !== pool) return false;
      const closedAt = finiteOrNull(row.closedAt);
      if (closedAt === null || closedAt >= entryOpenedAt) return false;
      const openedAt = finiteOrNull(row.openedAt);
      return openedAt === null || closedAt >= openedAt;
    })
    .map((row) => ({ row, decomposition: decomposeFeeVsIl(row) }));
}

function memoryHistoryVeto(
  prior: ReadonlyArray<DecomposedPriorClose>,
): PoolFeeIlHistoryVeto | null {
  const dominant = prior.find(({ decomposition }) => decomposition.ilDominates);
  if (dominant === undefined) return null;
  const { claimedFeesUsd, liquidityPnlUsd } = dominant.decomposition;
  if (claimedFeesUsd === null || liquidityPnlUsd === null) return null;
  return {
    rule: "pool-fee-il-memory",
    offendingPositionId: (dominant.row.positionId ?? "").trim() || null,
    claimedFeesUsd,
    liquidityPnlUsd,
    decomposedCloses: prior.filter(({ decomposition }) => decomposition.complete).length,
  };
}

function coverageHistoryVeto(
  prior: ReadonlyArray<DecomposedPriorClose>,
): PoolFeeIlHistoryVeto | null {
  let fees = 0;
  let liquidityPnl = 0;
  let decomposed = 0;
  for (const { decomposition } of prior) {
    if (!decomposition.complete) continue;
    decomposed += 1;
    fees += decomposition.claimedFeesUsd ?? 0;
    liquidityPnl += decomposition.liquidityPnlUsd ?? 0;
  }
  if (decomposed === 0 || liquidityPnl >= 0 || fees >= Math.abs(liquidityPnl)) return null;
  return {
    rule: "pool-fee-il-coverage",
    offendingPositionId: null,
    claimedFeesUsd: fees,
    liquidityPnlUsd: liquidityPnl,
    decomposedCloses: decomposed,
  };
}

interface RuleAccumulator {
  vetoedCloses: number;
  vetoedPricedCloses: number;
  vetoedNetPnlUsd: number;
  vetoedFeesUsd: number;
  trainDeltaUsd: number;
  trainPriced: number;
  testDeltaUsd: number;
  testPriced: number;
}

function emptyRuleAccumulator(): RuleAccumulator {
  return {
    vetoedCloses: 0,
    vetoedPricedCloses: 0,
    vetoedNetPnlUsd: 0,
    vetoedFeesUsd: 0,
    trainDeltaUsd: 0,
    trainPriced: 0,
    testDeltaUsd: 0,
    testPriced: 0,
  };
}

/** Price one vetoed close into a rule's accumulator (skipping it removes its PnL). */
function applyVeto(acc: RuleAccumulator, row: ReplayClose): void {
  acc.vetoedCloses += 1;
  if (row.claimedFeesUsd !== null) acc.vetoedFeesUsd += row.claimedFeesUsd;
  if (row.realizedPnlUsd === null) return;
  acc.vetoedPricedCloses += 1;
  acc.vetoedNetPnlUsd += row.realizedPnlUsd;
  if (row.fold === "train") {
    acc.trainDeltaUsd -= row.realizedPnlUsd;
    acc.trainPriced += 1;
  } else if (row.fold === "test") {
    acc.testDeltaUsd -= row.realizedPnlUsd;
    acc.testPriced += 1;
  }
}

/**
 * One rule's chronological replay. The sweep walks entries in entry-time order
 * and, for each, reads only the retained closes on its pool that closed
 * strictly earlier; a close whose own entry was vetoed never joins the pool's
 * retained history, so the counterfactual stays internally consistent.
 */
function replayRuleVetoes(
  rule: CohortVetoRuleId,
  scored: ReadonlyArray<ReplayClose>,
  historyOnly: ReadonlyArray<ReplayClose>,
): ReadonlyArray<boolean> {
  const entries = scored
    .filter((row) => row.openedAt !== null)
    .sort((left, right) => left.openedAt! - right.openedAt! || left.index - right.index);
  const timedCloses = [...scored, ...historyOnly]
    .filter((row) => row.closedAt !== null && row.validOrder)
    .sort((left, right) => left.closedAt! - right.closedAt! || left.index - right.index);
  const historyOnlyIndexes = new Set(historyOnly.map((row) => row.index));
  const retainedByPool = new Map<string, ReplayClose[]>();
  const vetoed = scored.map(() => false);
  let cursor = 0;
  const addClose = (close: ReplayClose): void => {
    if (close.poolAddress === null) return;
    const pool = close.poolAddress;
    const retained = retainedByPool.get(pool) ?? [];
    retained.push(close);
    retainedByPool.set(pool, retained);
  };
  for (const entry of entries) {
    const at = entry.openedAt!;
    while (cursor < timedCloses.length && timedCloses[cursor]!.closedAt! < at) {
      const close = timedCloses[cursor]!;
      cursor += 1;
      const wasVetoed =
        !historyOnlyIndexes.has(close.index) &&
        close.openedAt !== null &&
        vetoed[close.index] === true;
      if (!wasVetoed) addClose(close);
    }
    if (entry.poolAddress === null) continue;
    const history = retainedByPool.get(entry.poolAddress) ?? [];
    if (vetoedBy(rule, entry, history)) vetoed[entry.index] = true;
  }
  return vetoed;
}

/**
 * Replay every closed row against every candidate entry veto. Decisions never
 * look at the row's own outcome: only retains-closes on the same pool that
 * closed strictly before this position's entry time are read, and a vetoed
 * close never becomes history for a later entry.
 */
export function simulateCohortEntryVetoes(
  rows: ReadonlyArray<CohortFeeIlRow>,
  options: CohortVetoSimulationOptions = {},
): CohortVetoSimulation {
  const folds = assignFolds(rows);
  const scored = rows.map((row, index) => normalizeClose(row, index, folds[index] ?? null));
  const historyRows = options.historyRows ?? [];
  const historyOnly = historyRows.map((row, index) =>
    normalizeClose(row, rows.length + index, null),
  );
  const accumulators = new Map<CohortVetoRuleId, RuleAccumulator>(
    COHORT_VETO_RULES.map((rule) => [rule.id, emptyRuleAccumulator()]),
  );
  let allNetPnlUsd = 0;
  let pricedCloses = 0;
  for (const row of scored) {
    if (row.realizedPnlUsd === null) continue;
    allNetPnlUsd += row.realizedPnlUsd;
    pricedCloses += 1;
  }
  for (const rule of COHORT_VETO_RULES) {
    const vetoed = replayRuleVetoes(rule.id, scored, historyOnly);
    const acc = accumulators.get(rule.id)!;
    for (const row of scored) {
      if (vetoed[row.index] !== true) continue;
      applyVeto(acc, row);
    }
  }
  const rules: CohortVetoSimulationRule[] = COHORT_VETO_RULES.map((rule) => {
    const acc = accumulators.get(rule.id)!;
    return {
      id: rule.id,
      label: rule.label,
      description: rule.description,
      vetoedCloses: acc.vetoedCloses,
      vetoedPricedCloses: acc.vetoedPricedCloses,
      vetoedNetPnlUsd: acc.vetoedPricedCloses > 0 ? acc.vetoedNetPnlUsd : null,
      vetoedFeesUsd: acc.vetoedFeesUsd,
      deltaNetPnlUsd: acc.vetoedPricedCloses > 0 ? -acc.vetoedNetPnlUsd : null,
      trainDeltaUsd: acc.trainPriced > 0 ? acc.trainDeltaUsd : null,
      testDeltaUsd: acc.testPriced > 0 ? acc.testDeltaUsd : null,
      testVetoedPricedCloses: acc.testPriced,
      outOfSampleSupported:
        acc.testPriced >= COHORT_VETO_MIN_TEST_CLOSES &&
        acc.testDeltaUsd > 0 &&
        acc.trainDeltaUsd >= 0,
    };
  });
  return {
    note: COHORT_VETO_SIMULATION_NOTE,
    closes: rows.length,
    pricedCloses,
    allNetPnlUsd: pricedCloses > 0 ? allNetPnlUsd : null,
    trainPricedCloses: scored.filter((row) => row.fold === "train").length,
    testPricedCloses: scored.filter((row) => row.fold === "test").length,
    byHoldDuration: summarizeFeeIlBuckets(HOLD_DURATION_BUCKETS, rows, holdDurationBucketKey),
    byQuoteToken: summarizeFeeIlBuckets(QUOTE_TOKEN_BUCKETS, rows, quoteTokenBucketKey),
    rules,
  };
}
