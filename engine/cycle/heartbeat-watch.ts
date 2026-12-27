import * as Effect from "effect/Effect";
import { parseCycleHealth } from "../cycle-health.js";
import type { AlertApi, EngineAlert } from "../services.js";

const HEARTBEAT_STALE_INTERVAL_MULTIPLIER = 3;

export interface HeartbeatWatchInput {
  readonly getCycleHealth: () => Effect.Effect<string | null, never>;
  readonly alertSvc: AlertApi;
  readonly scanIntervalMs: number;
  readonly isShuttingDown: () => boolean;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Effect.Effect<void, never>;
}

export function isHeartbeatStale(
  lastTimestampMs: number,
  nowMs: number,
  scanIntervalMs: number,
): boolean {
  return (
    scanIntervalMs > 0 &&
    nowMs - lastTimestampMs > scanIntervalMs * HEARTBEAT_STALE_INTERVAL_MULTIPLIER
  );
}

export function heartbeatStaleAlert(ageMs: number, scanIntervalMs: number): EngineAlert {
  return {
    type: "engine_heartbeat_stale",
    severity: "critical",
    message: `Engine heartbeat stale for ${Math.round(ageMs / 1000)}s (threshold ${Math.round((scanIntervalMs * HEARTBEAT_STALE_INTERVAL_MULTIPLIER) / 1000)}s) — the cycle loop may be hung or stopped`,
    data: {
      ageMs,
      scanIntervalMs,
      staleAfterMs: scanIntervalMs * HEARTBEAT_STALE_INTERVAL_MULTIPLIER,
    },
  };
}

export function checkHeartbeatHealth(input: HeartbeatWatchInput): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const raw = yield* input.getCycleHealth();
    const health = parseCycleHealth(raw);
    if (health === null) return false;
    const nowMs = (input.now ?? Date.now)();
    const ageMs = nowMs - health.timestamp;
    if (!isHeartbeatStale(health.timestamp, nowMs, input.scanIntervalMs)) return false;
    yield* input.alertSvc.sendAlert(heartbeatStaleAlert(ageMs, input.scanIntervalMs));
    return true;
  });
}

export function runHeartbeatWatch(input: HeartbeatWatchInput): Effect.Effect<void, never> {
  const sleep = input.sleep ?? ((ms: number) => Effect.sleep(ms));
  const intervalMs = Math.max(1, input.scanIntervalMs);
  return Effect.gen(function* () {
    while (!input.isShuttingDown()) {
      yield* sleep(intervalMs);
      if (input.isShuttingDown()) return;
      yield* checkHeartbeatHealth(input);
    }
  });
}
