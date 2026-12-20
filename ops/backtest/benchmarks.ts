/**
 * Passive benchmarks (manual LP vs pair HODL): value-only baselines over the
 * same tick strip replay evaluates.
 */
import { clmmPositionValue, computeHodlValueUsd } from "../../engine/pnl.js";
import type {
  HistoryTick,
  PassiveBenchmarkConfig,
  PassiveBenchmarks,
  PassiveBenchmarksByPool,
} from "./types.js";

// ─── Passive benchmarks (manual LP vs pair HODL) ─────────────────────────────
//
// HawkFi-Laboratory-style value-only baselines beside the strategy result:
// what a passive holder earned over the same tick strip, entered at the
// FIRST tick and held to the last, at the configured deposit size.
//
// - `manualLp`: a static 69-bin Spot range (entry active bin ±34 bins)
//   centered on the first tick, never rebalanced or exited; marked to
//   market with the same CLMM math replay uses (`clmmPositionValue`).
//   Fees are 0 BY DESIGN — this is a value-only benchmark with NO fee
//   accrual modeling, so manualLp is deliberately pessimistic versus a
//   real fee-earning LP and the comparison isolates price/IL movement.
// - `pairHodl`: the deposit split 50/50 between the two legs at entry
//   prices and held (X leg revalued by the price ratio, Y leg flat — the
//   `computeHodlValueUsd` definition in engine/pnl.ts). Tick strips carry
//   no funded-leg split for a passive hold, so 50/50 is the documented
//   assumption; single-sided-aware splits are not derivable from ticks.

/** 69-bin inclusive range: entry active bin ±34 (mirrors the replay range shape). */
const MANUAL_LP_HALF_WIDTH_BINS = 34;
/** Mirrors replay's proposedSize default: min($10k portfolio × 0.2, $2,000) = $2,000. */
const DEFAULT_PASSIVE_BENCHMARK_DEPOSIT_USD = 2_000;

/** First finite, nonnegative deposit candidate wins; an explicit 0 is honored. */
function resolvePassiveBenchmarkDepositUsd(config: PassiveBenchmarkConfig): number {
  const candidates = [
    config.depositUsd,
    config.benchmarkDepositUsd,
    config.positionSizeUsd,
    config.maxEntrySizeUsd,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && Number.isFinite(candidate) && candidate >= 0) {
      return candidate;
    }
  }
  return DEFAULT_PASSIVE_BENCHMARK_DEPOSIT_USD;
}

/** Benchmarks for one pool's strip (input order = replay order); null when empty. */
function computePassiveBenchmarksForPool(
  poolAddress: string,
  ticks: ReadonlyArray<HistoryTick>,
  depositUsd: number,
): PassiveBenchmarks | null {
  const first = ticks[0];
  const last = ticks[ticks.length - 1];
  if (first === undefined || last === undefined) return null;
  const entryPriceUsd = first.pool.currentPrice;
  const exitPriceUsd = last.pool.currentPrice;
  const manualValue = clmmPositionValue({
    sizeUsd: depositUsd,
    anchorPrice: entryPriceUsd,
    anchorBinId: first.pool.activeBinId,
    currentPrice: exitPriceUsd,
    lowerBinId: first.pool.activeBinId - MANUAL_LP_HALF_WIDTH_BINS,
    upperBinId: first.pool.activeBinId + MANUAL_LP_HALF_WIDTH_BINS,
    binStep: first.pool.binStep,
  });
  const halfDepositUsd = depositUsd / 2;
  // computeHodlValueUsd is null only for a non-positive entry price, where
  // the CLMM mark above also falls back to the deposit — flat is consistent.
  const pairHodlEndValueUsd =
    computeHodlValueUsd(halfDepositUsd, halfDepositUsd, entryPriceUsd, exitPriceUsd) ?? depositUsd;
  return {
    poolAddress,
    depositUsd,
    manualLp: {
      endValueUsd: manualValue.lpValueUsd,
      pnlUsd: manualValue.lpValueUsd - depositUsd,
      feesUsd: 0,
    },
    pairHodl: {
      endValueUsd: pairHodlEndValueUsd,
      pnlUsd: pairHodlEndValueUsd - depositUsd,
    },
  };
}

/**
 * Pure passive benchmarks over tick strips, per pool (manualLp + pairHodl).
 * Accepts a flat tick array (grouped by pool address, strips in input
 * order), a Map, or a Record keyed by pool address. Pools with no ticks
 * are omitted, so empty input returns {} — unlike runBacktestFromTicks,
 * which keeps its existing empty-history throw.
 */
export function computePassiveBenchmarks(
  ticksOrTicksByPool:
    | ReadonlyArray<HistoryTick>
    | ReadonlyMap<string, ReadonlyArray<HistoryTick>>
    | Readonly<Record<string, ReadonlyArray<HistoryTick>>>,
  config: PassiveBenchmarkConfig = {},
): PassiveBenchmarksByPool {
  const depositUsd = resolvePassiveBenchmarkDepositUsd(config);
  const byPool = new Map<string, PassiveBenchmarks>();
  const addPool = (poolAddress: string, ticks: ReadonlyArray<HistoryTick>): void => {
    const benchmarks = computePassiveBenchmarksForPool(poolAddress, ticks, depositUsd);
    if (benchmarks !== null) byPool.set(poolAddress, benchmarks);
  };
  if (Array.isArray(ticksOrTicksByPool)) {
    const grouped = new Map<string, HistoryTick[]>();
    for (const tick of ticksOrTicksByPool) {
      const poolTicks = grouped.get(tick.pool.address);
      if (poolTicks !== undefined) poolTicks.push(tick);
      else grouped.set(tick.pool.address, [tick]);
    }
    for (const [poolAddress, poolTicks] of grouped) addPool(poolAddress, poolTicks);
  } else if (ticksOrTicksByPool instanceof Map) {
    for (const [poolAddress, poolTicks] of ticksOrTicksByPool) addPool(poolAddress, poolTicks);
  } else {
    for (const [poolAddress, poolTicks] of Object.entries(ticksOrTicksByPool)) {
      addPool(poolAddress, poolTicks);
    }
  }
  return Object.fromEntries(byPool);
}
