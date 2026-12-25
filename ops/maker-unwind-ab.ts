#!/usr/bin/env bun
/**
 * Maker-unwind A/B — deterministic offline benchmark.
 *
 * Compares an immediate taker swap exit (Arm A) against the normal-lane
 * maker-unwind policy (`evaluateMakerUnwind`, Arm B: single-sided Ask BidAsk
 * relist above the active bin with timeout + loss-cap fallback) over canonical
 * post-OOR-fill price trajectories in four regimes:
 *
 *   - post-dip-bounce: price bounces through the ask range and fills the unwind
 *   - mean-reverting-chop: oscillating price eventually clears the ask range
 *   - slow-bleed: mild continuous decline hits the timeout hard stop
 *   - flash-crash: sharp drop breaches the loss cap and exits immediately
 *
 * No network, no wallet, no clock: every path is an explicit integer-bps price
 * series stepped at fixed intervals, so repeat runs are bit-identical.
 *
 * Usage:
 *   bun ops/maker-unwind-ab.ts
 *   bun ops/maker-unwind-ab.ts --json
 */
import {
  DEFAULT_MAKER_UNWIND_CONFIG,
  evaluateMakerUnwind,
  resolveMakerUnwindConfig,
  type MakerUnwindConfig,
  type MakerUnwindInput,
} from "../engine/maker-unwind.js";

export type MakerUnwindAbRegime =
  | "post-dip-bounce"
  | "mean-reverting-chop"
  | "slow-bleed"
  | "flash-crash";

export interface MakerUnwindAbOptions {
  readonly config?: Partial<MakerUnwindConfig> | undefined;
  readonly positionSizeUsd?: number | undefined;
  readonly grossFeesBps?: number | undefined;
  readonly estimatedTakerImpactBps?: number | undefined;
  readonly baseFeeRateBps?: number | undefined;
  readonly relistGasCostUsd?: number | undefined;
  readonly binStep?: number | undefined;
  readonly activeBinId?: number | undefined;
  readonly stepIntervalMs?: number | undefined;
  readonly recentDriftLookbackSteps?: number | undefined;
}

export interface MakerUnwindAbArmMetrics {
  readonly netPnlUsd: number;
  readonly feeRetentionPct: number;
  readonly worstCaseLossUsd: number;
  readonly averageUnwindDurationMs: number;
  readonly exitReasons: Readonly<Record<string, number>>;
}

export interface MakerUnwindAbRegimeResult {
  readonly regime: MakerUnwindAbRegime;
  readonly label: string;
  readonly paths: number;
  readonly takerExit: MakerUnwindAbArmMetrics;
  readonly makerUnwind: MakerUnwindAbArmMetrics;
  readonly deltaNetPnlUsd: number;
  readonly deltaFeeRetentionPct: number;
}

export interface MakerUnwindAbAggregate {
  readonly takerExit: MakerUnwindAbArmMetrics;
  readonly makerUnwind: MakerUnwindAbArmMetrics;
  readonly deltaNetPnlUsd: number;
  readonly deltaFeeRetentionPct: number;
}

export interface MakerUnwindAbResult {
  readonly config: MakerUnwindConfig;
  readonly model: {
    readonly positionSizeUsd: number;
    readonly grossFeesBps: number;
    readonly estimatedTakerImpactBps: number;
    readonly baseFeeRateBps: number;
    readonly relistGasCostUsd: number;
    readonly binStep: number;
    readonly activeBinId: number;
    readonly stepIntervalMs: number;
    readonly recentDriftLookbackSteps: number;
  };
  readonly regimes: readonly MakerUnwindAbRegimeResult[];
  readonly aggregate: MakerUnwindAbAggregate;
  readonly note: string;
}

const DEFAULTS = {
  positionSizeUsd: 100,
  grossFeesBps: 280,
  estimatedTakerImpactBps: 150,
  baseFeeRateBps: 25,
  relistGasCostUsd: 0.02,
  binStep: 20,
  activeBinId: 5_000,
  stepIntervalMs: 60_000,
  recentDriftLookbackSteps: 3,
} as const;

