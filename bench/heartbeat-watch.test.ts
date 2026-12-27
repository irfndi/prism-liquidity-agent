import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  checkHeartbeatHealth,
  heartbeatStaleAlert,
  isHeartbeatStale,
} from "../engine/cycle/heartbeat-watch.js";
import type { AlertApi, EngineAlert } from "../engine/services.js";

function makeAlertSvc(alerts: EngineAlert[]): AlertApi {
  return {
    sendAlert: (alert) =>
      Effect.sync(() => {
        alerts.push(alert);
      }),
    recordFeeClaim: () => Effect.void,
  };
}

describe("engine heartbeat watch", () => {
  it("flags a heartbeat older than three scan intervals", () => {
    expect(isHeartbeatStale(0, 299_999, 100_000)).toBe(false);
    expect(isHeartbeatStale(0, 300_001, 100_000)).toBe(true);
    expect(isHeartbeatStale(0, 300_001, 0)).toBe(false);
  });

  it("sends a critical engine_heartbeat_stale alert when cycle_health ages out", async () => {
    const alerts: EngineAlert[] = [];
    const alertSvc = makeAlertSvc(alerts);
    const stale = await Effect.runPromise(
      checkHeartbeatHealth({
        getCycleHealth: () =>
          Effect.succeed(JSON.stringify({ timestamp: 1_000, budgetSkipped: 0, rpc429s: 0 })),
        alertSvc,
        scanIntervalMs: 10_000,
        isShuttingDown: () => false,
        now: () => 31_001,
      }),
    );
    expect(stale).toBe(true);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      type: "engine_heartbeat_stale",
      severity: "critical",
    });
    expect(alerts[0]?.message).toContain("Engine heartbeat stale");
  });

  it("stays quiet when the heartbeat is fresh or absent", async () => {
    const alerts: EngineAlert[] = [];
    const alertSvc = makeAlertSvc(alerts);
    const fresh = await Effect.runPromise(
      checkHeartbeatHealth({
        getCycleHealth: () =>
          Effect.succeed(JSON.stringify({ timestamp: 1_000, budgetSkipped: 0, rpc429s: 0 })),
        alertSvc,
        scanIntervalMs: 10_000,
        isShuttingDown: () => false,
        now: () => 11_000,
      }),
    );
    const absent = await Effect.runPromise(
      checkHeartbeatHealth({
        getCycleHealth: () => Effect.succeed(null),
        alertSvc,
        scanIntervalMs: 10_000,
        isShuttingDown: () => false,
        now: () => 100_000,
      }),
    );
    expect(fresh).toBe(false);
    expect(absent).toBe(false);
    expect(alerts).toHaveLength(0);
  });

  it("builds the stale alert payload with the age and threshold", () => {
    const alert = heartbeatStaleAlert(45_000, 10_000);
    expect(alert.data).toEqual({ ageMs: 45_000, scanIntervalMs: 10_000, staleAfterMs: 30_000 });
  });
});
