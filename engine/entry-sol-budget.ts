import {
  GAS_RESERVE_LAMPORTS,
  MIN_SOL_FOR_ENTRY_LAMPORTS,
  SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS,
  SOL_MINT,
} from "./constants.js";
import { microUsdToUsd, usdMicroLessThan, usdToMicroUsd } from "./fixed-usd.js";
import {
  estimateEntrySolLamportsKernel,
  WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
  type PolicyKernelDeps,
} from "./wallet-reserve-kernels.js";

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

async function fitsSolBudget(
  sizeUsd: number,
  input: FitEntrySizeInput,
  deps: PolicyKernelDeps,
): Promise<boolean | null> {
  const needed = await estimateEntrySolLamportsKernel(
    {
      positionSizeUsd: sizeUsd,
      solPriceUsd: input.solPriceUsd,
      poolHasSolLeg: input.poolHasSolLeg,
      solFunded: input.solFunded,
      minEntryLamports: input.minEntryLamports,
      wrapBufferLamports: input.wrapBufferLamports,
    },
    deps,
  );
  if (needed === WALLET_RESERVE_FAIL_CLOSED_LAMPORTS) return null;
  return needed <= input.freeSolLamports;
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
 * floor). The closed-form `maxAffordableEntryUsd` bound and the integer-dollar
 * search stay TypeScript (float-dependent sizing); every exact fit check is
 * the Blood-primary `wallet-reserve` kernel. Worker/projection unavailability
 * fails CLOSED (null — no resize, entry skipped).
 */
// oxlint-disable-next-line complexity -- closed-form bound + binary search over primary kernel fit checks.
export async function fitEntrySizeToSolBudget(
  input: FitEntrySizeInput,
  deps: PolicyKernelDeps = {},
): Promise<number | null> {
  if (!hasUsableFitInput(input)) return null;
  const desiredFits = await fitsSolBudget(input.desiredSizeUsd, input, deps);
  if (desiredFits === null) return null;
  if (desiredFits) return input.desiredSizeUsd;

  const maxUsd = maxAffordableEntryUsd(input);
  if (maxUsd === null) return null;
  const fitted = Math.floor(Math.min(input.desiredSizeUsd, maxUsd));
  if (!Number.isFinite(fitted)) return null;
  if (usdMicroBelow(fitted, input.minSizeUsd)) {
    // A fractional floor can sit above the floored size: test the floor itself
    // rather than declaring failure (the contract is null only when even the
    // minimum does not fit).
    if (!usdMicroAtLeast(input.desiredSizeUsd, input.minSizeUsd)) return null;
    const floorFits = await fitsSolBudget(input.minSizeUsd, input, deps);
    return floorFits === true ? input.minSizeUsd : null;
  }

  let lo = Math.ceil(input.minSizeUsd);
  let hi = fitted;
  let best: number | null = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const fits = await fitsSolBudget(mid, input, deps);
    if (fits === null) return null;
    if (fits) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}