interface CanonicalPath {
  readonly id: string;
  /** Cumulative price change (bps vs decision-time price) at step 1, 2, ... */
  readonly priceBps: readonly number[];
}

interface CanonicalRegime {
  readonly regime: MakerUnwindAbRegime;
  readonly label: string;
  readonly paths: readonly CanonicalPath[];
}

/** Steady -5 bps/min for 30 minutes: never fills, hits the 30m timeout at -150 bps. */
const SLOW_BLEED_PRICE_BPS: readonly number[] = Array.from(
  { length: 30 },
  (_, index) => -5 * (index + 1),
);

const CANONICAL_REGIMES: readonly CanonicalRegime[] = [
  {
    regime: "post-dip-bounce",
    label: "Post-dip bounce",
    paths: [{ id: "fast-bounce", priceBps: [40, 85, 135] }],
  },
  {
    regime: "mean-reverting-chop",
    label: "Mean-reverting chop",
    paths: [{ id: "oscillating-chop", priceBps: [35, 75, 40, 95, 55, 130, 110] }],
  },
  {
    regime: "slow-bleed",
    label: "Slow bleed",
    paths: [{ id: "steady-bleed-timeout", priceBps: SLOW_BLEED_PRICE_BPS }],
  },
  {
    regime: "flash-crash",
    label: "Flash crash",
    paths: [{ id: "instant-crash", priceBps: [-520, -900, -1_500, -2_200] }],
  },
];

interface ResolvedModel {
  readonly config: MakerUnwindConfig;
  readonly positionSizeUsd: number;
  readonly grossFeesBps: number;
  readonly estimatedTakerImpactBps: number;
  readonly baseFeeRateBps: number;
  readonly relistGasCostUsd: number;
  readonly binStep: number;
  readonly activeBinId: number;
  readonly stepIntervalMs: number;
  readonly recentDriftLookbackSteps: number;
}

