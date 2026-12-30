// Perf bench (AX-PERF): deterministic, offline microbench of the hot paths.
// Run: bun scripts/perf-bench.ts   (add --json for machine-readable output)
// Measures: replay kernel, computeMetrics, audit record+readback (bytes+time),
// DB file writes, logger emit. No network. DB/log writes go to a tmp dir.
process.env.PRISM_DATA_DIR = process.env.PRISM_DATA_DIR ?? "/tmp/prism-perf-bench";

import { replayVolumeAuthFeeBandForPool } from "../ops/backtest/replay/ops-market-guards.js";
import fs from "fs";
import os from "os";
import path from "path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DLMMStrategy } from "../engine/strategy-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AuditService, DbService } from "../engine/services.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import { stringifySafe } from "../engine/bigint-json.js";
import { createLogger } from "../engine/logger.js";
import type { PoolState, BinArray, PoolMetrics, PoolSnapshot } from "../engine/types.js";
import { generateMockHistory, runBacktestFromTicks, createSeededRandom } from "../ops/backtest.js";
import type { BacktestConfig } from "../ops/backtest.js";

function timeit(label: string, n: number, fn: () => void): number {
  const t0 = performance.now();
  for (let i = 0; i < n; i++) fn();
  const ms = performance.now() - t0;
  timings[label] = { totalMs: round(ms), perOpUs: round((ms / n) * 1000), ops: n };
  return ms;
}
const round = (x: number) => Math.round(x * 100) / 100;

interface BenchTiming {
  readonly totalMs: number;
  readonly perOpUs: number;
  readonly ops: number;
}
const timings: Record<string, BenchTiming> = {};
const scalars: Record<string, number> = {};

// Cold-start import cost/RSS for representative modules (fresh subprocess per
// target, mirroring a CLI/engine invocation). Regression visibility for #578;
// non-gating since wall time varies with host load.
interface ColdStartProbe {
  readonly importMs: number;
  readonly rssMb: number;
}

