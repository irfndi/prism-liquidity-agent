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
 * liquidity leg can be separated exactly:
 *
 *   liquidityPnlUsd = realizedPnlUsd − claimedFeesUsd
 *
 * A close is IL-dominated when it claimed fees and the liquidity leg lost more
 * than those fees returned — the "fees captured but IL dominates" cohort.
 *
 * The simulator then replays the closed ledger CAUSALLY to price candidate
 * entry vetoes: a rule may only read closes on the same pool that were already
 * closed at or before the position's own entry time (`openedAt`), so no rule
 * can see its own outcome or any later close. Any candidate that vetoes a
 * position's ENTER removes that position's realized PnL from the book, so the
 * measured effect of a veto is the negative of the vetoed PnL. Closes are
 * split chronologically into a train fold and a test fold (the autoresearch
 * walk-forward discipline) and a rule is only `outOfSampleSupported` when the
 * test fold alone both vetoes enough closes and improves net PnL without the
 * train fold disagreeing.
 *
 * Nothing here feeds a live strategy knob, config default, risk gate or sizing
 * decision: it is evidence the operator reads before flipping a default.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** Minimum test-fold priced closes a veto must refuse before it can be called supported. */
export const COHORT_VETO_MIN_TEST_CLOSES = 3;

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

export interface FeeIlDecomposition {
  readonly claimedFeesUsd: number | null;
  readonly liquidityPnlUsd: number | null;
  readonly netPnlUsd: number | null;
  /** Claimed fees were positive and the liquidity leg lost more than they returned. */
  readonly ilDominates: boolean;
  /** `claimedFeesUsd / |liquidityPnlUsd|` when the liquidity leg lost money, else null. */
  readonly feeCoverageRatio: number | null;
}

/**
 * Split one closed row into fee capture and the liquidity leg. Unknown inputs
 * stay null — an unmeasured fee claim is never read as zero fees.
 */
function liquidityLossOf(liquidityPnlUsd: number | null): number | null {
  return liquidityPnlUsd !== null && liquidityPnlUsd < 0 ? Math.abs(liquidityPnlUsd) : null;
}

export function decomposeFeeVsIl(row: CohortFeeIlRow): FeeIlDecomposition {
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
  return { claimedFeesUsd, liquidityPnlUsd, netPnlUsd, ilDominates, feeCoverageRatio };
}

