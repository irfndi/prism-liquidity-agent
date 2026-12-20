import { SOL_MINT } from "./constants.js";
import type { JsonValue } from "./types.js";
import type { JupiterV2PlatformFee, JupiterV2Router } from "./jupiter-v2-schemas.js";
import {
  DEFAULT_JUPITER_V2_MAX_COMPUTE_UNIT_PRICE_MICRO_LAMPORTS,
  DEFAULT_JUPITER_V2_MAX_PRIORITY_FEE_LAMPORTS,
  parseJupiterAtomicString,
} from "./jupiter-v2-schemas.js";

/**
 * Pure economic comparison for Jupiter Swap V2 groundwork: net expected
 * output after platform fees, priority fee (converted into output atomic
 * units consistently), and a landing-probability adjustment. No I/O, no
 * signing, deterministic.
 */

export interface JupiterV2NetOutputQuote {
  readonly outAmount: bigint | string;
  readonly feeBps?: number | null | undefined;
  readonly prioritizationFeeLamports?: number | null | undefined;
  readonly priorityFeeLamports?: number | null | undefined;
  readonly platformFee?: JupiterV2PlatformFee | null | undefined;
  readonly outputMint?: string | null | undefined;
}

export interface JupiterV2NetOutputOptions {
  /** Override fee rate in basis points (defaults to quote feeBps / platformFee). */
  readonly platformFeeBps?: number | undefined;
  /** Override priority fee in lamports (defaults to quote prioritizationFeeLamports). */
  readonly priorityFeeLamports?: number | undefined;
  /** Probability in [0, 1] that the route lands (default 1). */
  readonly landingProbability?: number | undefined;
  /** Output-mint atomic units per lamport of SOL (implied 1 for SOL output). */
  readonly outputAtomicPerLamport?: number | bigint | undefined;
  /** Additional fixed fee in output atomic units (referral/platform extras). */
  readonly extraFeeOutAtomic?: bigint | undefined;
}

export interface JupiterV2NetOutputBreakdown {
  readonly grossOutAtomic: bigint;
  readonly platformFeeOutAtomic: bigint;
  readonly priorityFeeOutAtomic: bigint;
  readonly priorityFeeLamports: number;
  readonly priorityFeeConverted: boolean;
  readonly landingAdjustedOutAtomic: bigint;
  readonly netOutAtomic: bigint;
  readonly feeBpsApplied: number;
  readonly landingProbability: number;
}

const BPS_DENOMINATOR = 10_000n;

function isStringValue<T>(value: T): value is T & string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isFiniteNumber<T>(value: T): value is T & number {
  if (Object.prototype.toString.call(value) !== "[object Number]") return false;
  // SAFETY: the Number tag check above establishes a number primitive.
  return Number.isFinite(value as number);
}

function isBigIntValue<T>(value: T): value is T & bigint {
  return Object.prototype.toString.call(value) === "[object BigInt]";
}