interface PathOutcome {
  readonly exitReason: string;
  readonly netPnlUsd: number;
  readonly retainedFeesUsd: number;
  readonly feeRetentionPct: number;
  readonly worstCaseLossUsd: number;
  readonly durationMs: number;
}

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function roundPct(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Even bin weights (bps of notional) summing to exactly 10_000. */
function binWeights(widthBins: number): number[] {
  const base = Math.floor(10_000 / widthBins);
  const remainder = 10_000 - base * widthBins;
  return Array.from({ length: widthBins }, (_, index) => base + (index < remainder ? 1 : 0));
}

function optionOrDefault<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

function resolveModel(options?: MakerUnwindAbOptions): ResolvedModel {
  const overrides = options ?? {};
  const config = resolveMakerUnwindConfig({
    ...DEFAULT_MAKER_UNWIND_CONFIG,
    enabled: true,
    ...overrides.config,
  });
  return {
    config,
    positionSizeUsd: optionOrDefault(overrides.positionSizeUsd, DEFAULTS.positionSizeUsd),
    grossFeesBps: optionOrDefault(overrides.grossFeesBps, DEFAULTS.grossFeesBps),
    estimatedTakerImpactBps: optionOrDefault(
      overrides.estimatedTakerImpactBps,
      DEFAULTS.estimatedTakerImpactBps,
    ),
    baseFeeRateBps: optionOrDefault(overrides.baseFeeRateBps, DEFAULTS.baseFeeRateBps),
    relistGasCostUsd: optionOrDefault(overrides.relistGasCostUsd, DEFAULTS.relistGasCostUsd),
    binStep: optionOrDefault(overrides.binStep, DEFAULTS.binStep),
    activeBinId: optionOrDefault(overrides.activeBinId, DEFAULTS.activeBinId),
    stepIntervalMs: optionOrDefault(overrides.stepIntervalMs, DEFAULTS.stepIntervalMs),
    recentDriftLookbackSteps: optionOrDefault(
      overrides.recentDriftLookbackSteps,
      DEFAULTS.recentDriftLookbackSteps,
    ),
  };
}

function finalizeOutcome(
  model: ResolvedModel,
  params: {
    readonly exitReason: string;
    readonly valueNumerator: number;
    readonly takerImpactNumerator: number;
    readonly makerFeeNumerator: number;
    readonly gasUsd: number;
    readonly durationMs: number;
  },
): PathOutcome {
  const marketPnlBps = Math.round((params.valueNumerator - params.takerImpactNumerator) / 10_000);
  const marketPnlUsd = (model.positionSizeUsd * marketPnlBps) / 10_000;
  const makerFeesBps = Math.round(params.makerFeeNumerator / 10_000);
  const makerFeesUsd = (model.positionSizeUsd * makerFeesBps) / 10_000;
  const grossFeesUsd = (model.positionSizeUsd * model.grossFeesBps) / 10_000;
  const takerImpactUsd = (model.positionSizeUsd * (params.takerImpactNumerator / 10_000)) / 10_000;
  const netPnlUsd = grossFeesUsd + marketPnlUsd + makerFeesUsd - params.gasUsd;
  const retainedFeesUsd = grossFeesUsd + makerFeesUsd - takerImpactUsd - params.gasUsd;
  const feeRetentionPct = grossFeesUsd > 0 ? (retainedFeesUsd / grossFeesUsd) * 100 : 0;
  return {
    exitReason: params.exitReason,
    netPnlUsd,
    retainedFeesUsd,
    feeRetentionPct,
    worstCaseLossUsd: Math.max(0, -netPnlUsd),
    durationMs: params.durationMs,
  };
}

/** Arm A: immediate taker swap exit at decision time, paying taker impact. */
function simulateTakerExit(model: ResolvedModel): PathOutcome {
  return finalizeOutcome(model, {
    exitReason: "immediate-taker-exit",
    valueNumerator: 0,
    takerImpactNumerator: 10_000 * model.estimatedTakerImpactBps,
    makerFeeNumerator: 0,
    gasUsd: 0,
    durationMs: 0,
  });
}

interface UnwindSimState {
  readonly filled: boolean[];
  filledCount: number;
  soldWeightBps: number;
  valueNumerator: number;
  makerFeeNumerator: number;
  gasUsd: number;
  unwindStartedAtMs: number | null;
}

function pathPriceAt(path: CanonicalPath, step: number): number {
  return step <= 0 ? 0 : (path.priceBps[step - 1] ?? 0);
}

function makeSimInput(
  model: ResolvedModel,
  state: UnwindSimState,
  params: {
    readonly nowMs: number;
    readonly unrealizedPnlBps: number;
    readonly recentDriftBps: number;
    readonly lossCapBreached: boolean;
  },
): MakerUnwindInput {
  return {
    oorSide: "below",
    activeBinId: model.activeBinId,
    binStep: model.binStep,
    hasTokenX: true,
    isQuoteStableOrSolX: false,
    positionSizeUsd: model.positionSizeUsd,
    unrealizedPnlBps: params.unrealizedPnlBps,
    recentDriftBps: params.recentDriftBps,
    estimatedTakerImpactBps: model.estimatedTakerImpactBps,
    baseFeeRateBps: model.baseFeeRateBps,
    relistGasCostUsd: model.relistGasCostUsd,
    unwindStartedAtMs: state.unwindStartedAtMs,
    nowMs: params.nowMs,
    lossCapBreached: params.lossCapBreached,
  };
}

function exitAtMark(
  model: ResolvedModel,
  state: UnwindSimState,
  priceBps: number,
  exitReason: string,
  durationMs: number,
): PathOutcome {
  const remainingWeightBps = 10_000 - state.soldWeightBps;
  return finalizeOutcome(model, {
    exitReason,
    valueNumerator: state.valueNumerator + remainingWeightBps * priceBps,
    takerImpactNumerator: remainingWeightBps * model.estimatedTakerImpactBps,
    makerFeeNumerator: state.makerFeeNumerator,
    gasUsd: state.gasUsd,
    durationMs,
  });
}

function fillCrossedAskBins(
  state: UnwindSimState,
  model: ResolvedModel,
  priceBps: number,
  thresholds: readonly number[],
  weights: readonly number[],
): void {
  for (let index = 0; index < thresholds.length; index += 1) {
    const threshold = thresholds[index];
    const weight = weights[index];
    if (threshold === undefined || weight === undefined) continue;
    if (state.filled[index] === true) continue;
    if (priceBps < threshold) continue;
    state.filled[index] = true;
    state.filledCount += 1;
    state.soldWeightBps += weight;
    state.valueNumerator += weight * threshold;
    state.makerFeeNumerator += weight * model.baseFeeRateBps;
  }
}

/** Arm B: evaluateMakerUnwind Ask BidAsk relist with hard fallback to taker exit. */
function simulateMakerUnwind(path: CanonicalPath, model: ResolvedModel): PathOutcome {
  const { config } = model;
  const widthBins = config.widthBins;
  const weights = binWeights(widthBins);
  const thresholds = Array.from(
    { length: widthBins },
    (_, index) => (config.minOffsetBins + index) * model.binStep,
  );
  const state: UnwindSimState = {
    filled: Array.from({ length: widthBins }, () => false),
    filledCount: 0,
    soldWeightBps: 0,
    valueNumerator: 0,
    makerFeeNumerator: 0,
    gasUsd: 0,
    unwindStartedAtMs: null,
  };

  // t=0 placement decision.
  const initialVerdict = evaluateMakerUnwind(
    makeSimInput(model, state, {
      nowMs: 0,
      unrealizedPnlBps: 0,
      recentDriftBps: 0,
      lossCapBreached: false,
    }),
    config,
  );
  if (initialVerdict.action !== "place-maker-unwind") {
    return finalizeOutcome(model, {
      exitReason:
        initialVerdict.action === "force-taker-exit" ? initialVerdict.reason : "no-placement",
      valueNumerator: 0,
      takerImpactNumerator: 10_000 * model.estimatedTakerImpactBps,
      makerFeeNumerator: 0,
      gasUsd: 0,
      durationMs: 0,
    });
  }
  state.unwindStartedAtMs = 0;
  state.gasUsd = model.relistGasCostUsd;

  for (let step = 1; step <= path.priceBps.length; step += 1) {
    const nowMs = step * model.stepIntervalMs;
    const priceBps = pathPriceAt(path, step);
    const lookbackStartPrice = pathPriceAt(
      path,
      Math.max(0, step - model.recentDriftLookbackSteps),
    );
    const recentDriftBps = priceBps - lookbackStartPrice;
    const markPnlBps = Math.round(
      (state.valueNumerator + (10_000 - state.soldWeightBps) * priceBps) / 10_000,
    );
    const verdict = evaluateMakerUnwind(
      makeSimInput(model, state, {
        nowMs,
        unrealizedPnlBps: markPnlBps,
        recentDriftBps,
        lossCapBreached: markPnlBps <= config.maxLossBps,
      }),
      config,
    );

    if (verdict.action === "force-taker-exit") {
      return exitAtMark(model, state, priceBps, verdict.reason, nowMs);
    }
    if (verdict.action === "place-maker-unwind" && state.unwindStartedAtMs === null) {
      state.unwindStartedAtMs = nowMs;
      state.gasUsd = model.relistGasCostUsd;
    }

    // Price crossing an ask bin fills that slice at the bin's ask price.
    fillCrossedAskBins(state, model, priceBps, thresholds, weights);
    if (state.filledCount === widthBins) {
      return finalizeOutcome(model, {
        exitReason: "filled",
        valueNumerator: state.valueNumerator,
        takerImpactNumerator: 0,
        makerFeeNumerator: state.makerFeeNumerator,
        gasUsd: state.gasUsd,
        durationMs: nowMs,
      });
    }
  }

  // Path ended before fill or timeout: fail closed to a taker exit at the last mark.
  return exitAtMark(
    model,
    state,
    pathPriceAt(path, path.priceBps.length),
    "path-exhausted",
    path.priceBps.length * model.stepIntervalMs,
  );
}

function aggregateOutcomes(
  outcomes: readonly PathOutcome[],
  grossFeesUsdPerPath: number,
): MakerUnwindAbArmMetrics {
  const count = Math.max(1, outcomes.length);
  const netPnlUsd = outcomes.reduce((sum, outcome) => sum + outcome.netPnlUsd, 0);
  const retainedFeesUsd = outcomes.reduce((sum, outcome) => sum + outcome.retainedFeesUsd, 0);
  const worstCaseLossUsd = outcomes.reduce(
    (worst, outcome) => Math.max(worst, outcome.worstCaseLossUsd),
    0,
  );
  const totalDurationMs = outcomes.reduce((sum, outcome) => sum + outcome.durationMs, 0);
  const exitReasons: Record<string, number> = {};
  for (const outcome of outcomes) {
    exitReasons[outcome.exitReason] = (exitReasons[outcome.exitReason] ?? 0) + 1;
  }
  const grossFeesUsd = grossFeesUsdPerPath * outcomes.length;
  const feeRetentionPct = grossFeesUsd > 0 ? (retainedFeesUsd / grossFeesUsd) * 100 : 0;
  return {
    netPnlUsd: roundUsd(netPnlUsd),
    feeRetentionPct: roundPct(feeRetentionPct),
    worstCaseLossUsd: roundUsd(worstCaseLossUsd),
    averageUnwindDurationMs: Math.round(totalDurationMs / count),
    exitReasons,
  };
}

/**
 * Run the deterministic maker-unwind A/B benchmark. Pure and repeatable:
 * identical options produce identical JSON.
 */
export function runMakerUnwindAbBenchmark(options?: MakerUnwindAbOptions): MakerUnwindAbResult {
  const model = resolveModel(options);
  const grossFeesUsdPerPath = (model.positionSizeUsd * model.grossFeesBps) / 10_000;
  const allTaker: PathOutcome[] = [];
  const allMaker: PathOutcome[] = [];
  const regimes: MakerUnwindAbRegimeResult[] = [];

  for (const regime of CANONICAL_REGIMES) {
    const takerOutcomes = regime.paths.map(() => simulateTakerExit(model));
    const makerOutcomes = regime.paths.map((path) => simulateMakerUnwind(path, model));
    allTaker.push(...takerOutcomes);
    allMaker.push(...makerOutcomes);
    const takerExit = aggregateOutcomes(takerOutcomes, grossFeesUsdPerPath);
    const makerUnwind = aggregateOutcomes(makerOutcomes, grossFeesUsdPerPath);
    regimes.push({
      regime: regime.regime,
      label: regime.label,
      paths: regime.paths.length,
      takerExit,
      makerUnwind,
      deltaNetPnlUsd: roundUsd(makerUnwind.netPnlUsd - takerExit.netPnlUsd),
      deltaFeeRetentionPct: roundPct(makerUnwind.feeRetentionPct - takerExit.feeRetentionPct),
    });
  }

  const takerAggregate = aggregateOutcomes(allTaker, grossFeesUsdPerPath);
  const makerAggregate = aggregateOutcomes(allMaker, grossFeesUsdPerPath);
  const aggregate: MakerUnwindAbAggregate = {
    takerExit: takerAggregate,
    makerUnwind: makerAggregate,
    deltaNetPnlUsd: roundUsd(makerAggregate.netPnlUsd - takerAggregate.netPnlUsd),
    deltaFeeRetentionPct: roundPct(makerAggregate.feeRetentionPct - takerAggregate.feeRetentionPct),
  };

  return {
    config: model.config,
    model: {
      positionSizeUsd: model.positionSizeUsd,
      grossFeesBps: model.grossFeesBps,
      estimatedTakerImpactBps: model.estimatedTakerImpactBps,
      baseFeeRateBps: model.baseFeeRateBps,
      relistGasCostUsd: model.relistGasCostUsd,
      binStep: model.binStep,
      activeBinId: model.activeBinId,
      stepIntervalMs: model.stepIntervalMs,
      recentDriftLookbackSteps: model.recentDriftLookbackSteps,
    },
    regimes,
    aggregate,
    note: "Deterministic canonical trajectories — not live evidence. Arm A is an immediate taker swap exit paying estimatedTakerImpactBps; Arm B is evaluateMakerUnwind Ask BidAsk unwind with timeout/loss-cap fallback. feeRetentionPct = (gross LP fees + maker fees - taker impact - gas) / gross LP fees; netPnlUsd also includes price PnL during the unwind.",
  };
}

function formatUsd(value: number): string {
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatPct(value: number): string {
  return `${value.toFixed(1)}%`;
}

function formatDuration(ms: number): string {
  const minutes = ms / 60_000;
  return minutes >= 1 ? `${minutes.toFixed(1)}m` : `${(ms / 1_000).toFixed(0)}s`;
}

function formatExitReasons(reasons: Readonly<Record<string, number>>): string {
  return Object.entries(reasons)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, count]) => `${reason}×${count}`)
    .join(", ");
}

