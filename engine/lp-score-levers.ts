/**
 * LP-score LEVER report: for each of the five Fabriq-shaped dimensions, which
 * measurable ledger inputs move it, what today's value is, how many weighted
 * score points one unit of that input is worth at the current curve point, and
 * what input level the documented benchmark would need. Then a ranked backlog
 * that names the real engine knob/gate/lane attached to each lever.
 *
 * Rules this module keeps:
 * - Non-official. Fabriq publishes the dimensions and weights but not the
 *   curves, so every sensitivity is derived from Prism's own v2 curves
 *   (`lp-score-curves.ts`, `official: false`) — the same functions that produce
 *   the score, never a re-typed formula.
 * - Computed, not guessed. `pointsPerUnit` is the exact derivative of the
 *   curve (weighted by the Fabriq dimension weight) at today's value;
 *   `requiredInput` is the curve inverted at the benchmark score. A null input
 *   stays null — nothing is substituted.
 * - Labelled. Backlog items carry `confidence`: `measured` when both the input
 *   and the delta come from ledger data, `heuristic` when the curve math is
 *   exact but the attainable delta is a stated modelling assumption,
 *   `speculative` when the knob→input link is plausible but unmeasured here.
 * - Read-only. Nothing in the engine consumes this; it is a report block.
 */
import {
  LP_SCORE_CURVES,
  capitalEfficiencyLeverSensitivity,
  consistencyLeverSensitivity,
  feeEfficiencyLeverSensitivity,
  lossControlLeverSensitivity,
  profitLeverSensitivity,
  requiredCapitalEfficiencyForScore,
  requiredConsistencyRawForScore,
  requiredDepthForScore,
  requiredFeeBurdenRatioForScore,
  requiredProfitForScore,
  round4,
} from "./lp-score-curves.js";
import type {
  LpScoreBacklogItem,
  LpScoreCurveKind,
  LpScoreDimensionKey,
  LpScoreDimensionLever,
  LpScoreLeverConfidence,
  LpScoreLeverReport,
  LpScoreDimensions,
  LpScoreResult,
} from "./lp-score-types.js";

const DIMENSION_ORDER: ReadonlyArray<LpScoreDimensionKey> = [
  "feeEfficiency",
  "capitalEfficiency",
  "profitEarned",
  "lossControl",
  "consistency",
];

const DIMENSION_LABELS: Readonly<Record<LpScoreDimensionKey, string>> = {
  profitEarned: "profit earned",
  capitalEfficiency: "capital efficiency",
  feeEfficiency: "fee efficiency",
  consistency: "consistency",
  lossControl: "loss control",
};

const DIMENSION_CURVES: Readonly<Record<LpScoreDimensionKey, LpScoreCurveKind>> = {
  profitEarned: "saturating",
  capitalEfficiency: "saturating",
  feeEfficiency: "exponential-decay",
  consistency: "concave",
  lossControl: "exponential-decay",
};

/**
 * Where the GAP is measured from. Two references, deliberately separate because
 * they answer different questions:
 *
 * - `externalSnapshot`: the person's own Fabriq account as Fabriq scores it
 *   (23 Dec 2026, "this year"). This is the CURRENT state of the real LP score,
 *   so the missing points are `publicExample - externalSnapshot`, not
 *   `benchmark - Prism's own curve`. The external snapshot is a different
 *   period ("this year") with different policy cohorts, so it and Prism's
 *   recalibrated curve can disagree; the external number is the one the score
 *   is actually judged by.
 * - `publicExample`: the healthy-LP reference Prism already anchors its
 *   calibration on (profit ~19-21, capital ~87, fee ~58-63, consistency ~86)
 *   plus the external snapshot's loss control (78), i.e. the target row.
 *
 * Fabriq does not publish its curves, so a cross-implementation gap is a
 * direction-and-magnitude proxy; the lever SENSITIVITY still comes from
 * Prism's own curve, evaluated at the level Fabriq reports (the closest
 * available estimate of where the curve really sits).
 */
const LP_SCORE_EXTERNAL_SNAPSHOT = {
  source:
    'external Fabriq snapshot 2026-12-23 (USD, "this year"): total 24/100 — profit <0.01, capital 8, fee 1, consistency 76, loss 73',
  capturedAt: "2026-12-23",
  score: 24,
  dimensions: {
    profitEarned: 0.01,
    capitalEfficiency: 8,
    feeEfficiency: 1,
    consistency: 76,
    lossControl: 73,
  },
} satisfies {
  readonly source: string;
  readonly capturedAt: string;
  readonly score: number;
  readonly dimensions: LpScoreDimensions;
};