function isJsonObject<T>(value: T): value is T & Readonly<Record<string, JsonValue>> {
  return (
    value !== null &&
    value !== undefined &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function parseGrossOut(raw: bigint | string): bigint {
  if (isBigIntValue(raw)) return raw > 0n ? raw : 0n;
  const parsed = parseJupiterAtomicString(raw);
  return parsed !== null && parsed > 0n ? parsed : 0n;
}

function normalizeBps(raw: number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  if (!Number.isFinite(raw)) return 10_000;
  return Math.min(10_000, Math.max(0, raw));
}

function normalizeProbability(raw: number | null | undefined): number {
  if (raw === null || raw === undefined) return 1;
  if (!Number.isFinite(raw)) return 0;
  return Math.min(1, Math.max(0, raw));
}

function normalizeLamports(raw: number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.ceil(raw);
}

function nonNegativeFeeAtomic(raw: bigint | undefined): bigint {
  if (raw === undefined || raw < 0n) return 0n;
  return raw;
}

function scaleBigIntCeil(value: bigint, rate: number | bigint): bigint | null {
  if (isBigIntValue(rate)) {
    if (rate < 0n) return null;
    return value * rate;
  }
  if (!Number.isFinite(rate) || rate < 0) return null;
  if (Number.isInteger(rate)) return value * BigInt(rate);
  const product = Number(value) * rate;
  if (!Number.isFinite(product)) return null;
  if (product > Number.MAX_SAFE_INTEGER) return null;
  return BigInt(Math.ceil(product));
}

interface PriorityFeeConversion {
  readonly converted: boolean;
  readonly outAtomic: bigint;
}

function priorityFeeToOutputAtomic(args: {
  readonly lamports: number;
  readonly outputMint: string | null | undefined;
  readonly outputAtomicPerLamport: number | bigint | undefined;
}): PriorityFeeConversion {
  if (args.lamports <= 0) return { converted: true, outAtomic: 0n };
  if (args.outputMint === SOL_MINT) {
    return { converted: true, outAtomic: BigInt(args.lamports) };
  }
  if (args.outputAtomicPerLamport === undefined) {
    return { converted: false, outAtomic: 0n };
  }
  const converted = scaleBigIntCeil(BigInt(args.lamports), args.outputAtomicPerLamport);
  if (converted === null) return { converted: false, outAtomic: 0n };
  return { converted: true, outAtomic: converted };
}

/**
 * Detailed net expected output computation. Every subtraction is clamped so
 * the net result is non-negative and never exceeds the gross quote output.
 */
// oxlint-disable-next-line complexity -- fee/priority/landing arithmetic with defensive clamping.
export function computeJupiterV2NetOutputBreakdown(
  quote: JupiterV2NetOutputQuote,
  options: JupiterV2NetOutputOptions = {},
): JupiterV2NetOutputBreakdown {
  const gross = parseGrossOut(quote.outAmount);
  const feeBps = normalizeBps(
    options.platformFeeBps ?? quote.feeBps ?? quote.platformFee?.feeBps ?? 0,
  );
  const bpsHundredths = BigInt(Math.round(feeBps * 100));
  const feeFromRate = (gross * bpsHundredths) / (BPS_DENOMINATOR * 100n);
  const extraFee = nonNegativeFeeAtomic(options.extraFeeOutAtomic);
  const totalFee = feeFromRate + extraFee;
  const platformFeeOut = totalFee > gross ? gross : totalFee;
  const afterFees = gross - platformFeeOut;
  const priorityLamports = normalizeLamports(
    options.priorityFeeLamports ??
      quote.prioritizationFeeLamports ??
      quote.priorityFeeLamports ??
      0,
  );
  const priority = priorityFeeToOutputAtomic({
    lamports: priorityLamports,
    outputMint: quote.outputMint,
    outputAtomicPerLamport: options.outputAtomicPerLamport,
  });
  const landingProbability = normalizeProbability(options.landingProbability);
  const probabilityScaled = BigInt(Math.round(landingProbability * 1_000_000));
  const landingAdjusted = (afterFees * probabilityScaled) / 1_000_000n;
  const netOut = landingAdjusted > priority.outAtomic ? landingAdjusted - priority.outAtomic : 0n;
  return {
    grossOutAtomic: gross,
    platformFeeOutAtomic: platformFeeOut,
    priorityFeeOutAtomic: priority.outAtomic,
    priorityFeeLamports: priorityLamports,
    priorityFeeConverted: priority.converted,
    landingAdjustedOutAtomic: landingAdjusted,
    netOutAtomic: netOut,
    feeBpsApplied: feeBps,
    landingProbability,
  };
}

/**
 * Pure net expected swap output in output-token atomic units:
 * platform fee (bps) → priority fee converted to output units → landing
 * probability adjustment. Always non-negative and monotonic in every input.
 */
export function computeNetExpectedSwapOutput(
  quote: JupiterV2NetOutputQuote,
  options: JupiterV2NetOutputOptions = {},
): bigint {
  return computeJupiterV2NetOutputBreakdown(quote, options).netOutAtomic;
}

/** Structurally compatible v1 route quote inputs (SwapQuote or raw payload). */
export interface JupiterV1RouteQuoteInput {
  readonly outAmountAtomic?: bigint | undefined;
  readonly outAmount?: bigint | string | undefined;
  readonly minimumOutAmountAtomic?: bigint | undefined;
  readonly otherAmountThreshold?: bigint | string | undefined;
  readonly priceImpactBps?: number | undefined;
  readonly quotedAt?: number | undefined;
  readonly slippageBps?: number | undefined;
  readonly inputMint?: string | undefined;
  readonly outputMint?: string | undefined;
  readonly request?: {
    readonly inputMint?: string | undefined;
    readonly outputMint?: string | undefined;
    readonly amountAtomic?: bigint | undefined;
    readonly slippageBps?: number | undefined;
  };
  readonly rawQuote?: JsonValue;
}

export interface JupiterV2ComparableQuote {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmount: bigint;
  readonly outAmount: bigint;
  readonly otherAmountThreshold: bigint;
  readonly slippageBps: number;
  readonly feeBps?: number | null | undefined;
  readonly prioritizationFeeLamports?: number | null | undefined;
  readonly priorityFeeLamports?: number | null | undefined;
  readonly expireAt?: string | null | undefined;
  readonly priceImpactBps?: number | null | undefined;
  readonly platformFee?: JupiterV2PlatformFee | null | undefined;
  readonly router?: JupiterV2Router | null | undefined;
}

/** Loose raw-object shape accepted by the comparator (normalized strictly). */
export type JupiterV2RawComparableQuote = Readonly<Record<string, JsonValue>>;

export interface JupiterV2ComparisonVerification {
  readonly ok: boolean;
  readonly violations?: ReadonlyArray<{ readonly code: string; readonly message?: string }>;
}

export interface JupiterV2CompareOptions {
  /** "off" means V2 is not attempted → decision "v1" (no network/fallback). */
  readonly mode?: "off" | "shadow" | undefined;
  readonly nowMs?: number | undefined;
  readonly verification?: JupiterV2ComparisonVerification | null | undefined;
  readonly verified?: boolean | undefined;
  readonly maxPriorityFeeLamports?: number | undefined;
  readonly maxSlippageBps?: number | undefined;
  readonly maxPriceImpactBps?: number | undefined;
  readonly outputAtomicPerLamport?: number | bigint | undefined;
  readonly v1PriorityFeeLamports?: number | undefined;
  readonly v2LandingProbability?: number | undefined;
  readonly v1LandingProbability?: number | undefined;
  readonly extraFeeOutAtomic?: bigint | undefined;
  readonly minImprovementBps?: number | undefined;
  /** Optional max age applied to v2QuotedAtMs (fail closed when unknown). */
  readonly maxQuoteAgeMs?: number | undefined;
  readonly v2QuotedAtMs?: number | undefined;
  readonly v1QuotedAtMs?: number | undefined;
}

export type JupiterV2RouteDecision = "v2" | "v1" | "fallback-v1";

export interface JupiterV2RouteComparisonResult {
  readonly decision: JupiterV2RouteDecision;
  readonly fallbackReason: string | null;
  readonly v2NetOutAtomic: bigint;
  readonly v1NetOutAtomic: bigint;
  readonly deltaBps: number | null;
  readonly verificationOk: boolean;
  readonly invariantViolations: ReadonlyArray<string>;
}

interface NormalizedV1RouteQuote {
  readonly outAmount: bigint;
  readonly inputMint: string | null;
  readonly outputMint: string | null;
  readonly priceImpactBps: number | null;
  readonly slippageBps: number | null;
}

function readOptionalMint(value: JsonValue | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return isStringValue(value) ? value : null;
}

// oxlint-disable-next-line complexity -- defensive extraction from SwapQuote / raw v1 payload shapes.
function normalizeV1RouteQuote(v1Quote: JupiterV1RouteQuoteInput): NormalizedV1RouteQuote | null {
  if (
    v1Quote === null ||
    v1Quote === undefined ||
    Object.prototype.toString.call(v1Quote) !== "[object Object]"
  ) {
    return null;
  }
  const raw = isJsonObject(v1Quote.rawQuote) ? v1Quote.rawQuote : null;
  const request = v1Quote.request;
  const outAmount =
    parseRawAtomic(v1Quote.outAmountAtomic) ??
    parseRawAtomic(v1Quote.outAmount) ??
    parseRawAtomic(raw?.outAmount);
  if (outAmount === null) return null;
  let priceImpactBps = isFiniteNumber(v1Quote.priceImpactBps)
    ? Math.abs(v1Quote.priceImpactBps)
    : null;
  if (priceImpactBps === null && raw !== null) {
    priceImpactBps = readV1PriceImpactBps(raw.priceImpactPct);
  }
  const rawSlippage = v1Quote.slippageBps ?? request?.slippageBps;
  const slippageBps = isFiniteNumber(rawSlippage) ? rawSlippage : null;
  const inputMint =
    readOptionalMint(request?.inputMint) ??
    readOptionalMint(v1Quote.inputMint) ??
    readOptionalMint(raw?.inputMint);
  const outputMint =
    readOptionalMint(request?.outputMint) ??
    readOptionalMint(v1Quote.outputMint) ??
    readOptionalMint(raw?.outputMint);
  return { outAmount, inputMint, outputMint, priceImpactBps, slippageBps };
}

function readV1PriceImpactBps(raw: JsonValue | undefined): number | null {
  if (raw === undefined || raw === null) return null;
  if (isStringValue(raw) && /^-?\d+(?:\.\d+)?$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? Math.abs(parsed) * 10_000 : null;
  }
  if (isFiniteNumber(raw)) return Math.abs(raw) * 10_000;
  return null;
}

function parseRawAtomic(value: JsonValue | bigint | undefined): bigint | null {
  if (value === undefined || value === null) return null;
  if (isBigIntValue(value)) return value > 0n ? value : null;
  if (!isStringValue(value)) return null;
  const parsed = parseJupiterAtomicString(value);
  return parsed !== null && parsed > 0n ? parsed : null;
}

// oxlint-disable-next-line complexity -- optional feeBps extraction with fail-closed platformFee fallback.
function normalizeComparableFeeBps(
  record: Readonly<Record<string, JsonValue>>,
): number | null | undefined {
  const raw = record.feeBps;
  if (raw === undefined || raw === null) {
    const platformFee = record.platformFee;
    if (!isJsonObject(platformFee)) return undefined;
    const nested = platformFee.feeBps;
    if (nested === undefined || nested === null) return undefined;
    if (!isFiniteNumber(nested) || nested < 0 || nested > 10_000) return null;
    return nested;
  }
  if (!isFiniteNumber(raw) || raw < 0 || raw > 10_000) return null;
  return raw;
}

interface PriceImpactNormalization {
  readonly ok: boolean;
  readonly value: number | null;
}

// oxlint-disable-next-line complexity -- priceImpact / priceImpactPct / pre-normalized bps fallback chain.
function normalizeComparablePriceImpactBps(
  record: Readonly<Record<string, JsonValue>>,
): PriceImpactNormalization {
  const direct = record.priceImpactBps;
  if (direct !== undefined && direct !== null) {
    if (!isFiniteNumber(direct)) return { ok: false, value: null };
    return { ok: true, value: Math.abs(direct) };
  }
  const impact = record.priceImpact;
  if (impact !== undefined && impact !== null) {
    if (!isFiniteNumber(impact)) return { ok: false, value: null };
    return { ok: true, value: Math.abs(impact) * 100 };
  }
  const pct = record.priceImpactPct;
  if (pct !== undefined && pct !== null) {
    if (isFiniteNumber(pct)) return { ok: true, value: Math.abs(pct) * 10_000 };
    if (isStringValue(pct) && /^-?\d+(?:\.\d+)?$/.test(pct)) {
      const parsed = Number(pct);
      if (Number.isFinite(parsed)) return { ok: true, value: Math.abs(parsed) * 10_000 };
    }
    return { ok: false, value: null };
  }
  return { ok: true, value: null };
}

function normalizePrioritizationFee(
  record: Readonly<Record<string, JsonValue>>,
): number | null | undefined {
  const raw = record.prioritizationFeeLamports ?? record.priorityFeeLamports;
  if (raw === undefined || raw === null) return undefined;
  if (!isFiniteNumber(raw) || raw < 0) return null;
  return raw;
}

/**
 * Strictly normalize either a parsed V2 quote or its raw JSON shape. Returns
 * null on any malformed field (fail closed, no implicit coercion).
 */
// oxlint-disable-next-line complexity -- fail-closed field-by-field normalization of parsed/raw quote shapes.
function normalizeV2ComparableQuote(
  value: JupiterV2ComparableQuote | JupiterV2RawComparableQuote | JsonValue | null | undefined,
): JupiterV2ComparableQuote | null {
  if (value === null || value === undefined || !isJsonObject(value)) return null;
  const inputMint = value.inputMint;
  const outputMint = value.outputMint;
  const slippageBps = value.slippageBps;
  if (!isStringValue(inputMint) || inputMint.length === 0) return null;
  if (!isStringValue(outputMint) || outputMint.length === 0) return null;
  const inAmount = parseRawAtomic(value.inAmount);
  const outAmount = parseRawAtomic(value.outAmount);
  const otherAmountThreshold = parseRawAtomic(value.otherAmountThreshold);
  if (inAmount === null || outAmount === null || otherAmountThreshold === null) return null;
  if (otherAmountThreshold > outAmount) return null;
  if (!isFiniteNumber(slippageBps) || !Number.isInteger(slippageBps)) return null;
  if (slippageBps < 0 || slippageBps > 10_000) return null;
  const feeBps = normalizeComparableFeeBps(value);
  if (feeBps === null) return null;
  const prioritizationFeeLamports = normalizePrioritizationFee(value);
  if (prioritizationFeeLamports === null) return null;
  const priceImpact = normalizeComparablePriceImpactBps(value);
  if (!priceImpact.ok) return null;
  const expireAtRaw = value.expireAt;
  if (expireAtRaw !== undefined && expireAtRaw !== null && !isStringValue(expireAtRaw)) {
    return null;
  }
  const routerRaw = value.router;
  if (routerRaw !== undefined && routerRaw !== null && !isJupiterV2Router(routerRaw)) {
    return null;
  }
  return {
    inputMint,
    outputMint,
    inAmount,
    outAmount,
    otherAmountThreshold,
    slippageBps,
    feeBps,
    prioritizationFeeLamports,
    priceImpactBps: priceImpact.value,
    expireAt: isStringValue(expireAtRaw) ? expireAtRaw : null,
    router: isJupiterV2Router(routerRaw) ? routerRaw : null,
  };
}

/** Parse an `expireAt` timestamp (ISO timestamp or numeric epoch) to ms. */
export function parseJupiterV2ExpireAtMs(expireAt: string): number | null {
  const trimmed = expireAt.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    // Numeric epochs below 1e12 are seconds; above are milliseconds.
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function computeDeltaBps(v2: bigint, v1: bigint): number | null {
  if (v1 <= 0n) return null;
  const diff = v2 - v1;
  const scaled = (diff * 1_000_000n) / v1;
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  if (scaled > max) return Number.POSITIVE_INFINITY;
  if (scaled < -max) return Number.NEGATIVE_INFINITY;
  return Number(scaled) / 100;
}

function isFiniteNonNegative(value: number | undefined): boolean {
  return value === undefined || (isFiniteNumber(value) && value >= 0);
}

// oxlint-disable-next-line complexity -- explicit option validation matrix (caps/probabilities/clock).
function invalidCompareOptions(options: JupiterV2CompareOptions): boolean {
  const nonNegative = [
    options.maxPriorityFeeLamports,
    options.maxSlippageBps,
    options.maxPriceImpactBps,
    options.v1PriorityFeeLamports,
    options.minImprovementBps,
    options.maxQuoteAgeMs,
  ];
  if (nonNegative.some((value) => !isFiniteNonNegative(value))) return true;
  if (options.nowMs !== undefined && (!isFiniteNumber(options.nowMs) || options.nowMs <= 0)) {
    return true;
  }
  for (const probability of [options.v2LandingProbability, options.v1LandingProbability]) {
    if (
      probability !== undefined &&
      (!isFiniteNumber(probability) || probability < 0 || probability > 1)
    ) {
      return true;
    }
  }
  if (options.extraFeeOutAtomic !== undefined && options.extraFeeOutAtomic < 0n) return true;
  return false;
}

function comparisonBase(
  decision: JupiterV2RouteDecision,
  fallbackReason: string | null,
  v2Net: bigint,
  v1Net: bigint,
  verificationOk: boolean,
  invariantViolations: ReadonlyArray<string>,
): JupiterV2RouteComparisonResult {
  return {
    decision,
    fallbackReason,
    v2NetOutAtomic: v2Net,
    v1NetOutAtomic: v1Net,
    deltaBps: computeDeltaBps(v2Net, v1Net),
    verificationOk,
    invariantViolations,
  };
}

/**
 * Decide between a verified Swap V2 route and the existing v1 route:
 * - "v2" — V2 passes every trust/freshness/cap check and beats v1 net output
 *   by at least `minImprovementBps` (default 0, strictly better).
 * - "v1" — V2 is disabled (`mode: "off"`) or unavailable (no V2 quote):
 *   normal v1 operation, no V2 attempt.
 * - "fallback-v1" — V2 cannot be trusted/compared or underperforms v1
 *   (unverified, malformed, expired, over caps, unpriceable priority fee,
 *   lower net expected output, or below min improvement). Fail closed to v1.
 */
// oxlint-disable-next-line complexity -- ordered fail-closed gate chain (trust → freshness → caps → mints → conversion → improvement).
export function compareV2AgainstV1Route(
  v2QuoteInput:
    | JupiterV2ComparableQuote
    | JupiterV2RawComparableQuote
    | JsonValue
    | null
    | undefined,
  v1Quote: JupiterV1RouteQuoteInput,
  options: JupiterV2CompareOptions = {},
): JupiterV2RouteComparisonResult {
  const invariantViolations = (options.verification?.violations ?? []).map(
    (violation) => violation.code,
  );
  const verificationOk =
    options.verification !== undefined && options.verification !== null
      ? options.verification.ok === true
      : options.verified === true;
  const empty = (
    decision: JupiterV2RouteDecision,
    reason: string | null,
  ): JupiterV2RouteComparisonResult =>
    comparisonBase(decision, reason, 0n, 0n, verificationOk, invariantViolations);

  if (invalidCompareOptions(options)) return empty("fallback-v1", "invalid_options");
  if (options.mode === "off") return empty("v1", "v2_disabled");
  if (v2QuoteInput === null || v2QuoteInput === undefined) {
    return empty("v1", "v2_unavailable");
  }
  const v2Quote = normalizeV2ComparableQuote(v2QuoteInput);
  if (v2Quote === null) return empty("fallback-v1", "malformed_v2_quote");
  const normalizedV1 = normalizeV1RouteQuote(v1Quote);
  if (normalizedV1 === null) return empty("fallback-v1", "malformed_v1_quote");
  if (!verificationOk) return empty("fallback-v1", invariantViolations[0] ?? "unverified");
  const nowMs = options.nowMs ?? Date.now();
  if (v2Quote.expireAt !== undefined && v2Quote.expireAt !== null) {
    const expireAtMs = parseJupiterV2ExpireAtMs(v2Quote.expireAt);
    if (expireAtMs === null) return empty("fallback-v1", "expiry_invalid");
    if (expireAtMs <= nowMs) return empty("fallback-v1", "expired");
  }
  const maxQuoteAgeMs = options.maxQuoteAgeMs;
  if (maxQuoteAgeMs !== undefined) {
    if (options.v2QuotedAtMs === undefined) return empty("fallback-v1", "quote_age_unknown");
    const age = nowMs - options.v2QuotedAtMs;
    if (!Number.isFinite(age) || age < 0 || age > maxQuoteAgeMs) {
      return empty("fallback-v1", "expired");
    }
  }
  const maxPriorityFeeLamports =
    options.maxPriorityFeeLamports ?? DEFAULT_JUPITER_V2_MAX_PRIORITY_FEE_LAMPORTS;
  const priorityFeeLamports = v2Quote.prioritizationFeeLamports ?? 0;
  if (priorityFeeLamports > maxPriorityFeeLamports) {
    return empty("fallback-v1", "priority_fee_cap");
  }
  const maxSlippageBps = options.maxSlippageBps ?? 50;
  if (v2Quote.slippageBps > maxSlippageBps) return empty("fallback-v1", "slippage_cap");
  const maxPriceImpactBps = options.maxPriceImpactBps ?? 100;
  const impactBps = v2Quote.priceImpactBps ?? null;
  if (impactBps === null) return empty("fallback-v1", "price_impact_unknown");
  if (Math.abs(impactBps) > maxPriceImpactBps) {
    return empty("fallback-v1", "price_impact_cap");
  }
  if (normalizedV1.outputMint !== null && normalizedV1.outputMint !== v2Quote.outputMint) {
    return empty("fallback-v1", "output_mint_mismatch");
  }
  if (normalizedV1.inputMint !== null && normalizedV1.inputMint !== v2Quote.inputMint) {
    return empty("fallback-v1", "input_mint_mismatch");
  }
  const v2Breakdown = computeJupiterV2NetOutputBreakdown(v2Quote, {
    priorityFeeLamports,
    landingProbability: options.v2LandingProbability ?? 1,
    outputAtomicPerLamport: options.outputAtomicPerLamport,
    extraFeeOutAtomic: options.extraFeeOutAtomic,
  });
  if (!v2Breakdown.priorityFeeConverted) return empty("fallback-v1", "priority_fee_unpriceable");
  const v1PriorityFeeLamports = options.v1PriorityFeeLamports ?? 0;
  const v1Breakdown = computeJupiterV2NetOutputBreakdown(
    {
      outAmount: normalizedV1.outAmount,
      outputMint: v2Quote.outputMint,
      prioritizationFeeLamports: v1PriorityFeeLamports,
    },
    {
      priorityFeeLamports: v1PriorityFeeLamports,
      landingProbability: options.v1LandingProbability ?? 1,
      outputAtomicPerLamport: options.outputAtomicPerLamport,
    },
  );
  if (!v1Breakdown.priorityFeeConverted) return empty("fallback-v1", "priority_fee_unpriceable");
  const v2Net = v2Breakdown.netOutAtomic;
  const v1Net = v1Breakdown.netOutAtomic;
  const deltaBps = computeDeltaBps(v2Net, v1Net);
  const minImprovementBps = options.minImprovementBps ?? 0;
  if (v2Net > v1Net) {
    const requirementMet =
      deltaBps !== null && (minImprovementBps <= 0 || deltaBps >= minImprovementBps);
    if (requirementMet) {
      return comparisonBase("v2", null, v2Net, v1Net, verificationOk, invariantViolations);
    }
    return comparisonBase(
      "fallback-v1",
      "improvement_below_min",
      v2Net,
      v1Net,
      verificationOk,
      invariantViolations,
    );
  }
  return comparisonBase(
    "fallback-v1",
    "lower_net_output",
    v2Net,
    v1Net,
    verificationOk,
    invariantViolations,
  );
}

/**
 * Pure Jupiter Swap V2 mode/route selection table (mirrored by the Lean
 * `jupiter_v2_route_action` kernel): `off` never attempts V2; `shadow` can
 * only observe a verified winning quote (never execute V2); `canary`/`live`
 * execute V2 only when the quote is available, locally verified, and beats
 * v1. Missing/unknown modes fail closed to v1; unverified or non-improving
 * quotes fail closed to fallback-v1.
 */
export function resolveJupiterV2ModeRoute(input: {
  readonly mode: string;
  readonly quoteAvailable: boolean;
  readonly verificationOk: boolean;
  readonly improvesV1: boolean;
}): "v1" | "fallback-v1" | "shadow" | "v2-live" {
  const modeCode =
    input.mode === "off"
      ? 0
      : input.mode === "shadow"
        ? 1
        : input.mode === "canary"
          ? 2
          : input.mode === "live"
            ? 3
            : -1;
  if (modeCode <= 0) return "v1";
  if (!input.quoteAvailable) return "v1";
  if (!input.verificationOk || !input.improvesV1) return "fallback-v1";
  return modeCode === 1 ? "shadow" : "v2-live";
}

/** Router type guard used by comparison telemetry/logging. */
export function isJupiterV2Router(value: unknown): value is JupiterV2Router {
  return value === "metis" || value === "jupiterz" || value === "dflow" || value === "okx";
}

/** Default maximum compute-unit price cap derived from the fee cap. */
export const JUPITER_V2_DEFAULT_COMPUTE_UNIT_PRICE_CAP =
  DEFAULT_JUPITER_V2_MAX_COMPUTE_UNIT_PRICE_MICRO_LAMPORTS;
