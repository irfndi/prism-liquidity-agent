import { replayVolumeAuthFeeBandForPool } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AuditLive } from "../engine/audit-service.js";
import { AuditService, DbService, type DbApi } from "../engine/services.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import { DLMMStrategy } from "../engine/strategy-service.js";
import { makePool, makeBinArray, makePosition } from "./helpers.js";
import type { PoolSnapshot } from "../engine/types.js";

// AX-PERF regression guards: the SQL-side targeted queries must be exactly
// equivalent to the legacy full-ledger JS filters they replaced, and the
// audit metrics blob must stay compact (bins dropped). Deterministic —
// sizes and values, not wall-clock times.

function run<T>(eff: Effect.Effect<T, Error, AuditService | DbService>): T {
  // Fresh layer (hence fresh :memory: DB) per run — test isolation.
  // orDie: a failed db effect in these tests is a test failure, surfaced
  // as a defect throw from runSync.
  const layer = Layer.provideMerge(AuditLive, DbLive(":memory:"));
  return Effect.runSync(Effect.provide(eff, layer).pipe(Effect.orDie));
}

const DAY_MS = 86_400_000;
const T0 = 1_800_000_000_000;
const DAY = Math.floor(T0 / DAY_MS) * DAY_MS;
const POOL_A = "PoolA111111111111111111111111111111111111111";
const POOL_B = "PoolB111111111111111111111111111111111111111";

function seedPositions(db: DbApi): void {
  const rows: PositionRecord[] = [
    makePosition({
      positionId: "p1",
      poolAddress: POOL_A,
      positionPubKey: "Pub1",
      timestamp: DAY + 500,
      closedAt: DAY + 1000,
      realizedPnlUsd: 10,
    }),
    makePosition({
      positionId: "p2",
      poolAddress: POOL_A,
      positionPubKey: null,
      timestamp: DAY - 5000,
      closedAt: DAY + 2000,
      realizedPnlUsd: -4,
      positionMode: "hot-window",
    }),
    makePosition({
      positionId: "p3",
      poolAddress: POOL_A,
      positionPubKey: null,
      timestamp: DAY + 100,
      paperExitedAt: DAY + 3000,
      closedAt: null,
      realizedPnlUsd: 7,
      positionMode: "hot-window",
    }),
    makePosition({
      positionId: "p4",
      poolAddress: POOL_A,
      positionPubKey: null,
      timestamp: DAY - 1000,
      closedAt: DAY - DAY_MS + 1000,
      realizedPnlUsd: 100,
    }),
    makePosition({
      positionId: "p5",
      poolAddress: POOL_A,
      positionPubKey: "Pub5",
      timestamp: DAY + 2000,
      closedAt: DAY + 4000,
      realizedPnlUsd: null,
      positionMode: "hot-window",
    }),
    makePosition({
      positionId: "p6",
      poolAddress: POOL_A,
      positionPubKey: null,
      timestamp: DAY + 3000,
      closedAt: null,
      realizedPnlUsd: null,
    }),
  ];
  for (const row of rows) run(db.savePosition(row));
}

interface LegacyClosedRow {
  readonly closedAt: number | null;
  readonly paperExitedAt: number | null;
  readonly realizedPnlUsd: number | null;
  readonly positionMode?: string | null | undefined;
  readonly positionPubKey: string | null;
  readonly poolAddress: string;
  readonly timestamp: number;
}

function legacyDailySum(rows: ReadonlyArray<LegacyClosedRow>): number {
  return rows.reduce(
    (s, p) =>
      p.closedAt !== null && p.closedAt >= DAY && p.realizedPnlUsd !== null
        ? s + p.realizedPnlUsd
        : s,
    0,
  );
}

function legacyHotSum(rows: ReadonlyArray<LegacyClosedRow>): number {
  return rows
    .filter((p) => p.positionMode === "hot-window")
    .reduce((s, p) => {
      const at = p.closedAt ?? p.paperExitedAt ?? 0;
      return at >= DAY && at < DAY + DAY_MS ? s + (p.realizedPnlUsd ?? 0) : s;
    }, 0);
}

function legacyChurnCount(rows: ReadonlyArray<LegacyClosedRow>): number {
  return rows.filter(
    (p) =>
      (p.closedAt !== null || p.paperExitedAt !== null) &&
      p.poolAddress === POOL_A &&
      p.positionMode !== "hot-window" &&
      p.timestamp >= DAY &&
      p.timestamp < DAY + DAY_MS,
  ).length;
}

