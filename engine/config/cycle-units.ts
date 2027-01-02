/**
 * Wall-clock cycle-window units (Issue #888 Phase 2; Phase 4 retirement).
 *
 * Four gate knobs used to be cycle counts coupled to `SCAN_INTERVAL_MS`.
 * Changing scan cadence silently stretched or compressed their real-time
 * windows. Their canonical knobs are durations in milliseconds:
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
 * The legacy `*_CYCLES` overrides are RETIRED (`RETIRED_CONFIG_KEYS`): an old
 * profile/env pin loads without crashing and is diagnosed as retired, but it
 * no longer overrides the duration. Only an explicit canonical `*_MS` key
 * changes the window; otherwise the default duration is derived.
 */

import * as Effect from "effect/Effect";
import { effectiveCyclesForDurationKernel } from "../blood-config-units-kernels.js";
import { failOpenPromise } from "../promise-seam.js";

/** Default start-to-start cadence used when `SCAN_INTERVAL_MS` is invalid. */
const DEFAULT_SCAN_INTERVAL_MS = 600_000;

export type CycleKnobId =
  | "oorGracePeriod"
  | "oorRecoveryLookback"
  | "trailingStopConfirm"
  | "marketScanRunnerConfirm";

export interface CycleKnobDefinition {
  readonly id: CycleKnobId;
  readonly msKey: string;
  readonly defaultMs: number;
}

const CYCLE_KNOB_DEFINITIONS: ReadonlyArray<CycleKnobDefinition> = [
  {
    id: "oorGracePeriod",
    msKey: "OOR_GRACE_PERIOD_MS",
    defaultMs: 1_800_000,
  },
  {
    id: "oorRecoveryLookback",
    msKey: "OOR_RECOVERY_LOOKBACK_MS",
    defaultMs: 6_000_000,
  },
  {
    id: "trailingStopConfirm",
    msKey: "TRAILING_STOP_CONFIRM_MS",
    defaultMs: 1_200_000,
  },
  {
    id: "marketScanRunnerConfirm",
    msKey: "MARKET_SCAN_RUNNER_CONFIRM_MS",
    defaultMs: 1_200_000,
  },
];

const CYCLE_KNOB_BY_ID: ReadonlyMap<string, CycleKnobDefinition> = new Map(
  CYCLE_KNOB_DEFINITIONS.map((definition) => [definition.id, definition]),
);

export function cycleKnobDefinition(id: CycleKnobId): CycleKnobDefinition {
  const definition = CYCLE_KNOB_BY_ID.get(id);
  if (definition === undefined) {
    throw new Error(`Unknown cycle knob id: ${id}`);
  }
  return definition;
}

type CycleDurationSource = "ms-explicit" | "default";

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
  readonly scanIntervalMs: number;
}

/**
 * Resolve one knob's effective duration + cycles from the validated loader (or
 * config-show) layer values. An explicit canonical MS key wins; otherwise the
 * default duration is derived against the effective cadence.
 */
async function resolveCycleKnobResolution(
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
  const { definition } = input;
  if (input.msProvided) {
    return {
      durationMs: input.msValue,
      effectiveCycles: 2,
      durationSource: "ms-explicit",
      derived: true,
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
