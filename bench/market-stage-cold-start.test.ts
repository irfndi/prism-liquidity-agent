/**
 * Issue #1255 — market-stage cold-start SOL daily backfill and cycle-0 warm
 * start. Covers the pure backfill/warm-start rules, the telemetry runtime
 * wiring, and the real-SQLite measured SOL close read.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vitest";
import { DbService } from "../engine/services.js";
import { DbLive } from "../engine/db-service.js";
import { makePosition } from "./helpers.js";
import type { DecisionRecord } from "../engine/contracts/strategy-and-risk.js";
import { refreshMarketStageTelemetry } from "../engine/cycle/market-stage-telemetry.js";
import {
  MARKET_STAGE_HISTORY_METADATA_KEY,
  MARKET_STAGE_SOL_BACKFILL_MIN_DAYS,
  MARKET_STAGE_SOL_DAILY_METADATA_KEY,
  backfillSolDailyRing,
  parseMarketStageHistory,
  parseSolDailyRing,
  resolveMarketStageWarmStart,
  serializeMarketStageHistory,
  serializeSolDailyRing,
  utcDayKey,
  type MarketStageHistoryEntry,
} from "../engine/market-stage-telemetry.js";
import type { MarketStageResult } from "../engine/market-stage.js";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

afterEach(() => {
  // no shared globals; kept for symmetry with other suites.
});

function historyEntry(at: number, stage: MarketStageResult["stage"]): MarketStageHistoryEntry {
  return {
    at,
    cycleId: `cycle-${at}`,
    stage,
    known: { solTrend: true, feeAltitude: true, herding: true, crash: false },
    reasons: [
      `stage=${stage}`,
      "solTrend: flat",
      "feeAltitude: ratio=0.4x baseline",
      "herding: calm",
      "crash: unknown",
    ],
  };
}

function measuredDays(days: ReadonlyArray<{ day: string; close: number }>) {
  return days;
}

function makeRuntime(
  initialMetadata: Record<string, string>,
  options: {
    readonly measuredSolDays?: ReadonlyArray<{ readonly day: string; readonly close: number }>;
    readonly liveSolPriceUsd?: number | null;
    readonly feeMap?: ReadonlyMap<
      string,
      { readonly feeAprPct: number; readonly tvlUsd: number; readonly measured: boolean }
    >;
  } = {},
) {
  const metadata = new Map<string, string>(Object.entries(initialMetadata));
  const decisions: DecisionRecord[] = [];
  const rt = {
    config: { paperTrading: true, marketStagePolicyEnabled: false },
    db: {
      getMetadata: (key: string) => Effect.succeed(metadata.get(key) ?? null),
      setMetadata: (key: string, value: string) =>
        Effect.sync(() => {
          metadata.set(key, value);
        }),
      ...(options.measuredSolDays !== undefined
        ? {
            getMeasuredSolDailyCloses: () => Effect.succeed(options.measuredSolDays ?? []),
          }
        : undefined),
    },
    audit: {
      recordDecision: (record: DecisionRecord) =>
        Effect.sync(() => {
          decisions.push(record);
        }),
    },
    poolsToScan: [...(options.feeMap?.keys() ?? [])],
    poolFeeAprByAddress: options.feeMap ?? new Map(),
    cycleHerdingAssessment: null,
    liveCycleSolPriceUsd: options.liveSolPriceUsd ?? null,
    cycleSolPriceUsdForEquity: null,
    marketStageResult: {
      stage: "unknown",
      known: { solTrend: false, feeAltitude: false, herding: false, crash: false },
      reasons: ["stage=unknown: no stage rule confirmed"],
    } satisfies MarketStageResult,
  };
  return { rt, metadata, decisions };
}

describe("market-stage SOL daily backfill (pure)", () => {
  it("fills strictly prior measured UTC days without overriding the ring", () => {
    const ring = [
      { day: "2026-12-25", close: 130 },
      { day: "2026-12-27", close: 140 },
    ];
    const measured = measuredDays([
      { day: "2026-12-20", close: 100 },
      { day: "2026-12-21", close: 101 },
      { day: "2026-12-25", close: 999 },
      { day: "2026-12-27", close: 888 },
      { day: "2026-12-30", close: 150 },
      { day: "2026-12-31", close: 160 },
    ]);
    const filled = backfillSolDailyRing(ring, measured, "2026-12-30");
    expect(filled).toEqual([
      { day: "2026-12-20", close: 100 },
      { day: "2026-12-21", close: 101 },
      { day: "2026-12-25", close: 130 },
      { day: "2026-12-27", close: 140 },
    ]);
  });

  it("leaves the ring untouched once 7 distinct UTC days exist", () => {
    const ring = Array.from({ length: MARKET_STAGE_SOL_BACKFILL_MIN_DAYS }, (_, i) => ({
      day: `2026-12-${String(20 + i).padStart(2, "0")}`,
      close: 100 + i,
    }));
    const filled = backfillSolDailyRing(ring, [{ day: "2026-12-10", close: 50 }], "2026-12-30");
    expect(filled).toEqual(ring);
  });

  it("drops non-finite/non-positive closes and stale closes outside the recent ring window", () => {
    const measured = [
      { day: "2026-11-01", close: 200 },
      { day: "2026-12-01", close: Number.NaN },
      { day: "2026-12-02", close: 0 },
      { day: "2026-12-03", close: -5 },
      ...Array.from({ length: 13 }, (_, i) => ({
        day: `2026-12-${String(17 + i).padStart(2, "0")}`,
        close: 100 + i,
      })),
    ];
    const filled = backfillSolDailyRing([], measured, "2026-12-30");
    expect(filled).toHaveLength(13);
    expect(filled[0]?.day).toBe("2026-12-17");
    expect(filled.every((point) => point.close > 0)).toBe(true);
    expect(filled.some((point) => point.day === "2026-11-01")).toBe(false);
  });
});

describe("market-stage cycle-0 warm start", () => {
  it("carries the last persisted non-unknown stage and skips the bogus sentinel", () => {
    const warm = resolveMarketStageWarmStart([historyEntry(NOW - 60_000, "thin")], NOW);
    expect(warm?.stage).toBe("thin");
    expect(warm?.known).toEqual({
      solTrend: true,
      feeAltitude: true,
      herding: true,
      crash: false,
    });
    expect(warm?.reasons[0]).toContain("warm-start");
    expect(resolveMarketStageWarmStart([historyEntry(NOW - 60_000, "unknown")], NOW)).toBeNull();
    expect(resolveMarketStageWarmStart([historyEntry(NOW - 2 * DAY_MS, "thin")], NOW)).toBeNull();
  });

  it("does not append or audit a cycle-0 unknown row when hydration is pending", async () => {
    const entry = historyEntry(NOW - 60_000, "thin");
    const { rt, metadata, decisions } = makeRuntime({
      [MARKET_STAGE_HISTORY_METADATA_KEY]: serializeMarketStageHistory([entry]),
    });
    await Effect.runPromise(refreshMarketStageTelemetry(rt, "cycle-0", NOW));

    expect(rt.marketStageResult.stage).toBe("thin");
    expect(decisions).toHaveLength(0);
    expect(
      parseMarketStageHistory(metadata.get(MARKET_STAGE_HISTORY_METADATA_KEY) ?? null),
    ).toEqual([entry]);
  });

  it("still appends unknown when the cycle has a real scanned fee signal", async () => {
    const entry = historyEntry(NOW - 60_000, "thin");
    const feeMap = new Map([["PoolA", { feeAprPct: 365, tvlUsd: 100_000, measured: true }]]);
    const { rt, metadata, decisions } = makeRuntime(
      { [MARKET_STAGE_HISTORY_METADATA_KEY]: serializeMarketStageHistory([entry]) },
      { feeMap },
    );
    await Effect.runPromise(refreshMarketStageTelemetry(rt, "cycle-1", NOW));
    expect(rt.marketStageResult.stage).toBe("unknown");
    expect(decisions.length).toBeGreaterThan(0);
    expect(
      parseMarketStageHistory(metadata.get(MARKET_STAGE_HISTORY_METADATA_KEY) ?? null).length,
    ).toBe(2);
  });
});

describe("market-stage telemetry SOL backfill wiring", () => {
  it("persists backfilled measured days and keeps existing ring entries", async () => {
    const existingToday = { day: utcDayKey(NOW), close: 150 };
    const existing = { day: "2026-12-24", close: 999 };
    const measured = [
      { day: "2026-12-24", close: 100 },
      { day: "2026-12-25", close: 101 },
      { day: "2026-12-26", close: 102 },
      { day: "2026-12-27", close: 103 },
      { day: "2026-12-28", close: 104 },
      { day: "2026-12-29", close: 105 },
    ];
    const { rt, metadata } = makeRuntime(
      {
        [MARKET_STAGE_SOL_DAILY_METADATA_KEY]: serializeSolDailyRing([existing, existingToday]),
      },
      { measuredSolDays: measured, liveSolPriceUsd: 150 },
    );
    await Effect.runPromise(refreshMarketStageTelemetry(rt, "cycle-0", NOW));
    const ring = parseSolDailyRing(metadata.get(MARKET_STAGE_SOL_DAILY_METADATA_KEY) ?? null);
    expect(ring.find((p) => p.day === "2026-12-24")?.close).toBe(999);
    expect(ring.find((p) => p.day === "2026-12-25")?.close).toBe(101);
    expect(ring.find((p) => p.day === "2026-12-29")?.close).toBe(105);
    expect(ring.find((p) => p.day === utcDayKey(NOW))?.close).toBe(150);
    const history = parseMarketStageHistory(
      metadata.get(MARKET_STAGE_HISTORY_METADATA_KEY) ?? null,
    );
    expect(history[0]?.known.solTrend).toBe(true);
  });

  it("fresh empty DB stays fail-closed for solTrend", async () => {
    const { rt, metadata } = makeRuntime({});
    await Effect.runPromise(refreshMarketStageTelemetry(rt, "cycle-0", NOW));
    const history = parseMarketStageHistory(
      metadata.get(MARKET_STAGE_HISTORY_METADATA_KEY) ?? null,
    );
    expect(history[0]?.stage).toBe("unknown");
    expect(history[0]?.known.solTrend).toBe(false);
  });
});

describe("getMeasuredSolDailyCloses (real SQLite)", () => {
  it("returns one finite positive close per UTC day from positions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-sol-daily-"));
    const dbPath = join(dir, "prism.db");
    const day1 = Date.UTC(2026, 11, 20, 8);
    const day1Later = Date.UTC(2026, 11, 20, 20);
    const day2 = Date.UTC(2026, 11, 21, 8);
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          positionId: "pos-day1-early",
          poolAddress: "PoolSolDaily1111111111111111111111111111111",
          timestamp: day1,
          entrySolPriceUsd: 120,
        }),
      );
      yield* db.savePosition(
        makePosition({
          positionId: "pos-day1-late",
          poolAddress: "PoolSolDaily1111111111111111111111111111111",
          timestamp: day1Later,
          entrySolPriceUsd: 121,
        }),
      );
      yield* db.savePosition(
        makePosition({
          positionId: "pos-day2",
          poolAddress: "PoolSolDaily1111111111111111111111111111111",
          timestamp: day2,
          entrySolPriceUsd: 122,
        }),
      );
      yield* db.savePosition(
        makePosition({
          positionId: "pos-unpriced",
          poolAddress: "PoolSolDaily1111111111111111111111111111111",
          timestamp: day2 + 60_000,
          entrySolPriceUsd: null,
        }),
      );
      return yield* db.getMeasuredSolDailyCloses!();
    });
    try {
      const rows = await Effect.runPromise(Effect.provide(effect, DbLive(dbPath)));
      expect(rows).toEqual([
        { day: "2026-12-20", close: 121 },
        { day: "2026-12-21", close: 122 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
