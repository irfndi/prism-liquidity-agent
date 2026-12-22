import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  PublicKey,
  Transaction,
  VersionedTransaction,
  type ParsedInnerInstruction,
} from "@solana/web3.js";
import { Effect } from "effect";
import { createLogger } from "../../logger.js";
import { jupiterFetch } from "../../jupiter-client.js";
import { failOpenPromise } from "../../promise-seam.js";
import { runJupiterV2ShadowComparison } from "../../jupiter-v2.js";
import { OutboundGuardError, applyVersionedTransactionGuards } from "../../compiled-tx-guards.js";
import {
  computeSwapOutputAtomic,
  confirmedSwapTokenOutputEffect,
  findWalletKeyIndex,
  signedTransactionSignature,
} from "../../swap-output.js";
import {
  verifyRemoteSwapTransaction,
  verifySimulatedInnerInstructions,
  verifySimulatedSwapDeltas,
  type SimulatedInnerGroupLike,
  type SimulatedParsedInfoLike,
} from "../../swap-tx-verify.js";
import { AdapterError, SwapQuoteError, SwapValidationError } from "../../errors.js";
import { SOL_MINT } from "../../constants.js";
import type { PreparedSwap, SwapSimulation, SwapStatus } from "../../services.js";
import { isAmbiguousSendFailure } from "../../adapter-retry.js";
import { TxUnresolvedError } from "../../errors.js";
import { unresolvedOnConfirmFailure } from "../../tx-landing-ports.js";
import { resolveTxGuardConfig } from "../../tx-priority.js";
import {
  HARD_MAX_SWAP_PRICE_IMPACT_BPS,
  HARD_MAX_SWAP_SLIPPAGE_BPS,
  MAX_SWAP_QUOTE_AGE_MS,
  OBJECT_TAG,
  STRING_TAG,
  isNumberValue,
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

type QuoteRouteStep = { readonly inputMint: string; readonly outputMint: string };

function sdkPubkeyToString(value: PublicKey | string): string | null {
  if (value instanceof PublicKey) return value.toBase58();
  if (Object.prototype.toString.call(value) === "[object String]") {
    // SAFETY: the String tag guard establishes the string branch of the union.
    return value as string;
  }
  return null;
}

// oxlint-disable-next-line complexity -- per-field parsed-info projection from the RPC JSON payload.
function parsedInfoFromJson(value: JsonValue | undefined): SimulatedParsedInfoLike | undefined {
  if (!isObject(value)) return undefined;
  const tokenAmountRaw = value.tokenAmount;
  const lamportsRaw = value.lamports;
  return {
    source: isStringValue(value.source) ? value.source : undefined,
    destination: isStringValue(value.destination) ? value.destination : undefined,
    mint: isStringValue(value.mint) ? value.mint : undefined,
    authority: isStringValue(value.authority) ? value.authority : undefined,
    account: isStringValue(value.account)
      ? value.account
      : isStringValue(value.newAccount)
        ? value.newAccount
        : undefined,
    newAccount: isStringValue(value.newAccount) ? value.newAccount : undefined,
    delegate: isStringValue(value.delegate) ? value.delegate : undefined,
    owner: isStringValue(value.owner) ? value.owner : undefined,
    amount: isStringValue(value.amount) ? value.amount : undefined,
    lamports: isNumberValue(lamportsRaw) || isStringValue(lamportsRaw) ? lamportsRaw : undefined,
    tokenAmount:
      isObject(tokenAmountRaw) && isStringValue(tokenAmountRaw.amount)
        ? { amount: tokenAmountRaw.amount }
        : undefined,
  };
}

// oxlint-disable-next-line complexity -- per-type parsed account-order synthesis (SDK drops parsed accounts).
function accountsFromParsedInfo(
  type: string | undefined,
  info: SimulatedParsedInfoLike | undefined,
): ReadonlyArray<string> {
  if (info === undefined) return [];
  const one = (
    ...keys: ReadonlyArray<
      | "source"
      | "destination"
      | "mint"
      | "authority"
      | "account"
      | "newAccount"
      | "delegate"
      | "owner"
    >
  ): string[] => {
    for (const key of keys) {
      const value = info[key];
      if (isStringValue(value)) return [value];
    }
    return [];
  };
  switch (type) {
    case "transfer":
      return [...one("source"), ...one("destination"), ...one("authority", "owner")];
    case "transferChecked":
      return [
        ...one("source"),
        ...one("mint"),
        ...one("destination"),
        ...one("authority", "owner"),
      ];
    case "closeAccount":
      return [...one("account"), ...one("destination"), ...one("owner", "authority")];
    case "initializeAccount":
      return [...one("account"), ...one("mint"), ...one("owner")];
    case "initializeAccount2":
    case "initializeAccount3":
      return [...one("account"), ...one("mint")];
    case "syncNative":
      return one("account");
    case "approve":
      return [...one("source"), ...one("delegate"), ...one("owner", "authority")];
    case "approveChecked":
      return [...one("source"), ...one("mint"), ...one("delegate"), ...one("owner", "authority")];
    case "burn":
    case "burnChecked":
      return [...one("account"), ...one("mint"), ...one("owner", "authority")];
    case "createAccount":
      return [...one("source"), ...one("account", "newAccount")];
    default:
      return [
        ...one("account"),
        ...one("source"),
        ...one("destination"),
        ...one("authority"),
        ...one("owner"),
      ];
  }
}

/**
 * Normalize simulated inner instructions into the verifier's structural
 * shape. The SDK coerces program/account fields to `PublicKey` and drops
 * the raw `accounts` array on parsed instructions (superstruct shape), so
 * parsed accounts are synthesized from the parsed info fields instead.
 * Returns null when the payload is absent so the caller fails closed
 * instead of skipping inner-instruction checks.
 */
// oxlint-disable-next-line complexity -- group/instruction payload normalization branches.
function normalizeSimulatedInnerGroups(
  groups: ReadonlyArray<ParsedInnerInstruction> | null | undefined,
): SimulatedInnerGroupLike[] | null {
  if (groups === null || groups === undefined) return null;
  const normalized: SimulatedInnerGroupLike[] = [];
  for (const group of groups) {
    const instructions: SimulatedInnerGroupLike["instructions"][number][] = [];
    for (const instruction of group.instructions) {
      const programId = sdkPubkeyToString(instruction.programId);
      if (programId === null) return null;
      if ("parsed" in instruction) {
        // SAFETY: RPC parsed payloads are plain JSON; fields are revalidated below.
        const parsedRaw = instruction.parsed as JsonValue | undefined;
        if (!isObject(parsedRaw)) return null;
        const type = isStringValue(parsedRaw.type) ? parsedRaw.type : undefined;
        const info = parsedInfoFromJson(parsedRaw.info);
        instructions.push({
          programId,
          accounts: accountsFromParsedInfo(type, info),
          parsed: { type, info },
        });
        continue;
      }
      const accounts = instruction.accounts.map((account) => sdkPubkeyToString(account) ?? "");
      instructions.push({ programId, accounts, data: instruction.data });
    }
    normalized.push({ index: group.index, instructions });
  }
  return normalized;
}

export type SwapsRuntime = Pick<
  AdapterApi,
  | "quoteSwap"
  | "prepareSwap"
  | "simulateSwap"
  | "submitSwap"
  | "getSwapStatus"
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
    const priceImpactPct = isStringValue(payload.priceImpactPct)
      ? Number(payload.priceImpactPct)
      : Number.NaN;
    return priceImpactPct * 10_000;
  }

  function validateQuotePriceImpact(
    priceImpactBps: number,
  ): Effect.Effect<void, SwapValidationError> {
    const configuredImpactCap = Math.min(
      config.maxSwapPriceImpactBps ?? HARD_MAX_SWAP_PRICE_IMPACT_BPS,
      HARD_MAX_SWAP_PRICE_IMPACT_BPS,
    );
    if (
      !Number.isFinite(priceImpactBps) ||
      priceImpactBps < 0 ||
      priceImpactBps > configuredImpactCap
    ) {
      return Effect.fail(
        swapValidationError(
          "quote",
          "price_impact_exceeded",
          `Swap price impact exceeds ${configuredImpactCap}bps`,
        ),
      );
    }
    return Effect.void;
  }

  function parseQuoteRoute(payload: JsonObject) {
    if (!Array.isArray(payload.routePlan) || payload.routePlan.length === 0) {
      return Effect.fail(
        swapValidationError("quote", "route_mismatch", "Jupiter quote returned no usable route"),
      );
    }
    const route: QuoteRouteStep[] = [];
    for (const step of payload.routePlan) {
      if (!isObject(step) || !isObject(step.swapInfo)) {
        return Effect.fail(
          swapValidationError("quote", "malformed_payload", "Jupiter route step is malformed"),
        );
      }
      const routeInputMint = step.swapInfo.inputMint;
      const routeOutputMint = step.swapInfo.outputMint;
      if (!isStringValue(routeInputMint) || !isStringValue(routeOutputMint)) {
        return Effect.fail(
          swapValidationError("quote", "malformed_payload", "Jupiter route mints are malformed"),
        );
      }
      route.push({ inputMint: routeInputMint, outputMint: routeOutputMint });
    }
    return Effect.succeed(route);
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
  ): Effect.Effect<SwapQuote, SwapValidationError> {
    return Effect.gen(function* () {
      if (!isObject(payload)) {
        return yield* Effect.fail(
          swapValidationError("quote", "malformed_payload", "Jupiter quote is not an object"),
        );
      }
      yield* validateQuoteMatchesRequest(request, payload);
      yield* validateQuoteSlippage(request, payload);
      const priceImpactBps = parseQuotePriceImpactBps(payload);
      yield* validateQuotePriceImpact(priceImpactBps);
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
      yield* validateQuoteRouteContinuity(request, route);
      return {
        request,
        outAmountAtomic,
        minimumOutAmountAtomic,
        priceImpactBps,
        quotedAt,
        route,
        rawQuote: payload,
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
      const response = yield* Effect.tryPromise({
        try: () =>
          jupiterFetch(
            `https://api.jup.ag/swap/v1/quote?inputMint=${encodeURIComponent(request.inputMint)}&outputMint=${encodeURIComponent(request.outputMint)}&amount=${request.amountAtomic.toString()}&slippageBps=${request.slippageBps}&asLegacyTransaction=false`,
            { headers: jupiterHeaders(), signal: AbortSignal.timeout(10_000) },
            request.jupiterLane === "advisory" ? "advisory" : "execution",
          ),
        // Preserve the transport text on the message: the default
        // tryPromise wrapper ("An error occurred in Effect.tryPromise")
        // hid `fetch failed`/`aborted` from settlement retry
        // classification, terminalizing an unexpired job.
        catch: (cause) =>
          new SwapQuoteError({
            message: `Jupiter quote request failed: ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
            cause,
          }),
      });
      if (!response.ok) {
        const errorCode = yield* failOpenPromise(
          "jupiter.quote-error-detail",
          () => readJupiterQuoteErrorDetail(response),
          () => null,
        );
        return yield* Effect.fail(quoteFailure(response.status, errorCode));
      }
      const payload = yield* Effect.tryPromise(() =>
        // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
        response.json().then((body) => body as JsonValue),
      );
      const quote = yield* validateQuotePayload(request, payload, Date.now());
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      quotedByRawPayload.set(quote.rawQuote as object, quote);
      // Observational V2 shadow A/B (default off): detached, advisory-lane,
      // never signs/submits and never alters the v1 quote path.
      if (config.jupiterSwapV2Mode === "shadow" && wallet && !shadowProbeInFlight) {
        shadowProbeInFlight = true;
        const shadowWallet = wallet;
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
    swapMints: { readonly inputMint: string; readonly outputMint: string },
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
        legacyError = err instanceof Error ? err : new Error(String(err));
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
        applyLegacyTransactionGuards(legacy, false, true);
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
          const infoResult = yield* Effect.result(rpcCall((conn) => conn.getAccountInfo(tableKey)));
          if (infoResult._tag === "Failure") {
            return yield* Effect.fail(
              swapValidationError(
                "prepare",
                "malformed_payload",
                `Jupiter swap address lookup table ${tableKey.toBase58()} could not be resolved`,
                infoResult.failure,
              ),
            );
          }
          const info = infoResult.success;
          if (info === null || !info.owner.equals(AddressLookupTableProgram.programId)) {
            return yield* Effect.fail(
              swapValidationError(
                "prepare",
                "malformed_payload",
                `Jupiter swap address lookup table ${tableKey.toBase58()} could not be resolved`,
              ),
            );
          }
          let addresses: ReadonlyArray<string>;
          try {
            addresses = AddressLookupTableAccount.deserialize(info.data).addresses.map((address) =>
              address.toBase58(),
            );
          } catch (cause) {
            return yield* Effect.fail(
              swapValidationError(
                "prepare",
                "malformed_payload",
                `Jupiter swap address lookup table ${tableKey.toBase58()} could not be decoded`,
                cause,
              ),
            );
          }
          lookupTables.set(tableKey.toBase58(), addresses);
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
      const guardedVersioned = yield* Effect.try({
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
      yield* validateQuotePayload(quote.request, quote.rawQuote, quote.quotedAt);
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
      const signed = yield* decodeAndSignSwapTransaction(payload.swapTransaction, {
        inputMint: quote.request.inputMint,
        outputMint: quote.request.outputMint,
      });
      const lastValidBlockHeight = parsePositiveIntegerField(payload.lastValidBlockHeight);
      const preparedAt = Date.now();
      prunePreparedState(preparedAt);
      preparedTransactions.set(signed.transactionBase64, preparedAt);
      trimOldestCacheEntries(preparedTransactions, 5000);
      return {
        quote,
        ...signed,
        preparedAt,
        ...(lastValidBlockHeight !== undefined ? { lastValidBlockHeight } : undefined),
      };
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
        return yield* Effect.fail(
          swapValidationError(
            "simulate",
            "simulation_failed",
            "Swap simulation failed",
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
      // Inner instructions are the simulation evidence standard Solana RPC
      // actually returns (pre/post token balances are not part of the
      // simulateTransaction response), so they are mandatory here: decode
      // every CPI the simulation executed and bound wallet-token movement
      // to the quoted input. Absent/malformed inner instructions fail
      // closed rather than submitting unverified.
      const innerGroups = normalizeSimulatedInnerGroups(simulation.value.innerInstructions ?? null);
      if (innerGroups === null) {
        return yield* Effect.fail(
          swapValidationError(
            "simulate",
            "simulation_failed",
            "Swap simulation did not return inner instructions for verification",
          ),
        );
      }
      const innerCheck = verifySimulatedInnerInstructions({
        walletAddress: activeWallet.publicKey.toBase58(),
        inputMint: prepared.quote.request.inputMint,
        outputMint: prepared.quote.request.outputMint,
        expectedInputAtomic: prepared.quote.request.amountAtomic,
        minimumOutAmountAtomic: prepared.quote.minimumOutAmountAtomic,
        groups: innerGroups,
      });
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
        const txErrorTag = Object.prototype.toString.call(txError);
        // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
        const message =
          txErrorTag === STRING_TAG
            ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
              // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
              (txError as string)
            : // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
              txErrorTag === OBJECT_TAG && "message" in (txError as object)
              ? // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                String((txError as { message: unknown }).message)
              : // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
                String(txError as unknown);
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
        case "processed":
        case null:
        case undefined:
          return { state: "processed", error: null };
      }
      return { state: "processed", error: null };
    });
  }

  function fetchConfirmedTransaction(signature: string) {
    return rpcCall((conn) =>
      conn.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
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

  function executeValidatedQuote(quote: SwapQuote): Effect.Effect<string, Error> {
    return Effect.gen(function* () {
      const prepared = yield* prepareSwap(quote);
      yield* simulateSwap(prepared);
      return yield* submitSwap(prepared);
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
      return yield* executeValidatedQuote(quote);
    });
  }
  return {
    quoteSwap,
    prepareSwap,
    simulateSwap,
    submitSwap,
    getSwapStatus,
    getConfirmedSwapTokenOutput,
    quoteSwapToken,

    quoteSwapUSDCForToken: (outputMint: string, amountAtomic: bigint) =>
      quoteSwapUSDCForToken(outputMint, amountAtomic).pipe(
        Effect.catch((err) =>
          Effect.fail(
            new AdapterError({
              message: `quoteSwapUSDCForToken failed: ${String(err)}`,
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
              message: `getConfirmedSwapOutput failed: ${String(err)}`,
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
              message: `getConfirmedSwapFee failed: ${String(err)}`,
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
              message: `swapUSDCForToken failed: ${String(err)}`,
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
              message: `swapToken failed: ${String(err)}`,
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
            Effect.sync(() => logger.warn("USDC → SOL swap failed (non-fatal):", String(err))),
          ),
        );
      }).pipe(Effect.catch(() => Effect.void)),
  };
}
