import * as Effect from "effect/Effect";
import { chaosDrillPoint } from "../chaos-drill.js";
import { randomUUID } from "crypto";
import {
  HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS,
  HARD_MAX_SWAP_PRICE_IMPACT_BPS,
  SOL_MINT,
} from "../constants.js";
import { isPriceImpactExceededError, TxUnresolvedError } from "../errors.js";
import { createLogger } from "../logger.js";
import type { SwapQuote } from "../services.js";
import { venueById, type VenueDescriptor, type VenueQuote } from "../venue.js";
import type { SettlementJobRecord } from "../types.js";
import { nextSettlementRetryAt } from "./safety-pauses.js";
import {
  atomicUsd,
  buildConfirmedSettlement,
  buildSettlementRemainderJob,
  clampSettlementToWalletBalance,
  dustSettlementRecord,
  earlySettlementResult,
  isSkippableSettlementJob,
  persistenceFailedJob,
  reconciliationJob,
  requireSettlementSwapOps,
  resolveBroadcastSettlement,
  retryableJob,
  retryableJobFailSafe,
  retryPendingChunkRemainder,
  type SettlementProcessorInput,
  type SettlementSwapOps,
} from "./settlement-retry.js";
import { evaluateShortfallBlocksKernel } from "../cycle/blood-exit-pipeline.js";
import { resolveDyadicSaleProbeKernel } from "../blood-ops-market-guards-kernels.js";
import { evaluateSettlementProbePlanKernel } from "../blood-probe-kernels.js";
import { failOpenPromise } from "../promise-seam.js";

const logger = createLogger("autonomous-runtime");

/**
 * Settlement-job claim lease (#615): how long one worker owns a job's
 * quote→submit path before another worker may steal the claim. Long enough
 * to cover quote+simulate+submit comfortably; a crashed worker's job becomes
 * reclaimable at expiry without operator action, and the pre-submit fence
 * revalidation renews the lease right before broadcast.
 */
const SETTLEMENT_JOB_CLAIM_LEASE_MS = 300_000;

/** Sentinel: this worker lost its settlement claim before broadcast. */
class SettlementClaimLostError extends Error {
  constructor(jobId: string) {
    super(`settlement claim lost before submit for job ${jobId}`);
    this.name = "SettlementClaimLostError";
  }
}

/**
 * Takes (or, for the claim owner, renews) the job's atomic claim. Partial
 * DbApi doubles without the claim method keep the legacy unclaimed path
 * (true); DbLive always provides it. A DB failure reads false — fail-closed:
 * never quote/submit a job whose ownership cannot be proven this cycle.
 */
function claimSettlementJobOnce(
  input: SettlementProcessorInput,
  jobId: string,
  owner: string,
): Effect.Effect<boolean, never> {
  const claim = input.db.claimSettlementJob;
  if (!claim) return Effect.succeed(true);
  return claim({
    id: jobId,
    owner,
    now: input.now,
    leaseExpiresAt: input.now + SETTLEMENT_JOB_CLAIM_LEASE_MS,
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn(
          "[settlement-claim-failed] settlement job claim could not be taken; skipped this cycle",
          {
            jobId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return false;
      }),
    ),
  );
}

/** Fenced claim release; never fails the processing it cleans up after. */
function releaseSettlementJobClaimQuietly(
  input: SettlementProcessorInput,
  jobId: string,
  owner: string,
): Effect.Effect<void, never> {
  const release = input.db.releaseSettlementJobClaim;
  if (!release) return Effect.void;
  return release({ id: jobId, owner }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn(
          "[settlement-claim-release-failed] settlement job claim release failed; lease expiry will reclaim it",
          {
            jobId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }),
    ),
  );
}

/**
 * Quoted shortfall of a settlement sale vs the input leg's spot value, as a
 * fraction (0.157 = the 2026-12-14 WEIGHTS field case: $29.73 spot quoted
 * $25.06). Jupiter's own `priceImpactBps` is NOT this number — the adapter
 * already caps reported impact at 100bps, yet the field sale shorted 15.7%
 * vs the token-price spot (Jupiter's route mid ≠ price-API spot on thin
 * books), so the guard compares quoted SOL out against spot directly.
 * An unpriceable leg (spot ≤ 0) or degenerate inputs read 0 — the guard is
 * blind there and the caller fails open to the plain full sale.
 */