function measureColdStart(target: string): ColdStartProbe {
  const absolute = path.resolve(import.meta.dir, "..", target);
  const code = `const t0 = performance.now(); await import(${JSON.stringify(absolute)}); console.log(Math.round(performance.now() - t0) + "," + Math.round(process.memoryUsage().rss / 1048576));`;
  const result = Bun.spawnSync({
    cmd: [process.execPath, "-e", code],
    cwd: path.resolve(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const line = result.stdout.toString().trim().split("\n").pop() ?? "";
  const [msRaw, rssRaw] = line.split(",");
  const importMs = Number(msRaw);
  const rssMb = Number(rssRaw);
  if (!Number.isFinite(importMs) || !Number.isFinite(rssMb)) {
    throw new Error(
      `cold-start probe failed for ${target} (exit ${result.exitCode}): ${result.stderr.toString().slice(0, 500)}`,
    );
  }
  return { importMs, rssMb };
}

for (const target of [
  "cli/runtime.ts",
  "cli/proposals.ts",
  "engine/config-service.ts",
  "engine/db.ts",
  "ops/backtest.ts",
  "engine/adapter-service.ts",
  "engine/program.ts",
]) {
  const probe = measureColdStart(target);
  // \`cli/*\` probes are the light-command graph: \`cli/runtime.ts\` is imported by
  // every command group and \`cli/proposals.ts\` is a representative non-engine
  // command, so a regression there re-adds the Solana SDK graph to commands
  // that never touch a pool (issue #578, guarded by check:boundaries).
  const key = target
    .replace(/^engine\//, "")
    .replace(/^ops\//, "")
    .replace(/^cli\//, "cli-")
    .replace(/\.ts$/, "");
  scalars[`coldStart_${key}_ms`] = probe.importMs;
  scalars[`coldStart_${key}_rssMb`] = probe.rssMb;
}

function makePool(): PoolState {
  return {
    address: "BenchPool1111111111111111111111111111111111111",
    // Synthetic low-entropy addresses (not real mints): the fixture never
    // touches the network, and real mint strings trip secret scanners.
    tokenX: "1111111111111111111111111111111111111111",
    tokenY: "2222222222222222222222222222222222222222",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 250_000,
    volume24hUsd: 80_000,
    fees24hUsd: 900,
    apr: 131,
    activeBinId: 5000,
    binStep: 20,
    currentPrice: 150,
    timestamp: 1_800_000_000_000,
    statsSource: "datapi",
  };
}

function makeBinArray(activeBinId = 5000, halfWidth = 20): BinArray {
  const bins = Array.from({ length: halfWidth * 2 }, (_, i) => ({
    binId: activeBinId - halfWidth + i,
    price: 150 + (i - halfWidth) * 0.1,
    reserveX: BigInt(1_000_000_000),
    reserveY: BigInt(2_000_000_000),
    liquiditySupply: BigInt(1_000_000_000_000),
  }));
  return {
    lowerBinId: activeBinId - halfWidth,
    upperBinId: activeBinId + halfWidth - 1,
    bins,
    activeBinId,
    binStep: 20,
    reservesKnown: true,
  };
}

const pool = makePool();
const binArray = makeBinArray();

// 1) computeMetrics (pure per-pool CPU)
timeit("computeMetrics", 20_000, () =>
  DLMMStrategy.computeMetrics(
    pool,
    binArray,
    240_000,
    undefined,
    false,
    replayVolumeAuthFeeBandForPool(pool),
  ),
);

// 2) Replay kernel (offline backtest)
const CFG: BacktestConfig = {
  halfWidth: 10,
  driftThreshold: 0.1,
  minHoldTicks: 2,
  minNetBenefitUsd: 0,
  maxRebalances: 5,
  maxPositionsPerPool: 2,
  minPoolTvlUsd: 25_000,
};
const ticks = generateMockHistory(
  pool.address,
  7,
  100_000,
  createSeededRandom(42),
  1_800_000_000_000,
);
scalars.replayTicks = ticks.length;
{
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) await runBacktestFromTicks(ticks, CFG);
  const ms = performance.now() - t0;
  timings.replayRunBacktestFromTicks_7d = {
    totalMs: round(ms),
    perOpUs: round((ms / 20) * 1000),
    ops: 20,
  };
}

// 3) Audit: record + readback on a FILE db (fsync-bound like prod)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-perf-"));
const dbPath = path.join(tmpDir, "bench.db");
const layer = Layer.provideMerge(AuditLive, DbLive(dbPath));
const metrics: PoolMetrics = DLMMStrategy.computeMetrics(
  pool,
  binArray,
  240_000,
  undefined,
  false,
  replayVolumeAuthFeeBandForPool(pool),
);
scalars.auditMetricsJsonRawBytes = stringifySafe(metrics).length;

// One program, layer built once (like prod): timing inside sync blocks.
const benchDb = Effect.gen(function* () {
  const api = yield* AuditService;
  const dbApi = yield* DbService;
  const t = (label: string, n: number, body: () => void) => {
    const t0 = performance.now();
    body();
    const ms = performance.now() - t0;
    timings[label] = { totalMs: round(ms), perOpUs: round((ms / n) * 1000), ops: n };
  };
  const rec = {
    timestamp: 1_800_000_000_000,
    cycleId: "bench",
    poolAddress: pool.address,
    action: "HOLD",
    confidence: 0.8,
    reasoning: "bench hold",
    metrics,
    riskResult: { approved: true, reason: "ok" },
    executed: false,
    paperTrading: true,
  };
  const snap: PoolSnapshot = {
    poolAddress: pool.address,
    timestamp: 1_800_000_000_000,
    activeBinId: 5000,
    tvlUsd: 250_000,
    volume24hUsd: 80_000,
    fees24hUsd: 900,
    apr: 131,
    currentPrice: 150,
    binStep: 20,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: { ...binArray, bins: [] },
    statsSource: "datapi",
  };
  yield* Effect.sync(() => {
    t("auditRecordDecision_fileDb", 1000, () => {
      for (let i = 0; i < 1000; i++) Effect.runSync(api.recordDecision(rec));
    });
    t("auditGetRecentDecisions20_fileDb", 200, () => {
      for (let i = 0; i < 200; i++) Effect.runSync(api.getRecentDecisions(20));
    });
    t("auditGetRecentAuditSummaries20_fileDb", 200, () => {
      const readSummaries = dbApi.getRecentAuditSummaries;
      if (readSummaries === undefined) return;
      for (let i = 0; i < 200; i++) Effect.runSync(readSummaries(20));
    });
    t("dbGetRecentAudit20_fileDb", 200, () => {
      for (let i = 0; i < 200; i++) Effect.runSync(dbApi.getRecentAudit(20));
    });
    t("dbSaveSnapshot_fileDb", 1000, () => {
      for (let i = 0; i < 1000; i++) {
        Effect.runSync(dbApi.saveSnapshot({ ...snap, timestamp: 1_800_000_000_000 + i }));
      }
    });
    scalars.auditMetricsJsonStoredBytes =
      Effect.runSync(dbApi.getRecentAudit(1))[0]?.metricsJson?.length ?? 0;

    // 4b) Realistic per-cycle persistence tail: 30 pools × (snapshot + audit)
    // repeated 100 cycles, autocommit per row vs one transaction per cycle.
    const beginBatch = dbApi.beginPersistenceBatch;
    const flushBatch = dbApi.flushPersistenceBatch;
    if (beginBatch !== undefined && flushBatch !== undefined) {
      const cycles = 100;
      const perCycle = 30;
      const ops = cycles * perCycle;
      t("cyclePersistence30_autocommit", ops, () => {
        for (let c = 0; c < cycles; c++) {
          const base = 1_810_000_000_000 + c * 1000;
          for (let i = 0; i < perCycle; i++) {
            Effect.runSync(dbApi.saveSnapshot({ ...snap, timestamp: base + i }));
            Effect.runSync(api.recordDecision({ ...rec, timestamp: base + i }));
          }
        }
      });
      t("cyclePersistence30_batched", ops, () => {
        for (let c = 0; c < cycles; c++) {
          const base = 1_820_000_000_000 + c * 1000;
          Effect.runSync(beginBatch());
          for (let i = 0; i < perCycle; i++) {
            Effect.runSync(dbApi.saveSnapshot({ ...snap, timestamp: base + i }));
            Effect.runSync(api.recordDecision({ ...rec, timestamp: base + i }));
          }
          Effect.runSync(flushBatch());
        }
      });
    }

    // 5) Closed-ledger structural comparison: legacy full fetch + JS filters
    // (per-pool-per-cycle pattern) vs targeted SQL-side queries, on a
    // 10k-row closed history (~40 days at fast-churn 250 closes/day).
    const DAY_MS = 86_400_000;
    const dayStart = Math.floor(1_800_000_000_000 / DAY_MS) * DAY_MS;
    const closedRow = (i: number): PositionRecord => ({
      positionId: `bench-closed-${i}`,
      poolAddress: pool.address,
      positionPubKey: `BenchPub${i}`,
      depositedUsd: 100,
      currentValueUsd: 95,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      activeBinId: 5000,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: dayStart - 40 * DAY_MS + i * 1000,
      outOfRangeSince: null,
      oorCycleCount: 0,
      lastFeeClaimAt: 0,
      trailingStopThreshold: null,
      highestValueUsd: 100,
      lastRebalanceAt: 0,
      paperExitedAt: null,
      entrySignalTimestamp: null,
      entrySignalSnapshotId: null,
      entryPriceUsd: 150,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0,
      closedAt: dayStart - 40 * DAY_MS + i * 1000 + 500,
      realizedPnlUsd: i % 7 === 0 ? null : (i % 13) - 6,
    });
    for (let i = 0; i < 10_000; i++) Effect.runSync(dbApi.savePosition(closedRow(i)));
    t("legacyClosedLedger_dailySum", 20, () => {
      const closed = Effect.runSync(dbApi.getClosedPositions());
      scalars.closedRowsLegacy = closed.length;
      closed.reduce(
        (s, p) =>
          p.closedAt !== null && p.closedAt >= dayStart && p.realizedPnlUsd !== null
            ? s + p.realizedPnlUsd
            : s,
        0,
      );
    });
    t("targetedQueries_dailySum_haltWindow_churnCount", 20, () => {
      Effect.runSync(dbApi.getDailyRealizedPnlSum(dayStart));
      const win = Effect.runSync(dbApi.getRecentClosedRealizations({ limit: 100, useSol: false }));
      scalars.closedRowsTargeted = win.length;
      Effect.runSync(dbApi.countPoolClosedEntriesOpenedOnDay(pool.address, dayStart));
    });
  });
});
Effect.runSync(benchDb.pipe(Effect.provide(layer)));
scalars.dbFileBytes = fs.statSync(dbPath).size;

// 4) Logger emit (file sink under PRISM_DATA_DIR tmp; console muted during timing)
const log = createLogger("perf-bench");
const realLog = console.log.bind(console);
const realWarn = console.warn.bind(console);
const realError = console.error.bind(console);
console.log = () => undefined;
console.warn = () => undefined;
console.error = () => undefined;
timeit("loggerInfo", 20_000, () =>
  log.info("bench message", { pool: pool.address, value: 123.45 }),
);
timeit("loggerDebugNoData", 20_000, () => log.debug("Agent state updated"));
console.log = realLog;
console.warn = realWarn;
console.error = realError;

fs.rmSync(tmpDir, { recursive: true, force: true });

const unbatchedTiming = timings["cyclePersistence30_autocommit"];
const batchedTiming = timings["cyclePersistence30_batched"];
if (unbatchedTiming !== undefined && batchedTiming !== undefined && batchedTiming.perOpUs > 0) {
  scalars.batchPersistenceSpeedup = round(unbatchedTiming.perOpUs / batchedTiming.perOpUs);
  scalars.cyclePersistence30_autocommit_msPerCycle = round(unbatchedTiming.totalMs / 100);
  scalars.cyclePersistence30_batched_msPerCycle = round(batchedTiming.totalMs / 100);
}

const json = process.argv.includes("--json");
if (json) {
  console.log(JSON.stringify({ ...scalars, ...timings }, null, 2));
} else {
  console.log("prism perf bench (offline, deterministic fixtures)");
  for (const [k, v] of Object.entries(scalars)) {
    console.log(`  ${k}: ${v}`);
  }
  for (const [k, timing] of Object.entries(timings)) {
    console.log(`  ${k}: ${timing.totalMs}ms total, ${timing.perOpUs}us/op (${timing.ops} ops)`);
  }
}
