// Frozen fixture-authoring oracle for the `falling-knife` Blood family
// (Phase 4 batch 20) and the test serve shim. Mirrors the retired
// `evaluateFallingKnifeHysteresis` TS twin on the integer-bps grid.
export interface FrozenFallingKnifeInput {
  readonly driftKnown: boolean;
  readonly changePct: number | null;
  readonly hasNonMajorLeg: boolean;
  readonly dropFloorPct?: number | undefined;
  readonly hysteresisPct?: number | undefined;
  readonly cooldownMs?: number | undefined;
  readonly nowMs: number;
  readonly lastTripAtMs?: number | undefined;
}

export interface FrozenFallingKnifeVerdict {
  readonly blocked: boolean;
  readonly trippedAtMs: number | null;
  readonly mode: "none" | "fresh" | "active";
  readonly recovered: boolean;
}

const DEFAULT_DROP_PCT = 0.25;
const DEFAULT_HYSTERESIS_PCT = 0.05;
const DEFAULT_COOLDOWN_MS = 1_800_000;

function finitePositiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

// oxlint-disable-next-line complexity -- frozen fixture oracle mirrors the retired hysteresis branch ladder.
export function frozenEvaluateFallingKnifeHysteresis(
  input: FrozenFallingKnifeInput,
): FrozenFallingKnifeVerdict {
  if (!input.hasNonMajorLeg) {
    return { blocked: false, trippedAtMs: null, mode: "none", recovered: false };
  }
  const dropFloorPct = finitePositiveOr(input.dropFloorPct, DEFAULT_DROP_PCT);
  const hysteresisPct = nonNegativeOr(input.hysteresisPct, DEFAULT_HYSTERESIS_PCT);
  const cooldownMs = nonNegativeOr(input.cooldownMs, DEFAULT_COOLDOWN_MS);
  const recoveryFloorPct = Math.max(dropFloorPct - hysteresisPct, 0);
  const recoveredCleanly =
    input.changePct !== null &&
    Number.isFinite(input.changePct) &&
    input.changePct > -recoveryFloorPct;

  if (input.lastTripAtMs !== undefined && Number.isFinite(input.lastTripAtMs)) {
    const elapsedMs = input.nowMs - input.lastTripAtMs;
    if (elapsedMs < cooldownMs) {
      if (recoveredCleanly) {
        return { blocked: false, trippedAtMs: null, mode: "none", recovered: true };
      }
      return { blocked: true, trippedAtMs: input.lastTripAtMs, mode: "active", recovered: false };
    }
  }

  const knownKnife =
    !input.driftKnown &&
    input.changePct !== null &&
    Number.isFinite(input.changePct) &&
    input.changePct < -dropFloorPct;
  if (knownKnife) {
    return { blocked: true, trippedAtMs: input.nowMs, mode: "fresh", recovered: false };
  }
  return { blocked: false, trippedAtMs: null, mode: "none", recovered: false };
}