const LP_SCORE_BENCHMARK = {
  source:
    "public Fabriq example (profit ~19-21, capital ~87, fee ~58-63, consistency ~86) + external Fabriq snapshot 2026-12-21 loss control 78",
  dimensions: {
    profitEarned: 20,
    capitalEfficiency: 87,
    feeEfficiency: 60.5,
    consistency: 86,
    lossControl: 78,
  },
} satisfies { readonly source: string; readonly dimensions: LpScoreDimensions };

const LEVERS_NOTE =
  "Sensitivity = weighted score points per +1 unit of the input at TODAY's curve point " +
  "(weight x dScore/dInput of the v2 curve in lp-score-curves.ts), so it falls as the dimension " +
  "improves. requiredDriver is the curve inverted at the benchmark score. Backlog items name real " +
  "config keys and are labelled measured / heuristic / speculative; none of them change trading " +
  "behaviour here — this block is read-only and non-official, and Fabriq does not publish its curves.";

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function pctOrNull(value: number | null): number | null {
  return value === null ? null : round4(value);
}

interface LeverBase {
  readonly dimension: LpScoreDimensionKey;
  readonly label: string;
  readonly weight: number;
  readonly curve: LpScoreCurveKind;
  /** The level the curve is evaluated at for sensitivity (external when known). */
  readonly currentScore: number | null;
  readonly prismScore: number | null;
  readonly externalScore: number | null;
  readonly benchmarkScore: number | null;
  readonly gapPoints: number | null;
  readonly weightedGapPoints: number | null;
}

type DimensionLeverRest = Pick<
  LpScoreDimensionLever,
  "curveModel" | "driver" | "pointsPerDriverUnit" | "inputs"
>;

function scaledSensitivity(pointsPerUnit: number | null, factor: number): number | null {
  return pointsPerUnit === null ? null : round4(pointsPerUnit * factor);
}

const DIMENSION_BUILDERS: Readonly<
  Record<LpScoreDimensionKey, (base: LeverBase, result: LpScoreResult) => DimensionLeverRest>