interface FeeIlCohortRow {
  readonly key: string;
  readonly label: string;
  readonly closes: number;
  readonly pricedCloses: number;
  readonly claimedFeesUsd: number;
  readonly liquidityPnlUsd: number | null;
  readonly netPnlUsd: number | null;
  readonly ilDominantCloses: number;
  readonly ilDominantSharePct: number | null;
  /** Aggregate fee capture divided by the aggregate liquidity loss (null when no loss). */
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
        claimedFeesUsd: 0,
        liquidityPnlUsd: 0,
        liquidityKnown: false,
        netPnlUsd: 0,
        ilDominantCloses: 0,
      },
    ]),
  );
  const fallbackKey = definitions[definitions.length - 1]!.key;
  for (const row of rows) {
    const key = accumulators.has(keyOf(row)) ? keyOf(row) : fallbackKey;
    const acc = accumulators.get(key)!;
    acc.closes += 1;
    const decomposition = decomposeFeeVsIl(row);
    if (decomposition.claimedFeesUsd !== null) acc.claimedFeesUsd += decomposition.claimedFeesUsd;
    if (decomposition.netPnlUsd !== null) {
      acc.pricedCloses += 1;
      acc.netPnlUsd += decomposition.netPnlUsd;
    }
    if (decomposition.liquidityPnlUsd !== null) {
      acc.liquidityPnlUsd += decomposition.liquidityPnlUsd;
      acc.liquidityKnown = true;
    }
    if (decomposition.ilDominates) acc.ilDominantCloses += 1;
  }
  return definitions.map((definition) => {
    const acc = accumulators.get(definition.key)!;
    const liquidityLossUsd =
      acc.liquidityKnown && acc.liquidityPnlUsd < 0 ? Math.abs(acc.liquidityPnlUsd) : null;
    return {
      key: definition.key,
      label: definition.label,
      closes: acc.closes,
      pricedCloses: acc.pricedCloses,
      claimedFeesUsd: acc.claimedFeesUsd,
      liquidityPnlUsd: acc.liquidityKnown ? acc.liquidityPnlUsd : null,
      netPnlUsd: acc.pricedCloses > 0 ? acc.netPnlUsd : null,
      ilDominantCloses: acc.ilDominantCloses,
      ilDominantSharePct:
        acc.pricedCloses > 0 ? (acc.ilDominantCloses / acc.pricedCloses) * 100 : null,
      feeCoverageRatio:
        liquidityLossUsd !== null && liquidityLossUsd > 0
          ? acc.claimedFeesUsd / liquidityLossUsd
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
      "veto when this pool already produced a PRICED close that claimed fees and still lost more to the liquidity leg than those fees returned",
  },
  {
    id: "pool-fee-il-coverage",
    label: "pool fee-vs-IL coverage",
    description:
      "veto when this pool's prior PRICED closes together captured less in fees than the liquidity leg lost",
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

const COHORT_VETO_SIMULATION_NOTE =
  "diagnostic evidence only: no veto is armed and no strategy default changes. Each rule is replayed CAUSALLY (a rule may only read closes on the same pool that closed at or before the position's own entry time) and priced as the negative of the vetoed realized PnL; closes are split chronologically into a train and a test fold and a rule is outOfSampleSupported only when the test fold vetoes at least " +
  String(COHORT_VETO_MIN_TEST_CLOSES) +
  " priced closes, improves net PnL there, and does not lose PnL on the train fold";

interface NormalizedClose {
  readonly poolAddress: string | null;
  readonly openedAt: number | null;
  readonly closedAt: number | null;
  readonly realizedPnlUsd: number | null;
  readonly claimedFeesUsd: number | null;
  readonly liquidityPnlUsd: number | null;
  readonly ilDominates: boolean;
  readonly quoteBucket: string;
  readonly fold: "train" | "test" | null;
}

type Fold = "train" | "test";

function normalizeClose(row: CohortFeeIlRow, fold: Fold | null): NormalizedClose {
  const decomposition = decomposeFeeVsIl(row);
  const pool = (row.poolAddress ?? "").trim();
  return {
    poolAddress: pool.length > 0 ? pool : null,
    openedAt: finiteOrNull(row.openedAt),
    closedAt: finiteOrNull(row.closedAt),
    realizedPnlUsd: decomposition.netPnlUsd,
    claimedFeesUsd: decomposition.claimedFeesUsd,
    liquidityPnlUsd: decomposition.liquidityPnlUsd,
    ilDominates: decomposition.ilDominates,
    quoteBucket: quoteTokenBucketKey(row),
    fold,
  };
}

/**
 * Assign each priced close to a chronological fold. A close is only knowable at
 * its close time, so the sorted close time is the ordering key (unpriced rows
 * and rows without a close time are never fold-scored).
 */
function assignFolds(rows: ReadonlyArray<CohortFeeIlRow>): (Fold | null)[] {
  const pricedIndexes = rows
    .map((row, index) => ({
      index,
      closedAt: finiteOrNull(row.closedAt),
      priced: finiteOrNull(row.realizedPnlUsd) !== null,
    }))
    .filter((entry) => entry.priced)
    .sort((left, right) => {
      const leftAt = left.closedAt ?? Number.POSITIVE_INFINITY;
      const rightAt = right.closedAt ?? Number.POSITIVE_INFINITY;
      if (leftAt !== rightAt) return leftAt - rightAt;
      return left.index - right.index;
    })
    .map((entry) => entry.index);
  const cut = Math.ceil(pricedIndexes.length / 2);
  const folds: (Fold | null)[] = rows.map(() => null);
  pricedIndexes.forEach((index, position) => {
    folds[index] = position < cut ? "train" : "test";
  });
  return folds;
}

/** Closes on `pool` already known at `openedAt` (closed at or before entry). */
function priorPoolCloses(
  closes: ReadonlyArray<NormalizedClose>,
  pool: string,
  openedAt: number,
): ReadonlyArray<NormalizedClose> {
  return closes.filter(
    (close) =>
      close.poolAddress === pool &&
      close.closedAt !== null &&
      close.closedAt <= openedAt &&
      close.realizedPnlUsd !== null,
  );
}

function vetoedBy(
  rule: CohortVetoRuleId,
  row: NormalizedClose,
  history: ReadonlyArray<NormalizedClose>,
): boolean {
  switch (rule) {
    case "quote-exotic":
      return row.quoteBucket === "exotic";
    case "pool-prior-loss":
      return history.some((close) => (close.realizedPnlUsd ?? 0) < 0);
    case "pool-fee-il-memory":
      return history.some((close) => close.ilDominates);
    case "pool-fee-il-coverage": {
      if (history.length === 0) return false;
      let fees = 0;
      let liquidityPnl = 0;
      for (const close of history) {
        fees += close.claimedFeesUsd ?? 0;
        liquidityPnl += close.liquidityPnlUsd ?? 0;
      }
      return liquidityPnl < 0 && fees < Math.abs(liquidityPnl);
    }
  }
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
function applyVeto(acc: RuleAccumulator, row: NormalizedClose): void {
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
 * Replay every closed row against every candidate entry veto. Decisions never
 * look at the row's own outcome: only closes on the same pool that were already
 * closed at or before this position's entry time are read.
 */
export function simulateCohortEntryVetoes(
  rows: ReadonlyArray<CohortFeeIlRow>,
): CohortVetoSimulation {
  const folds = assignFolds(rows);
  const closes = rows.map((row, index) => normalizeClose(row, folds[index] ?? null));
  const accumulators = new Map<CohortVetoRuleId, RuleAccumulator>(
    COHORT_VETO_RULES.map((rule) => [rule.id, emptyRuleAccumulator()]),
  );
  let allNetPnlUsd = 0;
  let pricedCloses = 0;
  for (const row of closes) {
    if (row.realizedPnlUsd !== null) {
      allNetPnlUsd += row.realizedPnlUsd;
      pricedCloses += 1;
    }
    const history =
      row.poolAddress !== null && row.openedAt !== null
        ? priorPoolCloses(closes, row.poolAddress, row.openedAt)
        : [];
    for (const rule of COHORT_VETO_RULES) {
      if (!vetoedBy(rule.id, row, history)) continue;
      applyVeto(accumulators.get(rule.id)!, row);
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
    trainPricedCloses: closes.filter((row) => row.fold === "train").length,
    testPricedCloses: closes.filter((row) => row.fold === "test").length,
    byHoldDuration: summarizeFeeIlBuckets(HOLD_DURATION_BUCKETS, rows, holdDurationBucketKey),
    byQuoteToken: summarizeFeeIlBuckets(QUOTE_TOKEN_BUCKETS, rows, quoteTokenBucketKey),
    rules,
  };
}