export function settlementQuoteShortfallPct(input: {
  readonly amountAtomic: bigint;
  readonly decimals: number;
  readonly inputPriceUsd: number;
  readonly outAmountAtomic: bigint;
  readonly solPriceUsd: number;
}): number {
  if (!(input.inputPriceUsd > 0) || !(input.solPriceUsd > 0)) return 0;
  const spotUsd = atomicUsd(input.amountAtomic, input.decimals, input.inputPriceUsd);
  if (!(spotUsd > 0) || !Number.isFinite(spotUsd)) return 0;
  const quotedUsd = atomicUsd(input.outAmountAtomic, 9, input.solPriceUsd);
  if (!Number.isFinite(quotedUsd)) return 0;
  return Math.max(0, (spotUsd - quotedUsd) / spotUsd);
}

/** USD scale for the integer guard: 1e-12 USD units (docs/money-float-audit.md). */
const USD_FIXED_SCALE = 1_000_000_000_000;

/** Atomic amount at a quantized price, as integer USD (1e-12 USD units). Null
 *  when priceable inputs are missing — the guard is then blind (fail open). */
function atomicFixedUsd(amountAtomic: bigint, decimals: number, priceUsd: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 24) return null;
  if (!(priceUsd > 0) || !Number.isFinite(priceUsd)) return null;
  const priceFixed = BigInt(Math.round(priceUsd * USD_FIXED_SCALE));
  if (priceFixed <= 0n) return null;
  const scale = 10n ** BigInt(decimals);
  return (amountAtomic * priceFixed + scale / 2n) / scale;
}

/**
 * Quantized integer USD legs (1e-12 USD units) the settlement impact guard
 * compares: spot from the input leg at its spot price, quoted from the probe's
 * SOL output. Each leg is null when unpriceable (the guard is then blind and
 * fails open). Exported as the oracle for the Blood parity fixture so the
 * quantization has one implementation.
 */
export interface SettlementLegsFixedUsd {
  readonly spot: bigint | null;
  readonly quoted: bigint | null;
}

export function settlementLegsFixedUsd(input: {
  readonly amountAtomic: bigint;
  readonly decimals: number;
  readonly inputPriceUsd: number;
  readonly outAmountAtomic: bigint;
  readonly solPriceUsd: number;
}): SettlementLegsFixedUsd {
  return {
    spot: atomicFixedUsd(input.amountAtomic, input.decimals, input.inputPriceUsd),
    quoted: atomicFixedUsd(input.outAmountAtomic, 9, input.solPriceUsd),
  };
}

/** Quantized legs derived from a venue exit quote (same oracle, venue seam). */
function settlementVenueQuoteLegs(input: {
  readonly amountAtomic: bigint;
  readonly decimals: number;
  readonly inputPriceUsd: number;
  readonly quote: VenueQuote;
}): SettlementLegsFixedUsd {
  return settlementLegsFixedUsd({
    amountAtomic: input.amountAtomic,
    decimals: input.decimals,
    inputPriceUsd: input.inputPriceUsd,
    outAmountAtomic: input.quote.outputAmountAtomic,
    solPriceUsd: input.quote.outputPriceUsd ?? 0,
  });
}

/** Guard threshold in percent, or null when the guard is off for this caller. */
function settlementImpactThresholdPct(input: SettlementProcessorInput): number | null {
  const raw = input.settlementMaxImpactPct;
  if (raw === undefined || !Number.isFinite(raw)) return null;
  return Math.min(100, Math.max(0, raw));
}

interface SettlementSaleProbe {
  readonly chunkAtomic: bigint;
  readonly remainderAtomic: bigint;
  readonly quote: SwapQuote;
  readonly venueQuote: VenueQuote<SwapQuote>;
  readonly partial: boolean;
}

type QuoteAttempt = { readonly quote: VenueQuote<SwapQuote> } | { readonly error: Error };

interface SettlementQuoteStats {
  readonly errors: Error[];
  successCount: number;
}

interface SettlementQuoteContext {
  readonly ops: SettlementSwapOps;
  readonly job: SettlementJobRecord;
  readonly venue: VenueDescriptor;
  readonly inputDecimals: number;
  readonly inputPriceUsd: number;
  readonly solPriceUsd: number;
  readonly exitSettlementMaxImpactBps?: number | undefined;
  readonly stats: SettlementQuoteStats;
}