function legacyPaperSum(rows: ReadonlyArray<LegacyClosedRow>): number {
  return rows.reduce(
    (s, p) =>
      p.positionPubKey === null && p.realizedPnlUsd !== null && Number.isFinite(p.realizedPnlUsd)
        ? s + p.realizedPnlUsd
        : s,
    0,
  );
}

describe("AX-PERF targeted closed-ledger queries equal legacy JS filters", () => {
  it("daily/hot/paper sums and churn count match full-ledger semantics", () => {
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        seedPositions(db);
        const closed = yield* db.getClosedPositions();

        // Legacy semantics, reimplemented from the pre-AX-PERF call sites.
        const legacyDaily = legacyDailySum(closed);
        const legacyHot = legacyHotSum(closed);
        const legacyChurn = legacyChurnCount(closed);
        const legacyPaper = legacyPaperSum(closed);

        expect(yield* db.getDailyRealizedPnlSum(DAY)).toBe(legacyDaily);
        expect(legacyDaily).toBe(6);
        expect(yield* db.getHotWindowRealizedSumSince(DAY)).toBe(legacyHot);
        expect(legacyHot).toBe(3);
        expect(yield* db.countPoolClosedEntriesOpenedOnDay(POOL_A, DAY)).toBe(legacyChurn);
        expect(legacyChurn).toBe(1);
        expect(yield* db.getPaperClosedRealizedSum()).toBe(legacyPaper);
        expect(legacyPaper).toBe(103);
      }),
    );
  });

  it("recent realizations: newest known-first window, baseline filter applied", () => {
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        seedPositions(db);
        const win = yield* db.getRecentClosedRealizations({ limit: 2, useSol: false });
        expect(win.map((w) => w.realizedPnlUsd)).toEqual([7, -4]);
        expect(win[0]?.closedAt).toBe(DAY + 3000);
        const since = yield* db.getRecentClosedRealizations({
          limit: 10,
          useSol: false,
          sinceClosedAtMs: DAY + 2500,
        });
        expect(since.map((w) => w.realizedPnlUsd)).toEqual([7]);
        // Review M1: fractional window config must floor (legacy JS did);
        // a fractional SQL LIMIT throws SQLITE_MISMATCH and fail-opens.
        const fractional = yield* db.getRecentClosedRealizations({ limit: 2.7, useSol: false });
        expect(fractional.map((w) => w.realizedPnlUsd)).toEqual([7, -4]);
      }),
    );
  });

  it("events-by-position returns only that position's events", () => {
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        seedPositions(db);
        yield* db.savePositionEvent({
          id: "ev1",
          poolAddress: POOL_A,
          positionPubKey: "Pub1",
          positionId: "p1",
          event: "REBALANCE",
          valueUsd: 1,
          feesUsd: null,
          price: 150,
          metadata: { modeledCostUsd: 0.5 },
          createdAt: DAY + 600,
        });
        yield* db.savePositionEvent({
          id: "ev2",
          poolAddress: POOL_A,
          positionPubKey: null,
          positionId: "p2",
          event: "REBALANCE",
          valueUsd: 1,
          feesUsd: null,
          price: 150,
          metadata: { modeledCostUsd: 0.25 },
          createdAt: DAY + 700,
        });
        const p1Events = yield* db.getPositionEventsByPosition("p1");
        expect(p1Events).toHaveLength(1);
        expect(p1Events[0]?.id).toBe("ev1");
      }),
    );
  });

  it("cycle-state update persists mark/fees/OOR and leaves other columns untouched", () => {
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        seedPositions(db);
        const before = yield* db.getPosition("p6");
        yield* db.updatePositionCycleState("p6", {
          currentValueUsd: 1234,
          highestValueUsd: 1400,
          cumulativeFeesClaimedUsd: 42,
          outOfRangeSince: DAY + 9000,
          oorCycleCount: 3,
        });
        const after = yield* db.getPosition("p6");
        expect(after?.currentValueUsd).toBe(1234);
        expect(after?.highestValueUsd).toBe(1400);
        expect(after?.cumulativeFeesClaimedUsd).toBe(42);
        expect(after?.outOfRangeSince).toBe(DAY + 9000);
        expect(after?.oorCycleCount).toBe(3);
        expect(after?.depositedUsd).toBe(before?.depositedUsd);
        expect(after?.timestamp).toBe(before?.timestamp);
      }),
    );
  });

  it("light snapshots preserve scalars; bin-range existence is exact", () => {
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const snap: PoolSnapshot = {
          poolAddress: POOL_A,
          timestamp: DAY + 10,
          activeBinId: 5000,
          tvlUsd: 250_000,
          volume24hUsd: 80_000,
          fees24hUsd: 900,
          apr: 131,
          currentPrice: 150,
          binStep: 20,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          binArray: makeBinArray(5000),
          statsSource: "datapi",
        };
        yield* db.saveSnapshot(snap);
        const light = yield* db.getLightSnapshots(POOL_A, DAY, DAY + DAY_MS);
        expect(light).toHaveLength(1);
        expect(light[0]?.tvlUsd).toBe(250_000);
        expect(light[0]?.currentPrice).toBe(150);
        expect(light[0]?.volume24hUsd).toBe(80_000);
        expect(light[0]?.statsSource).toBe("datapi");
        expect(light[0]?.binArray.bins).toHaveLength(0);
        const until = DAY + DAY_MS;
        expect(yield* db.existsSnapshotInBinRange(POOL_A, DAY, until, 4990, 5010)).toBe(true);
        expect(yield* db.existsSnapshotInBinRange(POOL_A, DAY, until, 5010, 5020)).toBe(false);
        expect(yield* db.existsSnapshotInBinRange(POOL_B, DAY, until, 4990, 5010)).toBe(false);
        // Future-dated snapshots (timestamp > until) are not evidence (L4).
        expect(yield* db.existsSnapshotInBinRange(POOL_A, until, until + DAY_MS, 4990, 5010)).toBe(
          false,
        );
      }),
    );
  });

  it("pool warning existence is pool-scoped", () => {
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const now = Date.now();
        expect(yield* db.hasRecentPoolWarning(POOL_A, now - 7 * DAY_MS)).toBe(false);
        yield* db.insertMemory({ category: "warning", content: "perf warn", poolAddress: POOL_A });
        expect(yield* db.hasRecentPoolWarning(POOL_A, now - 7 * DAY_MS)).toBe(true);
        expect(yield* db.hasRecentPoolWarning(POOL_B, now - 7 * DAY_MS)).toBe(false);
      }),
    );
  });
});

