import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";

interface AuditOverrides {
  readonly action?: string;
  readonly confidence?: number;
  readonly executed?: boolean;
  readonly metricsJson?: string | null;
  readonly riskResultJson?: string | null;
  readonly ruleIdsJson?: string | null;
  readonly error?: string | null;
  readonly positionId?: string | null;
}

function auditRow(id: string, timestamp: number, overrides: AuditOverrides = {}) {
  return {
    id,
    timestamp,
    cycleId: `cycle-${id}`,
    poolAddress: `Pool${id}`,
    action: "HOLD",
    confidence: 0.5,
    reasoning: `reason-${id}`,
    metricsJson: JSON.stringify({ feeIlRatio: 2 }),
    riskResultJson: JSON.stringify({ approved: true, reason: "ok" }),
    executed: false,
    paperTrading: true,
    txSignature: null,
    error: null,
    ruleIdsJson: null,
    policyVersion: "v1",
    positionId: null,
    ...overrides,
  };
}

describe("projected recent audit summaries", () => {
  it("reads scalar decision fields without parsing metrics/risk/rule JSON", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.saveAudit(
            auditRow("ok", 1_000, {
              action: "ENTER",
              confidence: 0.85,
              executed: true,
              metricsJson: JSON.stringify({ huge: "x".repeat(1024) }),
              ruleIdsJson: JSON.stringify(["seed-rule"]),
              error: "rpc-down",
              positionId: "pos-1",
            }),
          );
          // Malformed JSON must not affect the projected summary path: it
          // never reads/parses those blobs at all.
          yield* db.saveAudit(
            auditRow("broken-json", 2_000, {
              metricsJson: "{not-valid-json",
              riskResultJson: "{not-valid",
              ruleIdsJson: "{not-valid",
            }),
          );
          const readSummaries = db.getRecentAuditSummaries;
          if (readSummaries === undefined) throw new Error("missing getRecentAuditSummaries");
          const summaries = yield* readSummaries(10);
          const rawRows = yield* db.getRecentAudit(10);
          return { summaries, rawRows };
        }),
        DbLive(":memory:"),
      ),
    );

    expect(result.summaries).toEqual([
      {
        timestamp: 2_000,
        cycleId: "cycle-broken-json",
        poolAddress: "Poolbroken-json",
        action: "HOLD",
        confidence: 0.5,
        reasoning: "reason-broken-json",
        executed: false,
        paperTrading: true,
        error: null,
        ruleIdsJson: "{not-valid",
        positionId: null,
      },
      {
        timestamp: 1_000,
        cycleId: "cycle-ok",
        poolAddress: "Poolok",
        action: "ENTER",
        confidence: 0.85,
        reasoning: "reason-ok",
        executed: true,
        paperTrading: true,
        error: "rpc-down",
        ruleIdsJson: JSON.stringify(["seed-rule"]),
        positionId: "pos-1",
      },
    ]);
    // Malformed JSON stays untouched in the full row read; the projected
    // consume-only-scalars path still returns clean summaries.
    expect(result.rawRows[0]?.metricsJson).toBe("{not-valid-json");
    expect(result.summaries).toHaveLength(2);
    expect(Object.keys(result.summaries[0] ?? {})).not.toContain("metrics");
    expect(Object.keys(result.summaries[0] ?? {})).not.toContain("metricsJson");
    expect(Object.keys(result.summaries[0] ?? {})).not.toContain("riskResultJson");
  });

  it("preserves the full getRecentAudit readback contract", async () => {
    const rows = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.saveAudit(auditRow("full", 3_000));
          return yield* db.getRecentAudit(1);
        }),
        DbLive(":memory:"),
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metricsJson).toContain("feeIlRatio");
    expect(rows[0]?.action).toBe("HOLD");
  });
});
