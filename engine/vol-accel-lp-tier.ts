/**
 * ENTER-only volume acceleration + LP-wallet tiering gate
 * (`ENTRY_MIN_VOLUME_ACCEL_RATIO` / `ENTRY_LP_WALLET_TIERING_ENABLED`,
 * default-off).
 *
 * Two independent, strictly fail-open leanings:
 *
 * 1. Volume acceleration. The pool's 1h volume must cover
 *    `minVolumeAccelRatio × (24h volume / 24)` — a pool earning now instead of
 *    once over a day. The compare is exact integer cross-multiplication on
 *    micro-USD (`vol1h × 24 × 10000 >= minAccelBps × vol24h`): no division,
 *    no float drift. `0` disables; an unknown 1h volume or a zero 24h base
 *    fails OPEN (a cold pool is never rejected for missing data).
 * 2. LP-wallet tiering. When enabled and the pool reports a known LP-wallet
 *    count, `< 20` skips the entry, `20..49` halves the finalized ticket
 *    (5000 bps) and `>= 50` keeps it full. An unknown count fails OPEN. The
 *    count is optional metadata: the Meteora Data API payloads carry no
 *    LP-wallet count today, so the tier stays inert until a provider supplies
 *    it (documented in `MeteoraPoolStats.lpWalletCount`).
 *
 * The gate is shrink-only by construction: the returned `sizeMultiplierBps`
 * is never above 10000, so it can never inflate a ticket past the static
 * ceilings. It is consulted only from the ENTER execution tail; EXIT and
 * REBALANCE never read it.
 *
 * TS → Lean → Blood: the Lean twin lives in `PrismFormal/Kernels.lean`
 * (`vol_accel_lp_tier`), the Blood family is `vol-accel-lp-tier`, and
 * `scripts/blood/oracle-vol-accel-lp-tier.ts` is the frozen integer oracle.
 * Blood is primary at the call site; the in-process projection below is the
 * documented fail-safe fallback when the worker/binary is unavailable, so an
 * enabled gate cannot silently disappear on a kernel outage.
 */

import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { usdToMicroUsd } from "./fixed-usd.js";
import { createLogger } from "./logger.js";
import type { ActionType } from "./types.js";

const logger = createLogger("vol-accel-lp-tier");

const VOL_ACCEL_LP_TIER_FAMILY = "vol-accel-lp-tier";

/** LP-wallet count below which an enabled tier skips the entry. */
const LP_WALLET_SKIP_BELOW = 20;
/** LP-wallet count below which an enabled tier halves the ticket. */
const LP_WALLET_REDUCED_BELOW = 50;
const LP_WALLET_REDUCED_MULTIPLIER_BPS = 5000;
const LP_WALLET_FULL_MULTIPLIER_BPS = 10000;

/** Audited reason codes shared with the Lean/Blood twins. */
export const VOL_ACCEL_LP_TIER_REASON = {
  none: 0,
  volumeAcceleration: 1,
  lpWalletSkip: 2,
  lpWalletReduced: 3,
} as const;

export interface VolAccelLpTierPolicy {
  /** `ENTRY_MIN_VOLUME_ACCEL_RATIO` (0 = off). */
  readonly minVolumeAccelRatio: number | undefined;
  /** `ENTRY_LP_WALLET_TIERING_ENABLED` (default false = off). */
  readonly lpWalletTieringEnabled: boolean | undefined;
}

/** Market inputs resolved from the cycle's Data API print. */
export interface VolAccelLpTierMarketInputs {
  /** Data API `volume["1h"]` in USD; null/undefined = unknown (fail-open). */
  readonly volume1hUsd: number | null | undefined;
  /** Data API `volume["24h"]` in USD; null/undefined = unknown. */
  readonly volume24hUsd: number | null | undefined;
  /**
   * Pool LP-wallet count when a provider supplies one; null/undefined =
   * unknown (fail-open, tier inert).
   */
  readonly lpWalletCount: number | null | undefined;
}

