/**
 * Falling-knife hysteresis for the normal-lane `[falling-knife-gate]`.
 *
 * The integer-bps hysteresis decision is the Blood `falling-knife` kernel
 * (`engine/cycle/falling-knife-kernels.ts`); this module keeps the defaults,
 * the human-readable gate message and the bounded trip tracker.
 *
 * The gate reads the DB snapshot anchor's known ~24h price change and fails
 * open on a cold ring. A raw threshold on that noisy 24h print has a 1-tick
 * cliff: a pool rejected at −26.5% is admitted minutes later when the print
 * ticks to −24.9% while the token is still bleeding. Once a pool trips the
 * drop floor it therefore stays blocked for `FALLING_KNIFE_COOLDOWN_MS`
 * unless the known 24h change recovers cleanly above
 * `-(dropFloorPct - hysteresisPct)`.
 */

import { setBoundedMap } from "./bounded-collections.js";

/** Default recovery band above the drop floor: 5 percentage points. */
export const FALLING_KNIFE_HYSTERESIS_PCT = 0.05;
/** Default time a tripped pool stays blocked: 30 minutes. */
export const FALLING_KNIFE_COOLDOWN_MS = 1_800_000;

const MAX_TRACKED_FALLING_KNIFE_TRIPS = 1024;

export interface FallingKnifeHysteresisVerdict {
  readonly blocked: boolean;
  /** Trip timestamp to persist; null clears any prior trip. */
  readonly trippedAtMs: number | null;
  readonly mode: "none" | "fresh" | "active";
  /** True when a prior trip cleared early because the change recovered above the recovery floor. */
  readonly recovered: boolean;
}

export interface FallingKnifeGateMessage {
  readonly detail: string;
  readonly riskReason: string;
}

/** Human-readable audit/log detail for a blocked `[falling-knife-gate]`. */
export function formatFallingKnifeGateMessage(args: {
  readonly verdict: FallingKnifeHysteresisVerdict;
  readonly changePct: number | null;
  readonly dropFloorPct: number;
  readonly hysteresisPct: number;
  readonly cooldownMs: number;
  readonly nowMs: number;
}): FallingKnifeGateMessage {
  const changeText =
    args.changePct !== null && Number.isFinite(args.changePct)
      ? `${(args.changePct * 100).toFixed(1)}%`
      : "unknown";
  if (args.verdict.mode === "fresh") {
    const floorText = (args.dropFloorPct * 100).toFixed(0);
    return {
      detail: `known 24h change ${changeText} below -${floorText}% on a non-major pool (drift ring cold)`,
      riskReason: `[falling-knife-gate] 24h ${changeText} < -${floorText}%`,
    };
  }
  const recoveryFloorPct = Math.max(args.dropFloorPct - args.hysteresisPct, 0);
  const recoveryText = (recoveryFloorPct * 100).toFixed(0);
  const trippedAtMs = args.verdict.trippedAtMs ?? args.nowMs;
  const elapsedMin = Math.max(0, Math.floor((args.nowMs - trippedAtMs) / 60_000));
  const windowMin = Math.ceil(args.cooldownMs / 60_000);
  return {
    detail: `falling-knife cooldown active (tripped ${elapsedMin}m ago, ${windowMin}m window) — known 24h change ${changeText} has not recovered above -${recoveryText}% on a non-major pool`,
    riskReason: `[falling-knife-gate] hysteresis: 24h ${changeText} not above -${recoveryText}%`,
  };
}

/** Bounded per-pool memory of active falling-knife trips (in-process only). */
export class FallingKnifeHysteresisTracker {
  private readonly trips = new Map<string, number>();

  get(poolAddress: string): number | undefined {
    return this.trips.get(poolAddress);
  }

  record(poolAddress: string, trippedAtMs: number): void {
    setBoundedMap(this.trips, poolAddress, trippedAtMs, MAX_TRACKED_FALLING_KNIFE_TRIPS);
  }

  clear(poolAddress: string): void {
    this.trips.delete(poolAddress);
  }
}
