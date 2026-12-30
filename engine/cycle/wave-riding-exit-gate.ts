/**
 * Opt-in wave-riding exit integration (Issue #554 Slice 2).
 *
 * Wires the pure `engine/wave-riding-exit.ts` state machine into the cycle
 * exit evaluator behind `WAVE_RIDING_EXIT_ENABLED` (default false, paper-first
 * research flag). The per-position immutable state (`peakPnlBps`, monotonic
 * `floorBps`, `waveArmed`, open timestamp) plus the measured peak 1h fee flow
 * is persisted in SQLite metadata keyed by position id, so a restart resumes
 * the same ratchet instead of resetting the peak/floor.
 *
 * Fail-closed: absent metadata initializes from the position open timestamp;
 * malformed persisted metadata never resets or overwrites the ratchet (no
 * exit, prior blob untouched); a stale or unknown value mark never votes.
 * The existing hard position-loss-cap and emergency exits run first in the
 * cycle evaluator and remain sovereign.
 */

import * as Effect from "effect/Effect";
import { z } from "zod";
import { trailingEquityUsd } from "./launch-helpers.js";
import {
  DEFAULT_WAVE_RIDING_CONFIG,
  createWaveRidingState,
  stepWaveRidingExit,
  type WaveRidingConfig,
  type WaveRidingDetailCode,
  type WaveRidingObservation,
  type WaveRidingState,
} from "../wave-riding-exit.js";

const WAVE_RIDING_METADATA_PREFIX = "wave-riding:";

function waveRidingMetadataKey(positionId: string): string {
  return `${WAVE_RIDING_METADATA_PREFIX}${positionId}`;
}

interface WaveRidingPersistedState {
  readonly state: WaveRidingState;
  readonly peakFees1hUsd: number | null;
}

type WaveRidingPersistedParse =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" }
  | { readonly kind: "ok"; readonly value: WaveRidingPersistedState };

const persistedStateSchema = z.object({
  state: z.object({
    peakPnlBps: z.number().finite(),
    floorBps: z.number().finite(),
    waveArmed: z.boolean(),
    openedAtMs: z.number().finite(),
  }),
  peakFees1hUsd: z.number().finite().nonnegative().nullable().optional(),
});

/** Parse the persisted position blob; malformed JSON/schema fails closed. */
function parseWaveRidingPersistedState(raw: string | null): WaveRidingPersistedParse {
  if (raw === null) return { kind: "absent" };
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { kind: "invalid" };
  }
  const parsed = persistedStateSchema.safeParse(decoded);
  if (!parsed.success) return { kind: "invalid" };
  const state = parsed.data.state;
  if (state.floorBps > state.peakPnlBps) return { kind: "invalid" };
  return {
    kind: "ok",
    value: {
      state: {
        peakPnlBps: state.peakPnlBps,
        floorBps: state.floorBps,
        waveArmed: state.waveArmed,
        openedAtMs: state.openedAtMs,
      },
      peakFees1hUsd: parsed.data.peakFees1hUsd ?? null,
    },
  };
}

function serializeWaveRidingPersistedState(value: WaveRidingPersistedState): string {
  return JSON.stringify({
    version: 1,
    state: value.state,
    peakFees1hUsd: value.peakFees1hUsd,
  });
}

export interface WaveRidingGateInput {
  readonly positionId: string;
  readonly openedAtMs: number;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly entryAmountXUsd: number | null;
  readonly entryAmountYUsd: number | null;
  readonly nowMs: number;
  readonly currentFees1hUsd: number | null;
  readonly valueMarkKnown: boolean;
  readonly staleRead: boolean;
}

export interface WaveRidingGateDeps {
  readonly getMetadata: (key: string) => Effect.Effect<string | null, Error>;
  readonly setMetadata: (key: string, value: string) => Effect.Effect<void, Error>;
  readonly config?: WaveRidingConfig;
}

export interface WaveRidingGateResult {
  readonly action: "HOLD" | "EXIT" | "skip";
  readonly reasoning: string | null;
  readonly detailCode: WaveRidingDetailCode | "not-eligible" | "malformed-state";
  readonly state: WaveRidingState | null;
}

function skipped(
  detailCode: WaveRidingGateResult["detailCode"],
  reasoning: string | null = null,
): WaveRidingGateResult {
  return { action: "skip", reasoning, detailCode, state: null };
}

function priorStateFor(
  parsed: WaveRidingPersistedParse,
  openedAtMs: number,
  config: WaveRidingConfig,
): WaveRidingState | null {
  if (parsed.kind === "invalid") return null;
  if (parsed.kind === "ok") return parsed.value.state;
  try {
    return createWaveRidingState(openedAtMs, config);
  } catch {
    return null;
  }
}

