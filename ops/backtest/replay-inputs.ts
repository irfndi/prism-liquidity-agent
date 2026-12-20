/**
 * Kernel input assembly for the replay driver: TA-exhaustion closes/policy,
 * economic maturity, expected-profit inputs, and the measured entry-APR
 * baseline. Every function here reads state the caller passes in, so the
 * driver keeps ownership of its mutable position book.
 */
import { liveCloseCostsUsd, resolveEnterDailyFeesUsd } from "../../engine/fee-capture.js";
import { resolveExitMaturityMs, resolveTaMaturityFloorMs } from "../../engine/hold-policy.js";
import { estimateEmpiricalTimeInRange } from "../../engine/range-stats.js";
import { computeBinVolatilityStddev } from "../../engine/strategy-service.js";
import { resolveTaExhaustionPolicy } from "../../engine/ta-exhaustion.js";
import { resolveCloseCostUsd } from "./costs.js";
import { trailingMedianTickDeltaMs } from "./metrics.js";
import type { BacktestConfig, HistoryTick } from "./types.js";

/** TA closes lookback factor: inclusive time window of max(1h, 70 × median tick cadence). */
const TA_WINDOW_TICKS = 70;

// Feed one tick through the shared decision/risk kernel.
/**
 * TA-exhaustion inputs for one tick (BR8): measured-source closes ring
 * (live filters datapi/geckoterminal snapshots; inclusive time window of
 * max(1h, 70 × median tick cadence) ≈ live's 2×35-point window), position age, and the EFFECTIVE policy
 * (base + dynamic maturity floor via hold-policy, mirroring program
 * taPolicy composition; accrued = replay paper fees).
 */
/**
 * Measured-source closes in the live time window: max(1h, 70 × median
 * tick cadence) ending at this tick (count-based windows stretch stale
 * closes across gaps and diverge from live seeding).
 */
function collectTaCloses(ticks: ReadonlyArray<HistoryTick>, tickIndex: number): number[] {
  const taWindowMs = Math.max(
    3_600_000,
    TA_WINDOW_TICKS * trailingMedianTickDeltaMs(ticks, tickIndex),
  );
  const windowStart = ticks[tickIndex]!.pool.timestamp - taWindowMs;
  const taCloses: number[] = [];
  for (let j = tickIndex; j >= 0; j--) {
    const t = ticks[j]!;
    if (t.pool.timestamp < windowStart) break;
    if (t.pool.statsSource === "datapi" || t.pool.statsSource === "geckoterminal") {
      taCloses.push(t.pool.currentPrice);
    }
  }
  taCloses.reverse();
  return taCloses;
}

export function buildTaInputs(inputs: {
  readonly cfg: BacktestConfig;
  readonly ticks: ReadonlyArray<HistoryTick>;
  readonly tickIndex: number;
  readonly hasPosition: boolean;
  readonly entryTimestamp: number;
  readonly positionSizeUsd: number;
  readonly positionFeesUsd: number;
  readonly replayPosition: { readonly currentValueUsd: number } | undefined;
}) {
  const { cfg, ticks, tickIndex, hasPosition, entryTimestamp, positionSizeUsd, positionFeesUsd } =
    inputs;
  const replayPosition = inputs.replayPosition;
  const ageMs = hasPosition ? Math.max(ticks[tickIndex]!.pool.timestamp - entryTimestamp, 0) : 0;
  const base = resolveTaExhaustionPolicy({
    enabled: cfg.taExhaustionEnabled,
    rsiThreshold: cfg.taRsiThreshold,
    minHoldMs: cfg.taMinHoldMs,
  });
  // Defaults mirror the LIVE populated config values (config-service
  // always populates them): swap 0.005, harvest 0.01, tx 0.001. Defaulting
  // to 0 here would collapse the maturity floor to the static fallback and
  // never let the dynamic break-even bind (BR8 review HIGH).
  const roundTripCostUsd = liveCloseCostsUsd({
    positionSizeUsd,
    ageDays: ageMs / 86_400_000,
    swapCostPct: cfg.taRoundTripSwapCostPct ?? 0.005,
    harvestCostUsd: cfg.taRoundTripHarvestCostUsd ?? 0.01,
    txCostUsd: cfg.taRoundTripTxCostUsd ?? 0.001,
  });
  const minHoldMs = resolveTaMaturityFloorMs({
    enabled: cfg.taMaturityFloor ?? true,
    ageMs,
    accruedFeesUsd: positionFeesUsd,
    roundTripCostUsd,
    fallbackMs:
      cfg.minYieldExitAgeMs !== undefined && Number.isFinite(cfg.minYieldExitAgeMs)
        ? cfg.minYieldExitAgeMs
        : 43_200_000,
    staticMinHoldMs: base.minHoldMs,
  });
  // Settlement-aligned projection cost (BR8 review): the exact amount
  // resolveCloseCostUsd would debit if the position closed at this tick's
  // mark — projection and settlement can never disagree.
  const taProjectionCloseCostUsd = resolveCloseCostUsd(cfg, {
    positionSizeUsd,
    exitNotionalUsd: replayPosition?.currentValueUsd ?? positionSizeUsd,
    grossFeesUsd: positionFeesUsd,
    tickTimestampMs: ticks[tickIndex]!.pool.timestamp,
    entryTimestampMs: entryTimestamp,
    pool: ticks[tickIndex]!.pool,
  });
  return {
    taCloses: collectTaCloses(ticks, tickIndex),
    positionAgeMs: ageMs,
    taPolicy: { ...base, minHoldMs },
    taProjectionCloseCostUsd,
  };
}
/**
 * Measured entry APR baseline (BR9): datapi prints only, captured at
 * ENTER settle on both entry paths (live records yieldbase at execution;
 * replay's tick-fresh capture is the documented analogue — live's
 * idle-redeploy path can read a staler APR-map entry, a pre-existing
 * live mechanism replay deliberately does not reproduce).
 */
