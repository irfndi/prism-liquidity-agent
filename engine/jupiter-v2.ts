import { PublicKey } from "@solana/web3.js";
import type { SwapQuote } from "./contracts/adapter-types.js";
import { createLogger } from "./logger.js";
import { getJupiterClientMetrics } from "./jupiter-client.js";
import { fetchJupiterV2Order } from "./jupiter-v2-client.js";
import {
  DEFAULT_JUPITER_V2_MAX_COMPUTE_UNIT_PRICE_MICRO_LAMPORTS,
  DEFAULT_JUPITER_V2_MAX_PRIORITY_FEE_LAMPORTS,
  isJupiterJsonObject,
  parseJupiterAtomicString,
  type JupiterV2ClientError,
  type JupiterV2OrderQuote,
  type JupiterV2Result,
  type JupiterV2Router,
} from "./jupiter-v2-schemas.js";
import type { JsonValue } from "./types.js";
import {
  compareV2AgainstV1Route,
  computeNetExpectedSwapOutput,
  type JupiterV1RouteQuoteInput,
  type JupiterV2RouteDecision,
} from "./jupiter-v2-route.js";
import {
  buildJupiterV2ShadowEvidenceEntry,
  type JupiterV2ShadowEvidenceRecorder,
} from "./jupiter-v2-evidence.js";
import { verifyJupiterV2Transaction } from "./jupiter-v2-verify.js";

export * from "./jupiter-v2-schemas.js";
export * from "./jupiter-v2-client.js";
export * from "./jupiter-v2-route.js";
export * from "./jupiter-v2-verify.js";
export * from "./jupiter-v2-evidence.js";
export * from "./jupiter-v2-promotion.js";

const logger = createLogger("jupiter-v2");

export interface JupiterV2ShadowComparisonRequest {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountAtomic: bigint;
  readonly slippageBps?: number | undefined;
  readonly taker?: string | undefined;
}

export interface JupiterV2ShadowComparisonInput {
  readonly v1Quote: SwapQuote | JupiterV1RouteQuoteInput;
  readonly request: JupiterV2ShadowComparisonRequest;
  readonly wallet?: PublicKey | string | null | undefined;
  readonly baseUrl?: string | undefined;
  readonly maxPriorityFeeLamports?: number | undefined;
  readonly maxComputeUnitPriceMicroLamports?: number | undefined;
  readonly maxSlippageBps?: number | undefined;
  readonly maxPriceImpactBps?: number | undefined;
  readonly outputAtomicPerLamport?: number | bigint | undefined;
  readonly v1PriorityFeeLamports?: number | undefined;
  readonly v2LandingProbability?: number | undefined;
  readonly v1LandingProbability?: number | undefined;
  readonly maxRentLamports?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  /** "off" short-circuits without network (callers normally gate on config). */
  readonly mode?: "off" | "shadow" | undefined;
  /** Optional fail-open evidence sink (e.g. the bounded SQLite metadata ledger). */
  readonly recorder?: JupiterV2ShadowEvidenceRecorder | undefined;
}

export interface JupiterV2ShadowComparisonMetrics {
  readonly router: JupiterV2Router | null;
  readonly decision: JupiterV2RouteDecision;
  readonly v2NetOutAtomic: bigint;
  readonly v1NetOutAtomic: bigint;
  readonly deltaBps: number | null;
  readonly priorityFeeLamports: number;
  readonly invariantOk: boolean;
  /** True when a V2 quote was obtained and local transaction verification ran. */
  readonly verified: boolean;
  readonly invariantViolations: ReadonlyArray<string>;
  /** Deduplicated leading verifier codes (e.g. `unresolved_lookup_account`). */
  readonly topViolationCodes: ReadonlyArray<string>;
  readonly latencyMs: number;
  readonly fallbackReason: string | null;
}

const TOP_VIOLATION_CODE_LIMIT = 3;

