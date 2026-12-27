import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { AlertApi, EngineAlert } from "../engine/services.js";
import { announceSafetyPauseTransition } from "../engine/cycle/safety-pause-alerts.js";

describe("safety pause alerts", () => {
  it("sends a critical alert on arm and resolve transitions once", async () => {
    const alerts: EngineAlert[] = [];
    const alertSvc: AlertApi = {
      sendAlert: (alert) =>
        Effect.sync(() => {
          alerts.push(alert);
        }),
      recordFeeClaim: () => Effect.void,
    };
    const run = (pause: Parameters<typeof announceSafetyPauseTransition>[1]) =>
      Effect.runPromise(announceSafetyPauseTransition(alertSvc, pause));

    await run(null);
    alerts.length = 0;

    const armed = { reason: "daily_drawdown", triggeredAt: 1_000, resolvedAt: null };
    await run(armed);
    await run(armed);
    await run({ ...armed, resolvedAt: 2_000 });

    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({
      type: "safety_pause",
      severity: "critical",
      message: expect.stringContaining("armed: daily_drawdown"),
    });
    expect(alerts[1]).toMatchObject({
      type: "safety_pause",
      severity: "critical",
      message: expect.stringContaining("resolved: daily_drawdown"),
    });
  });

  it("builds the alert payload from the transition", async () => {
    const alerts: EngineAlert[] = [];
    const alertSvc: AlertApi = {
      sendAlert: (alert) =>
        Effect.sync(() => {
          alerts.push(alert);
        }),
      recordFeeClaim: () => Effect.void,
    };
    await Effect.runPromise(
      announceSafetyPauseTransition(alertSvc, {
        reason: "settlement_overdue",
        triggeredAt: 10,
        resolvedAt: null,
      }),
    );
    expect(alerts[0]?.type).toBe("safety_pause");
    expect(alerts[0]?.severity).toBe("critical");
    expect(alerts[0]?.message).toContain("settlement_overdue");
    expect(alerts[0]?.data).toEqual({
      transition: "triggered",
      reason: "settlement_overdue",
      triggeredAt: 10,
      resolvedAt: null,
    });
  });
});
