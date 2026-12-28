/**
 * Wall-clock cycle-window units (Issue #888 Phase 2).
 *
 * Four gate knobs were cycle counts coupled to `SCAN_INTERVAL_MS`:
 * `OOR_GRACE_PERIOD_CYCLES`, `OOR_RECOVERY_LOOKBACK_CYCLES`,
 * `TRAILING_STOP_CONFIRM_CYCLES`, and `MARKET_SCAN_RUNNER_CONFIRM_CYCLES`.
 * Changing scan cadence silently stretched or compressed their real-time
 * windows. Their canonical knobs are now durations in milliseconds:
 *
 *   OOR_GRACE_PERIOD_MS
 *   OOR_RECOVERY_LOOKBACK_MS
 *   TRAILING_STOP_CONFIRM_MS
 *   MARKET_SCAN_RUNNER_CONFIRM_MS
 *
 * Effective cycles are derived from the duration and the effective cycle
 * cadence (`SCAN_INTERVAL_MS`, start-to-start):
 *
 *   effectiveCycles = durationMs == 0 ? 0 : max(2, ceil(durationMs / cycleMs))
 *
 * A zero duration disables the window (0 cycles); any positive duration
 * enforces the shared 2-cycle anti-phantom floor. An invalid cadence falls
 * back to the same 2-cycle floor (fail-safe for exit confirmation).
 *
 * Explicit operator values always outrank derivation: the legacy `*_CYCLES`
 * keys are still read as explicit overrides (preserved verbatim, including 0
 * for grace and 1 for confirm), and an explicit canonical `*_MS` key wins over
 * a default-derived duration. When both new and legacy keys are set, the
 * canonical MS key wins.
 */

import * as Effect from "effect/Effect";
import { effectiveCyclesForDurationKernel } from "../blood-config-units-kernels.js";
import { failOpenPromise } from "../promise-seam.js";

export const DEFAULT_SCAN_INTERVAL_MS = 600_000;

export type CycleKnobId =
  | "oorGracePeriod"
  | "oorRecoveryLookback"
  | "trailingStopConfirm"
  | "marketScanRunnerConfirm";

export interface CycleKnobDefinition {
  readonly id: CycleKnobId;
  /** AppConfig duration field (ms). */
  readonly msField: string;
  /** AppConfig effective-cycle field (derived, or explicit legacy override). */
  readonly cyclesField: string;
  readonly msKey: string;
  readonly cyclesKey: string;
  readonly defaultMs: number;
  readonly minMs: number;
  readonly maxMs?: number | undefined;
  readonly legacyMin: number;
  readonly legacyFallback: number;
  readonly legacyMax?: number | undefined;
}

export const CYCLE_KNOB_DEFINITIONS: ReadonlyArray<CycleKnobDefinition> = [
  {
    id: "oorGracePeriod",
    msField: "oorGracePeriodMs",
    cyclesField: "oorGracePeriodCycles",
    msKey: "OOR_GRACE_PERIOD_MS",
    cyclesKey: "OOR_GRACE_PERIOD_CYCLES",
    defaultMs: 1_800_000,
    minMs: 0,
    legacyMin: 0,
    legacyFallback: 3,
  },
  {
    id: "oorRecoveryLookback",
    msField: "oorRecoveryLookbackMs",
    cyclesField: "oorRecoveryLookbackCycles",
    msKey: "OOR_RECOVERY_LOOKBACK_MS",
    cyclesKey: "OOR_RECOVERY_LOOKBACK_CYCLES",
    defaultMs: 6_000_000,
    minMs: 0,
    legacyMin: 3,
    legacyFallback: 10,
  },
  {
    id: "trailingStopConfirm",
    msField: "trailingStopConfirmMs",
    cyclesField: "trailingStopConfirmCycles",
    msKey: "TRAILING_STOP_CONFIRM_MS",
    cyclesKey: "TRAILING_STOP_CONFIRM_CYCLES",
    defaultMs: 1_200_000,
    minMs: 0,
    maxMs: 6_000_000,
    legacyMin: 1,
    legacyFallback: 2,
    legacyMax: 10,
  },
  {
    id: "marketScanRunnerConfirm",
    msField: "marketScanRunnerConfirmMs",
    cyclesField: "marketScanRunnerConfirmCycles",
    msKey: "MARKET_SCAN_RUNNER_CONFIRM_MS",
    cyclesKey: "MARKET_SCAN_RUNNER_CONFIRM_CYCLES",
    defaultMs: 1_200_000,
    minMs: 0,
    maxMs: 2_400_000,
    legacyMin: 1,
    legacyFallback: 2,
    legacyMax: 4,
  },
];

