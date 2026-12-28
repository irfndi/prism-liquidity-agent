import { evaluateStatsSourceComparableKernel } from "./blood-provenance-kernels.js";
import type { PoolState, SnapshotAnchor } from "./types.js";

/** Solana Circle EURC mint (EUR-pegged fiat stablecoin, NOT $1.00 USD). */
export const EURC_MINT = "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr";

export type StablecoinPegCurrency = "USD" | "EUR";

const STABLECOIN_PEG_CURRENCIES: ReadonlyMap<string, StablecoinPegCurrency> = new Map([
  [EURC_MINT, "EUR"],
]);

/** Peg currency for an allowlisted stablecoin; USD unless explicitly tagged. */
export function stablecoinPegCurrency(tokenMint: string): StablecoinPegCurrency {
  return STABLECOIN_PEG_CURRENCIES.get(tokenMint) ?? "USD";
}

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
  /**
   * Optional FX reference rates into USD keyed by peg currency (e.g. `{ EUR: 1.08 }`).
   * Cross-peg pairs (EURC/USDC) are only adjudicated when every involved
   * non-USD peg currency has a finite positive reference; without one they
   * fail open (null) because a pool ratio alone cannot distinguish an FX move
   * from a depeg.
   */
  readonly fxRatesUsd?: Readonly<Record<string, number>> | undefined;
}

export interface DepegLiquiditySignals {
  readonly depeg: {
    readonly tokenMint: string;
    readonly deviationUsd: number;
    /** Peg currency of the flagged stablecoin (EURC is EUR-pegged, not USD). */
    readonly pegCurrency: StablecoinPegCurrency;
  } | null;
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

function usdRateForPeg(
  pegCurrency: StablecoinPegCurrency,
  fxRatesUsd: Readonly<Record<string, number>> | undefined,
): number | null {
  if (pegCurrency === "USD") return 1;
  const raw = fxRatesUsd?.[pegCurrency];
  return raw != null && Number.isFinite(raw) && raw > 0 ? raw : null;
}

function deviationForToken(
  tokenMint: string,
  tokenX: string,
  currentPrice: number,
  rateX: number,
  rateY: number,
) {
  // currentPrice is tokenX priced in tokenY: expected ratio = rateX / rateY.
  // For a $1 USD/USD pair this collapses to the legacy |price − 1| check; for
  // EURC/USDC the expected ratio is EUR/USD (not 1.00), so normal FX moves
  // never look like a depeg when a reference rate is supplied.
  const impliedUsd = tokenMint === tokenX ? currentPrice * rateY : (1 / currentPrice) * rateX;
  const expectedUsd = tokenMint === tokenX ? rateX : rateY;
  const deviationUsd = Math.abs(impliedUsd - expectedUsd);
  return {
    deviationUsd,
    relativeDeviation: deviationUsd / expectedUsd,
  };
}

interface DepegSignal {
  readonly tokenMint: string;
  readonly deviationUsd: number;
  readonly pegCurrency: StablecoinPegCurrency;
}

function samePegDepegSignal(
  legs: ReadonlyArray<string>,
  tokenX: string,
  currentPrice: number,
  config: DepegLiquidityConfig,
): DepegSignal | null {
  // Same-peg pair (USD/USD or EUR/EUR): the ratio must sit at 1.00.
  for (const tokenMint of legs) {
    const price = tokenMint === tokenX ? currentPrice : 1 / currentPrice;
    const deviationUsd = Math.abs(price - 1);
    if (deviationUsd >= config.depegAbsoluteUsd || deviationUsd >= config.depegRelativePct) {
      return { tokenMint, deviationUsd, pegCurrency: stablecoinPegCurrency(tokenMint) };
    }
  }
  return null;
}

function crossPegDepegSignal(
  legs: ReadonlyArray<string>,
  tokenX: string,
  tokenY: string,
  currentPrice: number,
  config: DepegLiquidityConfig,
): DepegSignal | null {
  // Cross-peg pair (e.g. EURC/USDC): without an FX reference the pool ratio
  // is EUR/USD, not a peg deviation. Fail open instead of false-alarming on
  // normal ~1.05–1.15 EUR/USD moves.
  const rateX = usdRateForPeg(stablecoinPegCurrency(tokenX), config.fxRatesUsd);
  const rateY = usdRateForPeg(stablecoinPegCurrency(tokenY), config.fxRatesUsd);
  if (rateX === null || rateY === null) return null;
  for (const tokenMint of legs) {
    const { deviationUsd, relativeDeviation } = deviationForToken(
      tokenMint,
      tokenX,
      currentPrice,
      rateX,
      rateY,
    );
    if (deviationUsd >= config.depegAbsoluteUsd || relativeDeviation >= config.depegRelativePct) {
      return { tokenMint, deviationUsd, pegCurrency: stablecoinPegCurrency(tokenMint) };
    }
  }
  return null;
}

function findDepegSignal(
  legs: ReadonlyArray<string>,
  tokenX: string,
  tokenY: string,
  currentPrice: number,
  config: DepegLiquidityConfig,
): DepegSignal | null {
  // Only stable/stable pairs expose a depeg: pool.currentPrice is the ratio
  // between the two legs, so for a volatile/stable pair (e.g. SOL/USDC) the
  // "stablecoin price" derived from it is the volatile asset's price, which
  // would false-trigger a depeg on every cycle. Skip unless both legs are
  // stablecoins. Liquidity-drain detection below is independent and unaffected.
  if (!finitePositive(currentPrice) || legs.length !== 2) return null;
  if (stablecoinPegCurrency(tokenX) !== stablecoinPegCurrency(tokenY)) {
    return crossPegDepegSignal(legs, tokenX, tokenY, currentPrice, config);
  }
  return samePegDepegSignal(legs, tokenX, currentPrice, config);
}

function referenceAt(
  history: ReadonlyArray<SnapshotAnchor>,
  lookback: number,
): SnapshotAnchor | undefined {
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

export async function detectDepegAndLiquidityDrain(
  pool: PoolState,
  history: ReadonlyArray<SnapshotAnchor>,
  config: DepegLiquidityConfig,
): Promise<DepegLiquiditySignals> {
  const legs = stablePairLegs(pool.tokenX, pool.tokenY, config.stablecoinMints);
  const depeg = findDepegSignal(legs, pool.tokenX, pool.tokenY, pool.currentPrice, config);

  const lookback = Math.max(1, Math.floor(config.liquidityDrainLookbackSnapshots));
  const reference = referenceAt(history, lookback);
  const comparable =
    reference !== undefined &&
    finitePositive(pool.tvlUsd) &&
    (await evaluateStatsSourceComparableKernel(
      { source: pool.statsSource, provider: pool.statsProvider },
      { source: reference.statsSource, provider: reference.statsProvider },
    ));
  const tvlPct = comparable ? relativeChange(pool.tvlUsd, reference.tvlUsd) : null;
  const volumePct = comparable ? relativeChange(pool.volume24hUsd, reference.volume24hUsd) : null;
  const liquidityDrain = drainSignal(tvlPct, volumePct, config.liquidityDrainPct);

  return { depeg, liquidityDrain };
}
