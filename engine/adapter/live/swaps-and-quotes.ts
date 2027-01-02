import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  PublicKey,
  Transaction,
  VersionedTransaction,
  type TransactionError,
} from "@solana/web3.js";
import * as Effect from "effect/Effect";
import { createLogger } from "../../logger.js";
import { jupiterFetch } from "../../jupiter-client.js";
import { failOpenPromise } from "../../promise-seam.js";
import { createJupiterV2ShadowEvidenceRecorder } from "../../jupiter-v2-evidence.js";
import { runJupiterV2ShadowComparison } from "../../jupiter-v2.js";
import { OutboundGuardError, applyVersionedTransactionGuards } from "../../compiled-tx-guards.js";
import {
  computeSwapOutputAtomic,
  confirmedSwapTokenOutputEffect,
  findWalletKeyIndex,
  signedTransactionSignature,
} from "../../swap-output.js";
import {
  collectClosedTokenAccounts,
  verifyRemoteSwapTransaction,
  verifySimulatedInnerInstructions,
  verifySimulatedSwapDeltas,
} from "../../swap-tx-verify.js";
import {
  AdapterError,
  SwapQuoteError,
  SwapValidationError,
  TxUnresolvedError,
  describeError,
  errorDetailText,
  programLogTail,
  underlyingErrorMessage,
} from "../../errors.js";
import { SOL_MINT } from "../../constants.js";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "../../solana-tx-version.js";
import type { PreparedSwap, SwapSimulation, SwapStatus } from "../../services.js";
import { isAmbiguousSendFailure } from "../../adapter-retry.js";
import { unresolvedOnConfirmFailure } from "../../tx-landing-ports.js";
import { normalizeSimulatedInnerGroups } from "./inner-instruction-decode.js";
import { evaluateQuoteImpact } from "../../quote-impact-cap.js";
import { resolveTxGuardConfig } from "../../tx-priority.js";
import {
  assertTransactionProgramsAllowed,
  SWAP_ALLOWED_PROGRAM_IDS,
} from "../../tx-program-allowlist.js";
import {
  HARD_MAX_SWAP_SLIPPAGE_BPS,
  MAX_SWAP_QUOTE_AGE_MS,
  STRING_TAG,
  isObject,
  isStringValue,
  parsePositiveIntegerField,
  trimOldestCacheEntries,
  type JsonObject,
  type JsonValue,
  type RequestHeaders,
} from "../types-and-constants.js";
import { USDC_MINT } from "../../constants.js";
import type { AdapterApi, SwapQuote, SwapRequest } from "../../services.js";
import type { AdapterRuntimeContext } from "./context.js";
import type { WalletAndPositionsRuntime } from "./wallet-and-positions.js";

/**
 * Jupiter quote validation, swap preparation/simulation/submission, confirmed
 * swap-output measurement, and the USDC/token entry-prep swaps.
 *
 * Move-only extraction from `engine/adapter-service.ts` (Phase 4).
 */

const logger = createLogger("adapter-service");

type QuoteSwapMintPolicy = {
  readonly inputMint: string;
  readonly outputMint: string;
  /** Quote-declared intermediate mints for a multi-hop route; absent for a
   *  direct swap (the verifier then allows only the quoted/SOL mints). */
  readonly routeIntermediateMints?: ReadonlyArray<string> | undefined;
};

type QuoteRouteStep = {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inAmountAtomic: bigint;
  readonly outAmountAtomic: bigint;
};

type ParsedQuoteRoute = {
  readonly steps: ReadonlyArray<QuoteRouteStep>;
  /** Jupiter-declared intermediate tokens that may appear outside the
   *  `routePlan` hops (e.g. a shared temporary-account mint). */
  readonly additionalIntermediateTokens: ReadonlyArray<string>;
};

export type SwapsRuntime = Pick<
  AdapterApi,
  | "quoteSwap"
  | "prepareSwap"
  | "simulateSwap"
  | "submitSwap"
  | "getSwapStatus"
  | "getBlockhashExpiryProof"
  | "quoteSwapUSDCForToken"
  | "getConfirmedSwapOutput"
  | "getConfirmedSwapFee"
  | "swapUSDCForToken"
  | "swapUSDCForSOL"
> &
  Required<Pick<AdapterApi, "swapToken">> & {
    readonly getConfirmedSwapTokenOutput: (
      signature: string,
      mint: string,
    ) => Effect.Effect<bigint | null, never>;
    readonly quoteSwapToken: (
      inputMint: string,
      outputMint: string,
      amountAtomic: bigint,
    ) => Effect.Effect<JsonValue, Error>;
  };