function recordBenchDecision() {
  return Effect.gen(function* () {
    const audit = yield* AuditService;
    const db = yield* DbService;
    const pool = makePool();
    const metrics = DLMMStrategy.computeMetrics(
      pool,
      makeBinArray(5000, 20),
      90_000,
      undefined,
      false,
      replayVolumeAuthFeeBandForPool(pool),
    );
    yield* audit.recordDecision({
      timestamp: T0,
      cycleId: "perf-cycle",
      poolAddress: pool.address,
      action: "HOLD",
      confidence: 0.8,
      reasoning: "perf",
      metrics,
      riskResult: { approved: true, reason: "ok" },
      executed: false,
      paperTrading: true,
    });
    const rows = yield* db.getRecentAudit(1);
    const recent = yield* audit.getRecentDecisions(1);
    return {
      pool,
      metrics,
      storedJson: rows[0]?.metricsJson ?? "",
      restored: recent[0]?.metrics,
    };
  });
}

describe("AX-PERF audit metrics compaction", () => {
  it("stores scalars without bins (~6 KB → <1.5 KB)", () => {
    const { storedJson } = run(recordBenchDecision());
    expect(storedJson.length).toBeGreaterThan(0);
    expect(storedJson.length).toBeLessThan(1500);
  });

  it("round-trips scalar values, drops only the bin rows", () => {
    const { pool, metrics, restored } = run(recordBenchDecision());
    expect(restored?.feeIlRatio).toBe(metrics.feeIlRatio);
    expect(restored?.volumeAuthenticity).toBe(metrics.volumeAuthenticity);
    expect(restored?.binUtilization).toBe(metrics.binUtilization);
    expect(restored?.provenance).toBe(metrics.provenance);
    expect(restored?.pool.tvlUsd).toBe(pool.tvlUsd);
    expect(restored?.binArray.bins).toHaveLength(0);
    expect(restored?.binArray.activeBinId).toBe(5000);
  });
});