/** Integer projection handed to the kernel. */
export interface VolAccelLpTierKernelInput {
  readonly minAccelBps: number;
  readonly vol1hKnown: boolean;
  readonly vol1hMicroUsd: number;
  readonly vol24hMicroUsd: number;
  readonly lpTierEnabled: boolean;
  readonly lpCountKnown: boolean;
  readonly lpWalletCount: number;
}

export interface VolAccelLpTierVerdict {
  readonly allow: boolean;
  readonly sizeMultiplierBps: number;
  readonly reasonCode: number;
}

/** A safe non-negative integer micro-USD projection, or null when unknown. */
function microUsdField(value: number | null | undefined): number | null {
  const micro = usdToMicroUsd(value);
  if (micro === null || micro < 0n) return null;
  const asNumber = Number(micro);
  return Number.isSafeInteger(asNumber) ? asNumber : null;
}

/** The configured ratio as integer basis points (0 = off, never negative). */
export function minVolumeAccelBps(ratio: number | undefined): number {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 0) return 0;
  const bps = Math.round(ratio * 10_000);
  return Number.isSafeInteger(bps) && bps > 0 ? bps : 0;
}

/** A known LP-wallet count or null; non-finite/negative counts are unknown. */
function knownLpWalletCount(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const count = Math.floor(value);
  return count >= 0 && Number.isSafeInteger(count) ? count : null;
}

/** Project config + market inputs onto the integer kernel inputs. */
export function projectVolAccelLpTierInput(
  policy: VolAccelLpTierPolicy,
  market: VolAccelLpTierMarketInputs,
): VolAccelLpTierKernelInput {
  const vol1h = microUsdField(market.volume1hUsd);
  const vol24h = microUsdField(market.volume24hUsd);
  const lpCount = knownLpWalletCount(market.lpWalletCount);
  return {
    minAccelBps: minVolumeAccelBps(policy.minVolumeAccelRatio),
    vol1hKnown: vol1h !== null,
    vol1hMicroUsd: vol1h ?? 0,
    vol24hMicroUsd: vol24h ?? 0,
    lpTierEnabled: policy.lpWalletTieringEnabled === true,
    lpCountKnown: lpCount !== null,
    lpWalletCount: lpCount ?? 0,
  };
}

function safeNonNegative(value: number): number {
  return Number.isSafeInteger(value) ? Math.max(0, value) : 0;
}

/** LP tier outcome before the volume check: skip, reduced, or full. */
type LpTierOutcome = "skip" | "reduced" | "full";

function lpTierOutcome(input: VolAccelLpTierKernelInput): LpTierOutcome {
  if (!input.lpTierEnabled || !input.lpCountKnown) return "full";
  const count = safeNonNegative(input.lpWalletCount);
  if (count < LP_WALLET_SKIP_BELOW) return "skip";
  if (count < LP_WALLET_REDUCED_BELOW) return "reduced";
  return "full";
}

/** Exact cross-multiplied volume floor; unknown/zero inputs never reject. */
function volumeAccelRejects(input: VolAccelLpTierKernelInput): boolean {
  const minAccel = safeNonNegative(input.minAccelBps);
  const vol24h = safeNonNegative(input.vol24hMicroUsd);
  if (minAccel === 0 || !input.vol1hKnown || vol24h === 0) return false;
  const vol1h = safeNonNegative(input.vol1hMicroUsd);
  const lhs = BigInt(vol1h) * 24n * 10_000n;
  const rhs = BigInt(minAccel) * BigInt(vol24h);
  return rhs > lhs;
}

/**
 * In-process integer projection (the documented Blood fallback and the
 * transcription of the Lean/Blood semantics). Never returns a multiplier
 * above 10000. The LP tier is structural (a `< 20` count skips before the
 * volume check); a passed tier still faces the volume floor, so a reduced
 * ticket is rejected when its pool fails acceleration.
 */
