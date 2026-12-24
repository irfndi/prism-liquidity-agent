import {
  GAS_RESERVE_LAMPORTS,
  MIN_SOL_FOR_ENTRY_LAMPORTS,
  SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS,
  SOL_MINT,
} from "./constants.js";
import { microUsdToUsd, usdMicroLessThan, usdToMicroUsd } from "./fixed-usd.js";

/** True when one of the pool's legs is native SOL (entries spend SOL on that leg). */
export function hasNativeSolLeg(pool: {
  readonly tokenX?: string | null;
  readonly tokenY?: string | null;
}): boolean {
  return pool.tokenX === SOL_MINT || pool.tokenY === SOL_MINT;
}

/**
 * Effective SOL price for this cycle's USD↔lamport money paths: the cycle
 * entry price (`entrySolPriceUsd`, resolved from the live price by the
 * SOL-funded budget gate) when present, else the full validated live cycle
 * price. Both inputs must be DYNAMIC prices — the static `SOL_PRICE_USD`
 * config fallback is never a live input (it prices paper/offline only, and
 * only via `resolveCycleSolPriceUsd`). Returns 0 when no dynamic price is
 * available: money paths requiring a positive price must fail closed on 0
 * (entry/sizing/top-up skip; EXIT paths never consult this price).
 */
export function effectiveSolPriceUsd(
  cycleSolPriceUsd: number,
  liveCycleSolPriceUsd: number | null | undefined,
): number {
  if (Number.isFinite(cycleSolPriceUsd) && cycleSolPriceUsd > 0) return cycleSolPriceUsd;
  return liveCycleSolPriceUsd != null &&
    Number.isFinite(liveCycleSolPriceUsd) &&
    liveCycleSolPriceUsd > 0
    ? liveCycleSolPriceUsd
    : 0;
}

/**
 * Cycle SOL price for live and paper money paths. Live mode (`paperTrading`
 * false) uses ONLY dynamic cycle prices (entry-slot price, then the full
 * live cycle price) and returns 0 — fail closed — when neither resolved.
 * Paper mode additionally falls back to the explicit paper fixture price
 * (`SOL_PRICE_USD` config) so paper rent-lock/gas modeling stays
 * deterministic without a wallet; that fallback can never price a live
 * path because live callers resolve with `paperTrading: false`.
 */
export function resolveCycleSolPriceUsd(input: {
  readonly paperTrading: boolean;
  readonly entrySolPriceUsd?: number | null | undefined;
  readonly liveCycleSolPriceUsd?: number | null | undefined;
  readonly paperFallbackSolPriceUsd?: number | null | undefined;
}): number {
  const dynamic = effectiveSolPriceUsd(input.entrySolPriceUsd ?? 0, input.liveCycleSolPriceUsd);
  if (dynamic > 0) return dynamic;
  if (
    input.paperTrading &&
    input.paperFallbackSolPriceUsd != null &&
    Number.isFinite(input.paperFallbackSolPriceUsd) &&
    input.paperFallbackSolPriceUsd > 0
  ) {
    return input.paperFallbackSolPriceUsd;
  }
  return 0;
}

/**
 * Converts a USD amount to lamports at the given SOL price, rounding up.
 *
 * Integer-exact (money-float audit F11): both the USD amount and the SOL
 * price are quantized once to integer micro-USD (`engine/fixed-usd.ts`) and
 * `ceil(usdMicro × 1e9 / solPriceMicro)` is evaluated in BigInt, so no float
 * quotient sits before the rounding. Non-positive / non-finite inputs —
 * including a quantized zero — still fail closed to 0.
 */
export function usdToLamports(usd: number, solPriceUsd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) return 0n;
  if (!Number.isFinite(solPriceUsd) || solPriceUsd <= 0) return 0n;
  const usdMicro = usdToMicroUsd(usd);
  if (usdMicro === null || usdMicro <= 0n) return 0n;
  return usdMicroToLamports(usdMicro, solPriceUsd);
}

/** Integer micro-USD -> lamports at the quantized SOL price. A positive SOL
 *  price that quantizes to 0 micro-USD is rejected as unusable (returns 0),
 *  never treated as a free price. */
function usdMicroToLamports(usdMicro: bigint, solPriceUsd: number): bigint {
  if (usdMicro <= 0n) return 0n;
  if (!Number.isFinite(solPriceUsd) || solPriceUsd <= 0) return 0n;
  const solMicro = usdToMicroUsd(solPriceUsd);
  if (solMicro === null || solMicro <= 0n) return 0n;
  const scaled = usdMicro * 1_000_000_000n;
  return (scaled + solMicro - 1n) / solMicro;
}