function topViolationCodes(codes: ReadonlyArray<string>): ReadonlyArray<string> {
  const unique: string[] = [];
  for (const code of codes) {
    if (unique.includes(code)) continue;
    unique.push(code);
    if (unique.length >= TOP_VIOLATION_CODE_LIMIT) break;
  }
  return unique;
}

function isBigIntValue<T>(value: T): value is T & bigint {
  return Object.prototype.toString.call(value) === "[object BigInt]";
}

function readOutAmount(candidate: JsonValue | bigint | undefined): bigint | null {
  if (isBigIntValue(candidate)) return candidate > 0n ? candidate : null;
  const parsed = parseJupiterAtomicString(candidate);
  return parsed !== null && parsed > 0n ? parsed : null;
}

function v1QuoteOutAmount(v1Quote: SwapQuote | JupiterV1RouteQuoteInput): bigint | null {
  if (!isJupiterJsonObject(v1Quote)) return null;
  const raw = isJupiterJsonObject(v1Quote.rawQuote) ? v1Quote.rawQuote : null;
  return (
    readOutAmount(v1Quote.outAmountAtomic) ??
    readOutAmount(v1Quote.outAmount) ??
    readOutAmount(raw?.outAmount)
  );
}

function baselineV1Net(input: JupiterV2ShadowComparisonInput): bigint {
  const outAmount = v1QuoteOutAmount(input.v1Quote);
  if (outAmount === null) return 0n;
  return computeNetExpectedSwapOutput(
    {
      outAmount,
      outputMint: input.request.outputMint,
      prioritizationFeeLamports: input.v1PriorityFeeLamports ?? 0,
    },
    {
      priorityFeeLamports: input.v1PriorityFeeLamports,
      landingProbability: input.v1LandingProbability,
      outputAtomicPerLamport: input.outputAtomicPerLamport,
    },
  );
}

function resolveWallet(input: JupiterV2ShadowComparisonInput): PublicKey | null {
  const candidate = input.wallet ?? input.request.taker ?? null;
  if (candidate === null) return null;
  if (candidate instanceof PublicKey) return candidate;
  try {
    return new PublicKey(candidate);
  } catch {
    return null;
  }
}

function fallbackReasonForClientError(error: JupiterV2ClientError): string {
  switch (error.kind) {
    case "rate_limited":
      return "v2_rate_limited";
    case "transport_error":
      return "v2_transport_error";
    case "http_error":
      return "v2_http_error";
    case "invalid_request":
      return "v2_invalid_request";
    case "request_mismatch":
      return "v2_request_mismatch";
    case "malformed_response":
      return "v2_malformed_response";
  }
}

function makeFallbackMetrics(args: {
  readonly input: JupiterV2ShadowComparisonInput;
  readonly startedAt: number;
  readonly fallbackReason: string;
  readonly router?: JupiterV2Router | null;
  readonly priorityFeeLamports?: number;
  readonly invariantOk?: boolean;
  readonly invariantViolations?: ReadonlyArray<string>;
}): JupiterV2ShadowComparisonMetrics {
  const invariantViolations = args.invariantViolations ?? [];
  const metrics: JupiterV2ShadowComparisonMetrics = {
    router: args.router ?? null,
    decision: "fallback-v1",
    v2NetOutAtomic: 0n,
    v1NetOutAtomic: baselineV1Net(args.input),
    deltaBps: null,
    priorityFeeLamports: args.priorityFeeLamports ?? 0,
    invariantOk: args.invariantOk ?? false,
    verified: false,
    invariantViolations,
    topViolationCodes: topViolationCodes(invariantViolations),
    latencyMs: Math.max(0, Date.now() - args.startedAt),
    fallbackReason: args.fallbackReason,
  };
  logger.warn("Jupiter V2 shadow comparison fallback", {
    ...metrics,
    v2NetOutAtomic: metrics.v2NetOutAtomic.toString(),
    v1NetOutAtomic: metrics.v1NetOutAtomic.toString(),
  });
  return metrics;
}

