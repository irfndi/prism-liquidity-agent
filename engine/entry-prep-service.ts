import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  AdapterService,
  DbService,
  EntryPrepService,
  type AdapterApi,
  type EntryPreparationOutcome,
  type EntryPreparationReceipt,
  type EntryPrepApi,
  type PreparedSwap,
  type SwapQuote,
  type SwapRequest,
  type SwapSimulation,
} from "./services.js";
import { ConfigService } from "./config-service.js";
import type { EntrySingleSidedSide } from "./types.js";
import { isStableOrSol } from "./market-gate.js";
import { EntryPrepError } from "./errors.js";
import { createLogger } from "./logger.js";
import {
  SOL_MINT,
  USDC_MINT,
  GAS_RESERVE_LAMPORTS,
  SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS,
  GAS_TOP_UP_USDC,
  SOL_GAS_TOP_UP_THRESHOLD_LAMPORTS,
  MIN_SOL_FOR_GAS_LAMPORTS,
} from "./constants.js";

const logger = createLogger("entry-prep-service");
const USDC_DECIMALS = 6;
const FIXED_POINT_SCALE = 12;

function formatAtomic(amount: bigint, decimals: number): string {
  if (decimals <= 0) return amount.toString();
  const sign = amount < 0n ? "-" : "";
  const absAmount = amount < 0n ? -amount : amount;
  const divisor = 10n ** BigInt(decimals);
  const whole = (absAmount / divisor).toString();
  const frac = (absAmount % divisor).toString().padStart(decimals, "0");
  const precision = Math.min(decimals, 6);
  const trimmed = frac.slice(0, precision).replace(/0+$/, "");
  return trimmed ? `${sign}${whole}.${trimmed}` : `${sign}${whole}`;
}

function numberToScaledBigInt(value: number): bigint {
  const sign = value < 0 ? "-" : "";
  const absValue = Math.abs(value);
  const [whole, frac = ""] = absValue.toFixed(FIXED_POINT_SCALE).split(".");
  return BigInt(`${sign}${whole}${frac.padEnd(FIXED_POINT_SCALE, "0")}`);
}

function isValidDecimals(decimals: number): boolean {
  return Number.isInteger(decimals) && decimals >= 0 && decimals <= 255;
}

/** Converts a USD leg requirement into the smallest token unit without floating-point division. */
export function computeRequiredAtomic(halfUsd: number, price: number, decimals: number): bigint {
  if (halfUsd <= 0 || price <= 0 || !isValidDecimals(decimals)) return 0n;
  const usdScaled = numberToScaledBigInt(halfUsd);
  const priceScaled = numberToScaledBigInt(price);
  if (priceScaled === 0n) return 0n;
  return (usdScaled * 10n ** BigInt(decimals)) / priceScaled;
}

/** Shipped prep-swap input buffer: 100 bps = 1% over-buy for slippage. */
const DEFAULT_PREP_BUFFER_BPS = 100;
/** Ceiling on an opt-in prep buffer so a bad value cannot over-buy wildly. */
const MAX_PREP_BUFFER_BPS = 500;

/** Clamp an opt-in prep buffer (defaults to the shipped 1%, bounds 0..500 bps). */
function sanitizePrepBufferBps(bufferBps: number | undefined): number {
  if (bufferBps == null || !Number.isFinite(bufferBps) || bufferBps < 0) {
    return DEFAULT_PREP_BUFFER_BPS;
  }
  return Math.min(MAX_PREP_BUFFER_BPS, Math.floor(bufferBps));
}

/** Computes the buffered USDC input needed to acquire a token amount. */
export function computeUsdcInputAtomic(
  amount: bigint,
  decimals: number,
  price: number,
  bufferBps: number = DEFAULT_PREP_BUFFER_BPS,
): bigint {
  if (!isValidDecimals(decimals)) return 0n;
  // Scale the floating price to a fixed-point integer without converting `amount` to Number.
  const priceScaled = numberToScaledBigInt(price);
  if (priceScaled === 0n) return 0n;
  const numerator =
    amount *
    priceScaled *
    10n ** BigInt(USDC_DECIMALS) *
    BigInt(10_000 + sanitizePrepBufferBps(bufferBps));
  const denominator = 10n ** BigInt(decimals) * 10_000n * 10n ** BigInt(FIXED_POINT_SCALE);
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return remainder === 0n ? quotient : quotient + 1n;
}

/** Computes the buffered input amount needed for a priced token-to-token swap. */
function computeSwapInputAtomic(
  outputAmount: bigint,
  outputDecimals: number,
  outputPriceUsd: number,
  inputDecimals: number,
  inputPriceUsd: number,
  bufferBps: number = DEFAULT_PREP_BUFFER_BPS,
): bigint {
  if (
    !isValidDecimals(outputDecimals) ||
    !isValidDecimals(inputDecimals) ||
    outputPriceUsd <= 0 ||
    inputPriceUsd <= 0
  ) {
    return 0n;
  }
  const outputPriceScaled = numberToScaledBigInt(outputPriceUsd);
  const inputPriceScaled = numberToScaledBigInt(inputPriceUsd);
  if (outputPriceScaled <= 0n || inputPriceScaled <= 0n) return 0n;
  const numerator =
    outputAmount *
    outputPriceScaled *
    10n ** BigInt(inputDecimals) *
    BigInt(10_000 + sanitizePrepBufferBps(bufferBps));
  const denominator = 10n ** BigInt(outputDecimals) * inputPriceScaled * 10_000n;
  const quotient = numerator / denominator;
  return numerator % denominator === 0n ? quotient : quotient + 1n;
}

/** Owner contract for the options passed to the EntryPrepError constructor. */
interface EntryPrepOptions {
  code: EntryPrepError["code"];
  message: string;
  poolAddress: string;
  cause?: unknown;
  partialPreparation?: EntryPreparationOutcome;
}