> = {
  profitEarned: (base, result) => {
    const sensitivity = profitLeverSensitivity(base.currentScore, result.currency);
    const netPnl = finiteOrNull(result.metrics.netPnl);
    return {
      curveModel: `100 x (1 - e^(-max(netPnl, 0) / ${LP_SCORE_CURVES.profitReference[result.currency]}))`,
      driver: {
        key: "netPnl",
        unit: result.currency,
        current: netPnl,
        requiredForBenchmark: requiredProfitForScore(base.benchmarkScore, result.currency),
      },
      pointsPerDriverUnit: netPnl === null ? null : sensitivity,
      inputs: [
        {
          key: "netPnl",
          label: "net realized PnL (after modeled costs)",
          unit: result.currency,
          current: netPnl,
          pointsPerUnit: sensitivity,
          note: null,
        },
        {
          key: "grossProfit",
          label: "gross profit (sum of winning closes)",
          unit: result.currency,
          current: finiteOrNull(result.metrics.grossProfit),
          pointsPerUnit: null,
          note: "not a curve input after the 2026-12-23 recalibration: profit earned scores positive net PnL so a net-negative month scores 0",
        },
        {
          key: "winRatePct",
          label: "win rate (moves net PnL only via the win side)",
          unit: "pp",
          current: pctOrNull(finiteOrNull(result.metrics.winRatePct)),
          pointsPerUnit: null,
          note: "not a curve input: its effect on this dimension runs through net PnL, never a direct score term",
        },
      ],
    };
  },
  capitalEfficiency: (base, result) => {
    const sensitivity = capitalEfficiencyLeverSensitivity(base.currentScore);
    const depositReturnPct = finiteOrNull(result.metrics.capitalEfficiencyDepositReturnPct);
    return {
      curveModel: `100 x (1 - e^(-depositReturnPct / ${LP_SCORE_CURVES.capitalEfficiencyReferencePct}))`,
      driver: {
        key: "capitalEfficiencyDepositReturnPct",
        unit: "pp",
        current: depositReturnPct,
        requiredForBenchmark: requiredCapitalEfficiencyForScore(base.benchmarkScore),
      },
      pointsPerDriverUnit: depositReturnPct === null ? null : sensitivity,
      inputs: [
        {
          key: "capitalEfficiencyDepositReturnPct",
          label: "gross profit / total deposited capital",
          unit: "pp",
          current: depositReturnPct,
          pointsPerUnit: sensitivity,
          note: null,
        },
        {
          key: "capitalAtWorkUsd",
          label: "time-weighted capital at work (diagnostic)",
          unit: result.currency,
          current: finiteOrNull(result.metrics.capitalAtWorkUsd),
          pointsPerUnit: null,
          note: "moved off the curve input on 2026-12-23: the churn-inflated time-weighted denominator pinned capital efficiency at 100 against Fabriq's 58",
        },
        {
          key: "capitalEfficiencyReturnPct",
          label: "gross profit / time-weighted capital at work (diagnostic)",
          unit: "pp",
          current: finiteOrNull(result.metrics.capitalEfficiencyReturnPct),
          pointsPerUnit: null,
          note: "reported for diagnostics; the capital-efficiency curve reads capitalEfficiencyDepositReturnPct",
        },
      ],
    };
  },
  feeEfficiency: (base, result) => {
    const fees = finiteOrNull(result.metrics.fees);
    const rewards = finiteOrNull(result.metrics.rewards) ?? 0;
    const liquidityPnl = finiteOrNull(result.metrics.liquidityPnl);
    const burden =
      fees === null || liquidityPnl === null
        ? null
        : LP_SCORE_CURVES.feeEfficiencyBurdenRatio({ fees, rewards, liquidityPnl });
    const perBurden = burden === null ? null : feeEfficiencyLeverSensitivity(base.currentScore);
    const perLiquidityDollar =
      perBurden === null || fees === null || !(fees > 0) ? null : round4(-perBurden / fees);
    return {
      curveModel: `100 x e^(-${LP_SCORE_CURVES.feeEfficiencyDecay} x max(0, -IL) / fees)`,
      driver: {
        key: "feeIlBurdenRatio",
        unit: "ratio",
        current: burden,
        requiredForBenchmark: requiredFeeBurdenRatioForScore(base.benchmarkScore),
      },
      pointsPerDriverUnit: perBurden,
      inputs: [
        {
          key: "liquidityPnl",
          label: "liquidity PnL (price divergence + IL) eating fees",
          unit: result.currency,
          current: liquidityPnl,
          pointsPerUnit: perLiquidityDollar,
          note: "one unit of IL avoided lowers the IL/fee burden ratio while liquidity PnL is negative",
        },
        {
          key: "retainedFeePct",
          label: "share of fees retained after liquidity losses (clamped diagnostic)",
          unit: "fraction",
          current: finiteOrNull(result.metrics.retainedFeePct),
          pointsPerUnit: null,
          note: "clamped 0-100 diagnostic; the fee curve uses the unclamped IL/fee burden ratio so partial credit survives IL >= fees",
        },
      ],
    };
  },
  consistency: (base, result) => {
    const sensitivity = consistencyLeverSensitivity(base.currentScore);
    return {
      curveModel: "100 x clamp01(0.6 x winRate + 0.2 x poolEvenness + 0.2 x dayEvenness)^0.45",
      driver: {
        key: "rawConsistencyBlend",
        unit: "fraction",
        current: requiredConsistencyRawForScore(base.currentScore),
        requiredForBenchmark: requiredConsistencyRawForScore(base.benchmarkScore),
      },
      pointsPerDriverUnit: sensitivity,
      inputs: [
        {
          key: "winRatePct",
          label: "win rate (60% of the raw blend)",
          unit: "pp",
          current: finiteOrNull(result.metrics.winRatePct),
          pointsPerUnit: scaledSensitivity(sensitivity, 0.6 * 0.01),
          note: null,
        },
        {
          key: "rawConsistencyBlend",
          label: "60/20/20 win-rate + pool-evenness + day-evenness blend",
          unit: "fraction",
          current: requiredConsistencyRawForScore(base.currentScore),
          pointsPerUnit: sensitivity,
          note: "inverted from the displayed score (rounded to 2dp)",
        },
      ],
    };
  },
  lossControl: (base, result) => {
    const sensitivity = lossControlLeverSensitivity(base.currentScore);
    return {
      curveModel: `100 x e^(-worstDepthPct / ${LP_SCORE_CURVES.lossControlDecayPct})`,
      driver: {
        key: "worstDepthPct",
        unit: "pp",
        current: requiredDepthForScore(base.currentScore),
        requiredForBenchmark: requiredDepthForScore(base.benchmarkScore),
      },
      pointsPerDriverUnit: sensitivity,
      inputs: [
        {
          key: "worstLossPctOfCapital",
          label: "worst single close as a share of deposits",
          unit: "pp",
          current: finiteOrNull(result.metrics.worstLossPctOfCapital),
          pointsPerUnit: sensitivity,
          note: null,
        },
        {
          key: "maxDrawdownPctOfCapital",
          label: "worst realized drawdown as a share of deposits",
          unit: "pp",
          current: finiteOrNull(result.metrics.maxDrawdownPctOfCapital),
          pointsPerUnit: sensitivity,
          note: "the curve uses max(worst close, drawdown), so only the larger one moves the score",
        },
      ],
    };
  },
};