function makeSettlementQuoter(
  context: SettlementQuoteContext,
): (amountAtomic: bigint, slippageBps: number) => Effect.Effect<QuoteAttempt, never> {
  const {
    ops,
    job,
    venue,
    inputDecimals,
    inputPriceUsd,
    solPriceUsd,
    exitSettlementMaxImpactBps,
    stats,
  } = context;
  return (amountAtomic, slippageBps) =>
    venue
      .quoteExit(
        { quoteSwap: ops.quoteSwap },
        {
          inputMint: job.tokenMint,
          outputMint: SOL_MINT,
          inputAmountAtomic: amountAtomic,
          inputDecimals,
          outputDecimals: 9,
          inputPriceUsd,
          outputPriceUsd: solPriceUsd,
          slippageBps,
          ...(exitSettlementMaxImpactBps !== undefined
            ? { exitSettlementMaxImpactBps }
            : undefined),
        },
      )
      .pipe(
        Effect.map((quote): QuoteAttempt => {
          stats.successCount += 1;
          return { quote };
        }),
        Effect.catch((error): Effect.Effect<QuoteAttempt, never> => {
          const normalized = error instanceof Error ? error : new Error(String(error));
          stats.errors.push(normalized);
          return Effect.succeed({ error: normalized });
        }),
      );
}

/**
 * Resolves WHICH amount of a settlement sale to submit this cycle. With the
 * guard on and a priceable spot leg: quote the full amount; while its
 * shortfall exceeds the cap, probe dyadic prefixes (½, ¼, ⅛ — at most three
 * extra quotes) and take the largest within the cap. A probe whose quote
 * FAILS (e.g. the adapter's reported-impact cap on the full size) counts as
 * breaching and steps down. If even the ⅛ floor breaches, its quote is used
 * anyway (dust floor: progress every cycle, bounded by the job expiry)
 * rather than stranding the tokens. When every quote fails, the last error
 * propagates (the caller maps it to the existing retryable semantics — a
 * pinned fail-closed on unquotable sizes, amounts untouched).
 */
type DyadicProbeOutcome = "failed" | "breaching" | "withinCap";

interface DyadicProbeAttempt<T> {
  readonly chunkAtomic: bigint;
  readonly outcome: DyadicProbeOutcome;
  readonly value: T | null;
}

/**
 * Full-size resolution: the sale settles at full amount when the spot guard
 * is off/blind and the full quote succeeds, or when the guard is active and
 * the full quote is within the cap. Returns null when a full quote exists only
 * as a breaching/failing attempt and dyadic probes must run; `initialError`
 * carries the full attempt's error for that path.
 *
 * Even with the spot guard off/blind, a full-size quote refused by the
 * adapter's 100 bps price-impact cap steps down to the standard dyadic
 * prefixes (1/2, 1/4, 1/8) before failing or escalating to a bounded unwind
 * cap — a smaller quotable chunk within 100 bps is strictly better than
 * failing or paying a wider impact on the full size. Non-impact failures
 * (RPC/malformed/verification) keep fail-fast semantics when the guard is
 * off/blind.
 */
interface FullSizeProbeResolution {
  readonly probe: SettlementSaleProbe | null;
  readonly initialError: Error | null;
  readonly mustFail: boolean;
}

function spotGuardActive(threshold: number | null, inputPriceUsd: number): boolean {
  return threshold !== null && threshold < 100 && inputPriceUsd > 0;
}

function fullSizeSaleProbe(
  threshold: number | null,
  inputPriceUsd: number,
  amountAtomic: bigint,
  full: QuoteAttempt,
  blocks: (chunkAtomic: bigint, quote: VenueQuote<SwapQuote>) => Effect.Effect<boolean, never>,
): Effect.Effect<FullSizeProbeResolution, never> {
  return Effect.gen(function* () {
    if (!spotGuardActive(threshold, inputPriceUsd)) {
      if ("error" in full) {
        return {
          probe: null,
          initialError: full.error,
          mustFail: !isPriceImpactExceededError(full.error),
        };
      }
      return {
        probe: {
          chunkAtomic: amountAtomic,
          remainderAtomic: 0n,
          quote: full.quote.swap,
          venueQuote: full.quote,
          partial: false,
        },
        initialError: null,
        mustFail: false,
      };
    }
    if ("quote" in full && !(yield* blocks(amountAtomic, full.quote))) {
      return {
        probe: {
          chunkAtomic: amountAtomic,
          remainderAtomic: 0n,
          quote: full.quote.swap,
          venueQuote: full.quote,
          partial: false,
        },
        initialError: null,
        mustFail: false,
      };
    }
    return {
      probe: null,
      initialError: "error" in full ? full.error : null,
      mustFail: false,
    };
  });
}

/** Dyadic prefix probes (½, ¼, ⅛): largest within-cap chunk, else the
 *  smallest breaching-but-quotable probe as the dust floor, else fail. */