function measureComparison(args: {
  readonly order: JupiterV2OrderQuote;
  readonly input: JupiterV2ShadowComparisonInput;
  readonly wallet: PublicKey;
  readonly nowMs: number;
  readonly startedAt: number;
  readonly maxPriorityFeeLamports: number;
  readonly maxComputeUnitPriceMicroLamports: number;
}): JupiterV2ShadowComparisonMetrics {
  const { order, input, wallet, nowMs, startedAt } = args;
  const verification = verifyJupiterV2Transaction({
    transaction: order.transaction,
    wallet,
    inputMint: order.inputMint,
    outputMint: order.outputMint,
    inAmountAtomic: order.inAmount,
    minimumOutAmountAtomic: order.otherAmountThreshold,
    maxPriorityFeeLamports: args.maxPriorityFeeLamports,
    maxComputeUnitPriceMicroLamports: args.maxComputeUnitPriceMicroLamports,
    nowMs,
    expireAt: order.expireAt,
    router: order.router,
    originalOrderTransactionBase64: order.transaction,
    quoteRentFeeLamports: order.rentFeeLamports,
    maxRentLamports: input.maxRentLamports,
  });
  const comparison = compareV2AgainstV1Route(order, input.v1Quote, {
    nowMs,
    verification: { ok: verification.ok, violations: verification.violations },
    maxPriorityFeeLamports: args.maxPriorityFeeLamports,
    maxSlippageBps: input.maxSlippageBps,
    maxPriceImpactBps: input.maxPriceImpactBps,
    outputAtomicPerLamport: input.outputAtomicPerLamport,
    v1PriorityFeeLamports: input.v1PriorityFeeLamports,
    v2LandingProbability: input.v2LandingProbability,
    v1LandingProbability: input.v1LandingProbability,
  });
  const invariantViolations = verification.violations.map((violation) => violation.code);
  const metrics: JupiterV2ShadowComparisonMetrics = {
    router: order.router,
    decision: comparison.decision,
    v2NetOutAtomic: comparison.v2NetOutAtomic,
    v1NetOutAtomic: comparison.v1NetOutAtomic,
    deltaBps: comparison.deltaBps,
    priorityFeeLamports: order.prioritizationFeeLamports,
    invariantOk: verification.ok,
    verified: true,
    invariantViolations,
    topViolationCodes: topViolationCodes(invariantViolations),
    latencyMs: Math.max(0, Date.now() - startedAt),
    fallbackReason: comparison.fallbackReason,
  };
  const bucketTelemetry = getJupiterClientMetrics().buckets["v2-order"];
  logger.info(
    comparison.decision === "v2"
      ? "Jupiter V2 shadow A/B: v2 quote improves net expected output"
      : "Jupiter V2 shadow A/B: v1 path retained",
    {
      ...metrics,
      v2NetOutAtomic: metrics.v2NetOutAtomic.toString(),
      v1NetOutAtomic: metrics.v1NetOutAtomic.toString(),
      topViolationCodes: metrics.topViolationCodes,
      v2OrderBucket: { ...bucketTelemetry },
    },
  );
  return metrics;
}

/**
 * Purely observational Swap V2 shadow A/B comparison:
 * - fetches a shadow `/order` through the shared `jupiterFetch` gate on the
 *   advisory lane (never blocks/trips the execution lane),
 * - verifies the returned transaction locally (zero signing/submission),
 * - compares net expected output against the incumbent v1 quote,
 * - logs structured metrics and swallows every transport/parse failure as a
 *   fail-closed `fallback-v1` result — the v1 path is never affected.
 */
