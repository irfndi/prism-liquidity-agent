import { describe, it, expect, beforeAll } from "vitest";
import fs from "fs";
import path from "path";
import { Effect, Layer } from "effect";
import { AuditLive } from "../engine/audit-service.js";
import { AuditService } from "../engine/services.js";
import { DbLive } from "../engine/db-service.js";
import { LEGACY_DECISION_POLICY_VERSION } from "../engine/rule-attribution.js";

const tmpDir = path.resolve("bench/tmp-audit");
let testId = 0;

describe("AuditService", () => {
  beforeAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  function makeLayer() {
    return Layer.provide(AuditLive, DbLive(":memory:"));
  }

  function makeRecord(
    overrides: Partial<{
      action: string;
      confidence: number;
      timestamp: number;
      reasoning: string;
      riskResult: { approved: boolean; reason: string };
      ruleIds: readonly string[];
      policyVersion: string;
      positionId: string | null;
    }> = {},
  ) {
    return {
      timestamp: overrides.timestamp ?? Date.now(),
      cycleId: "cycle-1",
      poolAddress: "Pool111111111111111111111111111111111111111",
      action: overrides.action ?? "ENTER",
      confidence: overrides.confidence ?? 0.8,
      reasoning: overrides.reasoning ?? "test",
      riskResult: overrides.riskResult ?? { approved: true, reason: "ok" },
      executed: true,
      paperTrading: true,
      ruleIds: overrides.ruleIds,
      policyVersion: overrides.policyVersion,
      positionId: overrides.positionId,
    };
  }

  function run<T, E, R>(effect: Effect.Effect<T, E, R>, layer: Layer.Layer<R, never, never>): T {
    return Effect.runSync(Effect.provide(effect, layer));
  }

  it("records a decision", () => {
    testId++;
    const layer = makeLayer();
    const api = run(
      Effect.gen(function* () {
        return yield* AuditService;
      }),
      layer,
    );

    run(api.recordDecision(makeRecord()), layer);

    const recent = run(api.getRecentDecisions(10), layer);
    expect(recent).toHaveLength(1);
    expect(recent[0]!.action).toBe("ENTER");
  });

  it("returns recent decisions in reverse order", () => {
    testId++;
    const layer = makeLayer();
    const api = run(
      Effect.gen(function* () {
        return yield* AuditService;
      }),
      layer,
    );

    run(api.recordDecision(makeRecord({ action: "ENTER", timestamp: 1 })), layer);
    run(api.recordDecision(makeRecord({ action: "HOLD", timestamp: 2 })), layer);

    const recent = run(api.getRecentDecisions(10), layer);
    expect(recent).toHaveLength(2);
    expect(recent[0]!.action).toBe("HOLD");
    expect(recent[1]!.action).toBe("ENTER");
  });

  it("limits results", () => {
    testId++;
    const layer = makeLayer();
    const api = run(
      Effect.gen(function* () {
        return yield* AuditService;
      }),
      layer,
    );

    for (let i = 0; i < 5; i++) {
      run(api.recordDecision(makeRecord()), layer);
    }

    const recent = run(api.getRecentDecisions(2), layer);
    expect(recent).toHaveLength(2);
  });

  it("keeps same-cycle same-millisecond decisions unique", () => {
    testId++;
    const layer = makeLayer();
    const api = run(
      Effect.gen(function* () {
        return yield* AuditService;
      }),
      layer,
    );
    const record = makeRecord({ timestamp: 1234 });

    run(api.recordDecision(record), layer);
    run(api.recordDecision(record), layer);

    expect(run(api.getRecentDecisions(10), layer)).toHaveLength(2);
  });

  it("round-trips structured rule, policy, and position attribution", () => {
    const layer = makeLayer();
    const api = run(
      Effect.gen(function* () {
        return yield* AuditService;
      }),
      layer,
    );
    run(
      api.recordDecision(
        makeRecord({
          ruleIds: ["rule-a", "rule-a", "rule-b"],
          policyVersion: "policy-v1",
          positionId: "position-1",
        }),
      ),
      layer,
    );
    const recent = run(api.getRecentDecisions(1), layer);
    expect(recent[0]?.ruleIds).toEqual(["rule-a", "rule-b"]);
    expect(recent[0]?.policyVersion).toBe("policy-v1");
    expect(recent[0]?.positionId).toBe("position-1");
  });

  it("normalizes missing attribution without inventing a position", () => {
    const layer = makeLayer();
    const api = run(
      Effect.gen(function* () {
        return yield* AuditService;
      }),
      layer,
    );
    run(
      api.recordDecision(
        makeRecord({
          reasoning: "[reason-rule] rejected",
          riskResult: { approved: false, reason: "[risk-rule] blocked" },
        }),
      ),
      layer,
    );
    const recent = run(api.getRecentDecisions(1), layer);
    expect(recent[0]?.ruleIds).toEqual(["reason-rule", "risk-rule"]);
    expect(recent[0]?.policyVersion).toBe(LEGACY_DECISION_POLICY_VERSION);
    expect(recent[0]?.positionId).toBeUndefined();
  });

  it("returns empty array when no records", () => {
    testId++;
    const layer = makeLayer();
    const api = run(
      Effect.gen(function* () {
        return yield* AuditService;
      }),
      layer,
    );

    const recent = run(api.getRecentDecisions(10), layer);
    expect(recent).toHaveLength(0);
  });
});