/** Scaled USD leg in micro-USD: `size × legFraction × 1.01`, multiplied in
 *  exact decimal and rounded once (101/100 full, 505/1000 half). */
function solLegMicros(positionSizeUsd: number, solFunded: boolean, poolHasSolLeg: boolean): bigint {
  if (!Number.isFinite(positionSizeUsd) || positionSizeUsd <= 0) return 0n;
  const sizeMicro = usdToMicroUsd(positionSizeUsd);
  if (sizeMicro === null || sizeMicro <= 0n) return 0n;
  if (solFunded) return (sizeMicro * 101n + 50n) / 100n;
  if (poolHasSolLeg) return (sizeMicro * 505n + 500n) / 1000n;
  return 0n;
}

/** Exact USD `at least` compare on the micro-USD grid, float fallback. */
function usdMicroAtLeast(valueUsd: number, thresholdUsd: number): boolean {
  const valueMicro = usdToMicroUsd(valueUsd);
  const thresholdMicro = usdToMicroUsd(thresholdUsd);
  if (valueMicro !== null && thresholdMicro !== null) {
    if (valueMicro === thresholdMicro && valueUsd !== thresholdUsd) {
      return valueUsd >= thresholdUsd;
    }
    return !usdMicroLessThan(valueMicro, thresholdMicro);
  }
  return valueUsd >= thresholdUsd;
}

/** Exact USD `strictly below` compare on the micro-USD grid, float fallback. */
function usdMicroBelow(valueUsd: number, thresholdUsd: number): boolean {
  const valueMicro = usdToMicroUsd(valueUsd);
  const thresholdMicro = usdToMicroUsd(thresholdUsd);
  if (valueMicro !== null && thresholdMicro !== null) {
    if (valueMicro === thresholdMicro && valueUsd !== thresholdUsd) {
      return valueUsd < thresholdUsd;
    }
    return usdMicroLessThan(valueMicro, thresholdMicro);
  }
  return valueUsd < thresholdUsd;
}

/**
 * Conservative estimate of the native SOL a single live ENTER can consume.
 *
 * Every live entry needs at least MIN_SOL_FOR_ENTRY_LAMPORTS (the existing
 * executeLive gate floor: gas + rent + ATA creation + priority-fee buffer).
 * On top of that:
 * - solFunded (autonomous canary/live) entries buy pool-token deficits with
 *   SOL swaps, so the worst case is the WHOLE position size funded by SOL;
 * - otherwise only the pool's SOL leg (half the entry) plus the wSOL wrap
 *   buffer comes from native SOL — non-SOL legs are USDC-funded.
 *
 * Over-estimating is safe: the gate only skips (never fails) an entry, and
 * the pool re-qualifies next cycle.
 */
export function estimateEntrySolLamports(input: {
  readonly positionSizeUsd: number;
  readonly solPriceUsd: number;
  readonly poolHasSolLeg: boolean;
  /** Autonomous canary/live mode: non-SOL legs are bought with SOL swaps. */
  readonly solFunded: boolean;
  /** Floor override (micro-capital profiles); defaults to MIN_SOL_FOR_ENTRY_LAMPORTS. */
  readonly minEntryLamports?: bigint | undefined;
  /** Wrap-buffer override; defaults to SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS. */
  readonly wrapBufferLamports?: bigint | undefined;
}): bigint {
  const legMicro = solLegMicros(input.positionSizeUsd, input.solFunded, input.poolHasSolLeg);
  const legLamports = usdMicroToLamports(legMicro, input.solPriceUsd);
  const wrapBuffer = input.poolHasSolLeg
    ? (input.wrapBufferLamports ?? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS)
    : 0n;
  return (input.minEntryLamports ?? MIN_SOL_FOR_ENTRY_LAMPORTS) + legLamports + wrapBuffer;
}

/**
 * Free SOL available for entries: native balance minus the gas reserve the
 * cycle must keep for its remaining transactions. Never negative.
 */
export function freeEntrySolLamports(
  nativeSolLamports: bigint,
  gasReserveLamports: bigint = GAS_RESERVE_LAMPORTS,
): bigint {
  return nativeSolLamports > gasReserveLamports ? nativeSolLamports - gasReserveLamports : 0n;
}