// oxlint-disable-next-line complexity -- observational orchestration across fetch/verify/compare/telemetry fallbacks.
async function computeJupiterV2ShadowComparison(
  input: JupiterV2ShadowComparisonInput,
  startedAt: number,
): Promise<JupiterV2ShadowComparisonMetrics> {
  try {
    if (input.mode === "off") {
      return makeFallbackMetrics({ input, startedAt, fallbackReason: "disabled" });
    }
    const wallet = resolveWallet(input);
    if (wallet === null) {
      return makeFallbackMetrics({ input, startedAt, fallbackReason: "missing_wallet" });
    }
    const nowMs = input.nowMs ?? startedAt;
    const maxPriorityFeeLamports =
      input.maxPriorityFeeLamports ?? DEFAULT_JUPITER_V2_MAX_PRIORITY_FEE_LAMPORTS;
    const maxComputeUnitPriceMicroLamports =
      input.maxComputeUnitPriceMicroLamports ??
      DEFAULT_JUPITER_V2_MAX_COMPUTE_UNIT_PRICE_MICRO_LAMPORTS;
    const orderResult: JupiterV2Result<JupiterV2OrderQuote> = await fetchJupiterV2Order(
      {
        inputMint: input.request.inputMint,
        outputMint: input.request.outputMint,
        amountAtomic: input.request.amountAtomic,
        taker: wallet.toBase58(),
        slippageBps: input.request.slippageBps,
      },
      {
        baseUrl: input.baseUrl,
        lane: "advisory",
        timeoutMs: input.timeoutMs,
      },
    );
    if (!orderResult.ok) {
      return makeFallbackMetrics({
        input,
        startedAt,
        fallbackReason: fallbackReasonForClientError(orderResult.error),
      });
    }
    return measureComparison({
      order: orderResult.value,
      input,
      wallet,
      nowMs,
      startedAt,
      maxPriorityFeeLamports,
      maxComputeUnitPriceMicroLamports,
    });
  } catch (error) {
    logger.warn("Jupiter V2 shadow comparison failed safely", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      router: null,
      decision: "fallback-v1",
      v2NetOutAtomic: 0n,
      v1NetOutAtomic: 0n,
      deltaBps: null,
      priorityFeeLamports: 0,
      invariantOk: false,
      verified: false,
      invariantViolations: [],
      topViolationCodes: [],
      latencyMs: Math.max(0, Date.now() - startedAt),
      fallbackReason: "v2_shadow_error",
    };
  }
}

async function deliverJupiterV2ShadowEvidence(
  input: JupiterV2ShadowComparisonInput,
  metrics: JupiterV2ShadowComparisonMetrics,
  observedAtMs: number,
): Promise<void> {
  const recorder = input.recorder;
  if (recorder === undefined) return;
  const entry = buildJupiterV2ShadowEvidenceEntry({
    atMs: observedAtMs,
    router: metrics.router,
    decision: metrics.decision,
    v2NetOutAtomic: metrics.v2NetOutAtomic,
    v1NetOutAtomic: metrics.v1NetOutAtomic,
    deltaBps: metrics.deltaBps,
    priorityFeeLamports: metrics.priorityFeeLamports,
    invariantOk: metrics.invariantOk,
    verified: metrics.verified,
    violationCodes: metrics.topViolationCodes,
    fallbackReason: metrics.fallbackReason,
    latencyMs: metrics.latencyMs,
  });
  if (entry === null) return;
  try {
    await recorder(entry);
  } catch (error) {
    logger.warn("Jupiter V2 shadow evidence recorder failed safely", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Purely observational Swap V2 shadow A/B comparison:
 * - fetches a shadow `/order` through the shared `jupiterFetch` gate on the
 *   advisory lane (never blocks/trips the execution lane),
 * - verifies the returned transaction locally (zero signing/submission),
 * - compares net expected output against the incumbent v1 quote,
 * - logs structured metrics, optionally records bounded evidence through a
 *   fail-open recorder, and swallows every transport/parse failure as a
 *   fail-closed `fallback-v1` result — the v1 path is never affected.
 */
export async function runJupiterV2ShadowComparison(
  input: JupiterV2ShadowComparisonInput,
): Promise<JupiterV2ShadowComparisonMetrics> {
  const startedAt = Date.now();
  const metrics = await computeJupiterV2ShadowComparison(input, startedAt);
  await deliverJupiterV2ShadowEvidence(input, metrics, input.nowMs ?? startedAt);
  return metrics;
}