function validCurrentFees(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 ? value : null;
}

function computeObservation(
  input: WaveRidingGateInput,
  depositedUsd: number,
  previousPeakFees: number | null,
): { readonly observation: WaveRidingObservation; readonly peakFees1hUsd: number | null } | null {
  const equityUsd = trailingEquityUsd({
    currentValueUsd: input.currentValueUsd,
    cumulativeFeesClaimedUsd: input.cumulativeFeesClaimedUsd,
    cumulativeRewardsClaimedUsd: input.cumulativeRewardsClaimedUsd,
    depositedUsd,
    entryAmountXUsd: input.entryAmountXUsd,
    entryAmountYUsd: input.entryAmountYUsd,
  });
  if (!Number.isFinite(equityUsd)) return null;
  const pnlBps = Math.round(((equityUsd - depositedUsd) / depositedUsd) * 10_000);
  if (!Number.isSafeInteger(pnlBps)) return null;
  const currentFees = validCurrentFees(input.currentFees1hUsd);
  const peakFees1hUsd =
    currentFees === null ? previousPeakFees : Math.max(previousPeakFees ?? 0, currentFees);
  const volumeDecayBps =
    currentFees !== null && peakFees1hUsd !== null && peakFees1hUsd > 0
      ? Math.max(
          0,
          Math.min(10_000, Math.round(((peakFees1hUsd - currentFees) / peakFees1hUsd) * 10_000)),
        )
      : undefined;
  const observation: WaveRidingObservation =
    volumeDecayBps !== undefined
      ? { pnlBps, nowMs: input.nowMs, volumeDecayBps }
      : { pnlBps, nowMs: input.nowMs };
  return { observation, peakFees1hUsd };
}

function stateAdvanced(
  parsedFresh: boolean,
  prior: WaveRidingState,
  next: WaveRidingState,
  peakFees1hUsd: number | null,
  previousPeakFees: number | null,
): boolean {
  return (
    parsedFresh ||
    next.peakPnlBps !== prior.peakPnlBps ||
    next.floorBps !== prior.floorBps ||
    next.waveArmed !== prior.waveArmed ||
    peakFees1hUsd !== previousPeakFees
  );
}

/**
 * Evaluate one position's wave-riding step, persisting the updated ratchet.
 * Returns `action: "EXIT"` with the pure machine's reasoning when an exit
 * condition fires; every invalid/untrusted input fails closed to `skip`.
 */
export function evaluateWaveRidingExitGate(
  input: WaveRidingGateInput,
  deps: WaveRidingGateDeps,
): Effect.Effect<WaveRidingGateResult, never> {
  if (!input.valueMarkKnown || input.staleRead) {
    return Effect.succeed(skipped("not-eligible"));
  }
  const depositedUsd = input.depositedUsd;
  if (!Number.isFinite(depositedUsd) || depositedUsd <= 0) {
    return Effect.succeed(skipped("not-eligible"));
  }
  const config = deps.config ?? DEFAULT_WAVE_RIDING_CONFIG;
  const key = waveRidingMetadataKey(input.positionId);
  return Effect.gen(function* () {
    const raw = yield* deps.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)));
    const parsed = parseWaveRidingPersistedState(raw);
    const priorState = priorStateFor(parsed, input.openedAtMs, config);
    if (priorState === null) {
      // Never reset/overwrite a malformed persisted ratchet: fail closed.
      return skipped(parsed.kind === "invalid" ? "malformed-state" : "invalid-state");
    }
    const previousPeakFees = parsed.kind === "ok" ? parsed.value.peakFees1hUsd : null;
    const built = computeObservation(input, depositedUsd, previousPeakFees);
    if (built === null) return skipped("invalid-pnl");
    const result = stepWaveRidingExit(priorState, built.observation, config);
    if (result.status !== "ok") {
      return skipped(result.detailCode, result.reasoning);
    }
    const advanced = stateAdvanced(
      parsed.kind !== "ok",
      priorState,
      result.state,
      built.peakFees1hUsd,
      previousPeakFees,
    );
    if (advanced) {
      yield* deps
        .setMetadata(
          key,
          serializeWaveRidingPersistedState({
            state: result.state,
            peakFees1hUsd: built.peakFees1hUsd,
          }),
        )
        .pipe(Effect.catch(() => Effect.void));
    }
    return {
      action: result.action,
      reasoning: result.reasoning,
      detailCode: result.detailCode,
      state: result.state,
    };
  });
}