function dimensionLever(
  dimension: LpScoreDimensionKey,
  result: LpScoreResult,
): LpScoreDimensionLever {
  const weight = LP_SCORE_CURVES.weights[dimension];
  const prismScore = finiteOrNull(result.dimensions[dimension]);
  const externalScore = finiteOrNull(LP_SCORE_EXTERNAL_SNAPSHOT.dimensions[dimension]);
  // Sensitivity sits at the level Fabriq reports when we have it: Prism's curve
  // saturating at 100 while Fabriq reads 8 must not flatten the lever to zero.
  const current = externalScore ?? prismScore;
  const benchmark = LP_SCORE_BENCHMARK.dimensions[dimension];
  const gap = current === null || benchmark === null ? null : round4(benchmark - current);
  const base: LeverBase = {
    dimension,
    label: DIMENSION_LABELS[dimension],
    weight,
    curve: DIMENSION_CURVES[dimension],
    currentScore: current,
    prismScore,
    externalScore,
    benchmarkScore: benchmark,
    gapPoints: gap,
    weightedGapPoints: gap === null ? null : round4(gap * weight),
  };
  return { ...base, ...DIMENSION_BUILDERS[dimension](base, result) };
}

interface BacklogSeed {
  readonly dimension: LpScoreDimensionKey;
  readonly action: string;
  readonly engineKnob: string;
  readonly inputKey: string;
  readonly confidence: LpScoreLeverConfidence;
  readonly assumption: string;
  /** Delta-target in the lever's input units, or null when the input is unavailable. */
  readonly target: (lever: LpScoreDimensionLever) => {
    readonly from: number | null;
    readonly to: number | null;
    readonly unit: string;
    readonly pointsPerUnit: number | null;
  } | null;
}

/**
 * The backlog catalog. Every `engineKnob` is a real config key or named gate in
 * this repo (`engine/config/fields.ts`, `engine/config/sections/*`); the
 * `inputKey` names the measurable input the knob is expected to move.
 */
