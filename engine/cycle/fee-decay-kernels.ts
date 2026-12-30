/**
 * Blood-primary normal-lane 1h fee-decay EXIT (#575).
 *
 * The `fee-decay` family (`fee_decay_peak` + `fee_decay_fires`, Lean twins in
 * `native/lean/PrismFormal/Kernels.lean`) dispatches through the shared
 * primary entry batch regardless of the opt-in worker/shadow flags and carries
 * no TypeScript twin on the live path. The synchronous offline replay copy
 * lives in `scripts/blood/oracle-replay-fee-decay.ts`.
 *
 * Failure policy: fail SAFE — a worker outage, malformed response or
 * out-of-domain row returns `fires: false` with the previous peak preserved
 * (never liquidate a position on an unavailable kernel, never lower the
 * observed peak).
 */
import * as Effect from "effect/Effect";
import {
  feeDecayRequest,
  runBloodEntryBatch,
  type BloodEntryBatchDeps,
} from "../blood-entry-kernels.js";
import { trimOldestMapEntries } from "../bounded-collections.js";
import { taggedExitReason } from "../exit-reason.js";
import { describeFeeDecayExit } from "../fee-decay-exit.js";
import { createLogger } from "../logger.js";
import { failOpenPromise } from "../promise-seam.js";
import type { AgentDecision } from "../types.js";

const logger = createLogger("FeeDecayKernels");

const MAX_CENTS = Number.MAX_SAFE_INTEGER;

interface FeeDecayKernelInput {
  readonly enabled: boolean;
  readonly normalLane: boolean;
  readonly measured: boolean;
  readonly holdBiasEnabled: boolean;
  readonly inRange: boolean;
  readonly nonUnderwater: boolean;
  readonly ageMs: number | null;
  readonly minAgeMs: number | null;
  readonly previousPeakCents: number;
  readonly currentFees1hUsd: number | null;
  readonly decayPct: number;
}

interface FeeDecayKernelVerdict {
  /** True when the kernel answered (not the fail-safe policy). */
  readonly available: boolean;
  /** True when the observation projected to a valid in-domain cents value. */
  readonly measured: boolean;
  readonly fires: boolean;
  /** Observed peak after this observation (cents); previous peak on failure. */
  readonly peakCents: number;
  readonly currentCents: number;
}

function nonNegRoundedCents(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  const cents = Math.round(value * 100);
  return cents > MAX_CENTS ? null : cents;
}

function nonNegRoundedInt(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  return Math.min(MAX_CENTS, Math.round(value));
}

