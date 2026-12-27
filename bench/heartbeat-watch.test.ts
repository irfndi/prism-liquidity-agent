import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { runHeartbeatWatch } from "../engine/cycle/heartbeat-watch.js";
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

async function runOnce(raw: string | null, nowMs: number, scanIntervalMs = 10_000) {
  const alerts: EngineAlert[] = [];
  let shuttingDown = false;
  await Effect.runPromise(
    runHeartbeatWatch({
      getCycleHealth: () => {
        shuttingDown = true;
        return Effect.succeed(raw);
      },
      alertSvc: makeAlertSvc(alerts),
      scanIntervalMs,
      isShuttingDown: () => shuttingDown,
      now: () => nowMs,
      sleep: () => Effect.void,
    }),
  );
  return alerts;
}

describe("engine heartbeat watch", () => {
  it("sends a critical engine_heartbeat_stale alert when cycle_health ages out", async () => {
    const alerts = await runOnce(
      JSON.stringify({ timestamp: 1_000, budgetSkipped: 0, rpc429s: 0 }),
      31_001,
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      type: "engine_heartbeat_stale",
      severity: "critical",
    });
    expect(alerts[0]?.message).toContain("Engine heartbeat stale");
    expect(alerts[0]?.data).toEqual({
      ageMs: 30_001,
      scanIntervalMs: 10_000,
      staleAfterMs: 30_000,
    });
  });

  it("stays quiet when the heartbeat is fresh or absent", async () => {
    const fresh = await runOnce(
      JSON.stringify({ timestamp: 1_000, budgetSkipped: 0, rpc429s: 0 }),
      11_000,
    );
    const atThreshold = await runOnce(
      JSON.stringify({ timestamp: 1_000, budgetSkipped: 0, rpc429s: 0 }),
      31_000,
    );
    const absent = await runOnce(null, 100_000);
    expect(fresh).toHaveLength(0);
    expect(atThreshold).toHaveLength(0);
    expect(absent).toHaveLength(0);
  });
});