const BACKLOG_SEEDS: ReadonlyArray<BacklogSeed> = [
  {
    dimension: "feeEfficiency",
    action: "Exit positions once measured fee income is being eaten by IL",
    engineKnob: "FEE_DECAY_EXIT_ENABLED / FEE_DECAY_EXIT_PCT (the [fee-decay] normal-lane exit)",
    inputKey: "feeIlBurdenRatio",
    confidence: "heuristic",
    assumption:
      "fee decay fires while the position is still fee-positive, so the IL/fee burden ratio moves toward 0 (no liquidity drag on fees)",
    target: (lever) => ({
      from: lever.driver.current,
      to: 0,
      unit: "ratio",
      pointsPerUnit: lever.pointsPerDriverUnit,
    }),
  },
  {
    dimension: "feeEfficiency",
    action: "Stop selecting pools whose price divergence outruns their fee stream",
    engineKnob: "MARKET_SCAN_MIN_FEE_APR + ENTRY_VOLUME_AUTH_MIN (measured-fee admission)",
    inputKey: "liquidityPnl",
    confidence: "speculative",
    assumption:
      "a higher measured-fee admission floor removes the IL-dominant entrants; the ledger does not attribute IL per pool yet, so the amount removed is unmeasured",
    target: (lever) => {
      const liquidity = lever.inputs.find((input) => input.key === "liquidityPnl");
      return liquidity === undefined || liquidity.current === null
        ? null
        : {
            from: liquidity.current,
            to: null,
            unit: liquidity.unit,
            pointsPerUnit: liquidity.pointsPerUnit,
          };
    },
  },
  {
    dimension: "feeEfficiency",
    action: "Keep settlement/exit slippage from spending captured fees",
    engineKnob: "SETTLEMENT_MAX_IMPACT_PCT + EXIT_IMPACT_MAX_PCT",
    inputKey: "feeIlBurdenRatio",
    confidence: "speculative",
    assumption:
      "the guards cap a single sale's spot shortfall at 5%; the ledger does not record a per-close retention split, so the recovery is not measurable here",
    target: () => null,
  },
  {
    dimension: "capitalEfficiency",
    action: "Cut losing positions at the per-pool consecutive-loss breaker instead of holding them",
    engineKnob:
      "POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES (=2) / POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS",
    inputKey: "capitalEfficiencyDepositReturnPct",
    confidence: "heuristic",
    assumption:
      "two pools (43% of gross loss) each ran several losing closes; the breaker keeps that capital out of the next attempt, raising gross profit per capital-day toward the benchmark return",
    target: (lever) => ({
      from: lever.driver.current,
      to: lever.driver.requiredForBenchmark,
      unit: "pp",
      pointsPerUnit: lever.pointsPerDriverUnit,
    }),
  },
  {
    dimension: "capitalEfficiency",
    action:
      "Size each ticket to a smaller share of equity so the same profit stands on less capital",
    engineKnob: "MAX_ENTRY_SIZE_PCT (=0.05) / CAPITAL_PER_POSITION_PCT",
    inputKey: "capitalAtWorkUsd",
    confidence: "heuristic",
    assumption:
      "halving deployed capital at unchanged gross profit doubles the return ratio; fee and IL scale with capital so the real gain is smaller than the curve bound",
    target: (lever) => {
      const capital = lever.inputs.find((input) => input.key === "capitalAtWorkUsd");
      const current = capital?.current ?? null;
      return current === null
        ? null
        : {
            from: current,
            to: round4(current / 2),
            unit: capital!.unit,
            pointsPerUnit: null,
          };
    },
  },
  {
    dimension: "profitEarned",
    action: "Stop trading the ticket sizes that lose money on this ledger",
    engineKnob: "MIN_ENTRY_SIZE_USD / MIN_ENTRY_SIZE_PCT / ENTRY_SIZE_FLOOR_USD",
    inputKey: "netPnl",
    confidence: "measured",
    assumption:
      "measured in the 60-day ledger: <=$25 tickets net -$5.98 over 118 priced closes at PF 0.61 while every lane except launch-runner is PF < 1",
    target: (lever) => ({
      from: lever.driver.current,
      to: lever.driver.requiredForBenchmark,
      unit: lever.driver.unit,
      pointsPerUnit: lever.pointsPerDriverUnit,
    }),
  },
  {
    dimension: "profitEarned",
    action: "Cap per-pool concentration so one pool cannot carry the loss book",
    engineKnob: "MAX_PER_POOL_ALLOCATION_PCT / MAX_OPEN_POSITIONS",
    inputKey: "netPnl",
    confidence: "heuristic",
    assumption:
      "two pools produced 43% of gross loss from 6 closed trades; a per-pool cap bounds the repeatable loss without assuming the wins change",
    target: () => null,
  },
  {
    dimension: "lossControl",
    action: "Tighten the per-position drawdown/trailing stops that own worst depth",
    engineKnob: "TRAILING_STOP_PCT / LAUNCH_EXIT_DRAWDOWN_PCT / LAUNCH_RUNNER_DRAWDOWN_PCT",
    inputKey: "worstDepthPct",
    confidence: "heuristic",
    assumption:
      "worst depth is set by the deepest single close; a stop between today's depth and the benchmark depth cuts the tail, assuming the stop fills near its trigger",
    target: (lever) => ({
      from: lever.driver.current,
      to: lever.driver.requiredForBenchmark,
      unit: "pp",
      pointsPerUnit: lever.pointsPerDriverUnit,
    }),
  },
  {
    dimension: "lossControl",
    action: "Block re-entry on a pool that just closed a loss",
    engineKnob: "HOT_WINDOW_REENTRY_BLOCK_MS (=1h) + OOR_COOLDOWN_MS",
    inputKey: "maxDrawdownPctOfCapital",
    confidence: "speculative",
    assumption:
      "repeat entries into the same failing pool stack losses; the ledger does not yet pair re-entry attempts with their pool's prior close",
    target: () => null,
  },
  {
    dimension: "consistency",
    action: "Raise the win rate by trading only measured-fee pools with real volume",
    engineKnob: "ENTRY_VOLUME_AUTH_MIN (=0.85) + MARKET_SCAN_MIN_FEE_APR",
    inputKey: "winRatePct",
    confidence: "speculative",
    assumption:
      "win rate is 60% of the raw blend; the filter's effect on it is a modelling assumption, not a measured counterfactual",
    target: (lever) => ({
      from: finiteOrNull(lever.inputs.find((i) => i.key === "winRatePct")?.current),
      to: null,
      unit: "pp",
      pointsPerUnit: lever.inputs.find((i) => i.key === "winRatePct")?.pointsPerUnit ?? null,
    }),
  },
  {
    dimension: "consistency",
    action: "Spread closes across pools and days instead of one churn pool a day",
    engineKnob: "MAX_OPEN_POSITIONS / MAX_PER_POOL_ALLOCATION_PCT / SCAN_INTERVAL_MS",
    inputKey: "rawConsistencyBlend",
    confidence: "speculative",
    assumption:
      "pool/day evenness is 40% of the raw blend; redistributing the same trades across more pools is plausible but unmeasured",
    target: () => null,
  },
];