export function captureEntryAprPct(tick: HistoryTick): number {
  return tick.pool.statsSource === "datapi" && tick.pool.tvlUsd > 0
    ? (tick.pool.fees24hUsd * 365 * 100) / tick.pool.tvlUsd
    : 0;
}
/** BR9: economic maturity (live economicExitMature composition). */
export function buildYieldMature(args: {
  readonly cfg: BacktestConfig;
  readonly positionSizeUsd: number;
  readonly positionFeesUsd: number;
  readonly positionAgeMs: number;
}): boolean {
  const { cfg, positionSizeUsd, positionFeesUsd, positionAgeMs } = args;
  const roundTripCostUsd = liveCloseCostsUsd({
    positionSizeUsd,
    ageDays: positionAgeMs / 86_400_000,
    swapCostPct: cfg.taRoundTripSwapCostPct ?? 0.005,
    harvestCostUsd: cfg.taRoundTripHarvestCostUsd ?? 0.01,
    txCostUsd: cfg.taRoundTripTxCostUsd ?? 0.001,
  });
  return (
    positionAgeMs >=
    resolveExitMaturityMs({
      ageMs: positionAgeMs,
      accruedFeesUsd: positionFeesUsd,
      roundTripCostUsd,
      // Mirror live validatedNumber: non-finite → 12h default (never 0).
      fallbackMs:
        cfg.minYieldExitAgeMs !== undefined && Number.isFinite(cfg.minYieldExitAgeMs)
          ? cfg.minYieldExitAgeMs
          : 43_200_000,
    })
  );
}

/**
 * Expected-profit inputs (BR10): stable daily fees from the tick's fee
 * windows (live resolveEnterDailyFeesUsd composition), holding period
 * (override or max(minYieldAge, minRebalanceInterval) proxy), bin
 * volatility over the trailing ≤12-tick ring (live ring semantics).
 */
export function buildExpectedProfitInputs(inputs: {
  readonly cfg: BacktestConfig;
  readonly ticks: ReadonlyArray<HistoryTick>;
  readonly tick: HistoryTick;
  readonly tickIndex: number;
  readonly effectiveHalfWidth: number;
}) {
  const { cfg, ticks, tick, tickIndex, effectiveHalfWidth } = inputs;
  const windows = tick.pool.feeYieldWindows ?? {};
  const dailyFeesUsd = resolveEnterDailyFeesUsd(
    {
      feeTvlRatio30m: windows["30m"],
      feeTvlRatio1h: windows["1h"],
      feeTvlRatio2h: windows["2h"],
      feeTvlRatio4h: windows["4h"],
      feeTvlRatio12h: windows["12h"],
      feeTvlRatio24h: windows["24h"],
    },
    tick.pool.tvlUsd,
    tick.pool.statsSource,
    tick.pool.fees24hUsd,
  );
  // Mirror live validatedNumber: non-finite knobs fall back to defaults
  // (a NaN here would poison holdingDays and silently fail the gate open).
  const finiteOr = (v: number | undefined, fallback: number): number =>
    v !== undefined && Number.isFinite(v) ? v : fallback;
  const holdingMs =
    cfg.expectedProfitHoldingMs !== undefined &&
    Number.isFinite(cfg.expectedProfitHoldingMs) &&
    cfg.expectedProfitHoldingMs > 0
      ? cfg.expectedProfitHoldingMs
      : Math.max(
          finiteOr(cfg.minYieldExitAgeMs, 43_200_000),
          finiteOr(cfg.minRebalanceIntervalMs, 86_400_000),
        );
  const recentBins: number[] = [];
  for (let j = Math.max(0, tickIndex - 11); j <= tickIndex; j++) {
    recentBins.push(ticks[j]!.pool.activeBinId);
  }
  const empiricalTimeInRange = estimateEmpiricalTimeInRange({
    activeBinSeries: recentBins,
    halfWidthBins: effectiveHalfWidth,
    coldStartPrior: cfg.expectedProfitColdStartInRangePct,
  });
  return {
    dailyFeesUsd,
    holdingDays: holdingMs / 86_400_000,
    rangeHalfWidthBins: effectiveHalfWidth,
    volatilityStddev: computeBinVolatilityStddev(recentBins),
    timeInRangePct: empiricalTimeInRange.timeInRangePct,
    swapCostPct: cfg.taRoundTripSwapCostPct,
    harvestCostUsd: cfg.taRoundTripHarvestCostUsd,
    conversionCostPct: cfg.taConversionCostPct,
    txCostUsd: cfg.taRoundTripTxCostUsd,
    minNetUsd: cfg.expectedProfitMinNetUsd,
  };
}