export function evaluateVolAccelLpTierTs(input: VolAccelLpTierKernelInput): VolAccelLpTierVerdict {
  const tier = lpTierOutcome(input);
  if (tier === "skip") {
    return {
      allow: false,
      sizeMultiplierBps: 0,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.lpWalletSkip,
    };
  }
  if (volumeAccelRejects(input)) {
    return {
      allow: false,
      sizeMultiplierBps: LP_WALLET_FULL_MULTIPLIER_BPS,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.volumeAcceleration,
    };
  }
  if (tier === "reduced") {
    return {
      allow: true,
      sizeMultiplierBps: LP_WALLET_REDUCED_MULTIPLIER_BPS,
      reasonCode: VOL_ACCEL_LP_TIER_REASON.lpWalletReduced,
    };
  }
  return {
    allow: true,
    sizeMultiplierBps: LP_WALLET_FULL_MULTIPLIER_BPS,
    reasonCode: VOL_ACCEL_LP_TIER_REASON.none,
  };
}

const verdictRowSchema = z
  .array(
    z.object({
      name: z.string(),
      allow: z.boolean(),
      size_multiplier_bps: z.number().int().nonnegative(),
      reason_code: z.number().int().nonnegative(),
    }),
  )
  .length(1)
  .transform((rows) => {
    const row = rows[0];
    return {
      allow: row?.allow === true,
      sizeMultiplierBps: row?.size_multiplier_bps ?? LP_WALLET_FULL_MULTIPLIER_BPS,
      reasonCode: row?.reason_code ?? 0,
    } satisfies VolAccelLpTierVerdict;
  });

export interface VolAccelLpTierDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface VolAccelLpTierEvaluation {
  readonly verdict: VolAccelLpTierVerdict;
  readonly source: "blood" | "fallback";
}

/** True when either switch could change the decision (dispatch worth a call). */
function volAccelLpTierActive(input: VolAccelLpTierKernelInput): boolean {
  return input.minAccelBps > 0 || input.lpTierEnabled;
}

/**
 * Evaluate the gate, Blood primary (`vol-accel-lp-tier`). An inert gate (both
 * switches off) returns full size without dispatching. A worker/binary outage
 * falls back to the in-process projection with one warn: the TS projection is
 * the parity oracle, so the enabled gate keeps its exact semantics.
 */