interface FitEntrySizeInput {
  readonly desiredSizeUsd: number;
  readonly freeSolLamports: bigint;
  readonly solPriceUsd: number;
  readonly poolHasSolLeg: boolean;
  readonly solFunded: boolean;
  /** Smallest position worth submitting (`ENTRY_SIZE_FLOOR_USD`). */
  readonly minSizeUsd: number;
  /** Floor/wrap overrides forwarded to the estimator (micro profiles). */
  readonly minEntryLamports?: bigint | undefined;
  readonly wrapBufferLamports?: bigint | undefined;
}

function fitsSolBudget(sizeUsd: number, input: FitEntrySizeInput): boolean {
  return (
    estimateEntrySolLamports({
      positionSizeUsd: sizeUsd,
      solPriceUsd: input.solPriceUsd,
      poolHasSolLeg: input.poolHasSolLeg,
      solFunded: input.solFunded,
      minEntryLamports: input.minEntryLamports,
      wrapBufferLamports: input.wrapBufferLamports,
    }) <= input.freeSolLamports
  );
}

function hasUsableFitInput(input: FitEntrySizeInput): boolean {
  const solMicro = usdToMicroUsd(input.solPriceUsd);
  return (
    Number.isFinite(input.desiredSizeUsd) &&
    input.desiredSizeUsd > 0 &&
    Number.isFinite(input.solPriceUsd) &&
    input.solPriceUsd > 0 &&
    solMicro !== null &&
    solMicro > 0n &&
    Number.isFinite(input.minSizeUsd) &&
    input.minSizeUsd > 0 &&
    input.freeSolLamports > 0n
  );
}

function fitFixedLamports(input: FitEntrySizeInput): bigint {
  const wrap = input.poolHasSolLeg
    ? (input.wrapBufferLamports ?? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS)
    : 0n;
  return (input.minEntryLamports ?? MIN_SOL_FOR_ENTRY_LAMPORTS) + wrap;
}

/** Upper bound from the closed-form leg budget before the exact re-check.
 *  Computed in integer micro-USD lamport arithmetic: the leg budget's scaled
 *  USD cap is `floor(availableLamports × solMicro / 1e9)`, then divided by the
 *  exact leg factor (`101/100` full, `101/200` half). The once-rounded
 *  `usdToLamports` estimate is still re-checked per candidate size. */
function maxAffordableEntryUsd(input: FitEntrySizeInput): number | null {
  const legFraction = input.solFunded ? 1 : input.poolHasSolLeg ? 0.5 : 0;
  const fixed = fitFixedLamports(input);
  if (legFraction === 0 || input.freeSolLamports <= fixed) return null;
  const solMicro = usdToMicroUsd(input.solPriceUsd);
  if (solMicro === null || solMicro <= 0n) return null;
  const available = input.freeSolLamports - fixed;
  const maxScaledMicro = (available * solMicro) / 1_000_000_000n;
  if (maxScaledMicro <= 0n) return 0;
  const scaledNumerator = input.solFunded ? 100n : 200n;
  return microUsdToUsd((maxScaledMicro * scaledNumerator) / 101n);
}

/**
 * Largest entry size at or below `desiredSizeUsd` that the free SOL can fund,
 * or null when even `minSizeUsd` does not fit.
 *
 * Minimal-capital operation: instead of skipping a qualifying entry because the
 * wallet is a few percent short, shrink the position (never below the $10
 * floor). Smaller sizes only relax risk/allocation caps, so every downstream
 * gate stays valid; the estimate is re-checked after the shrink so rounding
 * can never over-commit. Whole-dollar sizes keep the intent readable.
 */
export function fitEntrySizeToSolBudget(input: FitEntrySizeInput): number | null {
  if (!hasUsableFitInput(input)) return null;
  if (fitsSolBudget(input.desiredSizeUsd, input)) return input.desiredSizeUsd;

  const maxUsd = maxAffordableEntryUsd(input);
  if (maxUsd === null) return null;
  const fitted = Math.floor(Math.min(input.desiredSizeUsd, maxUsd));
  if (!Number.isFinite(fitted)) return null;
  if (usdMicroBelow(fitted, input.minSizeUsd)) {
    // A fractional floor can sit above the floored size: test the floor itself
    // rather than declaring failure (the contract is null only when even the
    // minimum does not fit).
    return usdMicroAtLeast(input.desiredSizeUsd, input.minSizeUsd) &&
      fitsSolBudget(input.minSizeUsd, input)
      ? input.minSizeUsd
      : null;
  }

  // Re-check the exact estimate (ceil/floor edges) and step down if needed.
  for (let size = fitted; usdMicroAtLeast(size, input.minSizeUsd); size -= 1) {
    if (fitsSolBudget(size, input)) return size;
  }
  return null;
}