// oxlint-disable-next-line complexity -- dyadic probe loop + blood selection + fail-closed handling.
function dyadicSaleProbe(
  input: SettlementProcessorInput,
  quoteAt: (amountAtomic: bigint, slippageBps: number) => Effect.Effect<QuoteAttempt, never>,
  amountAtomic: bigint,
  initialError: Error | null,
  blocks: (chunkAtomic: bigint, quote: VenueQuote<SwapQuote>) => Effect.Effect<boolean, never>,
): Effect.Effect<DyadicSaleProbeOutcome, never> {
  // oxlint-disable-next-line complexity -- dyadic probe loop + blood selection + fail-closed handling.
  return Effect.gen(function* () {
    let lastError: Error | null = initialError;
    const attempts: Array<DyadicProbeAttempt<SettlementSaleProbe>> = [];
    const plan = yield* failOpenPromise(
      "settlement.probePlan",
      () => evaluateSettlementProbePlanKernel(amountAtomic, {}),
      () => null,
    );
    if (plan === null) {
      logger.warn(
        "[settlement-impact-chunk] Blood probe plan unavailable; failing sale attempt closed",
      );
      return { kind: "failed", error: new Error("settlement probe kernel unavailable") };
    }
    for (const entry of plan) {
      const chunkAtomic = entry.chunkAtomic;
      const attempt = yield* quoteAt(chunkAtomic, input.maxSwapSlippageBps);
      if ("error" in attempt) {
        lastError = attempt.error;
        attempts.push({ chunkAtomic, outcome: "failed", value: null });
        continue;
      }
      const probe: SettlementSaleProbe = {
        chunkAtomic,
        remainderAtomic: entry.remainderAtomic,
        quote: attempt.quote.swap,
        venueQuote: attempt.quote,
        partial: true,
      };
      if (!(yield* blocks(chunkAtomic, attempt.quote))) {
        attempts.push({ chunkAtomic, outcome: "withinCap", value: probe });
        break;
      }
      // Breaching but quotable: remembered as the dust-floor candidate (the
      // smallest one wins because later breaching attempts overwrite).
      attempts.push({ chunkAtomic, outcome: "breaching", value: probe });
    }
    const outcomeCode = (outcome: DyadicProbeAttempt<SettlementSaleProbe>["outcome"]): 0 | 1 | 2 =>
      outcome === "withinCap" ? 2 : outcome === "breaching" ? 1 : 0;
    const numericAttempts: Array<{ readonly chunk: number; readonly outcome: 0 | 1 | 2 }> = [];
    let chunksRepresentable = true;
    for (const attempt of attempts) {
      if (attempt.chunkAtomic < 0n || attempt.chunkAtomic > BigInt(Number.MAX_SAFE_INTEGER)) {
        chunksRepresentable = false;
        break;
      }
      numericAttempts.push({
        chunk: Number(attempt.chunkAtomic),
        outcome: outcomeCode(attempt.outcome),
      });
    }
    const selectedChunk = chunksRepresentable
      ? yield* failOpenPromise(
          "settlement.dyadic-probe-blood",
          () => resolveDyadicSaleProbeKernel(numericAttempts, null),
          () => null,
        )
      : null;
    const chosen =
      selectedChunk === null
        ? null
        : (attempts.find((attempt) => attempt.chunkAtomic === BigInt(selectedChunk))?.value ??
          null);
    if (chosen !== null) return { kind: "probe", probe: chosen };
    return { kind: "failed", error: lastError ?? new Error("Settlement sale quote failed") };
  });
}

type DyadicSaleProbeOutcome =
  | { readonly kind: "probe"; readonly probe: SettlementSaleProbe }
  | { readonly kind: "failed"; readonly error: Error };

type SettlementSaleAttemptOutcome =
  | { readonly kind: "probe"; readonly probe: SettlementSaleProbe }
  | {
      readonly kind: "failed";
      readonly error: Error;
      readonly quoteErrors: ReadonlyArray<Error>;
      readonly quoteSuccessCount: number;
    };

/**
 * Effective bounded unwind cap for post-close exit settlement, or null when
 * the operator did not opt in above the standard 100 bps swap hard cap.
 * Values are clamped to HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS (500).
 */
function settlementExitUnwindCapBps(input: SettlementProcessorInput): number | null {
  const raw = input.exitSettlementMaxImpactBps;
  if (raw === undefined || !Number.isFinite(raw)) return null;
  const bounded = Math.min(Math.floor(raw), HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS);
  return bounded > HARD_MAX_SWAP_PRICE_IMPACT_BPS ? bounded : null;
}

