/**
 * Backtest survivorship regression: a requested dead/collapsed pool must be
 * RETAINED with an explicit reason (never silently dropped from the report).
 *
 * Failure modes enumerated before the code:
 * - a requested pool with no snapshots in the window disappears from `pools`
 *   and from every aggregate → ROI / win rate / PF are survivorship-biased;
 * - a missing ledger path is treated as "no snapshots" (and may even be
 *   created as a side effect), hiding a broken replay invocation;
 * - a collapsed pool WITH snapshots is filtered by its final price / unpriced
 *   end state instead of being replayed and measured;
 * - the survivorship block drifts from the actual skipped list.
 *
 * Verifiable artifact: `bench/tmp-e2e/backtest-survivorship.json`.
 */
import { describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import * as Effect from "effect/Effect";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { PoolSnapshot } from "../engine/types.js";
import { makeBinArray } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "backtest-survivorship.json");

const HEALTHY = "HealthyPool111111111111111111111111111111111";
const COLLAPSED = "CollapsedPool111111111111111111111111111111";
const DEAD = "DeadPool111111111111111111111111111111111111";

const MINUTE = 60_000;

function snapshot(
  poolAddress: string,
  atMs: number,
  currentPrice: number,
  activeBinId: number,
): PoolSnapshot {
  return {
    poolAddress,
    timestamp: atMs,
    activeBinId,
    tvlUsd: 250_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    apr: 80,
    currentPrice,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
    statsSource: "datapi",
    binArray: makeBinArray(activeBinId),
  };
}

async function seedLedger(dbPath: string): Promise<void> {
  createDatabase(dbPath).close();
  const now = Date.now();
  const layer = DbLive(dbPath);
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    // Healthy pool: a flat, live history.
    for (let i = 0; i < 4; i++) {
      yield* db.saveSnapshot(snapshot(HEALTHY, now - (4 - i) * 10 * MINUTE, 150, 5000 + i));
    }
    // Collapsed pool: price and active bin fall off a cliff; still replayed.
    yield* db.saveSnapshot(snapshot(COLLAPSED, now - 40 * MINUTE, 150, 5000));
    yield* db.saveSnapshot(snapshot(COLLAPSED, now - 30 * MINUTE, 120, 4900));
    yield* db.saveSnapshot(snapshot(COLLAPSED, now - 20 * MINUTE, 90, 4800));
    yield* db.saveSnapshot(snapshot(COLLAPSED, now - 10 * MINUTE, 60, 4700));
  });
  await Effect.runPromise(Effect.provide(effect, layer));
}

interface BacktestSurvivorshipJson {
  readonly pools: ReadonlyArray<{
    readonly poolAddress: string;
    readonly tickCount: number;
    readonly configs: ReadonlyArray<{
      readonly result: {
        readonly netPnlUsd: number;
        readonly openPositionAtEnd?: boolean;
        readonly openPositionMarkDeltaUsd?: number | null;
      };
    }>;
  }>;
  readonly poolsRequested: number;
  readonly poolsAnalyzed: number;
  readonly poolsSkipped: number;
  readonly skippedPools: ReadonlyArray<{
    readonly poolAddress: string;
    readonly reason: string;
    readonly detail: string;
    readonly requested: boolean;
  }>;
  readonly survivorship: {
    readonly requestedPools: number;
    readonly analyzedPools: number;
    readonly sweptPools: number;
    readonly skippedPools: number;
    readonly coverageRatio: number | null;
    readonly complete: boolean;
    readonly note: string;
  };
}

interface CliRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function spawnReplayBacktest(dbPath: string): CliRunResult {
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-backtest-survivorship-"));
  const sandboxInstall = path.join(isolatedHome, "install");
  fs.mkdirSync(sandboxInstall, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: sandboxInstall,
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
  })) {
    if (value !== undefined) env[key] = value;
  }
  const result = Bun.spawnSync(
    [
      process.execPath,
      CLI,
      "backtest",
      "--source",
      "replay",
      "--db",
      dbPath,
      "--days",
      "2",
      "--pools",
      `${HEALTHY},${COLLAPSED},${DEAD}`,
      "--json",
    ],
    { env, stdout: "pipe", stderr: "pipe", timeout: 100_000 },
  );
  return {
    exitCode: result.exitCode ?? -1,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

describe("prism backtest survivorship disclosure (replay)", () => {
  it("retains dead and collapsed pools instead of silently dropping them", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-backtest-survivorship-db-"));
    const dbPath = path.join(dir, "prism.db");
    try {
      await seedLedger(dbPath);
      fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
      const run = spawnReplayBacktest(dbPath);
      expect(run.exitCode, run.stderr).toBe(0);
      fs.writeFileSync(ARTIFACT_PATH, run.stdout);

      // SAFETY: backtest --json emits the structured survivorship shape asserted below.
      const report = JSON.parse(run.stdout) as BacktestSurvivorshipJson;
      const analyzed = report.pools.map((pool) => pool.poolAddress).sort();
      expect(analyzed).toEqual([COLLAPSED, HEALTHY].sort());
      // The collapsed pool is replayed, not filtered by its falling price /
      // missing end-of-strip economics: it keeps a tick strip and full config
      // rows, and its end state is disclosed on the result.
      const collapsed = report.pools.find((pool) => pool.poolAddress === COLLAPSED);
      expect(collapsed?.tickCount).toBe(4);
      expect(collapsed?.configs.length).toBe(4);
      expect([true, false]).toContain(collapsed?.configs[0]?.result.openPositionAtEnd);

      // The dead pool is RETAINED with an explicit reason.
      expect(report.poolsRequested).toBe(3);
      expect(report.poolsAnalyzed).toBe(2);
      expect(report.poolsSkipped).toBe(1);
      expect(report.skippedPools).toEqual([
        expect.objectContaining({
          poolAddress: DEAD,
          reason: "no-snapshots",
          requested: true,
        }),
      ]);
      expect(report.skippedPools[0]?.detail).toContain("retained as skipped, never dropped");

      expect(report.survivorship).toMatchObject({
        requestedPools: 3,
        analyzedPools: 2,
        sweptPools: 0,
        skippedPools: 1,
        coverageRatio: 2 / 3,
        complete: false,
      });
      expect(report.survivorship.note).toContain("survivorship-biased");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 100_000);

  it("reports a missing ledger explicitly instead of creating it and claiming no snapshots", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-backtest-missing-db-"));
    const missing = path.join(dir, "does-not-exist.db");
    try {
      const run = spawnReplayBacktest(missing);
      expect(run.exitCode, run.stderr).toBe(0);
      // SAFETY: backtest --json emits the structured survivorship shape asserted below.
      const report = JSON.parse(run.stdout) as BacktestSurvivorshipJson;
      expect(fs.existsSync(missing)).toBe(false);
      expect(report.pools).toHaveLength(0);
      expect(report.skippedPools.map((skip) => skip.reason)).toEqual([
        "db-missing",
        "db-missing",
        "db-missing",
      ]);
      expect(report.survivorship.coverageRatio).toBe(0);
      expect(report.survivorship.complete).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 100_000);
});