const CYCLE_KNOB_BY_ID: ReadonlyMap<string, CycleKnobDefinition> = new Map(
  CYCLE_KNOB_DEFINITIONS.map((definition) => [definition.id, definition]),
);
const CYCLE_KNOB_BY_CYCLES_KEY: ReadonlyMap<string, CycleKnobDefinition> = new Map(
  CYCLE_KNOB_DEFINITIONS.map((definition) => [definition.cyclesKey, definition]),
);

export function cycleKnobDefinition(id: CycleKnobId): CycleKnobDefinition {
  const definition = CYCLE_KNOB_BY_ID.get(id);
  if (definition === undefined) {
    throw new Error(`Unknown cycle knob id: ${id}`);
  }
  return definition;
}

export function cycleKnobForCyclesKey(key: string): CycleKnobDefinition | undefined {
  return CYCLE_KNOB_BY_CYCLES_KEY.get(key);
}

type CycleDurationSource = "ms-explicit" | "legacy-cycles" | "default";

export interface CycleKnobResolution {
  readonly durationMs: number;
  readonly effectiveCycles: number;
  readonly durationSource: CycleDurationSource;
  /** True when effective cycles were derived from duration/cadence. */
  readonly derived: boolean;
}

export interface CycleKnobResolutionInput {
  readonly definition: CycleKnobDefinition;
  readonly msValue: number;
  readonly msProvided: boolean;
  readonly legacyCyclesValue: number;
  readonly legacyProvided: boolean;
  readonly scanIntervalMs: number;
}

/**
 * Resolve one knob's effective duration + cycles from the validated loader (or
 * config-show) layer values. Explicit canonical MS wins; otherwise an explicit
 * legacy cycle count wins verbatim; otherwise the default duration is derived
 * against the effective cadence.
 */
export async function resolveCycleKnobResolution(
  input: CycleKnobResolutionInput,
): Promise<CycleKnobResolution> {
  const { definition, scanIntervalMs } = input;
  const cadence =
    Number.isFinite(scanIntervalMs) && scanIntervalMs > 0
      ? scanIntervalMs
      : DEFAULT_SCAN_INTERVAL_MS;
  if (input.msProvided) {
    return {
      durationMs: input.msValue,
      effectiveCycles: await effectiveCyclesForDurationKernel(input.msValue, cadence),
      durationSource: "ms-explicit",
      derived: true,
    };
  }
  if (input.legacyProvided) {
    return {
      durationMs: input.legacyCyclesValue * cadence,
      effectiveCycles: input.legacyCyclesValue,
      durationSource: "legacy-cycles",
      derived: false,
    };
  }
  return {
    durationMs: definition.defaultMs,
    effectiveCycles: await effectiveCyclesForDurationKernel(definition.defaultMs, cadence),
    durationSource: "default",
    derived: true,
  };
}

/** Fail-safe resolution used when the Blood cycle kernel seam rejects: any
 *  derived window falls back to the shared 2-cycle anti-phantom floor. */
function cycleKnobResolutionFailSafe(input: CycleKnobResolutionInput): CycleKnobResolution {
  const { definition, scanIntervalMs } = input;
  const cadence =
    Number.isFinite(scanIntervalMs) && scanIntervalMs > 0
      ? scanIntervalMs
      : DEFAULT_SCAN_INTERVAL_MS;
  if (input.msProvided) {
    return {
      durationMs: input.msValue,
      effectiveCycles: 2,
      durationSource: "ms-explicit",
      derived: true,
    };
  }
  if (input.legacyProvided) {
    return {
      durationMs: input.legacyCyclesValue * cadence,
      effectiveCycles: input.legacyCyclesValue,
      durationSource: "legacy-cycles",
      derived: false,
    };
  }
  return {
    durationMs: definition.defaultMs,
    effectiveCycles: 2,
    durationSource: "default",
    derived: true,
  };
}

/** Effect seam for config loaders: the rejection lands on the typed channel
 *  and resolves through {@link cycleKnobResolutionFailSafe}. */
export function resolveCycleKnobResolutionEffect(
  input: CycleKnobResolutionInput,
): Effect.Effect<CycleKnobResolution> {
  return failOpenPromise(
    "config.cycle-units",
    () => resolveCycleKnobResolution(input),
    () => cycleKnobResolutionFailSafe(input),
  );
}