function resolveSettlementSaleChunk(
  input: SettlementProcessorInput,
  ops: SettlementSwapOps,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  solPriceUsd: number,
  inputDecimals: number,
  inputPriceUsd: number,
  exitSettlementMaxImpactBps?: number,
): Effect.Effect<SettlementSaleAttemptOutcome, never> {
  return Effect.gen(function* () {
    const threshold = settlementImpactThresholdPct(input);
    const guardActive = spotGuardActive(threshold, inputPriceUsd);
    const maxBps = Math.round((threshold ?? 0) * 100);
    const venue = venueById(input.venue ?? "meteora-dlmm");
    const stats: SettlementQuoteStats = { errors: [], successCount: 0 };
    const quoteAt = makeSettlementQuoter({
      ops,
      job,
      venue,
      inputDecimals,
      inputPriceUsd,
      solPriceUsd,
      ...(exitSettlementMaxImpactBps !== undefined ? { exitSettlementMaxImpactBps } : undefined),
      stats,
    });
    const blocks = (
      chunkAtomic: bigint,
      quote: VenueQuote<SwapQuote>,
    ): Effect.Effect<boolean, never> => {
      // Spot guard off/blind: any quotable prefix within the 100 bps cap wins.
      if (!guardActive) return Effect.succeed(false);
      const legs = settlementVenueQuoteLegs({
        amountAtomic: chunkAtomic,
        decimals: inputDecimals,
        inputPriceUsd,
        quote,
      });
      return failOpenPromise(
        "settlement.shortfallBlocks",
        () =>
          evaluateShortfallBlocksKernel(
            { spot: legs.spot, quoted: legs.quoted, maxBps },
            { pool: job.poolAddress },
          ),
        () => true,
      );
    };
    const full = yield* quoteAt(amountAtomic, input.maxSwapSlippageBps);
    const resolved = yield* fullSizeSaleProbe(threshold, inputPriceUsd, amountAtomic, full, blocks);
    if (resolved.probe !== null) return { kind: "probe", probe: resolved.probe };
    if (resolved.mustFail) {
      return {
        kind: "failed",
        error: resolved.initialError ?? new Error("Settlement sale quote failed"),
        quoteErrors: [...stats.errors],
        quoteSuccessCount: stats.successCount,
      };
    }
    const dyadic = yield* dyadicSaleProbe(
      input,
      quoteAt,
      amountAtomic,
      resolved.initialError,
      blocks,
    );
    if (dyadic.kind === "probe") return dyadic;
    return {
      kind: "failed",
      error: dyadic.error,
      quoteErrors: [...stats.errors],
      quoteSuccessCount: stats.successCount,
    };
  });
}

/**
 * Standard 100 bps settlement sale resolution with the fallback-only bounded
 * exit unwind: ONLY when the operator configured `exitSettlementMaxImpactBps`
 * above 100 bps AND every standard 100 bps full + dyadic quote attempt failed
 * with a confirmed price-impact refusal (no quote succeeded, and no RPC,
 * malformed-payload or verification error occurred) does it retry the same
 * resolution once under the bounded unwind cap. The spot-shortfall guard and
 * dyadic 1/2, 1/4, 1/8 probe plan still run under the unwind cap, so it picks
 * the largest acceptable chunk (or the 1/8 dust floor).
 */
function resolveSettlementSaleChunkWithUnwind(
  input: SettlementProcessorInput,
  ops: SettlementSwapOps,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  solPriceUsd: number,
  inputDecimals: number,
  inputPriceUsd: number,
): Effect.Effect<SettlementSaleProbe, Error> {
  return Effect.gen(function* () {
    const standard = yield* resolveSettlementSaleChunk(
      input,
      ops,
      job,
      amountAtomic,
      solPriceUsd,
      inputDecimals,
      inputPriceUsd,
    );
    if (standard.kind === "probe") return standard.probe;
    const unwindCapBps = settlementExitUnwindCapBps(input);
    if (
      unwindCapBps === null ||
      standard.quoteSuccessCount > 0 ||
      standard.quoteErrors.length === 0 ||
      !isPriceImpactExceededError(standard.error) ||
      !standard.quoteErrors.every(isPriceImpactExceededError)
    ) {
      return yield* Effect.fail(standard.error);
    }
    logger.warn(
      "[settlement-exit-impact-unwind] standard 100bps settlement sale failed with price_impact_exceeded; retrying under bounded exit unwind cap",
      {
        jobId: job.id,
        mint: job.tokenMint,
        unwindCapBps,
        quoteAttempts: standard.quoteErrors.length,
      },
    );
    const unwind = yield* resolveSettlementSaleChunk(
      input,
      ops,
      job,
      amountAtomic,
      solPriceUsd,
      inputDecimals,
      inputPriceUsd,
      unwindCapBps,
    );
    if (unwind.kind === "probe") {
      logger.warn("[settlement-exit-impact-unwind] bounded exit settlement unwind succeeded", {
        jobId: job.id,
        mint: job.tokenMint,
        unwindCapBps,
        chunkAtomic: unwind.probe.chunkAtomic.toString(),
        reportedImpactBps: unwind.probe.quote.priceImpactBps,
      });
      return unwind.probe;
    }
    logger.warn("[settlement-exit-impact-unwind] bounded exit settlement unwind failed", {
      jobId: job.id,
      mint: job.tokenMint,
      unwindCapBps,
      error: unwind.error.message,
    });
    return yield* Effect.fail(unwind.error);
  });
}

