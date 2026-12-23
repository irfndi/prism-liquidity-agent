import type { PoolSnapshot, PoolState } from "./types.js";
import { hasCompatibleMeasuredStatsSource } from "./types.js";

/**
 * Resolved depeg/drain thresholds. Every numeric field is REQUIRED: this module
 * used to carry its own literals (0.5 drain, 2-snapshot lookback) that
 * disagreed with the operator defaults baked into the config parser (0.9 and
 * 12), so a caller holding a partial config silently got a different signal
 * from the same knob. Thresholds are resolved once by the config parser;
 * `stablecoinMints` stays optional because an empty set means the feature is
 * off, which is a state rather than a threshold to invent.
 */
export interface DepegLiquidityConfig {
  readonly stablecoinMints?: ReadonlySet<string>;
  readonly depegAbsoluteUsd: number;
  readonly depegRelativePct: number;
  readonly liquidityDrainPct: number;
  readonly liquidityDrainLookbackSnapshots: number;
}

export interface DepegLiquiditySignals {
  readonly depeg: { readonly tokenMint: string; readonly deviationUsd: number } | null;
  readonly liquidityDrain: { readonly tvlPct: number; readonly volumePct: number } | null;
}

function stablePairLegs(
  tokenX: string,
  tokenY: string,
  stablecoinMints: ReadonlySet<string> | undefined,
): ReadonlyArray<string> {
  if (stablecoinMints === undefined) return [];
  return [tokenX, tokenY].filter((mint) => stablecoinMints.has(mint));
}

function stablecoinDeviation(tokenMint: string, tokenX: string, currentPrice: number): number {
  const price = tokenMint === tokenX ? currentPrice : 1 / currentPrice;
  return Math.abs(price - 1);
}

function findDepegSignal(
  legs: ReadonlyArray<string>,
  tokenX: string,
  currentPrice: number,
  absoluteThreshold: number,
  relativeThreshold: number,
): { readonly tokenMint: string; readonly deviationUsd: number } | null {
  // Only stable/stable pairs expose a depeg: pool.currentPrice is the ratio
  // between the two legs, so for a volatile/stable pair (e.g. SOL/USDC) the
  // "stablecoin price" derived from it is the volatile asset's price, which
  // would false-trigger a depeg on every cycle. Skip unless both legs are
  // stablecoins. Liquidity-drain detection below is independent and unaffected.
  if (!finitePositive(currentPrice) || legs.length !== 2) return null;
  for (const tokenMint of legs) {
    const deviationUsd = stablecoinDeviation(tokenMint, tokenX, currentPrice);
    if (deviationUsd >= absoluteThreshold || deviationUsd >= relativeThreshold) {
      return { tokenMint, deviationUsd };
    }
  }
  return null;
}

function referenceAt(
  history: ReadonlyArray<PoolSnapshot>,
  lookback: number,
): PoolSnapshot | undefined {
  if (history.length < lookback) return undefined;
  return history[history.length - lookback];
}

function relativeChange(current: number, reference: number): number | null {
  // The reference must be a finite positive. The current side may be a
  // MEASURED zero (a real volume stoppage is exactly the drain signal); the
  // caller's source-compatibility + positive-TVL guards already exclude
  // fetch-failure fabrication.
  if (!finitePositive(reference) || !Number.isFinite(current) || current < 0) return null;
  return (current - reference) / reference;
}

function drainSignal(
  tvlPct: number | null,
  volumePct: number | null,
  drainThreshold: number,
): { readonly tvlPct: number; readonly volumePct: number } | null {
  if (tvlPct === null || volumePct === null) return null;
  if (tvlPct > -drainThreshold || volumePct > -drainThreshold) return null;
  return { tvlPct, volumePct };
}

const finitePositive = (value: number): boolean => Number.isFinite(value) && value > 0;

export function detectDepegAndLiquidityDrain(
  pool: PoolState,
  history: ReadonlyArray<PoolSnapshot>,
  config: DepegLiquidityConfig,
): DepegLiquiditySignals {
  const legs = stablePairLegs(pool.tokenX, pool.tokenY, config.stablecoinMints);
  const depeg = findDepegSignal(
    legs,
    pool.tokenX,
    pool.currentPrice,
    config.depegAbsoluteUsd,
    config.depegRelativePct,
  );

  const lookback = Math.max(1, Math.floor(config.liquidityDrainLookbackSnapshots));
  const reference = referenceAt(history, lookback);
  const comparable =
    reference !== undefined &&
    finitePositive(pool.tvlUsd) &&
    hasCompatibleMeasuredStatsSource(
      { source: pool.statsSource, provider: pool.statsProvider },
      { source: reference.statsSource, provider: reference.statsProvider },
    );
  const tvlPct = comparable ? relativeChange(pool.tvlUsd, reference.tvlUsd) : null;
  const volumePct = comparable ? relativeChange(pool.volume24hUsd, reference.volume24hUsd) : null;
  const liquidityDrain = drainSignal(tvlPct, volumePct, config.liquidityDrainPct);

  return { depeg, liquidityDrain };
}
