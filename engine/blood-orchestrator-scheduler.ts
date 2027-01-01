/**
 * Pure TypeScript oracle for the Blood-hosted scheduler state machine
 * (orchestrator-v1 slice S2).
 *
 * Mirrors the TypeScript scheduler loop in `engine/cycle/program-lifecycle.ts`
 * and the heartbeat staleness threshold in `engine/cycle/heartbeat-watch.ts`:
 * start-to-start pacing, risk sub-tick slicing, the sub-tick guard, heartbeat
 * staleness, overrun detection and an integer cycles/day measure. The Blood
 * state machine in `native/blood/orchestrate.blood` is parity-checked and
 * shadow-compared against this oracle; the TypeScript loop stays authoritative.
 */

const HEARTBEAT_STALE_INTERVAL_MULTIPLIER = 3;
const MICROS_PER_DAY = 86_400_000_000_000;

export type OrchestratorScheduleKind =
  | "stop"
  | "run_interval"
  | "risk_subtick"
  | "sleep_to_interval";

export interface OrchestratorScheduleInput {
  readonly nowMs: number;
  readonly scanIntervalMs: number;
  readonly riskSubTickMs: number;
  readonly nextStartAtMs: number;
  readonly cycleInFlight: boolean;
  readonly trackedPositions: number;
  readonly lastHeartbeatAtMs: number | null;
  readonly cycleElapsedMs: number | null;
  readonly shuttingDown: boolean;
}

export interface OrchestratorSchedulePlan {
  readonly kind: OrchestratorScheduleKind;
  readonly wakeAtMs: number;
  readonly nextStartAtMs: number;
  readonly runRiskSubTick: boolean;
  readonly heartbeatStale: boolean;
  readonly heartbeatAgeMs: number;
  readonly overrun: boolean;
  readonly cyclesPerDayMicro: number;
}

/** Threshold past which the cycle heartbeat is stale (`scanIntervalMs * 3`). */
export function heartbeatStaleAfterMs(scanIntervalMs: number): number {
  return scanIntervalMs * HEARTBEAT_STALE_INTERVAL_MULTIPLIER;
}

export function isHeartbeatStale(
  lastTimestampMs: number,
  nowMs: number,
  scanIntervalMs: number,
): boolean {
  return scanIntervalMs > 0 && nowMs - lastTimestampMs > heartbeatStaleAfterMs(scanIntervalMs);
}

function cyclesPerDayMicro(scanIntervalMs: number): number {
  if (!Number.isInteger(scanIntervalMs) || scanIntervalMs <= 0) return 0;
  return Math.floor(MICROS_PER_DAY / scanIntervalMs);
}

/** Next-wake plan for one scheduler state snapshot (integer-exact). */
export function planOrchestratorSchedule(
  input: OrchestratorScheduleInput,
): OrchestratorSchedulePlan {
  const heartbeatAgeMs =
    input.lastHeartbeatAtMs === null ? 0 : input.nowMs - input.lastHeartbeatAtMs;
  const heartbeatStale =
    input.lastHeartbeatAtMs === null
      ? false
      : isHeartbeatStale(input.lastHeartbeatAtMs, input.nowMs, input.scanIntervalMs);
  const overrun = input.cycleElapsedMs !== null && input.cycleElapsedMs > input.scanIntervalMs;
  const base = {
    nextStartAtMs: input.nextStartAtMs,
    runRiskSubTick: false,
    heartbeatStale,
    heartbeatAgeMs,
    overrun,
    cyclesPerDayMicro: cyclesPerDayMicro(input.scanIntervalMs),
  } satisfies Omit<OrchestratorSchedulePlan, "kind" | "wakeAtMs">;
  if (input.shuttingDown) {
    return { ...base, kind: "stop", wakeAtMs: input.nowMs };
  }
  const remainingMs = input.nextStartAtMs - input.nowMs;
  if (remainingMs <= 0) {
    return { ...base, kind: "run_interval", wakeAtMs: input.nowMs };
  }
  if (input.riskSubTickMs <= 0 || remainingMs <= input.riskSubTickMs) {
    return { ...base, kind: "sleep_to_interval", wakeAtMs: input.nextStartAtMs };
  }
  const wakeAtMs = input.nowMs + input.riskSubTickMs;
  const runRiskSubTick =
    !input.cycleInFlight && input.trackedPositions > 0 && input.nextStartAtMs - wakeAtMs > 1_000;
  return { ...base, kind: "risk_subtick", wakeAtMs, runRiskSubTick };
}