/**
 * Queues the unsold remainder of a chunked impact-guarded sale as a fresh
 * pending job on the same position/expiry, to be re-probed next cycle. Saved
 * only AFTER the chunk's confirmed output delta is known, so a broadcast
 * failure path never double-queues amounts. Returns false when persistence
 * failed: the caller then keeps the parent job unconfirmed with the raw
 * remainder marker instead of finalizing a partial group.
 */
function queueSettlementChunkRemainder(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  sale: SettlementSaleProbe,
): Effect.Effect<boolean, never> {
  const remainderAtomic = sale.remainderAtomic;
  const remainder = buildSettlementRemainderJob(job, remainderAtomic, input.now);
  logger.info("[settlement-impact-chunk] partial sale within impact cap; remainder re-queued", {
    jobId: job.id,
    positionId: job.positionId,
    chunkAtomic: sale.chunkAtomic.toString(),
    remainderAtomic: remainderAtomic.toString(),
  });
  return input.db.saveSettlementJob(remainder).pipe(
    Effect.as(true),
    Effect.catch((error) => {
      logger.warn(
        "[settlement-impact-chunk] remainder persist failed; holding group unconfirmed for retry",
        {
          jobId: job.id,
          remainderJobId: remainder.id,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return Effect.succeed(false);
    }),
  );
}

/**
 * Fresh quote→simulate→submit path for one settlement job. Pre-submit failures
 * propagate as errors (the caller maps them to retryable); once the swap is
 * broadcast, failures map to reconciliation state carrying the signature.
 */
function quoteAndSubmitSettlement(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  solPriceUsd: number,
  inputDecimals: number,
  inputPriceUsd: number,
  claimOwner: string,
): Effect.Effect<SettlementJobRecord, Error> {
  return Effect.gen(function* () {
    const ops = yield* requireSettlementSwapOps(input.adapter);
    const sale = yield* resolveSettlementSaleChunkWithUnwind(
      input,
      ops,
      job,
      amountAtomic,
      solPriceUsd,
      inputDecimals,
      inputPriceUsd,
    );
    const quote = sale.quote;
    const prepared = yield* ops.prepareSwap(quote);
    yield* ops.simulateSwap(prepared);
    const nativeBefore = yield* input.adapter.getNativeSolBalance();
    // Pre-submit fence (#615): revalidate/renew the claim immediately before
    // the durable `prepared` marker and broadcast. A worker whose lease was
    // stolen during a long quote aborts here instead of double-submitting;
    // the sentinel bypasses retryableJob entirely (no save, no terminal).
    const stillClaimed = yield* claimSettlementJobOnce(input, job.id, claimOwner);
    if (!stillClaimed) return yield* Effect.fail(new SettlementClaimLostError(job.id));
    const preparedSave = yield* input.db
      .saveSettlementJob({
        ...job,
        status: "prepared",
        attempts: job.attempts + 1,
        txSignature: prepared.preparedSignature ?? job.txSignature,
        lastValidBlockHeight: prepared.lastValidBlockHeight ?? job.lastValidBlockHeight ?? null,
        confirmedOutputAtomic: null,
        outputUsd: null,
        executionCostUsd: null,
        updatedAt: input.now,
      })
      .pipe(Effect.result);
    if (preparedSave._tag === "Failure") {
      logger.warn(
        "[settlement-persist-failed] prepared status persist failed — keeping job retryable",
        {
          jobId: job.id,
          error:
            preparedSave.failure instanceof Error
              ? preparedSave.failure.message
              : String(preparedSave.failure),
        },
      );
      return persistenceFailedJob(job, input.now, preparedSave.failure);
    }
    let submitted = false;
    let capturedSignature: string | null = null;
    let capturedConfirmedOutputAtomic = 0n;
    return yield* Effect.gen(function* () {
      const signature = yield* ops.submitSwap(prepared, (broadcastSignature) => {
        submitted = true;
        capturedSignature = broadcastSignature;
        return input.db.saveSettlementJob({
          ...job,
          status: "submitted",
          attempts: job.attempts + 1,
          nextRetryAt: nextSettlementRetryAt(input.now, job.attempts + 1),
          txSignature: broadcastSignature,
          lastValidBlockHeight: prepared.lastValidBlockHeight ?? job.lastValidBlockHeight ?? null,
          updatedAt: input.now,
        });
      });
      submitted = true;
      capturedSignature = signature;
      const nativeAfter = yield* input.adapter.getNativeSolBalance();
      const confirmedOutputAtomic = nativeAfter > nativeBefore ? nativeAfter - nativeBefore : 0n;
      capturedConfirmedOutputAtomic = confirmedOutputAtomic;
      if (confirmedOutputAtomic <= 0n) {
        return yield* Effect.fail(new Error("Settlement output balance delta unavailable"));
      }
      const confirmed = buildConfirmedSettlement(
        job,
        sale.chunkAtomic,
        confirmedOutputAtomic,
        solPriceUsd,
        inputDecimals,
        inputPriceUsd,
        signature,
        input.now,
      );
      if (sale.partial && sale.chunkAtomic < amountAtomic) {
        const queued = yield* queueSettlementChunkRemainder(input, job, sale);
        if (!queued) {
          return {
            ...confirmed,
            status: "retryable" as const,
            nextRetryAt: nextSettlementRetryAt(input.now, confirmed.attempts),
            chunkRemainderAtomic: sale.remainderAtomic.toString(),
            error: "settlement chunk remainder persist failed — group held unconfirmed for retry",
            updatedAt: input.now,
          };
        }
        // Crash-recovery drill boundary: the partial chunk swap is confirmed
        // on chain and the remainder job is durable, before the parent job is
        // marked confirmed. No-op unless the drill env is set.
        yield* Effect.sync(() => chaosDrillPoint("settlement-chunk"));
      }
      return confirmed;
    }).pipe(
      Effect.catch((error) =>
        submitted
          ? Effect.succeed(
              reconciliationJob(
                {
                  ...job,
                  txSignature: capturedSignature ?? job.txSignature,
                  lastValidBlockHeight:
                    prepared.lastValidBlockHeight ?? job.lastValidBlockHeight ?? null,
                  confirmedOutputAtomic: capturedConfirmedOutputAtomic.toString(),
                },
                input.now,
                error,
              ),
            )
          : error instanceof TxUnresolvedError
            ? // Ambiguous send: the transaction may still land, so preserve
              // the prepared signature for on-chain reconciliation instead of
              // letting a pre-broadcast retry clear it.
              Effect.succeed(
                reconciliationJob(
                  {
                    ...job,
                    txSignature: error.signature,
                    lastValidBlockHeight:
                      prepared.lastValidBlockHeight ?? job.lastValidBlockHeight ?? null,
                  },
                  input.now,
                  error,
                ),
              )
            : Effect.fail(error),
      ),
    );
  });
}

type SettlementProcessOutcome =
  | { readonly kind: "completed"; readonly job: SettlementJobRecord }
  | { readonly kind: "claimLost" };

/** Body of processOneSettlementJob once the claim lease is held. */
function processClaimedSettlementJob(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  claimOwner: string,
): Effect.Effect<SettlementJobRecord | null, never> {
  return Effect.gen(function* () {
    if (job.chunkRemainderAtomic != null && job.status !== "confirmed") {
      const retried = yield* retryPendingChunkRemainder(input, job);
      const persisted = yield* input.db.saveSettlementJob(retried).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      return persisted ? retried : null;
    }
    if (isSkippableSettlementJob(job, input.now)) return job;
    const outcome = yield* Effect.gen(function* () {
      const broadcast = yield* resolveBroadcastSettlement(input, job);
      if (broadcast) return broadcast;
      if (job.status === "prepared" && job.txSignature === null) {
        return yield* Effect.fail(
          new Error("Prepared settlement requires operator reconciliation"),
        );
      }
      let amountAtomic = BigInt(job.amountAtomic);
      const prices = yield* input.adapter.getTokenPrices([job.tokenMint, SOL_MINT]);
      const solPriceUsd = prices[SOL_MINT] ?? 0;
      if (!(solPriceUsd > 0)) return yield* Effect.fail(new Error("SOL price unavailable"));
      // Issue #201: reconcile the sell amount with the LIVE wallet balance.
      // The job amount is fixed at creation, but a concurrent entry can
      // consume part of the wallet (field evidence: an exit settlement
      // expecting 41.91 USDC while the wallet held 24.35 — quoting the
      // stale amount made the swap simulation fail with insufficient
      // balance 130 times, then terminal). Clamp to what the wallet
      // actually holds; a failed balance read fails open (keeps the job
      // amount — the simulation still catches genuine insufficiency).
      // When the wallet holds nothing of the mint, the funds were consumed
      // elsewhere — terminalize with a clear error instead of looping.
      amountAtomic = yield* clampSettlementToWalletBalance(input, job, amountAtomic);
      const early = earlySettlementResult(job, amountAtomic, solPriceUsd, input.now);
      if (early) return early;
      const inputDecimals = yield* input.adapter.getTokenDecimals(job.tokenMint);
      const inputPriceUsd = prices[job.tokenMint] ?? 0;
      const dust = dustSettlementRecord(input, job, amountAtomic, inputDecimals, inputPriceUsd);
      if (dust) return dust;
      return yield* quoteAndSubmitSettlement(
        input,
        job,
        amountAtomic,
        solPriceUsd,
        inputDecimals,
        inputPriceUsd,
        claimOwner,
      );
    }).pipe(
      Effect.map((settledJob): SettlementProcessOutcome => ({
        kind: "completed",
        job: settledJob,
      })),
      Effect.catch((error): Effect.Effect<SettlementProcessOutcome, never> =>
        // A lost claim is NOT a job failure: never retryable/terminal-map it
        // or save over the successor worker's state — hand the job back
        // untouched for the claim holder / next cycle.
        error instanceof SettlementClaimLostError
          ? Effect.succeed<SettlementProcessOutcome>({ kind: "claimLost" })
          : failOpenPromise(
              "settlement.retry-state-blood",
              () =>
                retryableJob(job, input.now, error).then((next): SettlementProcessOutcome => ({
                  kind: "completed",
                  job: next,
                })),
              () => ({
                kind: "completed" as const,
                job: retryableJobFailSafe(job, input.now, error),
              }),
            ),
      ),
    );
    if (outcome.kind === "claimLost") {
      logger.warn(
        "[settlement-claim-lost] claim lost before submit; job handed back untouched for the claim holder",
        {
          jobId: job.id,
        },
      );
      return job;
    }
    const result = outcome.job;
    const persisted = yield* input.db.saveSettlementJob(result).pipe(
      Effect.as(true),
      Effect.catch((err) => {
        logger.warn(
          "[settlement-persist-failed] processed settlement job could not be persisted — job skipped this cycle",
          {
            jobId: result.id,
            status: result.status,
            error: err instanceof Error ? err.message : String(err),
          },
        );
        return Effect.succeed(false);
      }),
    );
    return persisted ? result : null;
  });
}

/**
 * Processes one settlement job through broadcast-resolution or a fresh
 * submit, under an atomic claim lease (#615) taken BEFORE any quote/submit:
 * a second worker loading the same due row fails the claim and the job is
 * handed back untouched for that cycle. The lease is released (fenced) when
 * processing ends; a crash leaves it to expire, after which the next cycle
 * steals it. Null only when result persistence failed.
 */
export function processOneSettlementJob(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
): Effect.Effect<SettlementJobRecord | null, never> {
  return Effect.gen(function* () {
    const needsChunkRetry = job.chunkRemainderAtomic != null && job.status !== "confirmed";
    if (!needsChunkRetry && isSkippableSettlementJob(job, input.now)) return job;
    const claimOwner = randomUUID();
    const claimed = yield* claimSettlementJobOnce(input, job.id, claimOwner);
    if (!claimed) return job;
    // Re-read the row once we own the lease: the caller's snapshot may be
    // stale (a successor worker already settled it while we were queued).
    // Never process a job from a pre-claim snapshot.
    const fresh = yield* input.db
      .getSettlementJob(job.id)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (fresh !== null) {
      const freshNeedsChunk = fresh.chunkRemainderAtomic != null && fresh.status !== "confirmed";
      if (!freshNeedsChunk && isSkippableSettlementJob(fresh, input.now)) {
        yield* releaseSettlementJobClaimQuietly(input, job.id, claimOwner);
        return fresh;
      }
    }
    return yield* processClaimedSettlementJob(input, fresh ?? job, claimOwner).pipe(
      Effect.ensuring(releaseSettlementJobClaimQuietly(input, job.id, claimOwner)),
    );
  });
}