/** Evaluate the `fee-decay` kernel as the live decision for one position. */
// oxlint-disable-next-line complexity -- integer projection + primary dispatch with fail-safe handling.
async function evaluateFeeDecayKernel(
  input: FeeDecayKernelInput,
  deps: BloodEntryBatchDeps = {},
): Promise<FeeDecayKernelVerdict> {
  const previousPeakCents =
    Number.isFinite(input.previousPeakCents) && input.previousPeakCents >= 0
      ? Math.min(MAX_CENTS, Math.trunc(input.previousPeakCents))
      : 0;
  const currentCents = input.measured ? nonNegRoundedCents(input.currentFees1hUsd) : null;
  const measured = currentCents !== null;
  const projectedCurrent = currentCents ?? 0;
  const decayBps =
    Number.isFinite(input.decayPct) && input.decayPct > 0
      ? Math.min(MAX_CENTS, Math.round(input.decayPct * 10_000))
      : 0;
  const projectedAge = nonNegRoundedInt(input.ageMs);
  const projectedMinAge = nonNegRoundedInt(input.minAgeMs);
  const ageValid = projectedAge !== null && projectedMinAge !== null;
  const failSafe: FeeDecayKernelVerdict = {
    available: false,
    measured: false,
    fires: false,
    peakCents: previousPeakCents,
    currentCents: projectedCurrent,
  };
  const request = feeDecayRequest("fee-decay", [
    {
      name: "fee-decay",
      enabled: input.enabled,
      normalLane: input.normalLane,
      measured,
      holdBias: input.holdBiasEnabled,
      inRangeNonUnderwater: input.inRange && input.nonUnderwater,
      // Invalid age/min-age projects to an always-false age gate while the
      // measured observation still advances the peak.
      ageMs: ageValid ? projectedAge : 0,
      minAgeMs: ageValid ? projectedMinAge : 1,
      prevPeakCents: previousPeakCents,
      currentCents: projectedCurrent,
      decayBps,
    },
  ]);
  try {
    const batch = await runBloodEntryBatch([request], deps);
    const decision = request.read(batch)["fee-decay"];
    if (decision === undefined) {
      logger.warn("Blood fee-decay kernel unavailable — failing safe (no EXIT, peak preserved)");
      return failSafe;
    }
    return {
      available: true,
      measured,
      fires: decision.fires,
      peakCents: decision.peakCents,
      currentCents: projectedCurrent,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Blood fee-decay kernel failed (${message}) — failing safe`);
    return failSafe;
  }
}

export interface LiveFeeDecayExitInput {
  readonly poolAddress: string;
  readonly positionId: string;
  readonly currentFees1hUsd: number | null;
  readonly decayPct: number;
  readonly holdBiasEnabled: boolean;
  readonly minAgeMs: number | null;
  readonly ageMs: number | null;
  readonly outOfRange: boolean;
  readonly currentValueMicro: bigint | null;
  readonly depositedMicro: bigint | null;
  readonly peaks: Map<string, number>;
  readonly maxTracked: number;
}

/**
 * Live `[fee-decay]` EXIT decision for one normal-lane position. Dispatches the
 * `fee-decay` kernel as the primary computation and advances the per-position
 * peak (stored in cents) on every available measured observation. Worker
 * absence fails safe: no EXIT and the previous peak stays untouched.
 */
export function evaluateLiveFeeDecayExit(
  input: LiveFeeDecayExitInput,
  deps: BloodEntryBatchDeps = {},
): Effect.Effect<AgentDecision | null, Error> {
  const previousPeakCents = input.peaks.get(input.positionId) ?? 0;
  const nonUnderwater =
    input.currentValueMicro !== null &&
    input.depositedMicro !== null &&
    input.currentValueMicro * 10n >= input.depositedMicro * 9n;
  return failOpenPromise(
    "cycle.fee-decay-blood",
    () =>
      evaluateFeeDecayKernel(
        {
          enabled: true,
          normalLane: true,
          measured: input.currentFees1hUsd !== null,
          holdBiasEnabled: input.holdBiasEnabled,
          inRange: !input.outOfRange,
          nonUnderwater,
          ageMs: input.ageMs,
          minAgeMs: input.minAgeMs,
          previousPeakCents,
          currentFees1hUsd: input.currentFees1hUsd,
          decayPct: input.decayPct,
        },
        deps,
      ),
    () => ({
      available: false,
      measured: false,
      fires: false,
      peakCents: previousPeakCents,
      currentCents: 0,
    }),
  ).pipe(
    Effect.map((verdict) => {
      if (verdict.available && verdict.measured) {
        input.peaks.set(input.positionId, verdict.peakCents);
      }
      trimOldestMapEntries(input.peaks, input.maxTracked);
      if (!verdict.fires) return null;
      return {
        action: "EXIT",
        poolAddress: input.poolAddress,
        positionId: input.positionId,
        confidence: 0.8,
        reasoning: taggedExitReason(
          "fee-decay",
          describeFeeDecayExit({
            currentFees1hUsd: input.currentFees1hUsd ?? 0,
            peakFees1hUsd: verdict.peakCents / 100,
            decayPct: input.decayPct,
            ageMs: input.ageMs ?? 0,
          }),
        ),
      } as const;
    }),
  );
}