export function createSwaps(
  ctx: AdapterRuntimeContext,
  walletRuntime: WalletAndPositionsRuntime,
): SwapsRuntime {
  const {
    config,
    wallet,
    rpcCall,
    sendRawTransaction,
    confirmSignatureHttp,
    applyLegacyTransactionGuards,
    priorityFeeSelection,
    invalidateBalanceCaches,
  } = ctx;
  const { readNativeSolBalance } = walletRuntime;
  const { jitoDontFrontEnabled, outboundGuardsEnabled, maxPriorityFeeLamports } =
    resolveTxGuardConfig(config);
  const quotedByRawPayload = new WeakMap<object, SwapQuote>();
  const preparedTransactions = new Map<string, number>();
  const simulatedTransactions = new Map<string, number>();
  // Address lookup tables are append-only and shared by Jupiter's swaps; the
  // prepare decode and the simulate key expansion otherwise fetch the same
  // table twice per swap. Validated successes are cached for a short window.
  const ALT_ADDRESS_CACHE_TTL_MS = 60_000;
  const altAddressCache = new Map<
    string,
    { readonly addresses: ReadonlyArray<PublicKey>; readonly fetchedAt: number }
  >();

  type LookupTableResolution =
    | { readonly ok: true; readonly addresses: ReadonlyArray<PublicKey> }
    | { readonly ok: false; readonly kind: "unresolved" | "decode"; readonly cause?: unknown };

  function maxLookupIndex(lookup: {
    readonly writableIndexes: ReadonlyArray<number>;
    readonly readonlyIndexes: ReadonlyArray<number>;
  }): number {
    let max = -1;
    for (const index of lookup.writableIndexes) max = Math.max(max, index);
    for (const index of lookup.readonlyIndexes) max = Math.max(max, index);
    return max;
  }

  function resolveAddressLookupTable(
    tableKey: PublicKey,
    maxRequiredIndex: number,
  ): Effect.Effect<LookupTableResolution> {
    return Effect.gen(function* () {
      const cacheKey = tableKey.toBase58();
      const now = Date.now();
      const cached = altAddressCache.get(cacheKey);
      // A table is append-only: a cached snapshot that already covers every
      // index this transaction reads stays valid, but a shorter snapshot may
      // predate an extension and must be refetched inside the TTL.
      if (
        cached !== undefined &&
        now - cached.fetchedAt <= ALT_ADDRESS_CACHE_TTL_MS &&
        cached.addresses.length > maxRequiredIndex
      ) {
        return { ok: true, addresses: cached.addresses };
      }
      const infoResult = yield* Effect.result(rpcCall((conn) => conn.getAccountInfo(tableKey)));
      if (infoResult._tag === "Failure") {
        return { ok: false, kind: "unresolved", cause: infoResult.failure };
      }
      const info = infoResult.success;
      if (info === null || !info.owner.equals(AddressLookupTableProgram.programId)) {
        return { ok: false, kind: "unresolved" };
      }
      let addresses: ReadonlyArray<PublicKey>;
      try {
        addresses = AddressLookupTableAccount.deserialize(info.data).addresses;
      } catch (cause) {
        return { ok: false, kind: "decode", cause };
      }
      altAddressCache.set(cacheKey, { addresses, fetchedAt: now });
      for (const [key, entry] of altAddressCache) {
        if (now - entry.fetchedAt > ALT_ADDRESS_CACHE_TTL_MS) altAddressCache.delete(key);
      }
      return { ok: true, addresses };
    });
  }
  // Single-flight cap for detached shadow /order probes: quote bursts drop
  // overlapping probes instead of queueing unbounded work behind the 2.5s gate.
  let shadowProbeInFlight = false;

  function prunePreparedState(now: number): void {
    for (const [transaction, createdAt] of preparedTransactions) {
      if (now - createdAt > MAX_SWAP_QUOTE_AGE_MS) preparedTransactions.delete(transaction);
    }
    for (const [transaction, createdAt] of simulatedTransactions) {
      if (now - createdAt > MAX_SWAP_QUOTE_AGE_MS) simulatedTransactions.delete(transaction);
    }
  }

  function parseAtomicString(value: JsonValue | undefined): bigint | null {
    if (value === undefined || Object.prototype.toString.call(value) !== STRING_TAG) return null;
    try {
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      return BigInt(value as string);
    } catch {
      return null;
    }
  }

  function swapValidationError(
    stage: SwapValidationError["stage"],
    reason: SwapValidationError["reason"],
    message: string,
    cause?: unknown,
  ): SwapValidationError {
    return new SwapValidationError({ stage, reason, message, cause });
  }

  /** Simulation failure detail: instruction error plus the program log tail. */
  function describeSimulationFailure(
    error: TransactionError,
    logs: ReadonlyArray<string> | null | undefined,
  ): string {
    const detail = errorDetailText(error) ?? "unknown simulation error";
    const tail = programLogTail(logs);
    return tail === null
      ? `Swap simulation failed: ${detail}`
      : `Swap simulation failed: ${detail}; logs: ${tail}`;
  }

  function validateQuoteMatchesRequest(
    request: SwapRequest,
    payload: JsonObject,
  ): Effect.Effect<void, SwapValidationError> {
    if (payload.inputMint !== request.inputMint || payload.outputMint !== request.outputMint) {
      return Effect.fail(
        swapValidationError("quote", "mint_mismatch", "Jupiter quote mints do not match request"),
      );
    }
    if (parseAtomicString(payload.inAmount) !== request.amountAtomic) {
      return Effect.fail(
        swapValidationError(
          "quote",
          "amount_mismatch",
          "Jupiter quote input amount does not match request",
        ),
      );
    }
    return Effect.void;
  }

  function validateQuoteSlippage(
    request: SwapRequest,
    payload: JsonObject,
  ): Effect.Effect<void, SwapValidationError> {
    if (payload.slippageBps !== request.slippageBps) {
      return Effect.fail(
        swapValidationError(
          "quote",
          "slippage_exceeded",
          "Jupiter quote slippage does not match request",
        ),
      );
    }
    const configuredSlippageCap = Math.min(
      config.maxSwapSlippageBps ?? HARD_MAX_SWAP_SLIPPAGE_BPS,
      HARD_MAX_SWAP_SLIPPAGE_BPS,
    );
    if (
      !Number.isInteger(request.slippageBps) ||
      request.slippageBps < 0 ||
      request.slippageBps > configuredSlippageCap
    ) {
      return Effect.fail(
        swapValidationError(
          "quote",
          "slippage_exceeded",
          `Swap slippage ${request.slippageBps}bps exceeds ${configuredSlippageCap}bps`,
        ),
      );
    }
    return Effect.void;
  }

  function parseQuotePriceImpactBps(payload: JsonObject): number {
    const raw = isStringValue(payload.priceImpactPct) ? payload.priceImpactPct.trim() : "";
    // An absent/blank field is missing data, not a zero-impact quote: NaN
    // reaches validateQuotePriceImpact as an explicit invalid payload.
    if (raw === "") return Number.NaN;
    return Number(raw) * 10_000;
  }

  function requestExitUnwindCapBps(request: SwapRequest): number | undefined {
    if (request.forMeasurementOnly === true) return undefined;
    // The bounded unwind ceiling is ONLY valid for post-close Token -> SOL
    // exit settlements. Entries (SOL -> Token), SOL wraps, and any non-SOL
    // swap stay hard-capped at HARD_MAX_SWAP_PRICE_IMPACT_BPS even if a caller
    // passes the field.
    if (request.outputMint !== SOL_MINT || request.inputMint === SOL_MINT) return undefined;
    return request.exitSettlementMaxImpactBps;
  }

  function validateQuotePriceImpact(
    priceImpactBps: number,
    options?: {
      readonly enforceCap?: boolean;
      readonly exitSettlementMaxImpactBps?: number | undefined;
    },
  ): Effect.Effect<void, SwapValidationError | AdapterError> {
    // Invalid impact DATA is a malformed payload, never a confirmed cap
    // refusal: consumers (engine/exit-impact.ts) treat a confirmed refusal as
    // "exceeds", and a missing/negative provider field must stay unavailable.
    if (!Number.isFinite(priceImpactBps) || priceImpactBps < 0) {
      return Effect.fail(
        swapValidationError(
          "quote",
          "malformed_payload",
          "Swap price impact is missing or invalid",
        ),
      );
    }
    // Measurement-only quotes skip ONLY the execution cap: the probe needs the
    // real quote (and its real outAmount) for a thin pool whose impact is above
    // the hard cap. Execution never relies on this call with the cap relaxed —
    // prepareSwap/simulateSwap/submitSwap re-run it at the hard cap (or the
    // bounded exit settlement cap explicitly requested on the request).
    if (options?.enforceCap === false) return Effect.void;
    return Effect.gen(function* () {
      // Blood primary (`small-predicates` `quote_impact`): the kernel resolves
      // the effective cap and the strict `>` refusal. Failure policy is
      // fail-closed: an unavailable kernel refuses the quote with a non-impact
      // error instead of admitting an unverified impact or fabricating a
      // confirmed `price_impact_exceeded` refusal (which would arm the
      // settlement unwind).
      const verdict = yield* Effect.tryPromise({
        try: () =>
          evaluateQuoteImpact({
            configuredMaxImpactBps: config.maxSwapPriceImpactBps,
            exitSettlementMaxImpactBps: options?.exitSettlementMaxImpactBps,
            priceImpactBps,
          }),
        catch: (cause) =>
          new AdapterError({
            message: `Swap price impact kernel failed: ${underlyingErrorMessage(cause)}`,
            cause,
          }),
      });
      if (!verdict.available) {
        return yield* Effect.fail(
          new AdapterError({
            message: `Swap price impact kernel unavailable (${verdict.code}): ${verdict.message}`,
          }),
        );
      }
      if (verdict.exitRejects) {
        return yield* Effect.fail(
          swapValidationError(
            "quote",
            "price_impact_exceeded",
            `Swap price impact exceeds ${verdict.exitCapBps}bps`,
          ),
        );
      }
      return;
    });
  }

  function parseRouteMint(
    raw: JsonValue | undefined,
    reason: string,
  ): Effect.Effect<string, SwapValidationError> {
    if (!isStringValue(raw)) {
      return Effect.fail(swapValidationError("quote", "malformed_payload", reason));
    }
    try {
      // A route mint becomes part of the swap's token policy, so it must
      // parse as a real public key before it is trusted.
      new PublicKey(raw);
    } catch {
      return Effect.fail(swapValidationError("quote", "malformed_payload", reason));
    }
    return Effect.succeed(raw);
  }

  function parseRouteAmount(
    raw: JsonValue | undefined,
    reason: string,
  ): Effect.Effect<bigint, SwapValidationError> {
    const amount = parseAtomicString(raw);
    if (amount === null || amount <= 0n) {
      return Effect.fail(swapValidationError("quote", "malformed_payload", reason));
    }
    return Effect.succeed(amount);
  }

  function parseAdditionalIntermediateTokens(
    payload: JsonObject,
  ): Effect.Effect<ReadonlyArray<string>, SwapValidationError> {
    const raw = payload.additionalIntermediateTokens;
    if (raw === undefined || raw === null) return Effect.succeed([]);
    if (!Array.isArray(raw)) {
      return Effect.fail(
        swapValidationError(
          "quote",
          "malformed_payload",
          "Jupiter additional intermediate tokens are malformed",
        ),
      );
    }
    const tokens: string[] = [];
    for (const entry of raw) {
      if (!isStringValue(entry)) {
        return Effect.fail(
          swapValidationError(
            "quote",
            "malformed_payload",
            "Jupiter additional intermediate tokens are malformed",
          ),
        );
      }
      try {
        new PublicKey(entry);
      } catch {
        return Effect.fail(
          swapValidationError(
            "quote",
            "malformed_payload",
            "Jupiter additional intermediate token is not a valid public key",
          ),
        );
      }
      tokens.push(entry);
    }
    return Effect.succeed(tokens);
  }

  function parseQuoteRoute(
    payload: JsonObject,
  ): Effect.Effect<ParsedQuoteRoute, SwapValidationError> {
    return Effect.gen(function* () {
      if (!Array.isArray(payload.routePlan) || payload.routePlan.length === 0) {
        return yield* Effect.fail(
          swapValidationError("quote", "route_mismatch", "Jupiter quote returned no usable route"),
        );
      }
      const steps: QuoteRouteStep[] = [];
      for (const step of payload.routePlan) {
        if (!isObject(step) || !isObject(step.swapInfo)) {
          return yield* Effect.fail(
            swapValidationError("quote", "malformed_payload", "Jupiter route step is malformed"),
          );
        }
        const inputMint = yield* parseRouteMint(
          step.swapInfo.inputMint,
          "Jupiter route mints are malformed",
        );
        const outputMint = yield* parseRouteMint(
          step.swapInfo.outputMint,
          "Jupiter route mints are malformed",
        );
        const inAmountAtomic = yield* parseRouteAmount(
          step.swapInfo.inAmount,
          "Jupiter route step input amount is malformed",
        );
        const outAmountAtomic = yield* parseRouteAmount(
          step.swapInfo.outAmount,
          "Jupiter route step output amount is malformed",
        );
        steps.push({ inputMint, outputMint, inAmountAtomic, outAmountAtomic });
      }
      const additionalIntermediateTokens = yield* parseAdditionalIntermediateTokens(payload);
      return { steps, additionalIntermediateTokens };
    });
  }

  /**
   * The quote-declared intermediate mints (route hops + Jupiter's
   * `additionalIntermediateTokens`) minus the swap's own input/output. These
   * are the only non-quoted mints a swap may set up wallet ATAs for; amounts
   * for their hop spends come from the `routePlan` step input amounts.
   */
  function collectRouteIntermediateMints(
    request: SwapRequest,
    route: ParsedQuoteRoute,
  ): ReadonlyArray<string> {
    const mints = new Set<string>();
    for (const step of route.steps) {
      mints.add(step.inputMint);
      mints.add(step.outputMint);
    }
    for (const mint of route.additionalIntermediateTokens) mints.add(mint);
    mints.delete(request.inputMint);
    mints.delete(request.outputMint);
    return [...mints];
  }

  function collectRouteIntermediateSpendAtomic(
    routeIntermediateMints: ReadonlyArray<string>,
    route: ParsedQuoteRoute,
  ): ReadonlyMap<string, bigint> {
    const intermediates = new Set(routeIntermediateMints);
    const budgets = new Map<string, bigint>();
    for (const step of route.steps) {
      if (!intermediates.has(step.inputMint)) continue;
      budgets.set(step.inputMint, (budgets.get(step.inputMint) ?? 0n) + step.inAmountAtomic);
    }
    return budgets;
  }

  function validateQuoteRouteContinuity(
    request: SwapRequest,
    route: ReadonlyArray<QuoteRouteStep>,
  ): Effect.Effect<void, SwapValidationError> {
    const firstStep = route[0];
    const lastStep = route.at(-1);
    if (
      !firstStep ||
      !lastStep ||
      firstStep.inputMint !== request.inputMint ||
      lastStep.outputMint !== request.outputMint ||
      route.some((step, index) => index > 0 && route[index - 1]?.outputMint !== step.inputMint)
    ) {
      return Effect.fail(
        swapValidationError("quote", "route_mismatch", "Jupiter route does not match request"),
      );
    }
    return Effect.void;
  }

  function validateQuotePayload(
    request: SwapRequest,
    payload: JsonValue,
    quotedAt: number,
  ): Effect.Effect<SwapQuote, SwapValidationError | AdapterError> {
    return Effect.gen(function* () {
      if (!isObject(payload)) {
        return yield* Effect.fail(
          swapValidationError("quote", "malformed_payload", "Jupiter quote is not an object"),
        );
      }
      yield* validateQuoteMatchesRequest(request, payload);
      yield* validateQuoteSlippage(request, payload);
      const priceImpactBps = parseQuotePriceImpactBps(payload);
      yield* validateQuotePriceImpact(priceImpactBps, {
        enforceCap: request.forMeasurementOnly !== true,
        exitSettlementMaxImpactBps: requestExitUnwindCapBps(request),
      });
      const outAmountAtomic = parseAtomicString(payload.outAmount);
      const minimumOutAmountAtomic = parseAtomicString(payload.otherAmountThreshold);
      if (
        outAmountAtomic === null ||
        outAmountAtomic <= 0n ||
        minimumOutAmountAtomic === null ||
        minimumOutAmountAtomic <= 0n ||
        minimumOutAmountAtomic > outAmountAtomic
      ) {
        return yield* Effect.fail(
          swapValidationError("quote", "malformed_payload", "Jupiter quote amounts are invalid"),
        );
      }
      const route = yield* parseQuoteRoute(payload);
      yield* validateQuoteRouteContinuity(request, route.steps);
      const routeIntermediateMints = collectRouteIntermediateMints(request, route);
      const routeIntermediateSpendAtomic = collectRouteIntermediateSpendAtomic(
        routeIntermediateMints,
        route,
      );
      return {
        request,
        outAmountAtomic,
        minimumOutAmountAtomic,
        priceImpactBps,
        quotedAt,
        route: route.steps.map((step) => ({
          inputMint: step.inputMint,
          outputMint: step.outputMint,
        })),
        rawQuote: payload,
        routeIntermediateMints,
        routeIntermediateSpendAtomic,
      };
    });
  }

  function ensureFreshQuote(
    quote: SwapQuote,
    stage: "prepare" | "simulate" | "submit",
  ): Effect.Effect<void, SwapValidationError> {
    const ageMs = Date.now() - quote.quotedAt;
    if (ageMs < 0 || ageMs > MAX_SWAP_QUOTE_AGE_MS) {
      return Effect.fail(
        swapValidationError(stage, "stale_quote", `Jupiter quote age ${ageMs}ms is invalid`),
      );
    }
    return Effect.void;
  }

  function jupiterHeaders(): RequestHeaders {
    const headers: RequestHeaders = { "Content-Type": "application/json" };
    const apiKey = process.env.JUPITER_API_KEY?.trim() ?? "";
    if (apiKey) headers["x-api-key"] = apiKey;
    return headers;
  }

  /**
   * Extract the provider error code/detail from a failed Jupiter quote body
   * (e.g. HTTP 400 `COULD_NOT_FIND_ANY_ROUTE` / `TOKEN_NOT_TRADABLE`) while
   * keeping the quote failure message status-only for stable diagnostics.
   */
  async function readJupiterQuoteErrorDetail(response: Response): Promise<string | null> {
    try {
      const text = (await response.text()).trim();
      if (text === "") return null;
      try {
        const parsed: unknown = JSON.parse(text);
        if (isObject(parsed)) {
          for (const key of ["errorCode", "error", "message", "code"] as const) {
            const value = parsed[key];
            if (isStringValue(value) && value.trim() !== "") return value.slice(0, 200);
          }
        }
      } catch {
        // Plain-text error body: carry it as the detail.
      }
      return text.slice(0, 200);
    } catch {
      return null;
    }
  }

  function quoteFailure(status: number, errorCode: string | null): SwapQuoteError {
    const message = `Jupiter quote failed: ${status}`;
    return errorCode === null
      ? new SwapQuoteError({ message, status })
      : new SwapQuoteError({ message, status, errorCode });
  }

  // Concurrent identical quote requests within a tick (for example an
  // exit-impact ladder and an entry quote sharing a leg) share one Jupiter
  // dispatch instead of each paying the paced slot.
  const quoteRequestsInFlight = new Map<string, Promise<JsonValue>>();

  function fetchQuotePayload(url: string, lane: "advisory" | "execution"): Promise<JsonValue> {
    const key = `${lane}|${url}`;
    const existing = quoteRequestsInFlight.get(key);
    if (existing !== undefined) return existing;
    const pending = (async () => {
      let response: Response;
      try {
        response = await jupiterFetch(
          url,
          { headers: jupiterHeaders(), signal: AbortSignal.timeout(10_000) },
          lane,
        );
      } catch (cause) {
        throw new SwapQuoteError({
          message: `Jupiter quote request failed: ${underlyingErrorMessage(cause)}`,
          cause,
        });
      }
      if (!response.ok) {
        const errorCode = await readJupiterQuoteErrorDetail(response);
        throw quoteFailure(response.status, errorCode);
      }
      // SAFETY: Jupiter response bodies are JSON values validated by the
      // surrounding quote payload parser before use.
      return (await response.json()) as JsonValue;
    })().finally(() => {
      if (quoteRequestsInFlight.get(key) === pending) quoteRequestsInFlight.delete(key);
    });
    quoteRequestsInFlight.set(key, pending);
    return pending;
  }

  function quoteSwap(request: SwapRequest): Effect.Effect<SwapQuote, Error> {
    // oxlint-disable-next-line complexity -- quote validation + detached shadow single-flight branch.
    return Effect.gen(function* () {
      if (request.amountAtomic <= 0n) {
        return yield* Effect.fail(
          new SwapQuoteError({
            message: `Cannot quote swap for non-positive amount: ${request.amountAtomic.toString()}`,
          }),
        );
      }
      if (request.inputMint === request.outputMint) {
        return yield* Effect.fail(
          swapValidationError("quote", "route_mismatch", "Swap input and output mints must differ"),
        );
      }
      const configuredSlippageCap = Math.min(
        config.maxSwapSlippageBps ?? HARD_MAX_SWAP_SLIPPAGE_BPS,
        HARD_MAX_SWAP_SLIPPAGE_BPS,
      );
      if (
        !Number.isInteger(request.slippageBps) ||
        request.slippageBps < 0 ||
        request.slippageBps > configuredSlippageCap
      ) {
        return yield* Effect.fail(
          swapValidationError(
            "quote",
            "slippage_exceeded",
            `Swap slippage ${request.slippageBps}bps exceeds ${configuredSlippageCap}bps`,
          ),
        );
      }
      const quoteUrl = `https://api.jup.ag/swap/v1/quote?inputMint=${encodeURIComponent(request.inputMint)}&outputMint=${encodeURIComponent(request.outputMint)}&amount=${request.amountAtomic.toString()}&slippageBps=${request.slippageBps}&asLegacyTransaction=false${request.onlyDirectRoutes === true ? "&onlyDirectRoutes=true" : ""}`;
      const quoteLane: "advisory" | "execution" =
        request.jupiterLane === "advisory" ? "advisory" : "execution";
      const payload = yield* Effect.tryPromise({
        try: () => fetchQuotePayload(quoteUrl, quoteLane),
        // Preserve the transport text on the message: the default
        // tryPromise wrapper ("An error occurred in Effect.tryPromise")
        // hid `fetch failed`/`aborted` from settlement retry
        // classification, terminalizing an unexpired job.
        catch: (cause) =>
          cause instanceof Error
            ? cause
            : new SwapQuoteError({
                message: `Jupiter quote request failed: ${underlyingErrorMessage(cause)}`,
                cause,
              }),
      });
      const quote = yield* validateQuotePayload(request, payload, Date.now());
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      quotedByRawPayload.set(quote.rawQuote as object, quote);
      // Observational V2 shadow A/B (default off): detached, advisory-lane,
      // never signs/submits and never alters the v1 quote path.
      if (config.jupiterSwapV2Mode === "shadow" && wallet && !shadowProbeInFlight) {
        shadowProbeInFlight = true;
        const shadowWallet = wallet;
        const recordShadowEvidence = createJupiterV2ShadowEvidenceRecorder(ctx.db);
        yield* Effect.forkDetach(
          // The probe is advisory and detached: it owns its rejection here,
          // because a defect inside a detached fiber surfaces as an unhandled
          // rejection, which exits the process.
          failOpenPromise(
            "jupiter.v2-shadow",
            async () => {
              try {
                await runJupiterV2ShadowComparison({
                  v1Quote: quote,
                  request: {
                    inputMint: request.inputMint,
                    outputMint: request.outputMint,
                    amountAtomic: request.amountAtomic,
                    slippageBps: request.slippageBps,
                    taker: shadowWallet.publicKey.toBase58(),
                  },
                  wallet: shadowWallet.publicKey,
                  baseUrl: config.jupiterSwapV2BaseUrl ?? "https://api.jup.ag/swap/v2",
                  maxPriorityFeeLamports: config.jupiterSwapV2MaxPriorityFeeLamports ?? 500_000,
                  maxSlippageBps: Math.min(config.maxSwapSlippageBps ?? 50, 50),
                  maxPriceImpactBps: Math.min(config.maxSwapPriceImpactBps ?? 100, 100),
                  mode: "shadow",
                  recorder: recordShadowEvidence,
                });
              } finally {
                shadowProbeInFlight = false;
              }
            },
            () => undefined,
          ),
        );
      }
      return quote;
    });
  }

  function decodeAndSignSwapTransaction(
    transactionBase64: string,
    swapMints: QuoteSwapMintPolicy,
  ): Effect.Effect<
    {
      readonly transactionBase64: string;
      readonly transactionFormat: "legacy" | "versioned";
      readonly lastValidBlockHeight?: number;
    },
    SwapValidationError
  > {
    // oxlint-disable-next-line complexity -- decode/verification/guard branches for legacy and versioned payloads.
    return Effect.gen(function* () {
      const activeWallet = wallet;
      if (!activeWallet) {
        return yield* Effect.fail(
          swapValidationError("prepare", "malformed_payload", "No wallet configured"),
        );
      }
      const normalized = transactionBase64.replace(/\s/g, "");
      const bytes = Buffer.from(normalized, "base64");
      if (
        bytes.length === 0 ||
        bytes.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")
      ) {
        return yield* Effect.fail(
          swapValidationError(
            "prepare",
            "malformed_payload",
            "Jupiter returned an invalid transaction payload",
            new Error("Invalid base64 transaction"),
          ),
        );
      }
      let legacy: Transaction | null = null;
      let legacyError: Error | null = null;
      try {
        legacy = Transaction.from(bytes);
      } catch (err) {
        legacyError = err instanceof Error ? err : new Error(describeError(err));
      }
      if (legacy !== null) {
        const verification = verifyRemoteSwapTransaction(legacy, activeWallet.publicKey, swapMints);
        if (!verification.ok) {
          const reasons = verification.reasons.join("; ");
          logger.warn("Rejected remote Jupiter swap transaction", {
            stage: "prepare",
            reasons: verification.reasons,
          });
          return yield* Effect.fail(
            swapValidationError(
              "prepare",
              "malformed_payload",
              `Jupiter swap transaction failed verification: ${reasons}`,
            ),
          );
        }
        yield* Effect.tryPromise({
          try: () => applyLegacyTransactionGuards(legacy, false, true),
          catch: (cause) =>
            swapValidationError(
              "prepare",
              "malformed_payload",
              cause instanceof Error ? cause.message : "Outbound swap guards failed",
              cause,
            ),
        });
        // Re-verify the exact bytes about to be signed (guards may have
        // rewritten the ComputeBudget price) under the configured
        // priority-fee ceiling.
        const guardedVerification = verifyRemoteSwapTransaction(legacy, activeWallet.publicKey, {
          ...swapMints,
          maxPriorityFeeLamports,
        });
        if (!guardedVerification.ok) {
          const reasons = guardedVerification.reasons.join("; ");
          logger.warn("Rejected guarded Jupiter swap transaction", {
            stage: "prepare",
            reasons: guardedVerification.reasons,
          });
          return yield* Effect.fail(
            swapValidationError(
              "prepare",
              "malformed_payload",
              `Jupiter swap transaction failed verification: ${reasons}`,
            ),
          );
        }
        yield* Effect.try({
          try: () =>
            assertTransactionProgramsAllowed(legacy, {
              context: "swap",
              allowedProgramIds: SWAP_ALLOWED_PROGRAM_IDS,
            }),
          catch: (cause) =>
            swapValidationError(
              "prepare",
              "malformed_payload",
              cause instanceof Error ? cause.message : "Swap transaction program allowlist failed",
              cause,
            ),
        });
        legacy.sign(activeWallet);
        return {
          transactionBase64: legacy.serialize().toString("base64"),
          transactionFormat: "legacy" as const,
        };
      }
      const versionedResult = yield* Effect.result(
        Effect.try({
          try: () => VersionedTransaction.deserialize(bytes),
          catch: (versionedError) =>
            swapValidationError(
              "prepare",
              "malformed_payload",
              "Unsupported Solana transaction payload",
              new AggregateError(
                [legacyError, versionedError],
                "Unsupported Solana transaction payload",
              ),
            ),
        }),
      );
      if (versionedResult._tag === "Failure") {
        return yield* Effect.fail(versionedResult.failure);
      }
      const versioned = versionedResult.success;
      // Resolve every referenced address lookup table BEFORE verification:
      // ALT-loaded accounts (including the wallet's own token accounts and
      // transfer authorities) must resolve or verification fails closed.
      const lookupTables = new Map<string, ReadonlyArray<string>>();
      if (versioned.message.version === 0) {
        for (const lookup of versioned.message.addressTableLookups) {
          const tableKey = lookup.accountKey;
          const resolution = yield* resolveAddressLookupTable(tableKey, maxLookupIndex(lookup));
          if (!resolution.ok) {
            return yield* Effect.fail(
              swapValidationError(
                "prepare",
                "malformed_payload",
                resolution.kind === "decode"
                  ? `Jupiter swap address lookup table ${tableKey.toBase58()} could not be decoded`
                  : `Jupiter swap address lookup table ${tableKey.toBase58()} could not be resolved`,
                resolution.cause,
              ),
            );
          }
          lookupTables.set(
            tableKey.toBase58(),
            resolution.addresses.map((address) => address.toBase58()),
          );
        }
      }
      const verification = verifyRemoteSwapTransaction(versioned, activeWallet.publicKey, {
        ...swapMints,
        addressLookupTables: lookupTables,
      });
      if (!verification.ok) {
        const reasons = verification.reasons.join("; ");
        logger.warn("Rejected remote Jupiter swap transaction", {
          stage: "prepare",
          reasons: verification.reasons,
        });
        return yield* Effect.fail(
          swapValidationError(
            "prepare",
            "malformed_payload",
            `Jupiter swap transaction failed verification: ${reasons}`,
          ),
        );
      }
      const guardedVersioned = yield* Effect.tryPromise({
        try: () =>
          applyVersionedTransactionGuards(versioned, false, true, {
            outboundGuardsEnabled,
            jitoDontFrontEnabled,
            priorityFee: priorityFeeSelection(false),
          }),
        catch: (cause) => {
          // Fail closed: a transaction that cannot carry the requested Jito
          // don't-front marker is NEVER signed and submitted unmarked.
          const message =
            cause instanceof OutboundGuardError
              ? cause.message
              : cause instanceof Error
                ? cause.message
                : "Outbound swap guards failed";
          logger.error(message, { stage: "prepare" });
          return swapValidationError("prepare", "malformed_payload", message, cause);
        },
      });
      // Re-verify the exact guarded bytes under the configured
      // priority-fee ceiling before signing them.
      const guardedVerification = verifyRemoteSwapTransaction(
        guardedVersioned,
        activeWallet.publicKey,
        { ...swapMints, addressLookupTables: lookupTables, maxPriorityFeeLamports },
      );
      if (!guardedVerification.ok) {
        const reasons = guardedVerification.reasons.join("; ");
        logger.warn("Rejected guarded Jupiter swap transaction", {
          stage: "prepare",
          reasons: guardedVerification.reasons,
        });
        return yield* Effect.fail(
          swapValidationError(
            "prepare",
            "malformed_payload",
            `Jupiter swap transaction failed verification: ${reasons}`,
          ),
        );
      }
      yield* Effect.try({
        try: () =>
          assertTransactionProgramsAllowed(guardedVersioned, {
            context: "swap",
            allowedProgramIds: SWAP_ALLOWED_PROGRAM_IDS,
            addressLookupTables: lookupTables,
          }),
        catch: (cause) =>
          swapValidationError(
            "prepare",
            "malformed_payload",
            cause instanceof Error ? cause.message : "Swap transaction program allowlist failed",
            cause,
          ),
      });
      guardedVersioned.sign([activeWallet]);
      return {
        transactionBase64: Buffer.from(guardedVersioned.serialize()).toString("base64"),
        transactionFormat: "versioned" as const,
      };
    });
  }

  function prepareSwap(quote: SwapQuote): Effect.Effect<PreparedSwap, Error> {
    return Effect.gen(function* () {
      const activeWallet = wallet;
      if (!activeWallet) {
        return yield* Effect.fail(new AdapterError({ message: "No wallet configured" }));
      }
      yield* ensureFreshQuote(quote, "prepare");
      const revalidatedQuote = yield* validateQuotePayload(
        quote.request,
        quote.rawQuote,
        quote.quotedAt,
      );
      // Execution chokepoint: a measurement-only quote skips the impact cap at
      // quote time so diagnostic probes can measure thin pools, but it must
      // never build an executable transaction. Always re-enforce the hard cap
      // from the REVALIDATED raw payload (the bounded exit settlement cap
      // applies only when explicitly requested on an executable quote).
      yield* validateQuotePriceImpact(revalidatedQuote.priceImpactBps, {
        exitSettlementMaxImpactBps: requestExitUnwindCapBps(revalidatedQuote.request),
      });
      const response = yield* Effect.tryPromise(() =>
        jupiterFetch("https://api.jup.ag/swap/v1/swap", {
          method: "POST",
          headers: jupiterHeaders(),
          body: JSON.stringify({
            quoteResponse: quote.rawQuote,
            userPublicKey: activeWallet.publicKey.toBase58(),
            wrapAndUnwrapSol: true,
            asLegacyTransaction: false,
            dynamicComputeUnitLimit: true,
          }),
          signal: AbortSignal.timeout(10_000),
        }),
      );
      if (!response.ok) {
        return yield* Effect.fail(
          new AdapterError({ message: `Jupiter swap build failed: ${response.status}` }),
        );
      }
      const payload = yield* Effect.tryPromise(() => response.json());
      if (!isObject(payload) || !isStringValue(payload.swapTransaction)) {
        return yield* Effect.fail(
          swapValidationError(
            "prepare",
            "malformed_payload",
            "Jupiter swap: no transaction returned",
          ),
        );
      }
      // The verifier accepts exactly the mints this quote declared. No
      // `onlyDirectRoutes` re-quote on a verification miss: a settlement sale
      // must not silently swap to a different economic route mid-flight, so a
      // transaction that sets up or moves an unquoted mint still fails closed.
      const swapMints: QuoteSwapMintPolicy =
        revalidatedQuote.routeIntermediateMints !== undefined
          ? {
              inputMint: revalidatedQuote.request.inputMint,
              outputMint: revalidatedQuote.request.outputMint,
              routeIntermediateMints: revalidatedQuote.routeIntermediateMints,
            }
          : {
              inputMint: revalidatedQuote.request.inputMint,
              outputMint: revalidatedQuote.request.outputMint,
            };
      const signed = yield* decodeAndSignSwapTransaction(payload.swapTransaction, swapMints);
      const lastValidBlockHeight = parsePositiveIntegerField(payload.lastValidBlockHeight);
      const preparedAt = Date.now();
      prunePreparedState(preparedAt);
      preparedTransactions.set(signed.transactionBase64, preparedAt);
      trimOldestCacheEntries(preparedTransactions, 5000);
      const preparedSignature = signedTransactionSignature(
        signed.transactionFormat === "legacy"
          ? Transaction.from(Buffer.from(signed.transactionBase64, "base64"))
          : VersionedTransaction.deserialize(Buffer.from(signed.transactionBase64, "base64")),
      );
      return {
        quote,
        ...signed,
        preparedAt,
        ...(preparedSignature !== null ? { preparedSignature } : undefined),
        ...(lastValidBlockHeight !== undefined ? { lastValidBlockHeight } : undefined),
      };
    });
  }

  /**
   * Message account keys in the runtime's index order: static keys, then every
   * address-lookup-table writable key, then every readonly key. Base64
   * simulations report inner instructions as message indexes, so this order is
   * what turns an index into a key. An unresolvable table degrades to the
   * static keys only — the verifier then fails closed on the unknown slots
   * instead of checking a wrong account.
   */
  function simulatedAccountKeys(
    transaction: VersionedTransaction,
  ): Effect.Effect<ReadonlyArray<string>> {
    return Effect.gen(function* () {
      const { message } = transaction;
      const keys = message.staticAccountKeys.map((key) => key.toBase58());
      if (message.addressTableLookups.length === 0) return keys;
      const writable: string[] = [];
      const readonly: string[] = [];
      for (const lookup of message.addressTableLookups) {
        const resolution = yield* resolveAddressLookupTable(
          lookup.accountKey,
          maxLookupIndex(lookup),
        );
        if (!resolution.ok) return keys;
        const addresses = resolution.addresses;
        for (const index of lookup.writableIndexes) {
          const address = addresses[index];
          if (address !== undefined) writable.push(address.toBase58());
        }
        for (const index of lookup.readonlyIndexes) {
          const address = addresses[index];
          if (address !== undefined) readonly.push(address.toBase58());
        }
      }
      return [...keys, ...writable, ...readonly];
    });
  }

  function decodePreparedTransaction(prepared: PreparedSwap): Transaction | VersionedTransaction {
    const bytes = Buffer.from(prepared.transactionBase64, "base64");
    return prepared.transactionFormat === "legacy"
      ? Transaction.from(bytes)
      : VersionedTransaction.deserialize(bytes);
  }

  function simulateSwap(prepared: PreparedSwap): Effect.Effect<SwapSimulation, Error> {
    // oxlint-disable-next-line complexity -- freshness + simulation + optional balance delta checks.
    return Effect.gen(function* () {
      yield* ensureFreshQuote(prepared.quote, "simulate");
      yield* validateQuotePriceImpact(prepared.quote.priceImpactBps, {
        exitSettlementMaxImpactBps: requestExitUnwindCapBps(prepared.quote.request),
      });
      if (!preparedTransactions.has(prepared.transactionBase64)) {
        return yield* Effect.fail(
          swapValidationError(
            "simulate",
            "malformed_payload",
            "Swap transaction was not prepared by this adapter",
          ),
        );
      }
      const transaction = yield* Effect.try({
        try: () => decodePreparedTransaction(prepared),
        catch: (cause) =>
          swapValidationError(
            "simulate",
            "malformed_payload",
            "Prepared swap transaction cannot be decoded",
            cause,
          ),
      });
      const activeWallet = wallet;
      if (!activeWallet) {
        return yield* Effect.fail(new AdapterError({ message: "No wallet configured" }));
      }
      // Simulate through the VersionedTransaction overload for BOTH formats:
      // web3.js's legacy overload cannot carry `innerInstructions: true`, so a
      // legacy prepared transaction would otherwise never return the CPI
      // evidence this verifier requires. Deserializing the exact signed wire
      // bytes preserves legacy-message serialization.
      const simulationTransaction =
        transaction instanceof VersionedTransaction
          ? transaction
          : VersionedTransaction.deserialize(Buffer.from(prepared.transactionBase64, "base64"));
      const simulation = yield* rpcCall((conn) =>
        conn.simulateTransaction(simulationTransaction, { innerInstructions: true }),
      );
      if (simulation.value.err !== null) {
        // The instruction error alone (`{ InstructionError: [2, { Custom: 6001 }] }`)
        // names no cause; the simulation's program log tail is the only place
        // the failing program explains itself. Both belong on the message so
        // the fee-conversion/rebalance log lines are diagnosable.
        return yield* Effect.fail(
          swapValidationError(
            "simulate",
            "simulation_failed",
            describeSimulationFailure(simulation.value.err, simulation.value.logs),
            simulation.value.err,
          ),
        );
      }
      // SAFETY: RPC simulateTransaction responses may carry optional pre/post balance metadata beyond the SDK type; fields are optional.
      const simulatedValue = simulation.value as typeof simulation.value & {
        readonly preBalances?: ReadonlyArray<number> | null;
        readonly postBalances?: ReadonlyArray<number> | null;
        readonly preTokenBalances?: ReadonlyArray<{
          readonly mint: string;
          readonly owner?: string | null;
          readonly uiTokenAmount?: { readonly amount?: string } | null;
        }> | null;
        readonly postTokenBalances?: ReadonlyArray<{
          readonly mint: string;
          readonly owner?: string | null;
          readonly uiTokenAmount?: { readonly amount?: string } | null;
        }> | null;
        readonly fee?: number | null;
      };
      // Inner instructions are the simulation evidence standard Solana RPC
      // actually returns (pre/post token balances are not part of the
      // simulateTransaction response), so they are mandatory here: decode
      // every CPI the simulation executed and bound wallet-token movement
      // to the quoted input. Absent/malformed inner instructions fail
      // closed rather than submitting unverified.
      const accountKeys = yield* simulatedAccountKeys(simulationTransaction);
      const innerGroups = normalizeSimulatedInnerGroups(
        simulation.value.innerInstructions ?? null,
        accountKeys,
      );
      const closedTokenAccounts = collectClosedTokenAccounts(
        simulationTransaction.message.compiledInstructions.map((instruction) => ({
          programId:
            accountKeys[instruction.programIdIndex] === undefined
              ? null
              : new PublicKey(accountKeys[instruction.programIdIndex]!),
          accounts: instruction.accountKeyIndexes.map((accountIndex) =>
            accountKeys[accountIndex] === undefined
              ? null
              : new PublicKey(accountKeys[accountIndex]!),
          ),
          data: instruction.data,
        })),
      );
      const innerCheck =
        innerGroups === null
          ? null
          : verifySimulatedInnerInstructions({
              walletAddress: activeWallet.publicKey.toBase58(),
              inputMint: prepared.quote.request.inputMint,
              outputMint: prepared.quote.request.outputMint,
              expectedInputAtomic: prepared.quote.request.amountAtomic,
              minimumOutAmountAtomic: prepared.quote.minimumOutAmountAtomic,
              groups: innerGroups,
              routeIntermediateMints: prepared.quote.routeIntermediateMints,
              routeIntermediateAtomicBudget: prepared.quote.routeIntermediateSpendAtomic,
              closedTokenAccounts,
            });
      const deltaCheck = verifySimulatedSwapDeltas({
        walletAddress: activeWallet.publicKey.toBase58(),
        inputMint: prepared.quote.request.inputMint,
        outputMint: prepared.quote.request.outputMint,
        expectedInputAtomic: prepared.quote.request.amountAtomic,
        minimumOutAmountAtomic: prepared.quote.minimumOutAmountAtomic,
        metadata: {
          preBalances: simulatedValue.preBalances ?? null,
          postBalances: simulatedValue.postBalances ?? null,
          preTokenBalances: simulatedValue.preTokenBalances ?? null,
          postTokenBalances: simulatedValue.postTokenBalances ?? null,
          fee: simulatedValue.fee ?? null,
        },
        verifiedRentOutlayLamports: innerCheck?.verifiedRentOutlayLamports,
      });
      if (!deltaCheck.ok) {
        return yield* Effect.fail(
          swapValidationError(
            "simulate",
            "simulation_failed",
            `Swap simulation balance check failed: ${deltaCheck.reasons.join("; ")}`,
          ),
        );
      }
      if (innerGroups === null || innerCheck === null) {
        return yield* Effect.fail(
          swapValidationError(
            "simulate",
            "simulation_failed",
            "Swap simulation did not return inner instructions for verification",
          ),
        );
      }
      if (!innerCheck.ok) {
        return yield* Effect.fail(
          swapValidationError(
            "simulate",
            "simulation_failed",
            `Swap simulation inner instruction check failed: ${innerCheck.reasons.join("; ")}`,
          ),
        );
      }
      const simulatedAt = Date.now();
      prunePreparedState(simulatedAt);
      simulatedTransactions.set(prepared.transactionBase64, simulatedAt);
      trimOldestCacheEntries(simulatedTransactions, 5000);
      return {
        successful: true,
        logs: simulation.value.logs ?? [],
        unitsConsumed: simulation.value.unitsConsumed ?? null,
      };
    });
  }

  function submitSwap(
    prepared: PreparedSwap,
    onBroadcast?: (signature: string) => Effect.Effect<void, Error>,
  ): Effect.Effect<string, Error> {
    return Effect.gen(function* () {
      yield* validateQuotePriceImpact(prepared.quote.priceImpactBps, {
        exitSettlementMaxImpactBps: requestExitUnwindCapBps(prepared.quote.request),
      });
      // Re-check freshness after the kernel await: the gate can take up to
      // the worker request timeout, and the send happens below.
      yield* ensureFreshQuote(prepared.quote, "submit");
      prunePreparedState(Date.now());
      if (!simulatedTransactions.delete(prepared.transactionBase64)) {
        return yield* Effect.fail(
          swapValidationError(
            "submit",
            "simulation_required",
            "Swap must pass simulation before submission",
          ),
        );
      }
      preparedTransactions.delete(prepared.transactionBase64);
      const transaction = yield* Effect.try({
        try: () => decodePreparedTransaction(prepared),
        catch: (cause) =>
          swapValidationError(
            "submit",
            "malformed_payload",
            "Prepared swap transaction cannot be decoded",
            cause,
          ),
      });
      // Capture the signature BEFORE sending: a lost send response means
      // the provider may have received and forwarded these bytes, so the
      // swap must stay unresolved (with its real signature) instead of
      // being recorded as a definite non-conversion.
      const knownSignature = signedTransactionSignature(transaction);
      const signature = yield* sendRawTransaction(transaction.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      }).pipe(
        Effect.catch((err) =>
          knownSignature !== null && isAmbiguousSendFailure(err)
            ? Effect.fail(
                new TxUnresolvedError({
                  message: `Swap ${knownSignature} send response lost — it may still land; do not resubmit a replacement`,
                  signature: knownSignature,
                  cause: err,
                }),
              )
            : Effect.fail(err),
        ),
      );
      if (onBroadcast) yield* onBroadcast(signature);
      const confirmation = yield* confirmSignatureHttp(
        signature,
        prepared.lastValidBlockHeight,
      ).pipe(
        Effect.ensuring(invalidateBalanceCaches),
        Effect.catch((err) => Effect.fail(unresolvedOnConfirmFailure(signature, err))),
      );
      if (confirmation.value.err !== null) {
        const txError = confirmation.value.err;
        // Solana confirmations report string / structured TransactionError
        // values, not Errors — the channel promises Error, so normalize.
        const message = errorDetailText(txError) ?? "transaction failed on chain";
        return yield* Effect.fail(new Error(message, { cause: txError }));
      }
      return signature;
    });
  }

  function getSwapStatus(signature: string): Effect.Effect<SwapStatus, Error> {
    return Effect.gen(function* () {
      const response = yield* rpcCall((conn) =>
        conn.getSignatureStatuses([signature], { searchTransactionHistory: true }),
      );
      const status = response.value[0];
      if (!status) return { state: "not_found", error: null };
      if (status.err !== null) {
        return { state: "failed", error: JSON.stringify(status.err) };
      }
      switch (status.confirmationStatus) {
        case "finalized":
          return { state: "finalized", error: null };
        case "confirmed":
          return { state: "confirmed", error: null };
        default:
          return { state: "processed", error: null };
      }
    });
  }

  function getBlockhashExpiryProof(signature: string): Effect.Effect<
    {
      readonly finalizedBlockHeight: number;
      readonly signatureStatus: SwapStatus["state"];
    },
    Error
  > {
    return rpcCall(async (conn) => {
      const finalizedBlockHeight = await conn.getBlockHeight("finalized");
      const response = await conn.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      });
      const status = response.value[0];
      const signatureStatus: SwapStatus["state"] =
        status === null || status === undefined
          ? "not_found"
          : status.err !== null
            ? "failed"
            : status.confirmationStatus === "finalized"
              ? "finalized"
              : status.confirmationStatus === "confirmed"
                ? "confirmed"
                : "processed";
      return { finalizedBlockHeight, signatureStatus };
    });
  }

  function fetchConfirmedTransaction(signature: string) {
    return rpcCall((conn) =>
      conn.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
      }),
    );
  }

  function getConfirmedSwapOutput(
    signature: string,
  ): Effect.Effect<{ outputAtomic: bigint; feeAtomic: bigint } | null, Error> {
    return Effect.gen(function* () {
      if (!wallet) return null;
      const walletKey = wallet.publicKey;
      const response = yield* fetchConfirmedTransaction(signature);
      if (!response || !response.meta) return null;

      const message = response.transaction.message;
      const accountKeys =
        message.version === 0
          ? message.getAccountKeys({
              accountKeysFromLookups: response.meta.loadedAddresses ?? null,
            })
          : message.getAccountKeys();
      const walletIndex = findWalletKeyIndex(
        accountKeys.length,
        (index) => accountKeys.get(index),
        walletKey,
      );
      if (walletIndex === -1) return null;
      return computeSwapOutputAtomic(
        response.meta.preBalances[walletIndex],
        response.meta.postBalances[walletIndex],
        response.meta.fee,
      );
    }).pipe(Effect.catch(() => Effect.succeed(null)));
  }

  /**
   * On-chain tx fee (`meta.fee`, incl. priority fee) for a confirmed swap,
   * independent of the wallet's native-SOL delta. Entry-prep swaps spend
   * SOL or USDC to BUY pool tokens, so their native balance always
   * decreases (input and/or fee) — `getConfirmedSwapOutput` rejects that
   * non-positive delta and returns null, which made every prep swap's
   * `feeUsd` null and poisoned entry overhead to NULL on every funded
   * entry. Settlement swaps still use `getConfirmedSwapOutput` (they
   * output SOL, positive delta).
   */
  function getConfirmedSwapFee(
    signature: string,
  ): Effect.Effect<{ feeAtomic: bigint } | null, Error> {
    return Effect.gen(function* () {
      if (!wallet) return null;
      const response = yield* fetchConfirmedTransaction(signature);
      if (!response || !response.meta) return null;
      const fee = response.meta.fee;
      if (!Number.isFinite(fee) || fee < 0) return null;
      return { feeAtomic: BigInt(Math.trunc(fee)) };
    }).pipe(Effect.catch(() => Effect.succeed(null)));
  }

  /**
   * Destination-mint amount actually received by a confirmed swap, from the
   * transaction's balance deltas — NEVER the quote. A confirmed swap can
   * deliver less than `outAmount` up to the executed slippage cap, so
   * recording the quote overstates converted proceeds (and the fee-harvest
   * shortfall identity then understates the real loss). Native SOL uses the
   * wallet's lamport delta (the swap unwraps wSOL), token outputs use the
   * wallet's pre/post token-balance totals. Any unreadable component yields
   * null: the leg keeps its signature and its valuation stays unbooked.
   */
  function getConfirmedSwapTokenOutput(
    signature: string,
    mint: string,
  ): Effect.Effect<bigint | null, never> {
    if (!wallet) return Effect.succeed(null);
    return confirmedSwapTokenOutputEffect({
      fetchTransaction: fetchConfirmedTransaction,
      walletKey: wallet.publicKey,
      signature,
      mint,
    });
  }

  function quoteSwapUSDCForToken(
    outputMint: string,
    amountAtomic: bigint,
  ): Effect.Effect<JsonValue, Error> {
    if (!wallet) return Effect.fail(new AdapterError({ message: "No wallet configured" }));
    return quoteSwap({
      inputMint: USDC_MINT,
      outputMint,
      amountAtomic,
      slippageBps: Math.min(config.maxSwapSlippageBps ?? 50, 50),
    }).pipe(Effect.map((quote) => quote.rawQuote));
  }

  function quoteSwapToken(
    inputMint: string,
    outputMint: string,
    amountAtomic: bigint,
  ): Effect.Effect<JsonValue, Error> {
    return quoteSwap({
      inputMint,
      outputMint,
      amountAtomic,
      slippageBps: Math.min(config.maxSwapSlippageBps ?? 50, 50),
    }).pipe(Effect.map((quote) => quote.rawQuote));
  }

  function executeValidatedQuote(
    quote: SwapQuote,
    onBroadcast?: (signature: string) => Effect.Effect<void, never>,
  ): Effect.Effect<string, Error> {
    return Effect.gen(function* () {
      const prepared = yield* prepareSwap(quote);
      yield* simulateSwap(prepared);
      return yield* submitSwap(
        prepared,
        onBroadcast === undefined
          ? undefined
          : (signature) => onBroadcast(signature).pipe(Effect.catch(() => Effect.void)),
      );
    });
  }

  function swapUSDCForToken(
    outputMint: string,
    amountAtomic: bigint,
    prefetchedQuote?: JsonValue,
  ): Effect.Effect<string, Error> {
    return Effect.gen(function* () {
      if (amountAtomic <= 0n) {
        return yield* Effect.fail(
          new AdapterError({
            message: `Cannot swap USDC for non-positive amount: ${amountAtomic.toString()}`,
          }),
        );
      }
      const rawQuote = prefetchedQuote ?? (yield* quoteSwapUSDCForToken(outputMint, amountAtomic));
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const quote = quotedByRawPayload.get(rawQuote as object);
      if (
        !quote ||
        quote.request.inputMint !== USDC_MINT ||
        quote.request.outputMint !== outputMint ||
        quote.request.amountAtomic !== amountAtomic
      ) {
        return yield* Effect.fail(
          new AdapterError({
            message: `Jupiter quote does not match request: outputMint=${outputMint}, amount=${amountAtomic.toString()}`,
          }),
        );
      }
      return yield* executeValidatedQuote(quote);
    });
  }

  function swapToken(
    inputMint: string,
    outputMint: string,
    amountAtomic: bigint,
    quoteData?: JsonValue,
    onBroadcast?: (signature: string) => Effect.Effect<void, never>,
  ): Effect.Effect<string, Error> {
    return Effect.gen(function* () {
      const rawQuote = quoteData ?? (yield* quoteSwapToken(inputMint, outputMint, amountAtomic));
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const quote = quotedByRawPayload.get(rawQuote as object);
      if (!quote) {
        return yield* Effect.fail(
          new AdapterError({ message: "Validated Jupiter quote is unavailable or stale" }),
        );
      }
      if (
        quote.request.inputMint !== inputMint ||
        quote.request.outputMint !== outputMint ||
        quote.request.amountAtomic !== amountAtomic
      ) {
        return yield* Effect.fail(
          new AdapterError({
            message: `Jupiter quote does not match request: inputMint=${inputMint}, outputMint=${outputMint}, amount=${amountAtomic.toString()}`,
          }),
        );
      }
      return yield* executeValidatedQuote(quote, onBroadcast);
    });
  }
  return {
    quoteSwap,
    prepareSwap,
    simulateSwap,
    submitSwap,
    getSwapStatus,
    getBlockhashExpiryProof,
    getConfirmedSwapTokenOutput,
    quoteSwapToken,

    quoteSwapUSDCForToken: (outputMint: string, amountAtomic: bigint) =>
      quoteSwapUSDCForToken(outputMint, amountAtomic).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `quoteSwapUSDCForToken failed: ${describeError(err)}`,
              cause: err,
            }),
          ),
        ),
      ),

    getConfirmedSwapOutput: (signature) =>
      getConfirmedSwapOutput(signature).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `getConfirmedSwapOutput failed: ${describeError(err)}`,
              cause: err,
            }),
          ),
        ),
      ),
    getConfirmedSwapFee: (signature) =>
      getConfirmedSwapFee(signature).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `getConfirmedSwapFee failed: ${describeError(err)}`,
              cause: err,
            }),
          ),
        ),
      ),

    swapUSDCForToken: (outputMint: string, amountAtomic: bigint, quoteData?: JsonValue) =>
      swapUSDCForToken(outputMint, amountAtomic, quoteData).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `swapUSDCForToken failed: ${describeError(err)}`,
              cause: err,
            }),
          ),
        ),
      ),

    swapToken: (
      inputMint: string,
      outputMint: string,
      amountAtomic: bigint,
      quoteData?: JsonValue,
    ) =>
      swapToken(inputMint, outputMint, amountAtomic, quoteData).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `swapToken failed: ${describeError(err)}`,
              cause: err,
            }),
          ),
        ),
      ),

    swapUSDCForSOL: (minSolThreshold = 0.05, swapAmountUSDC = 1.0) =>
      Effect.gen(function* () {
        const activeWallet = wallet;
        if (!activeWallet) return;

        const lamports = yield* readNativeSolBalance();
        const solBalance = Number(lamports) / 1e9;

        if (solBalance >= minSolThreshold) return;

        logger.info("Low SOL balance — swapping USDC → SOL for gas", {
          solBalance: solBalance.toFixed(4),
          minThreshold: minSolThreshold,
          swapAmountUSDC,
        });

        yield* swapUSDCForToken(SOL_MINT, BigInt(Math.round(swapAmountUSDC * 1e6))).pipe(
          Effect.tap((sig) =>
            Effect.sync(() => {
              if (sig) {
                logger.info("Swapped USDC → SOL for gas", {
                  tx: sig,
                  amountUSDC: swapAmountUSDC,
                });
              }
            }),
          ),
          Effect.catch((err) =>
            Effect.sync(() =>
              logger.warn("USDC → SOL swap failed (non-fatal):", describeError(err)),
            ),
          ),
        );
      }).pipe(Effect.catch(() => Effect.void)),
  };
}