export async function evaluateVolAccelLpTier(
  input: VolAccelLpTierKernelInput,
  deps: VolAccelLpTierDeps = {},
): Promise<VolAccelLpTierEvaluation> {
  const fallback = evaluateVolAccelLpTierTs(input);
  if (!volAccelLpTierActive(input)) return { verdict: fallback, source: "fallback" };
  const outcome = await runBloodKernelPrimary<VolAccelLpTierVerdict>({
    family: VOL_ACCEL_LP_TIER_FAMILY,
    args: {
      cases: [
        {
          name: "enter-vol-accel-lp-tier",
          min_accel_bps: input.minAccelBps,
          vol1h_known: input.vol1hKnown,
          vol1h_micro_usd: input.vol1hMicroUsd,
          vol24h_micro_usd: input.vol24hMicroUsd,
          lp_tier_enabled: input.lpTierEnabled,
          lp_count_known: input.lpCountKnown,
          lp_wallet_count: input.lpWalletCount,
          expected_allow: fallback.allow,
          expected_size_multiplier_bps: fallback.sizeMultiplierBps,
          expected_reason_code: fallback.reasonCode,
        },
      ],
    },
    schema: verdictRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[vol-accel-lp-tier] Blood kernel unavailable (${outcome.code}: ${outcome.message}) — using the in-process projection`,
    );
    return { verdict: fallback, source: "fallback" };
  }
  return { verdict: outcome.value, source: "blood" };
}

/** The audited tag for one verdict: `[vol-accel]` / `[lp-wallet-tier]`. */
function volAccelLpTierReasonTag(reasonCode: number): string {
  if (reasonCode === VOL_ACCEL_LP_TIER_REASON.volumeAcceleration) return "[vol-accel]";
  if (
    reasonCode === VOL_ACCEL_LP_TIER_REASON.lpWalletSkip ||
    reasonCode === VOL_ACCEL_LP_TIER_REASON.lpWalletReduced
  ) {
    return "[lp-wallet-tier]";
  }
  return "[vol-accel-lp-tier]";
}

/** Human-readable audit detail for a skip (rendered on the audit row). */
function volAccelLpTierSkipReason(
  verdict: VolAccelLpTierVerdict,
  input: VolAccelLpTierKernelInput,
): string {
  if (verdict.reasonCode === VOL_ACCEL_LP_TIER_REASON.volumeAcceleration) {
    const minRatio = (input.minAccelBps / 10_000).toFixed(2);
    const hourlyPace = input.vol24hMicroUsd / 24 / 1e6;
    return (
      `[vol-accel] 1h volume $${(input.vol1hMicroUsd / 1e6).toFixed(2)} below the ` +
      `${minRatio}x 24h hourly pace $${hourlyPace.toFixed(2)} ` +
      `(ENTRY_MIN_VOLUME_ACCEL_RATIO ${minRatio}) — ENTER skipped`
    );
  }
  if (verdict.reasonCode === VOL_ACCEL_LP_TIER_REASON.lpWalletSkip) {
    return (
      `[lp-wallet-tier] ${input.lpWalletCount} LP wallets is below the ` +
      `${LP_WALLET_SKIP_BELOW}-wallet floor (ENTRY_LP_WALLET_TIERING_ENABLED) — ENTER skipped`
    );
  }
  return `[lp-wallet-tier] reason ${verdict.reasonCode}`;
}

/** Human-readable audit note for a shrink-only resize (never a skip). */
function volAccelLpTierResizeReason(
  verdict: VolAccelLpTierVerdict,
  input: VolAccelLpTierKernelInput,
): string {
  return (
    `[lp-wallet-tier] ${input.lpWalletCount} LP wallets is in the ` +
    `${LP_WALLET_SKIP_BELOW}-${LP_WALLET_REDUCED_BELOW - 1} reduced band — ` +
    `entry size x${(verdict.sizeMultiplierBps / 10_000).toFixed(2)}`
  );
}

/** What the gate does to one finalized decision (ENTER only). */
export type VolAccelLpTierEnterEffect =
  | { readonly kind: "pass" }
  | { readonly kind: "skip"; readonly tag: string; readonly reason: string }
  | {
      readonly kind: "shrink";
      readonly sizeMultiplierBps: number;
      readonly sizeUsd: number;
      readonly note: string;
    };

/**
 * Apply one verdict to a decision. EXIT/HOLD/REBALANCE always pass: the gate
 * has no authority outside ENTER, so capital protection is never gated. A
 * shrink recomputes the FINALIZED ticket at the multiplier (never above the
 * input size) and only when the input size is positive/finite.
 */
export function volAccelLpTierEnterEffect(args: {
  readonly action: ActionType;
  readonly verdict: VolAccelLpTierVerdict;
  readonly input: VolAccelLpTierKernelInput;
  readonly positionSizeUsd: number | undefined;
}): VolAccelLpTierEnterEffect {
  if (args.action !== "ENTER") return { kind: "pass" };
  if (!args.verdict.allow) {
    return {
      kind: "skip",
      tag: volAccelLpTierReasonTag(args.verdict.reasonCode),
      reason: volAccelLpTierSkipReason(args.verdict, args.input),
    };
  }
  const sizeUsd = args.positionSizeUsd;
  if (
    args.verdict.sizeMultiplierBps < LP_WALLET_FULL_MULTIPLIER_BPS &&
    sizeUsd !== undefined &&
    Number.isFinite(sizeUsd) &&
    sizeUsd > 0
  ) {
    const shrunk = (sizeUsd * args.verdict.sizeMultiplierBps) / LP_WALLET_FULL_MULTIPLIER_BPS;
    return {
      kind: "shrink",
      sizeMultiplierBps: args.verdict.sizeMultiplierBps,
      sizeUsd: shrunk,
      note: volAccelLpTierResizeReason(args.verdict, args.input),
    };
  }
  return { kind: "pass" };
}