function printHuman(result: MakerUnwindAbResult): void {
  console.log(
    "Maker-unwind A/B — deterministic canonical trajectories (NOT live evidence)\n" +
      `model: notional ${formatUsd(result.model.positionSizeUsd)}, gross fees ${result.model.grossFeesBps} bps, ` +
      `taker impact ${result.model.estimatedTakerImpactBps} bps, maker fee ${result.model.baseFeeRateBps} bps, ` +
      `gas ${formatUsd(result.model.relistGasCostUsd)}, binStep ${result.model.binStep} bps, ` +
      `width ${result.config.widthBins} bins above +${result.config.minOffsetBins}, ` +
      `timeout ${formatDuration(result.config.maxTimeoutMs)}, loss cap ${result.config.maxLossBps} bps`,
  );
  console.log(
    "| regime | arm | net PnL | fee retention | worst loss | avg unwind | exit reasons |",
  );
  console.log("|---|---|---|---|---|---|---|");
  for (const regime of result.regimes) {
    for (const [arm, metrics] of [
      ["taker-exit", regime.takerExit],
      ["maker-unwind-bidask", regime.makerUnwind],
    ] as const) {
      console.log(
        `| ${regime.label} | ${arm} | ${formatUsd(metrics.netPnlUsd)} | ${formatPct(metrics.feeRetentionPct)} | ` +
          `${formatUsd(metrics.worstCaseLossUsd)} | ${formatDuration(metrics.averageUnwindDurationMs)} | ${formatExitReasons(metrics.exitReasons)} |`,
      );
    }
  }
  for (const [arm, metrics] of [
    ["taker-exit", result.aggregate.takerExit],
    ["maker-unwind-bidask", result.aggregate.makerUnwind],
  ] as const) {
    console.log(
      `| aggregate | ${arm} | ${formatUsd(metrics.netPnlUsd)} | ${formatPct(metrics.feeRetentionPct)} | ` +
        `${formatUsd(metrics.worstCaseLossUsd)} | ${formatDuration(metrics.averageUnwindDurationMs)} | ${formatExitReasons(metrics.exitReasons)} |`,
    );
  }
  console.log(
    `\naggregate delta: net PnL ${formatUsd(result.aggregate.deltaNetPnlUsd)}, fee retention ${result.aggregate.deltaFeeRetentionPct.toFixed(1)} pp`,
  );
  console.log(`\n${result.note}`);
}

if (import.meta.main) {
  const result = runMakerUnwindAbBenchmark();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHuman(result);
  }
}