function makePrepError(
  code: EntryPrepError["code"],
  message: string,
  poolAddress: string,
  cause?: unknown,
  partialPreparation?: EntryPreparationOutcome,
): EntryPrepError {
  const options: EntryPrepOptions = {
    code,
    message: `[${code}] ${message}`,
    poolAddress,
    cause,
  };
  if (partialPreparation !== undefined) {
    options.partialPreparation = partialPreparation;
  }
  return new EntryPrepError(options);
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

/** The subset of a Jupiter swap quote the deficit checks read. */
interface SwapQuoteData {
  readonly outAmount?: unknown;
  readonly otherAmountThreshold?: unknown;
}

function isSwapQuoteError<T>(err: T): boolean {
  if (!isNonNullObject(err)) return false;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  if ((err as { _tag?: string })._tag === "SwapQuoteError") return true;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const cause = (err as { cause?: unknown }).cause;
  if (!isNonNullObject(cause)) return false;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  return (cause as { _tag?: string })._tag === "SwapQuoteError";
}

function parseAtomicAmount<T>(value: T): bigint | null {
  if (Object.prototype.toString.call(value) === "[object String]") {
    // Jupiter returns atomic amounts as non-negative integer strings. Reject
    // empty, non-integer, or negative strings so malformed quotes cannot throw
    // during BigInt conversion.
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    const text = value as string;
    if (!/^\d+$/.test(text)) return null;
    try {
      return BigInt(text);
    } catch {
      return null;
    }
  }
  if (Object.prototype.toString.call(value) === "[object Number]") {
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    const n = value as number;
    if (Number.isFinite(n) && n >= 0) return BigInt(Math.floor(n));
  }
  return null;
}

function quoteOutAmount<T>(quoteData: T): bigint {
  if (!isNonNullObject(quoteData)) return 0n;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  return parseAtomicAmount((quoteData as SwapQuoteData).outAmount) ?? 0n;
}

function quoteGuaranteedOutAmount<T>(quoteData: T): bigint {
  // Jupiter's `otherAmountThreshold` is the minimum output guaranteed at the
  // quoted slippage; prefer it over the optimistic `outAmount` so a swap is
  // only submitted when it can actually cover the deficit after slippage.
  if (!isNonNullObject(quoteData)) return 0n;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const threshold = parseAtomicAmount((quoteData as SwapQuoteData).otherAmountThreshold);
  if (threshold !== null) return threshold;
  return quoteOutAmount(quoteData);
}

/** A single pool-token shortfall the funding phase must cover. */
interface PrepDeficit {
  readonly mint: string;
  readonly amount: bigint;
  readonly decimals: number;
  readonly price: number;
}

/** Owner contract for the entry-requirement computation. */
interface PrepRequirementsInput {
  readonly poolAddress: string;
  readonly positionSizeUsd: number;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly priceX: number;
  readonly priceY: number;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
  readonly onlySide?: EntrySingleSidedSide | undefined;
}

/** Owner contract for the single-sided precedence check. */
interface PrepSingleSidedInput {
  readonly poolAddress: string;
  readonly positionSizeUsd: number;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly priceX: number;
  readonly priceY: number;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
  readonly requiredX: bigint;
  readonly requiredY: bigint;
  readonly availableX: bigint;
  readonly availableY: bigint;
  readonly onlySide?: EntrySingleSidedSide | undefined;
  /** Configured stablecoin allowlist (major = SOL or in this set). */
  readonly stablecoinMints: ReadonlySet<string>;
}

/** Owner contract for deficit collection. */
interface PrepDeficitInput {
  readonly poolAddress: string;
  readonly solFunded: boolean;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly requiredX: bigint;
  readonly requiredY: bigint;
  readonly availableX: bigint;
  readonly availableY: bigint;
  readonly tokenXDecimals: number;
  readonly tokenYDecimals: number;
  readonly priceX: number;
  readonly priceY: number;
}

/** Spendable balance of one leg: SOL legs keep the gas reserve back, then pending settlement claims are reserved. */
function spendableLeg(balance: bigint, isSolLeg: boolean, claimed: bigint): bigint {
  const free = isSolLeg
    ? balance > GAS_RESERVE_LAMPORTS
      ? balance - GAS_RESERVE_LAMPORTS
      : 0n
    : balance;
  return free > claimed ? free - claimed : 0n;
}

/** SOL-side requirement across both legs (a leg contributes only when it is the SOL mint). */
function solLegRequirement(
  tokenX: string,
  tokenY: string,
  requiredX: bigint,
  requiredY: bigint,
): bigint {
  return (tokenX === SOL_MINT ? requiredX : 0n) + (tokenY === SOL_MINT ? requiredY : 0n);
}
/** Price lookup with a zero fallback for mints missing from the quote. */
function priceOrZero(prices: Record<string, number>, mint: string): number {
  return prices[mint] ?? 0;
}

/**
 * Mints whose prices the preparation must load (a forced single-sided
 * prep skips the unused leg). SOL_MINT is ALWAYS included: prep receipts
 * price their on-chain tx fee in SOL lamports (`swapFeeUsd`), so a
 * USDC-funded prep on a non-SOL pool needs the SOL price too — omitting it
 * made every such receipt's feeUsd null, poisoning entry overhead (and thus
 * realized PnL) forever.
 */
function prepPriceMints(tokenX: string, tokenY: string, onlySide?: EntrySingleSidedSide): string[] {
  const mints = onlySide === "x" ? [tokenX] : onlySide === "y" ? [tokenY] : [tokenX, tokenY];
  // SOL prices swap-fee evidence; USDC prices USDC-phase receipt inputs at
  // their dynamic price (never an assumed $1 par).
  const withSol = mints.includes(SOL_MINT) ? mints : [...mints, SOL_MINT];
  return withSol.includes(USDC_MINT) ? withSol : [...withSol, USDC_MINT];
}

/** Leg-price gate (a forced single-sided prep only needs its funded leg). */
function prepPricesValid(priceX: number, priceY: number, onlySide?: EntrySingleSidedSide): boolean {
  if (onlySide === "x") return isUsablePrice(priceX);
  if (onlySide === "y") return isUsablePrice(priceY);
  return isUsablePrice(priceX) && isUsablePrice(priceY);
}

/** SOL-funded mode covers canary and live autonomous operation. */
function solFundedFromMode(mode: string): boolean {
  if (mode === "canary") return true;
  return mode === "live";
}

/** Skip preparation when neither auto-swap nor SOL-funded mode is active. */
function shouldSkipPrep(autoSwapEntry: boolean, solFunded: boolean): boolean {
  if (autoSwapEntry) return false;
  return !solFunded;
}

/** Pending settlement claim reserved against a mint (missing claims reserve nothing). */
function claimFor(claims: Map<string, bigint>, mint: string): bigint {
  return claims.get(mint) ?? 0n;
}

/** A price is usable when it is finite and positive. */
function isUsablePrice(price: number): boolean {
  return Number.isFinite(price) && price > 0;
}

/** Fail-fast error when a USDC leg is short outside SOL-funded mode. */
function legUsdcShortfallError(
  mint: string,
  solFunded: boolean,
  required: bigint,
  available: bigint,
  legLabel: string,
  poolAddress: string,
): EntryPrepError | null {
  if (solFunded || mint !== USDC_MINT || required <= available) return null;
  return makePrepError(
    "INSUFFICIENT_USDC_BALANCE",
    `Wallet USDC balance ${formatAtomic(available, USDC_DECIMALS)} is less than required ${formatAtomic(required, USDC_DECIMALS)} for pool token ${legLabel}`,
    poolAddress,
  );
}

/** Single-leg funding shortfall (SOL legs need no swap inside SOL-funded mode). */
function legDeficit(
  mint: string,
  required: bigint,
  available: bigint,
  decimals: number,
  price: number,
  solFunded: boolean,
): PrepDeficit | null {
  if (required <= available) return null;
  if (!solFunded || mint !== SOL_MINT)
    return { mint, amount: required - available, decimals, price };
  return null;
}

interface SolSwapOps {
  readonly quoteSwap: (request: SwapRequest) => Effect.Effect<SwapQuote, Error, never>;
  readonly prepareSwap: (quote: SwapQuote) => Effect.Effect<PreparedSwap, Error, never>;
  readonly simulateSwap: (prepared: PreparedSwap) => Effect.Effect<SwapSimulation, Error, never>;
  readonly submitSwap: (prepared: PreparedSwap) => Effect.Effect<string, Error, never>;
}
/** Acquired fill from a balance delta (floored at zero — fees can exceed it). */
function acquiredFill(balanceBefore: bigint, balanceAfter: bigint): bigint {
  return balanceAfter > balanceBefore ? balanceAfter - balanceBefore : 0n;
}

/** USD value of an atomic amount at a price; null when unpriceable. */
function atomicUsdOrNull(
  amount: bigint,
  decimals: number,
  priceUsd: number | null | undefined,
): number | null {
  if (priceUsd == null || !Number.isFinite(priceUsd) || priceUsd <= 0) return null;
  return (Number(amount) / 10 ** decimals) * priceUsd;
}

const PREP_FEE_EVIDENCE_RETRY_DELAYS_MS = [150, 300, 600] as const;

/**
 * On-chain tx fee (meta.fee — base + any Jupiter priority fee) in USD for a
 * submitted prep swap, via the adapter's fee evidence. Uses
 * `getConfirmedSwapFee`, NOT `getConfirmedSwapOutput`: every prep swap buys
 * pool tokens, so the wallet's native-SOL delta is non-positive (input
 * and/or fee) and the output helper rejects it as null — which made every
 * prep receipt feeUsd null and poisoned entry overhead to NULL. Null when
 * the evidence read is unavailable/fails or SOL is unpriceable — the caller
 * books prep cost as unknown rather than guessing.
 */
function swapFeeUsd(
  adapter: AdapterApi,
  signature: string,
  solPriceUsd: number,
): Effect.Effect<number | null, never> {
  const getFee = adapter.getConfirmedSwapFee;
  if (!getFee || !(solPriceUsd > 0)) return Effect.succeed(null);
  // The swap already confirmed before this read, so a null evidence is RPC
  // visibility lag, not a missing fee — retry with backoff before concluding
  // unknown (a single miss otherwise permanently NULLs the position's
  // realized derivation for a ~$0.001 fee).
  return Effect.gen(function* () {
    for (let attempt = 0; attempt <= PREP_FEE_EVIDENCE_RETRY_DELAYS_MS.length; attempt++) {
      const evidence = yield* getFee(signature).pipe(Effect.catch(() => Effect.succeed(null)));
      if (evidence) return (Number(evidence.feeAtomic) / 1e9) * solPriceUsd;
      const delayMs = PREP_FEE_EVIDENCE_RETRY_DELAYS_MS[attempt];
      if (delayMs !== undefined) yield* Effect.sleep(delayMs);
    }
    return null;
  });
}

function solSwapOps(adapter: AdapterApi): SolSwapOps | null {
  const { quoteSwap, prepareSwap, simulateSwap, submitSwap } = adapter;
  if (!quoteSwap || !prepareSwap || !simulateSwap || !submitSwap) return null;
  return { quoteSwap, prepareSwap, simulateSwap, submitSwap };
}

/** USDC atoms reserved for the gas top-up (zero when the wallet holds enough SOL). */
function gasTopUpFor(nativeSol: bigint): bigint {
  if (nativeSol >= SOL_GAS_TOP_UP_THRESHOLD_LAMPORTS) return 0n;
  return BigInt(GAS_TOP_UP_USDC) * 10n ** BigInt(USDC_DECIMALS);
}

/** Both legs meet their buffered requirements after funding swaps. */
function legsFunded(
  balanceX: bigint,
  balanceY: bigint,
  requiredX: bigint,
  requiredY: bigint,
): boolean {
  if (balanceX < requiredX) return false;
  return balanceY >= requiredY;
}

/** Spendable amount after reserving pending settlement claims. */
function spendableAfterClaim(balance: bigint, claimed: bigint): bigint {
  return balance > claimed ? balance - claimed : 0n;
}

/** Full insufficient-USDC error including the gas top-up note. */
function insufficientUsdcError(
  spendable: bigint,
  claimed: bigint,
  required: bigint,
  topUp: boolean,
  poolAddress: string,
): EntryPrepError {
  const gasNote = topUp ? " + gas top-up" : "";
  return makePrepError(
    "INSUFFICIENT_USDC_BALANCE",
    `Wallet USDC balance ${formatAtomic(spendable, USDC_DECIMALS)} (after ${formatAtomic(claimed, USDC_DECIMALS)} pending settlement claims) is less than required ${formatAtomic(required, USDC_DECIMALS)} for auto-swap entry (swaps + USDC pool leg${gasNote})`,
    poolAddress,
  );
}

/** Gas check after USDC swaps consumed native SOL fees. */
function gasDepleted(swapped: boolean, nativeAfter: bigint): boolean {
  if (!swapped) return false;
  return nativeAfter < MIN_SOL_FOR_GAS_LAMPORTS;
}

/** Resolve the atomic funding requirements for each leg (a forced side funds that leg at full size). */
function resolvePrepRequirements(
  input: PrepRequirementsInput,
): Effect.Effect<{ requiredX: bigint; requiredY: bigint }, EntryPrepError> {
  const fullSide = input.onlySide;
  const halfUsd = fullSide === undefined ? input.positionSizeUsd / 2 : input.positionSizeUsd;
  const requiredX =
    fullSide === "y"
      ? 0n
      : computeRequiredAtomic(halfUsd, input.priceX, input.tokenXDecimals) +
        (input.tokenX === SOL_MINT ? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS : 0n);
  const requiredY =
    fullSide === "x"
      ? 0n
      : computeRequiredAtomic(halfUsd, input.priceY, input.tokenYDecimals) +
        (input.tokenY === SOL_MINT ? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS : 0n);
  if (fullSide === undefined && (requiredX === 0n || requiredY === 0n)) {
    return Effect.fail(
      makePrepError(
        "PRICE_UNAVAILABLE",
        `Token price too small or position size too small to produce a non-zero requirement for pool tokens: ${input.tokenX}=${input.priceX}, ${input.tokenY}=${input.priceY}`,
        input.poolAddress,
      ),
    );
  }
  return Effect.succeed({ requiredX, requiredY });
}

/**
 * Single-sided precedence (Wave 7): when exactly one leg cannot fund its
 * half and the other leg alone covers a full-size single-sided deposit, the
 * adapter's native single-sided path wins over the USDC auto-swap (no swap
 * slippage, works even when the missing leg is USDC itself). Returns true
 * when the entry is already fundable and preparation must stop.
 */
/**
 * Precedence-skip predicate: a forced single-sided prep (the adapter owns
 * its leg check), symmetric leg shortfalls, and the AX-X meme guard.
 * Depositing the FULL size into a non-major leg (neither SOL nor an
 * allowlisted stablecoin) concentrates the whole position in the volatile
 * token with no quote leg — on-chain taxonomy: single-sided into a meme
 * token −$4.36/151 closes vs majors +$1.30. Falling through tops up the
 * missing leg via the swap path; when no swap can fund it, prep fails
 * closed there.
 */
function shouldFallThroughToSwap(
  input: PrepSingleSidedInput,
  heldMint: string,
  legsSymmetricShort: boolean,
): boolean {
  if (input.onlySide !== undefined || legsSymmetricShort) return true;
  if (isStableOrSol(heldMint, input.stablecoinMints)) return false;
  logger.info(
    "Single-sided native deposit blocked for non-major held leg — falling through to auto-swap funding",
    { poolAddress: input.poolAddress, heldMint },
  );
  return true;
}

function singleSidedNativeDeposit(input: PrepSingleSidedInput): Effect.Effect<boolean, never> {
  const xLegShort = input.requiredX > input.availableX;
  const yLegShort = input.requiredY > input.availableY;
  const heldIsX = yLegShort;
  const heldMint = heldIsX ? input.tokenX : input.tokenY;
  if (shouldFallThroughToSwap(input, heldMint, xLegShort === yLegShort)) {
    return Effect.succeed(false);
  }
  const heldDecimals = heldIsX ? input.tokenXDecimals : input.tokenYDecimals;
  const heldPrice = heldIsX ? input.priceX : input.priceY;
  const heldAvailable = heldIsX ? input.availableX : input.availableY;
  const fullSizeRequired =
    computeRequiredAtomic(input.positionSizeUsd, heldPrice, heldDecimals) +
    (heldMint === SOL_MINT ? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS : 0n);
  if (fullSizeRequired > 0n && heldAvailable >= fullSizeRequired) {
    logger.info(
      "Single-sided native deposit preferred over USDC auto-swap (held leg covers the full size)",
      {
        poolAddress: input.poolAddress,
        heldMint,
        heldAvailable: formatAtomic(heldAvailable, heldDecimals),
        fullSizeRequired: formatAtomic(fullSizeRequired, heldDecimals),
      },
    );
    return Effect.succeed(true);
  }
  return Effect.succeed(false);
}

/** Collect per-leg funding shortfalls (USDC legs fail fast outside SOL-funded mode). */
function collectPrepDeficits(
  input: PrepDeficitInput,
): Effect.Effect<PrepDeficit[], EntryPrepError> {
  const shortX = legUsdcShortfallError(
    input.tokenX,
    input.solFunded,
    input.requiredX,
    input.availableX,
    "X",
    input.poolAddress,
  );
  if (shortX !== null) return Effect.fail(shortX);
  const shortY = legUsdcShortfallError(
    input.tokenY,
    input.solFunded,
    input.requiredY,
    input.availableY,
    "Y",
    input.poolAddress,
  );
  if (shortY !== null) return Effect.fail(shortY);
  const deficits: PrepDeficit[] = [];
  const deficitX = legDeficit(
    input.tokenX,
    input.requiredX,
    input.availableX,
    input.tokenXDecimals,
    input.priceX,
    input.solFunded,
  );
  if (deficitX !== null) deficits.push(deficitX);
  const deficitY = legDeficit(
    input.tokenY,
    input.requiredY,
    input.availableY,
    input.tokenYDecimals,
    input.priceY,
    input.solFunded,
  );
  if (deficitY !== null) deficits.push(deficitY);
  return Effect.succeed(deficits);
}

export const EntryPrepLive = Layer.effect(
  EntryPrepService,
  Effect.gen(function* () {
    const adapter = yield* AdapterService;
    const config = yield* ConfigService;
    const db = yield* DbService;

    /** Fail the preparation when a leg's decimals are unusable. */
    function validateTokenDecimals(
      entries: ReadonlyArray<readonly [string, number]>,
      poolAddress: string,
    ): Effect.Effect<void, EntryPrepError> {
      for (const [mint, decimals] of entries) {
        if (!isValidDecimals(decimals)) {
          return Effect.fail(
            makePrepError(
              "PRICE_UNAVAILABLE",
              "Invalid decimals for " + mint + ": " + String(decimals),
              poolAddress,
            ),
          );
        }
      }
      return Effect.void;
    }
    /** Native SOL read with preparation error mapping. */
    function readNativeSol(poolAddress: string): Effect.Effect<bigint, EntryPrepError> {
      return adapter
        .getNativeSolBalance()
        .pipe(
          Effect.mapError((err) =>
            makePrepError(
              "BALANCE_READ_FAILED",
              `Failed to read native SOL balance: ${String(err)}`,
              poolAddress,
              err,
            ),
          ),
        );
    }

    /** Token balance read with preparation error mapping. */
    function readMintBalance(
      mint: string,
      poolAddress: string,
    ): Effect.Effect<bigint, EntryPrepError> {
      return adapter
        .getTokenBalance(mint)
        .pipe(
          Effect.mapError((err) =>
            makePrepError(
              "BALANCE_READ_FAILED",
              `Failed to read balance for ${mint}: ${String(err)}`,
              poolAddress,
              err,
            ),
          ),
        );
    }

    /** Leg balance: SOL legs resolve to the already-read native balance. */
    function readLegBalance(
      mint: string,
      nativeSol: bigint,
      poolAddress: string,
    ): Effect.Effect<bigint, EntryPrepError> {
      if (mint === SOL_MINT) return Effect.succeed(nativeSol);
      return readMintBalance(mint, poolAddress);
    }

    /**
     * Load and validate everything the funding math needs: pool state,
     * leg prices, and leg decimals. A forced single-sided prep skips the
     * unused leg.
     */
    function loadPrepMarketData(
      poolAddress: string,
      onlySide?: EntrySingleSidedSide,
    ): Effect.Effect<
      {
        pool: Effect.Success<ReturnType<typeof adapter.getPoolState>>;
        priceX: number;
        priceY: number;
        tokenXDecimals: number;
        tokenYDecimals: number;
        solPrice: number;
        usdcPrice: number;
      },
      EntryPrepError
    > {
      return Effect.gen(function* () {
        const pool = yield* adapter
          .getPoolState(poolAddress)
          .pipe(
            Effect.mapError((err) =>
              makePrepError(
                "PRICE_UNAVAILABLE",
                `Failed to fetch pool state: ${String(err)}`,
                poolAddress,
                err,
              ),
            ),
          );
        const [prices, tokenXDecimals, maybeTokenYDecimals] = yield* Effect.all(
          [
            adapter
              .getTokenPrices(prepPriceMints(pool.tokenX, pool.tokenY, onlySide))
              .pipe(
                Effect.mapError((err) =>
                  makePrepError(
                    "PRICE_UNAVAILABLE",
                    `Failed to fetch token prices: ${String(err)}`,
                    poolAddress,
                    err,
                  ),
                ),
              ),
            onlySide === "y"
              ? Effect.succeed(0)
              : adapter
                  .getTokenDecimals(pool.tokenX)
                  .pipe(
                    Effect.mapError((err) =>
                      makePrepError(
                        "PRICE_UNAVAILABLE",
                        `Failed to fetch decimals for ${pool.tokenX}: ${String(err)}`,
                        poolAddress,
                        err,
                      ),
                    ),
                  ),
            onlySide === "x"
              ? Effect.succeed(0)
              : adapter
                  .getTokenDecimals(pool.tokenY)
                  .pipe(
                    Effect.mapError((err) =>
                      makePrepError(
                        "PRICE_UNAVAILABLE",
                        `Failed to fetch decimals for ${pool.tokenY}: ${String(err)}`,
                        poolAddress,
                        err,
                      ),
                    ),
                  ),
          ],
          { concurrency: "unbounded" },
        );
        const tokenYDecimals = maybeTokenYDecimals ?? 0;
        yield* validateTokenDecimals(
          [
            ...(onlySide === "y" ? [] : [[pool.tokenX, tokenXDecimals] as const]),
            ...(onlySide === "x" ? [] : [[pool.tokenY, tokenYDecimals] as const]),
          ],
          poolAddress,
        );
        const priceX = onlySide === "y" ? 0 : priceOrZero(prices, pool.tokenX);
        const priceY = onlySide === "x" ? 0 : priceOrZero(prices, pool.tokenY);
        const solPrice = priceOrZero(prices, SOL_MINT);
        const usdcPrice = priceOrZero(prices, USDC_MINT);
        if (!prepPricesValid(priceX, priceY, onlySide)) {
          return yield* Effect.fail(
            makePrepError(
              "PRICE_UNAVAILABLE",
              `Invalid or missing price for pool tokens: ${pool.tokenX}=${priceX}, ${pool.tokenY}=${priceY}`,
              poolAddress,
            ),
          );
        }
        return { pool, priceX, priceY, tokenXDecimals, tokenYDecimals, solPrice, usdcPrice };
      });
    }

    /**
     * Issue #201: a pending settlement job claims wallet funds that this
     * entry must not spend. Reserve the sum of non-final job amounts per
     * mint (a claim read failure fails open).
     */
    function readPendingSettlementClaims(): Effect.Effect<Map<string, bigint>, never> {
      return Effect.gen(function* () {
        const pendingClaims = new Map<string, bigint>();
        const executionWallet = adapter.getWalletAddress();
        if (executionWallet === null) return pendingClaims;
        const activeJobs = yield* db
          .listSettlementJobs(executionWallet, config.agentInstanceId)
          .pipe(Effect.catch(() => Effect.succeed([])));
        for (const job of activeJobs) {
          if (job.status === "confirmed" || job.status === "terminal") continue;
          let claim: bigint;
          try {
            claim = BigInt(job.amountAtomic);
          } catch {
            continue;
          }
          if (claim <= 0n) continue;
          pendingClaims.set(job.tokenMint, (pendingClaims.get(job.tokenMint) ?? 0n) + claim);
        }
        return pendingClaims;
      });
    }

    const api: EntryPrepApi = {
      prepareEntryTokens: (poolAddress, positionSizeUsd, opts) => {
        const onlySide = opts?.onlySide;
        const prepBufferBps = opts?.prepBufferBps;
        const onlyDirectRoutes = opts?.onlyDirectRoutes === true;
        return Effect.gen(function* () {
          const solFunded = solFundedFromMode(config.autonomousTokenMode);
          // Forced single-sided dip band: only the deposited leg is funded
          // (below-market bands deposit quote Y; acquiring the other half is
          // a wasted swap).
          if (shouldSkipPrep(config.autoSwapEntry, solFunded)) {
            return;
          }

          if (!adapter.hasWallet()) {
            return yield* Effect.fail(
              makePrepError("NO_WALLET", "No wallet configured for auto-swap entry", poolAddress),
            );
          }

          const { pool, priceX, priceY, tokenXDecimals, tokenYDecimals, solPrice, usdcPrice } =
            yield* loadPrepMarketData(poolAddress, onlySide);

          const { requiredX, requiredY } = yield* resolvePrepRequirements({
            poolAddress,
            positionSizeUsd,
            tokenX: pool.tokenX,
            tokenY: pool.tokenY,
            priceX,
            priceY,
            tokenXDecimals,
            tokenYDecimals,
            onlySide,
          });
          const nativeSolLamports = yield* readNativeSol(poolAddress);
          // Issue #201: a pending settlement job claims wallet funds that
          // this entry must not spend — a concurrent entry consuming the
          // exit settlement's USDC was the root cause of the field stranding
          // ($41.91 expected, $24.35 in wallet). Reserve the sum of
          // non-final job amounts per mint by subtracting it from the
          // spendable balance (floor 0). A claim read failure fails open.
          const pendingClaims = yield* readPendingSettlementClaims();
          const claimedX = claimFor(pendingClaims, pool.tokenX);
          const claimedY = claimFor(pendingClaims, pool.tokenY);

          const balanceX =
            onlySide === "y"
              ? 0n
              : yield* readLegBalance(pool.tokenX, nativeSolLamports, poolAddress);
          const balanceY =
            onlySide === "x"
              ? 0n
              : yield* readLegBalance(pool.tokenY, nativeSolLamports, poolAddress);

          const availableX = spendableLeg(balanceX, pool.tokenX === SOL_MINT, claimedX);
          const availableY = spendableLeg(balanceY, pool.tokenY === SOL_MINT, claimedY);
          /** Post-swap leg read for the SOL-funded phase (reconciliation failures carry the partial receipts). */
          function readSolPhaseLeg(
            mint: string,
            nativeAfter: bigint,
            receipts: EntryPreparationReceipt[],
          ): Effect.Effect<bigint, EntryPrepError> {
            if (mint === SOL_MINT) return Effect.succeed(nativeAfter);
            return readMintBalance(mint, poolAddress).pipe(
              Effect.mapError((err) =>
                makePrepError(
                  "SWAP_TRANSACTION_FAILED",
                  `Final ${mint} balance reconciliation failed: ${String(err)}`,
                  poolAddress,
                  err,
                  { status: "partial", receipts: [...receipts] },
                ),
              ),
            );
          }

          /** Post-swap leg read for the USDC phase. */
          function readUsdcPhaseLeg(
            mint: string,
            nativeAfter: bigint,
          ): Effect.Effect<bigint, EntryPrepError> {
            if (mint === SOL_MINT) return Effect.succeed(nativeAfter);
            return readMintBalance(mint, poolAddress);
          }

          /** Fail when a computed USDC input is too small to quote. */
          function failOnTinyUsdcInput(
            usdcInput: bigint,
            mint: string,
          ): Effect.Effect<void, EntryPrepError> {
            if (usdcInput > 0n) return Effect.void;
            return Effect.fail(
              makePrepError(
                "SWAP_QUOTE_FAILED",
                `Computed USDC input too small for ${mint}`,
                poolAddress,
              ),
            );
          }

          // Single-sided precedence (Wave 7): when exactly one leg cannot fund
          // its half and the other leg alone covers a full-size single-sided
          // deposit, skip the USDC auto-swap entirely — the adapter's
          // enterPosition executes the native single-sided deposit instead
          // (no swap slippage, works even when the missing leg is USDC
          // itself). The auto-swap path below remains the fallback for every
          // other deficit shape.
          const singleSidedReady = yield* singleSidedNativeDeposit({
            poolAddress,
            positionSizeUsd,
            tokenX: pool.tokenX,
            tokenY: pool.tokenY,
            priceX,
            priceY,
            tokenXDecimals,
            tokenYDecimals,
            requiredX,
            requiredY,
            availableX,
            availableY,
            onlySide,
            stablecoinMints: config.stablecoinMints ?? new Set<string>(),
          });
          if (singleSidedReady) return;
          const deficits = yield* collectPrepDeficits({
            poolAddress,
            solFunded,
            tokenX: pool.tokenX,
            tokenY: pool.tokenY,
            requiredX,
            requiredY,
            availableX,
            availableY,
            tokenXDecimals,
            tokenYDecimals,
            priceX,
            priceY,
          });
          if (deficits.length === 0) {
            logger.info("Pool token balances sufficient for entry", { poolAddress });
            return;
          }

          // SOL-funded phase: quote, prepare, submit and reconcile one swap per
          // deficit out of native SOL. Nested so the main preparation flow stays
          // a thin orchestrator; every name below closes over the phase context.
          function runSolFundedPhase(): Effect.Effect<
            { status: "complete"; receipts: EntryPreparationReceipt[] },
            EntryPrepError
          > {
            return Effect.gen(function* () {
              const swapOps = solSwapOps(adapter);
              if (!swapOps) {
                return yield* Effect.fail(
                  makePrepError(
                    "SWAP_TRANSACTION_FAILED",
                    "Generic swap operations are unavailable for SOL-funded entry",
                    poolAddress,
                  ),
                );
              }
              if (!isUsablePrice(solPrice)) {
                return yield* Effect.fail(
                  makePrepError(
                    "PRICE_UNAVAILABLE",
                    `Invalid or missing SOL price: ${solPrice}`,
                    poolAddress,
                  ),
                );
              }
              const requests = deficits.map((deficit) => ({
                deficit,
                amountAtomic: computeSwapInputAtomic(
                  deficit.amount,
                  deficit.decimals,
                  deficit.price,
                  9,
                  solPrice,
                  prepBufferBps,
                ),
              }));
              if (requests.some(({ amountAtomic }) => amountAtomic <= 0n)) {
                return yield* Effect.fail(
                  makePrepError(
                    "SWAP_QUOTE_FAILED",
                    "Computed SOL input is too small for a pool-token deficit",
                    poolAddress,
                  ),
                );
              }
              const poolSolRequirement = solLegRequirement(
                pool.tokenX,
                pool.tokenY,
                requiredX,
                requiredY,
              );
              const totalSolRequired =
                poolSolRequirement +
                requests.reduce((total, request) => total + request.amountAtomic, 0n);
              const spendableSol = spendableLeg(nativeSolLamports, true, 0n);
              if (spendableSol < totalSolRequired) {
                return yield* Effect.fail(
                  makePrepError(
                    "INSUFFICIENT_BALANCE_AFTER_SWAP",
                    `Spendable SOL ${formatAtomic(spendableSol, 9)} is less than required ${formatAtomic(totalSolRequired, 9)} for entry funding`,
                    poolAddress,
                  ),
                );
              }
              const quoted = yield* Effect.all(
                requests.map(({ deficit, amountAtomic }) =>
                  swapOps
                    .quoteSwap({
                      inputMint: SOL_MINT,
                      outputMint: deficit.mint,
                      amountAtomic,
                      slippageBps: Math.min(config.maxSwapSlippageBps ?? 50, 50),
                      ...(onlyDirectRoutes ? { onlyDirectRoutes: true } : undefined),
                    })
                    .pipe(
                      Effect.mapError((err) =>
                        makePrepError(
                          "SWAP_QUOTE_FAILED",
                          `Failed to quote swap SOL -> ${deficit.mint}: ${String(err)}`,
                          poolAddress,
                          err,
                        ),
                      ),
                      Effect.flatMap((quote) =>
                        quote.minimumOutAmountAtomic >= deficit.amount
                          ? Effect.succeed({ deficit, quote })
                          : Effect.fail(
                              makePrepError(
                                "SWAP_QUOTE_FAILED",
                                `Guaranteed output for ${deficit.mint} is below its deficit`,
                                poolAddress,
                              ),
                            ),
                      ),
                    ),
                ),
                { concurrency: "unbounded" },
              );
              const prepared = yield* Effect.all(
                quoted.map(({ deficit, quote }) =>
                  swapOps.prepareSwap(quote).pipe(
                    Effect.flatMap((operation) =>
                      swapOps.simulateSwap(operation).pipe(Effect.as({ deficit, operation })),
                    ),
                    Effect.mapError((err) =>
                      makePrepError(
                        "SWAP_TRANSACTION_FAILED",
                        `Failed to prepare or simulate SOL -> ${deficit.mint}: ${String(err)}`,
                        poolAddress,
                        err,
                      ),
                    ),
                  ),
                ),
                { concurrency: "unbounded" },
              );
              let submittedCount = 0;
              const receipts: EntryPreparationReceipt[] = [];
              for (const { deficit, operation } of prepared) {
                const balanceBefore = yield* readMintBalance(deficit.mint, poolAddress).pipe(
                  Effect.mapError((err) =>
                    makePrepError(
                      "SWAP_TRANSACTION_FAILED",
                      `Pre-swap balance read failed for ${deficit.mint}: ${String(err)}`,
                      poolAddress,
                      err,
                      receipts.length === 0
                        ? undefined
                        : { status: "partial", receipts: [...receipts] },
                    ),
                  ),
                );
                const signature = yield* swapOps
                  .submitSwap(operation)
                  .pipe(
                    Effect.mapError((err) =>
                      makePrepError(
                        "SWAP_TRANSACTION_FAILED",
                        `SOL-funded entry stopped after ${submittedCount} of ${prepared.length} submissions while swapping ${deficit.mint}: ${String(err)}`,
                        poolAddress,
                        err,
                        receipts.length === 0
                          ? undefined
                          : { status: "partial", receipts: [...receipts] },
                      ),
                    ),
                  );
                submittedCount += 1;
                const balanceAfter = yield* readMintBalance(deficit.mint, poolAddress).pipe(
                  Effect.mapError((err) =>
                    makePrepError(
                      "SWAP_TRANSACTION_FAILED",
                      `Swap ${signature} submitted but fill could not be read: ${String(err)}`,
                      poolAddress,
                      err,
                      {
                        status: "partial",
                        receipts: [
                          ...receipts,
                          {
                            inputMint: SOL_MINT,
                            outputMint: deficit.mint,
                            inputAmountAtomic: operation.quote.request.amountAtomic,
                            acquiredAmountAtomic: 0n,
                            txSignature: signature,
                            // Fill unreadable → acquired/fee unknown (cost
                            // books as unknown, never as zero).
                            inputUsd: atomicUsdOrNull(
                              operation.quote.request.amountAtomic,
                              9,
                              solPrice,
                            ),
                            acquiredUsd: null,
                            feeUsd: null,
                          },
                        ],
                      },
                    ),
                  ),
                );
                const acquiredAmountAtomic = acquiredFill(balanceBefore, balanceAfter);
                const outputPriceUsd =
                  deficit.mint === pool.tokenX
                    ? priceX
                    : deficit.mint === pool.tokenY
                      ? priceY
                      : null;
                const feeUsd = yield* swapFeeUsd(adapter, signature, solPrice);
                receipts.push({
                  inputMint: SOL_MINT,
                  outputMint: deficit.mint,
                  inputAmountAtomic: operation.quote.request.amountAtomic,
                  acquiredAmountAtomic,
                  txSignature: signature,
                  inputUsd: atomicUsdOrNull(operation.quote.request.amountAtomic, 9, solPrice),
                  acquiredUsd: atomicUsdOrNull(
                    acquiredAmountAtomic,
                    deficit.decimals,
                    outputPriceUsd,
                  ),
                  feeUsd,
                });
                logger.info("Submitted SOL-funded pool-token swap", {
                  poolAddress,
                  mint: deficit.mint,
                  tx: signature,
                  submittedCount,
                  total: prepared.length,
                });
              }
              const nativeSolAfter = yield* readNativeSol(poolAddress).pipe(
                Effect.mapError((err) =>
                  makePrepError(
                    "SWAP_TRANSACTION_FAILED",
                    `Final SOL balance reconciliation failed: ${String(err)}`,
                    poolAddress,
                    err,
                    { status: "partial", receipts: [...receipts] },
                  ),
                ),
              );
              const balanceXAfter = yield* readSolPhaseLeg(pool.tokenX, nativeSolAfter, receipts);
              const balanceYAfter = yield* readSolPhaseLeg(pool.tokenY, nativeSolAfter, receipts);
              if (!legsFunded(balanceXAfter, balanceYAfter, requiredX, requiredY)) {
                return yield* Effect.fail(
                  makePrepError(
                    "INSUFFICIENT_BALANCE_AFTER_SWAP",
                    `Balances still insufficient after SOL-funded swaps: X=${formatAtomic(balanceXAfter, tokenXDecimals)}/${formatAtomic(requiredX, tokenXDecimals)}, Y=${formatAtomic(balanceYAfter, tokenYDecimals)}/${formatAtomic(requiredY, tokenYDecimals)}`,
                    poolAddress,
                    undefined,
                    { status: "partial", receipts: [...receipts] },
                  ),
                );
              }
              if (nativeSolAfter < MIN_SOL_FOR_GAS_LAMPORTS) {
                return yield* Effect.fail(
                  makePrepError(
                    "INSUFFICIENT_BALANCE_AFTER_SWAP",
                    `Native SOL balance ${formatAtomic(nativeSolAfter, 9)} is below the gas minimum after swaps`,
                    poolAddress,
                    undefined,
                    { status: "partial", receipts: [...receipts] },
                  ),
                );
              }
              logger.info("SOL-funded entry token preparation complete", { poolAddress });
              return { status: "complete", receipts };
            });
          }

          if (solFunded) return yield* runSolFundedPhase();

          // USDC-funded phase: preflight every leg quote, swap USDC for the
          // missing legs, then reconcile. Nested so the main preparation flow
          // stays a thin orchestrator; every name below closes over the context.
          function runUsdcPhase(): Effect.Effect<EntryPreparationOutcome, EntryPrepError> {
            return Effect.gen(function* () {
              const usdcBalance = yield* readMintBalance(USDC_MINT, poolAddress);
              // Issue #201: even when neither pool leg is USDC, the funding swaps
              // spend wallet USDC — subtract pending USDC settlement claims so a
              // token/token entry cannot consume USDC an exit settlement is about
              // to sell.
              const usdcClaimed = claimFor(pendingClaims, USDC_MINT);
              const spendableUsdc = spendableAfterClaim(usdcBalance, usdcClaimed);
              const totalUsdcInputAtomic = deficits.reduce(
                (sum, deficit) =>
                  sum +
                  computeUsdcInputAtomic(
                    deficit.amount,
                    deficit.decimals,
                    deficit.price,
                    prepBufferBps,
                  ),
                0n,
              );
              const requiredUsdcPoolLeg =
                (pool.tokenX === USDC_MINT ? requiredX : 0n) +
                (pool.tokenY === USDC_MINT ? requiredY : 0n);
              const needsGasTopUp = nativeSolLamports < SOL_GAS_TOP_UP_THRESHOLD_LAMPORTS;
              const gasTopUpAtomic = gasTopUpFor(nativeSolLamports);
              const totalUsdcRequired = totalUsdcInputAtomic + requiredUsdcPoolLeg + gasTopUpAtomic;
              if (spendableUsdc < totalUsdcRequired) {
                return yield* Effect.fail(
                  insufficientUsdcError(
                    spendableUsdc,
                    usdcClaimed,
                    totalUsdcRequired,
                    needsGasTopUp,
                    poolAddress,
                  ),
                );
              }
              logger.info("Auto-swapping USDC for missing pool tokens", {
                poolAddress,
                totalUsdcInput: formatAtomic(totalUsdcInputAtomic, USDC_DECIMALS),
                deficits: deficits.map((d) => ({
                  mint: d.mint,
                  amount: formatAtomic(d.amount, d.decimals),
                })),
              });
              // Preflight every swap quote before submitting any transaction. This
              // prevents partial preparation where one leg is swapped successfully
              // and then a quote failure on the other leg leaves the wallet altered.
              const quoteResults = yield* Effect.all(
                deficits.map((deficit) => {
                  const usdcInputAtomic = computeUsdcInputAtomic(
                    deficit.amount,
                    deficit.decimals,
                    deficit.price,
                    prepBufferBps,
                  );
                  if (usdcInputAtomic <= 0n) {
                    return Effect.fail(
                      makePrepError(
                        "SWAP_QUOTE_FAILED",
                        `Computed USDC input too small for ${deficit.mint}`,
                        poolAddress,
                      ),
                    );
                  }
                  return adapter.quoteSwapUSDCForToken(deficit.mint, usdcInputAtomic).pipe(
                    Effect.mapError((err) =>
                      makePrepError(
                        "SWAP_QUOTE_FAILED",
                        `Failed to quote swap USDC -> ${deficit.mint}: ${String(err)}`,
                        poolAddress,
                        err,
                      ),
                    ),
                    Effect.flatMap((quoteData) => {
                      const outAmount = quoteGuaranteedOutAmount(quoteData);
                      if (outAmount < deficit.amount) {
                        return Effect.fail(
                          makePrepError(
                            "SWAP_QUOTE_FAILED",
                            `Quoted output for ${deficit.mint} (${formatAtomic(outAmount, deficit.decimals)}) is less than required deficit (${formatAtomic(deficit.amount, deficit.decimals)})`,
                            poolAddress,
                          ),
                        );
                      }
                      return Effect.succeed({ deficit, quoteData });
                    }),
                  );
                }),
                { concurrency: "unbounded" },
              );
              const preflightedQuotes = new Map(
                quoteResults.map(({ deficit, quoteData }) => [deficit.mint, quoteData]),
              );
              let swapped = false;
              const receipts: EntryPreparationReceipt[] = [];
              for (const deficit of deficits) {
                const usdcInputAtomic = computeUsdcInputAtomic(
                  deficit.amount,
                  deficit.decimals,
                  deficit.price,
                  prepBufferBps,
                );
                yield* failOnTinyUsdcInput(usdcInputAtomic, deficit.mint);
                const quoteData = preflightedQuotes.get(deficit.mint);
                const balanceBefore = yield* readMintBalance(deficit.mint, poolAddress).pipe(
                  Effect.mapError((err) =>
                    makePrepError(
                      "SWAP_TRANSACTION_FAILED",
                      `Pre-swap balance read failed for ${deficit.mint}: ${String(err)}`,
                      poolAddress,
                      err,
                      receipts.length === 0
                        ? undefined
                        : { status: "partial" as const, receipts: [...receipts] },
                    ),
                  ),
                );
                const txSig = yield* adapter
                  .swapUSDCForToken(deficit.mint, usdcInputAtomic, quoteData)
                  .pipe(
                    Effect.mapError((err) => {
                      const partial =
                        receipts.length === 0
                          ? undefined
                          : { status: "partial" as const, receipts: [...receipts] };
                      if (isSwapQuoteError(err)) {
                        return makePrepError(
                          "SWAP_QUOTE_FAILED",
                          `Failed to quote swap USDC -> ${deficit.mint}: ${String(err)}`,
                          poolAddress,
                          err,
                          partial,
                        );
                      }
                      return makePrepError(
                        "SWAP_TRANSACTION_FAILED",
                        `Failed to swap USDC -> ${deficit.mint}: ${String(err)}`,
                        poolAddress,
                        err,
                        partial,
                      );
                    }),
                  );
                swapped = true;
                const balanceAfter = yield* readMintBalance(deficit.mint, poolAddress).pipe(
                  Effect.mapError((err) =>
                    makePrepError(
                      "SWAP_TRANSACTION_FAILED",
                      `Swap ${txSig} submitted but fill could not be read: ${String(err)}`,
                      poolAddress,
                      err,
                      {
                        status: "partial",
                        receipts: [
                          ...receipts,
                          {
                            inputMint: USDC_MINT,
                            outputMint: deficit.mint,
                            inputAmountAtomic: usdcInputAtomic,
                            acquiredAmountAtomic: 0n,
                            txSignature: txSig,
                            // Fill unreadable → acquired/fee unknown (cost
                            // books as unknown, never as zero).
                            inputUsd: atomicUsdOrNull(usdcInputAtomic, USDC_DECIMALS, usdcPrice),
                            acquiredUsd: null,
                            feeUsd: null,
                          },
                        ],
                      },
                    ),
                  ),
                );
                const acquiredAmountAtomic = acquiredFill(balanceBefore, balanceAfter);
                const feeUsd = yield* swapFeeUsd(adapter, txSig, solPrice);
                receipts.push({
                  inputMint: USDC_MINT,
                  outputMint: deficit.mint,
                  inputAmountAtomic: usdcInputAtomic,
                  acquiredAmountAtomic,
                  txSignature: txSig,
                  inputUsd: atomicUsdOrNull(usdcInputAtomic, USDC_DECIMALS, usdcPrice),
                  acquiredUsd: atomicUsdOrNull(
                    acquiredAmountAtomic,
                    deficit.decimals,
                    deficit.price,
                  ),
                  feeUsd,
                });
                logger.info("Swapped USDC for pool token", {
                  poolAddress,
                  mint: deficit.mint,
                  usdcInput: formatAtomic(usdcInputAtomic, USDC_DECIMALS),
                  tx: txSig,
                });
              }
              const nativeSolAfter = swapped ? yield* readNativeSol(poolAddress) : 0n;
              const balanceXAfter = yield* readUsdcPhaseLeg(pool.tokenX, nativeSolAfter);
              const balanceYAfter = yield* readUsdcPhaseLeg(pool.tokenY, nativeSolAfter);
              // For SOL legs, requiredX/Y already include SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS,
              // so compare the raw post-swap balance against the buffered requirement.
              // Re-subtracting GAS_RESERVE_LAMPORTS here would double-count the reserve.
              if (!legsFunded(balanceXAfter, balanceYAfter, requiredX, requiredY)) {
                return yield* Effect.fail(
                  makePrepError(
                    "INSUFFICIENT_BALANCE_AFTER_SWAP",
                    `Balances still insufficient after swap: X=${formatAtomic(balanceXAfter, tokenXDecimals)}/${formatAtomic(requiredX, tokenXDecimals)}, Y=${formatAtomic(balanceYAfter, tokenYDecimals)}/${formatAtomic(requiredY, tokenYDecimals)}`,
                    poolAddress,
                    undefined,
                    receipts.length === 0
                      ? undefined
                      : { status: "partial", receipts: [...receipts] },
                  ),
                );
              }
              // Swaps consumed native SOL fees; ensure the wallet still has enough
              // gas for the final enterPosition transaction. Use the same threshold
              // as the live entry gate so the two checks stay aligned.
              if (gasDepleted(swapped, nativeSolAfter)) {
                return yield* Effect.fail(
                  makePrepError(
                    "INSUFFICIENT_BALANCE_AFTER_SWAP",
                    `Native SOL balance ${formatAtomic(nativeSolAfter, 9)} is below minimum ${formatAtomic(MIN_SOL_FOR_GAS_LAMPORTS, 9)} required for gas after swap`,
                    poolAddress,
                    undefined,
                    receipts.length === 0
                      ? undefined
                      : { status: "partial", receipts: [...receipts] },
                  ),
                );
              }
              logger.info("Entry token preparation complete", { poolAddress });
              return { status: "complete" as const, receipts };
            });
          }

          return yield* runUsdcPhase();
        });
      },
    };

    return api;
  }),
);