function expectedPointsOf(seed: BacklogSeed, lever: LpScoreDimensionLever): number | null {
  const target = seed.target(lever);
  if (target === null) return null;
  const { from, to, pointsPerUnit } = target;
  if (from === null || to === null || pointsPerUnit === null) return null;
  const raw = Math.abs((to - from) * pointsPerUnit);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const gap = lever.weightedGapPoints;
  const capped = gap !== null && gap > 0 ? Math.min(raw, gap) : raw;
  return round4(capped);
}

function backlogFor(
  levers: ReadonlyArray<LpScoreDimensionLever>,
): ReadonlyArray<LpScoreBacklogItem> {
  const byDimension = new Map(levers.map((lever) => [lever.dimension, lever]));
  const items = BACKLOG_SEEDS.flatMap((seed) => {
    const lever = byDimension.get(seed.dimension);
    if (lever === undefined) return [];
    const target = seed.target(lever);
    return [
      {
        dimension: seed.dimension,
        action: seed.action,
        engineKnob: seed.engineKnob,
        inputKey: seed.inputKey,
        inputChange:
          target === null ? null : { from: target.from, to: target.to, unit: target.unit },
        expectedPoints: expectedPointsOf(seed, lever),
        confidence: seed.confidence,
        speculative: seed.confidence === "speculative",
        assumption: seed.assumption,
      },
    ];
  });
  return items
    .sort((left, right) => {
      // The dimension-level gap is the measured quantity (Fabriq's own numbers
      // minus the target), so it ranks first: the dimension missing the most
      // points leads, and only inside a dimension does the curve estimate
      // decide. Ranking by the estimate alone reordered everything whenever a
      // window emptied out and every `expectedPoints` came back null.
      const leftGap = byDimension.get(left.dimension)?.weightedGapPoints ?? -1;
      const rightGap = byDimension.get(right.dimension)?.weightedGapPoints ?? -1;
      if (leftGap !== rightGap) return rightGap - leftGap;
      const leftPoints = left.expectedPoints ?? -1;
      const rightPoints = right.expectedPoints ?? -1;
      return rightPoints - leftPoints;
    })
    .map((item, index) => ({ ...item, rank: index + 1 }));
}

/**
 * Build the lever report for one currency from the already-computed LP score.
 * Pure: no IO, no clock, no DB.
 */
export function buildLpScoreLevers(result: LpScoreResult): LpScoreLeverReport {
  const levers = DIMENSION_ORDER.map((dimension) => dimensionLever(dimension, result));
  return {
    modelVersion: result.modelVersion,
    official: false,
    currency: result.currency,
    score: result.score,
    gapBasis: "external-fabriq-snapshot",
    externalSnapshot: LP_SCORE_EXTERNAL_SNAPSHOT,
    benchmark: LP_SCORE_BENCHMARK,
    dimensions: levers,
    backlog: backlogFor(levers),
    note: LEVERS_NOTE,
  };
}
