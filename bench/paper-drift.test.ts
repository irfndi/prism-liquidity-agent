import { afterEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { createDatabase } from "../engine/db.js";
import type { JsonValue } from "../engine/types.js";
import {
  buildPaperDriftReport,
  DAY_MS,
  type PaperDriftPositionRow,
  type PaperDriftSideInput,
} from "../engine/paper-drift-aggregate.js";
import { readPaperDriftReport, renderPaperDriftReport } from "../engine/paper-drift.js";

const CLI_PATH = join(process.cwd(), "cli", "index.ts");
// The CLI defaults its trailing window to wall-clock now; seed relative to it so
// the default-window cases never fall out of range as the calendar advances.
const NOW = Date.now();
const POOLS = Array.from(
  { length: 5 },
  (_, index) => `DriftPool${index + 1}11111111111111111111111111111`,
);
const TEMP_DIRS: string[] = [];

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-paper-drift-"));
  TEMP_DIRS.push(dir);
  return dir;
}

function makeDb(name: string): string {
  const dbPath = join(tempDir(), name);
  const db = createDatabase(dbPath);
  db.close();
  return dbPath;
}

/** Legacy/minimal schema: no audit, events, settlement_jobs or DLMM Pro tables. */
function makeMinimalDb(name: string): string {
  const dbPath = join(tempDir(), name);
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY,
      pool_address TEXT NOT NULL,
      position_pubkey TEXT,
      deposited_usd REAL,
      closed_at INTEGER,
      realized_pnl_usd REAL
    );
  `);
  db.close();
  return dbPath;
}

function insertMinimalPosition(
  dbPath: string,
  row: {
    readonly id: string;
    readonly pool: string;
    readonly pubkey: string | null;
    readonly realized: number;
  },
): void {
  const db = new Database(dbPath);
  db.query(
    "INSERT INTO positions (position_id, pool_address, position_pubkey, deposited_usd, closed_at, realized_pnl_usd) VALUES (?, ?, ?, 100, ?, ?)",
  ).run(row.id, row.pool, row.pubkey, NOW - DAY_MS, row.realized);
  db.close();
}

interface PositionSeed {
  readonly id: string;
  readonly pool: string;
  readonly pubkey: string | null;
  readonly closedAt: number;
  readonly openedAt?: number;
  readonly deposited?: number;
  readonly realized: number | null;
  readonly fees?: number;
  readonly sol?: number | null;
  readonly overhead?: number | null;
  readonly symbols?: readonly [string, string];
}

// oxlint-disable-next-line complexity -- deterministic fixture defaults for nullable columns.
function insertPosition(dbPath: string, row: PositionSeed): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO positions (position_id, pool_address, position_pubkey,
       token_x_symbol, token_y_symbol, deposited_usd, current_value_usd, timestamp,
       cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd, closed_at,
       realized_pnl_usd, realized_pnl_sol, entry_overhead_usd, entry_sol_price_usd,
       paper_exited_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 150, NULL)`,
  ).run(
    row.id,
    row.pool,
    row.pubkey,
    row.symbols?.[0] ?? "SOL",
    row.symbols?.[1] ?? "TOKEN",
    row.deposited ?? 100,
    row.deposited ?? 100,
    row.openedAt ?? row.closedAt - 2 * 3_600_000,
    row.fees ?? 0,
    row.closedAt,
    row.realized,
    row.sol === undefined ? 0.01 : row.sol,
    row.overhead ?? null,
  );
  db.close();
}

function insertAudit(
  dbPath: string,
  row: {
    readonly id: string;
    readonly pool: string;
    readonly executed: number;
    readonly ts: number;
  },
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO audit (id, timestamp, cycle_id, pool_address, action, confidence, reasoning,
       metrics_json, risk_result_json, executed, paper_trading, tx_signature, error,
       rule_ids_json, policy_version, position_id)
     VALUES (?, ?, 'cycle-1', ?, 'ENTER', 0.8, 'test enter', NULL, NULL, ?, 0, NULL, NULL,
       NULL, NULL, NULL)`,
  ).run(row.id, row.ts, row.pool, row.executed);
  db.close();
}

function insertEvent(
  dbPath: string,
  row: {
    readonly id: string;
    readonly pool: string;
    readonly positionId: string;
    readonly positionPubkey: string | null;
    readonly event: "ENTER" | "EXIT";
    readonly metadata: Record<string, JsonValue>;
    readonly createdAt: number;
  },
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO position_events (id, pool_address, position_pubkey, position_id, event,
       value_usd, fees_usd, price, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
  ).run(
    row.id,
    row.pool,
    row.positionPubkey,
    row.positionId,
    row.event,
    JSON.stringify(row.metadata),
    row.createdAt,
  );
  db.close();
}

function insertSettlementJob(
  dbPath: string,
  row: {
    readonly id: string;
    readonly pool: string;
    readonly positionId: string;
    readonly status: string;
    readonly executionCostUsd: number | null;
    readonly createdAt: number;
  },
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO settlement_jobs (id, wallet_address, agent_instance_id, position_id, pool_address,
       token_mint, amount_atomic, destination_asset, status, attempts, next_retry_at,
       tx_signature, confirmed_output_atomic, output_usd, execution_cost_usd, finalized_at,
       realized_pnl_usd, chunk_remainder_atomic, expires_at, error, created_at, updated_at)
     VALUES (?, 'wallet', 'primary', ?, ?, 'mint', '1000', 'SOL', ?, 1, NULL, NULL, NULL, NULL,
       ?, NULL, NULL, NULL, ?, NULL, ?, ?)`,
  ).run(
    row.id,
    row.positionId,
    row.pool,
    row.status,
    row.executionCostUsd,
    row.createdAt + 3_600_000,
    row.createdAt,
    row.createdAt,
  );
  db.close();
}

function insertDlmmPro(
  dbPath: string,
  row: {
    readonly id: string;
    readonly pool: string;
    readonly closedAt: number;
    readonly realized: number | null;
    readonly entryTvlUsd: number | null;
  },
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO dlmm_pro_paper_positions (position_id, pool_address, venue, pair_name,
       token_x_mint, token_x_symbol, token_x_decimals, token_y_mint, token_y_symbol,
       token_y_decimals, entry_price_native, entry_quote_price_usd, entry_tick, lower_tick,
       upper_tick, tick_spacing, lower_price, upper_price, deposited_usd, current_value_usd,
       cumulative_fees_usd, entry_fee_apr_pct, entry_tvl_usd, entry_fee_rate_ppm,
       entry_pool_age_hours, opened_at, last_accrued_at, closed_at, close_reason,
       realized_pnl_usd)
     VALUES (?, ?, 'meteora-dlmm-pro', 'SOL/TOKEN', 'xMint', 'SOL', 9, 'yMint', 'TOKEN', 6,
       1.2, 1.2, 0, -10, 10, 1, 1, 2, 100, 100, 1, 50, ?, 3000, 5, ?, ?, ?, 'test', ?)`,
  ).run(
    row.id,
    row.pool,
    row.entryTvlUsd,
    row.closedAt - 2 * 3_600_000,
    row.closedAt,
    row.closedAt,
    row.realized,
  );
  db.close();
}

/**
 * Five matched pools × two closes per side. Live carries real execution
 * overhead and lower fills; paper is optimistic on return, fees and costs.
 */
function seedOptimisticFixture(paperDb: string, liveDb: string): void {
  for (let i = 0; i < POOLS.length; i += 1) {
    const pool = POOLS[i]!;
    for (let j = 0; j < 2; j += 1) {
      const closeAt = NOW - DAY_MS + i * 1_000 + j;
      const paperId = `paper-${i}-${j}`;
      insertPosition(paperDb, {
        id: paperId,
        pool,
        pubkey: null,
        closedAt: closeAt,
        realized: 6,
        fees: 3,
        sol: 0.01,
        symbols: ["SOL", `TOK${i}`],
      });
      insertEvent(paperDb, {
        id: `${paperId}-enter`,
        pool,
        positionId: paperId,
        positionPubkey: null,
        event: "ENTER",
        metadata: { entryOverheadUsd: 0.01, entryPriorityFeeUsd: 0.002 },
        createdAt: closeAt - 2 * 3_600_000,
      });
      insertEvent(paperDb, {
        id: `${paperId}-exit`,
        pool,
        positionId: paperId,
        positionPubkey: null,
        event: "EXIT",
        metadata: {
          modeledCostsUsd: 0.2,
          exitShortfallUsd: 0.05,
          exitSlippageUsd: 0.05,
          entryPriorityFeeUsd: 0.002,
        },
        createdAt: closeAt,
      });
      insertAudit(paperDb, {
        id: `${paperId}-audit`,
        pool,
        executed: 1,
        ts: closeAt - 2 * 3_600_000,
      });

      const liveId = `live-${i}-${j}`;
      insertPosition(liveDb, {
        id: liveId,
        pool,
        pubkey: `Live${i}${j}`,
        closedAt: closeAt,
        realized: j === 0 ? -1 : 2,
        fees: 1.5,
        sol: 0.005,
        overhead: 1.2,
        symbols: ["SOL", `TOK${i}`],
      });
      insertEvent(liveDb, {
        id: `${liveId}-enter`,
        pool,
        positionId: liveId,
        positionPubkey: `Live${i}${j}`,
        event: "ENTER",
        metadata: { prepReceipts: [{ feeUsd: 0.005 }] },
        createdAt: closeAt - 2 * 3_600_000,
      });
      insertEvent(liveDb, {
        id: `${liveId}-exit`,
        pool,
        positionId: liveId,
        positionPubkey: `Live${i}${j}`,
        event: "EXIT",
        metadata: { modeledCostsUsd: 1.4 },
        createdAt: closeAt,
      });
      insertSettlementJob(liveDb, {
        id: `${liveId}-job`,
        pool,
        positionId: liveId,
        status: "confirmed",
        executionCostUsd: 0.3,
        createdAt: closeAt,
      });
      insertAudit(liveDb, {
        id: `${liveId}-audit`,
        pool,
        executed: 1,
        ts: closeAt - 2 * 3_600_000,
      });
    }
    // Paper: 2 rejected attempts total. Live: 2 rejected attempts per pool.
    if (i === 0) {
      insertAudit(paperDb, { id: "paper-reject-0", pool, executed: 0, ts: NOW - DAY_MS });
      insertAudit(paperDb, { id: "paper-reject-1", pool, executed: 0, ts: NOW - DAY_MS });
    }
    insertAudit(liveDb, { id: `live-reject-${i}-0`, pool, executed: 0, ts: NOW - DAY_MS });
    insertAudit(liveDb, { id: `live-reject-${i}-1`, pool, executed: 0, ts: NOW - DAY_MS });
  }
}

function seedBasicCloses(
  paperDb: string,
  liveDb: string,
  options: {
    readonly pools: number;
    readonly closesPerSide: number;
    readonly paperRealized: number;
    readonly liveRealized: number;
  },
): void {
  for (let i = 0; i < options.pools; i += 1) {
    const pool = POOLS[i]!;
    for (let j = 0; j < options.closesPerSide; j += 1) {
      const closeAt = NOW - DAY_MS + i * 1_000 + j;
      insertPosition(paperDb, {
        id: `paper-${i}-${j}`,
        pool,
        pubkey: null,
        closedAt: closeAt,
        realized: options.paperRealized,
        sol: null,
      });
      insertPosition(liveDb, {
        id: `live-${i}-${j}`,
        pool,
        pubkey: `Live${i}${j}`,
        closedAt: closeAt,
        realized: options.liveRealized,
        sol: null,
      });
    }
  }
}

function isolatedCliEnv() {
  const home = tempDir();
  const install = join(home, "install");
  mkdirSync(install, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    NODE_ENV: "test",
    NO_COLOR: "1",
    HOME: home,
    PRISM_INSTALL_DIR: install,
    PRISM_CONFIG_DIR: join(home, ".config", "prism"),
    PRISM_DATA_DIR: join(home, ".local", "share", "prism"),
    PRISM_LOGS_DIR: join(home, "logs"),
  });
  return env;
}

function runCli(args: readonly string[]) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: process.cwd(),
    env: isolatedCliEnv(),
    encoding: "utf8",
    timeout: 30_000,
  });
}

describe("paper-vs-live realism drift calibration", () => {
  it("computes exact matched-pool drift and flags paper optimism", () => {
    const paperDb = makeDb("paper.db");
    const liveDb = makeDb("live.db");
    seedOptimisticFixture(paperDb, liveDb);

    const report = readPaperDriftReport({
      paperDbPath: paperDb,
      liveDbPath: liveDb,
      now: NOW,
      windowDays: 30,
    });

    expect(report.schemaVersion).toBe(1);
    expect(report.kind).toBe("paper-live-realism-drift");
    expect(report.windowDays).toBe(30);
    expect(report.matchedPoolCount).toBe(5);
    expect(report.paperOnlyPoolCount).toBe(0);
    expect(report.liveOnlyPoolCount).toBe(0);

    expect(report.matched.paper.closes).toBe(10);
    expect(report.matched.live.closes).toBe(10);
    expect(report.matched.paper.pricedCloses).toBe(10);
    expect(report.matched.live.pricedCloses).toBe(10);
    expect(report.matched.paper.unpricedCount).toBe(0);
    expect(report.matched.live.unpricedCount).toBe(0);

    expect(report.matched.paper.winRate).toBeCloseTo(1, 12);
    expect(report.matched.live.winRate).toBeCloseTo(0.5, 12);
    expect(report.matched.drift.winRateDeltaPp).toBeCloseTo(50, 12);

    expect(report.matched.paper.realizedPnlUsd).toBeCloseTo(60, 12);
    expect(report.matched.live.realizedPnlUsd).toBeCloseTo(5, 12);
    expect(report.matched.paper.realizedPnlSol).toBeCloseTo(0.1, 12);
    expect(report.matched.live.realizedPnlSol).toBeCloseTo(0.05, 12);
    expect(report.matched.drift.netPnlSolDelta).toBeCloseTo(0.05, 12);

    expect(report.matched.paper.avgPnlUsd).toBeCloseTo(6, 12);
    expect(report.matched.live.avgPnlUsd).toBeCloseTo(0.5, 12);
    expect(report.matched.paper.avgPnlPct).toBeCloseTo(6, 12);
    expect(report.matched.live.avgPnlPct).toBeCloseTo(0.5, 12);
    expect(report.matched.drift.avgPnlPctDeltaPp).toBeCloseTo(5.5, 12);
    expect(report.winRateDeltaPp).toBeCloseTo(50, 12);
    expect(report.avgPnlPctDeltaPp).toBeCloseTo(5.5, 12);
    expect(report.feeYieldBiasRatio).toBeCloseTo(2, 12);
    expect(report.overheadDragUsdPerTrade).toBeCloseTo(-1.3, 12);
    expect(report.matched.paper.returnOnCapitalPct).toBeCloseTo(6, 12);
    expect(report.matched.live.returnOnCapitalPct).toBeCloseTo(0.5, 12);
    expect(report.matched.paper.avgHoldHours).toBeCloseTo(2, 12);
    expect(report.matched.live.avgHoldHours).toBeCloseTo(2, 12);

    expect(report.matched.paper.feesUsd).toBeCloseTo(30, 12);
    expect(report.matched.live.feesUsd).toBeCloseTo(15, 12);
    expect(report.matched.paper.feeYieldPct).toBeCloseTo(3, 12);
    expect(report.matched.live.feeYieldPct).toBeCloseTo(1.5, 12);
    expect(report.matched.drift.feeYieldBiasRatio).toBeCloseTo(2, 12);
    expect(report.matched.drift.feeAccrualErrorUsd).toBeCloseTo(15, 12);
    expect(report.matched.drift.feeAccrualErrorPct).toBeCloseTo(100, 12);

    expect(report.matched.paper.overheadUsd).toBeCloseTo(2, 12);
    expect(report.matched.live.overheadUsd).toBeCloseTo(15, 12);
    expect(report.matched.paper.overheadPerTradeUsd).toBeCloseTo(0.2, 12);
    expect(report.matched.live.overheadPerTradeUsd).toBeCloseTo(1.5, 12);
    expect(report.matched.drift.overheadDragUsdPerTrade).toBeCloseTo(-1.3, 12);
    expect(report.matched.drift.overheadGapBps).toBeCloseTo(130, 12);
    expect(report.matched.paper.overheadPercentOfCapital).toBeCloseTo(0.2, 12);
    expect(report.matched.live.overheadPercentOfCapital).toBeCloseTo(1.5, 12);
    expect(report.matched.paper.nullOverheadCount).toBe(0);
    expect(report.matched.live.nullOverheadCount).toBe(0);
    expect(report.matched.live.settlementExecutionCostUsd).toBeCloseTo(3, 12);
    expect(report.matched.paper.slippageShortfallUsd).toBeCloseTo(1, 12);
    expect(report.matched.drift.slippageShortfallDriftUsd).toBeCloseTo(-2, 12);
    expect(report.matched.drift.priorityFeeDragUsd).toBeCloseTo(-0.03, 12);

    expect(report.matched.paper.fillRate).toBeCloseTo(10 / 12, 12);
    expect(report.matched.live.fillRate).toBeCloseTo(0.5, 12);
    expect(report.matched.drift.fillRateDeltaPp).toBeCloseTo((10 / 12 - 0.5) * 100, 12);

    expect(report.verdict.status).toBe("paper_optimistic");
    expect(report.verdict.returnGapBps).toBeCloseTo(550, 12);
    expect(report.verdict.overheadGapBps).toBeCloseTo(130, 12);
    expect(report.verdict.recommendedBufferBps).toBe(550);
    expect(report.verdict.thresholds.minMatchedPools).toBe(5);
    expect(report.verdict.thresholds.minClosesPerSide).toBe(10);
    expect(report.verdict.reason).toContain("5.50pp");

    expect(report.pools).toHaveLength(5);
    const first = report.pools[0]!;
    expect(first.poolAddress).toBe(POOLS[0]);
    expect(first.pair).toBe("SOL/TOK0");
    expect(first.paperTrades).toBe(2);
    expect(first.liveTrades).toBe(2);
    expect(first.paperWinRate).toBeCloseTo(1, 12);
    expect(first.liveWinRate).toBeCloseTo(0.5, 12);
    expect(first.paperAvgPnlPct).toBeCloseTo(6, 12);
    expect(first.liveAvgPnlPct).toBeCloseTo(0.5, 12);
    expect(first.avgPnlPctDeltaPp).toBeCloseTo(5.5, 12);
    expect(first.paperFeeYieldPct).toBeCloseTo(3, 12);
    expect(first.liveFeeYieldPct).toBeCloseTo(1.5, 12);
    expect(first.feeYieldBiasRatio).toBeCloseTo(2, 12);

    expect(report.dlmmPro).not.toBeNull();
    expect(report.dlmmPro?.sampleSize).toBe(0);
    expect(report.dlmmPro?.winRate).toBeNull();

    const text = renderPaperDriftReport(report, { paper: paperDb, live: liveDb });
    expect(text).toContain("Paper-vs-live realism drift");
    expect(text).toContain(`paper: ${paperDb} · live: ${liveDb}`);
    expect(text).toContain("matched pools: 5");
    expect(text).toContain("verdict: paper_optimistic");
    expect(text).toContain("recommended slippage/overhead buffer: 550 bps");
    expect(text).toContain("MATCHED POOLS");
    expect(text).toContain("P-RET");
    expect(text).toContain("$15.00");
    expect(text).toContain("never mutates config");
  });

  it("guards both verdict sample floors and never overclaims", () => {
    const paperA = makeDb("paper-a.db");
    const liveA = makeDb("live-a.db");
    // Five matched pools but only five closes per side: closes floor fails.
    seedBasicCloses(paperA, liveA, {
      pools: 5,
      closesPerSide: 1,
      paperRealized: 50,
      liveRealized: 0,
    });
    const tooFewCloses = readPaperDriftReport({
      paperDbPath: paperA,
      liveDbPath: liveA,
      now: NOW,
      windowDays: 30,
    });
    expect(tooFewCloses.matchedPoolCount).toBe(5);
    expect(tooFewCloses.matched.paper.closes).toBe(5);
    expect(tooFewCloses.verdict.status).toBe("insufficient_sample");
    expect(tooFewCloses.verdict.recommendedBufferBps).toBeNull();
    expect(tooFewCloses.verdict.reason).toContain("at least 10");

    const paperB = makeDb("paper-b.db");
    const liveB = makeDb("live-b.db");
    // Twelve closes per side but only three matched pools: pool floor fails.
    seedBasicCloses(paperB, liveB, {
      pools: 3,
      closesPerSide: 4,
      paperRealized: 50,
      liveRealized: 0,
    });
    const tooFewPools = readPaperDriftReport({
      paperDbPath: paperB,
      liveDbPath: liveB,
      now: NOW,
      windowDays: 30,
    });
    expect(tooFewPools.matchedPoolCount).toBe(3);
    expect(tooFewPools.matched.paper.closes).toBe(12);
    expect(tooFewPools.verdict.status).toBe("insufficient_sample");
    expect(tooFewPools.verdict.recommendedBufferBps).toBeNull();
    expect(tooFewPools.verdict.reason).toContain("at least 5 pools");
    expect(renderPaperDriftReport(tooFewPools)).toContain("verdict: insufficient_sample");
  });

  // oxlint-disable-next-line complexity -- three legacy-shape fixtures with exact metric assertions.
  it("reports DLMM Pro realism limits and tolerates a missing/legacy table", () => {
    const paperDb = makeDb("paper.db");
    const liveDb = makeDb("live.db");
    seedBasicCloses(paperDb, liveDb, {
      pools: 5,
      closesPerSide: 2,
      paperRealized: 1,
      liveRealized: 1,
    });
    insertDlmmPro(paperDb, {
      id: "dp-1",
      pool: POOLS[0]!,
      closedAt: NOW - DAY_MS,
      realized: 10,
      entryTvlUsd: 10_000,
    });
    insertDlmmPro(paperDb, {
      id: "dp-2",
      pool: POOLS[1]!,
      closedAt: NOW - DAY_MS,
      realized: -5,
      entryTvlUsd: 15_000,
    });
    insertDlmmPro(paperDb, {
      id: "dp-3",
      pool: POOLS[2]!,
      closedAt: NOW - DAY_MS,
      realized: 2,
      entryTvlUsd: 30_000,
    });
    insertDlmmPro(paperDb, {
      id: "dp-4",
      pool: POOLS[3]!,
      closedAt: NOW - DAY_MS,
      realized: null,
      entryTvlUsd: 25_000,
    });

    const report = readPaperDriftReport({
      paperDbPath: paperDb,
      liveDbPath: liveDb,
      now: NOW,
      windowDays: 30,
    });
    expect(report.dlmmPro).not.toBeNull();
    expect(report.dlmmPro?.sampleSize).toBe(4);
    expect(report.dlmmPro?.pricedCloses).toBe(3);
    expect(report.dlmmPro?.unpricedCount).toBe(1);
    expect(report.dlmmPro?.wins).toBe(2);
    expect(report.dlmmPro?.winRate).toBeCloseTo(2 / 3, 12);
    expect(report.dlmmPro?.realizedPnlUsd).toBeCloseTo(7, 12);
    expect(report.dlmmPro?.avgEntryTvlUsd).toBeCloseTo(20_000, 12);
    expect(report.dlmmPro?.entryTvlSampleSize).toBe(4);
    expect(report.dlmmPro?.lowTvlCloses).toBe(2);
    expect(report.dlmmPro?.lowTvlSharePct).toBeCloseTo(50, 12);
    expect(report.dlmmPro?.lowTvlThresholdUsd).toBe(20_000);
    expect(renderPaperDriftReport(report)).toContain("low-TVL realism warning: 2/4");
    expect(renderPaperDriftReport(report)).toContain("below $20,000 entry TVL");

    // Missing table: the block is null, the rest of the report still works.
    const legacyPaper = makeDb("legacy-paper.db");
    const legacyLive = makeDb("legacy-live.db");
    const paperHandle = new Database(legacyPaper);
    paperHandle.exec("DROP TABLE dlmm_pro_paper_positions");
    paperHandle.close();
    seedBasicCloses(legacyPaper, legacyLive, {
      pools: 5,
      closesPerSide: 2,
      paperRealized: 1,
      liveRealized: 1,
    });
    const missing = readPaperDriftReport({
      paperDbPath: legacyPaper,
      liveDbPath: legacyLive,
      now: NOW,
      windowDays: 30,
    });
    expect(missing.dlmmPro).toBeNull();
    expect(renderPaperDriftReport(missing)).toContain("no dlmm_pro_paper_positions table");

    // Legacy table without the newer TVL/pair columns still reads honestly.
    const partialPaper = makeDb("partial-paper.db");
    const partialLive = makeDb("partial-live.db");
    const partialHandle = new Database(partialPaper);
    partialHandle.exec("DROP TABLE dlmm_pro_paper_positions");
    partialHandle.exec(
      "CREATE TABLE dlmm_pro_paper_positions (position_id TEXT PRIMARY KEY, closed_at INTEGER, realized_pnl_usd REAL)",
    );
    partialHandle
      .query(
        "INSERT INTO dlmm_pro_paper_positions (position_id, closed_at, realized_pnl_usd) VALUES (?, ?, ?)",
      )
      .run("legacy-dp", NOW - DAY_MS, 4);
    partialHandle.close();
    seedBasicCloses(partialPaper, partialLive, {
      pools: 5,
      closesPerSide: 2,
      paperRealized: 1,
      liveRealized: 1,
    });
    const partial = readPaperDriftReport({
      paperDbPath: partialPaper,
      liveDbPath: partialLive,
      now: NOW,
      windowDays: 30,
    });
    expect(partial.dlmmPro?.sampleSize).toBe(1);
    expect(partial.dlmmPro?.realizedPnlUsd).toBeCloseTo(4, 12);
    expect(partial.dlmmPro?.avgEntryTvlUsd).toBeNull();
    expect(partial.dlmmPro?.lowTvlSharePct).toBeNull();
  });

  it("excludes and counts unpriced PnL and null overhead instead of booking zero", () => {
    const paperDb = makeDb("paper.db");
    const liveDb = makeDb("live.db");
    seedOptimisticFixture(paperDb, liveDb);

    // Two paper rows with NULL realized PnL and no EXIT metadata (overhead unknown).
    insertPosition(paperDb, {
      id: "paper-unpriced-1",
      pool: POOLS[0]!,
      pubkey: null,
      closedAt: NOW - DAY_MS,
      realized: null,
      fees: 0,
      sol: null,
    });
    insertPosition(paperDb, {
      id: "paper-unpriced-2",
      pool: POOLS[1]!,
      pubkey: null,
      closedAt: NOW - DAY_MS,
      realized: null,
      fees: 0,
      sol: null,
    });
    // One live unpriced row (entry overhead 0 = legacy unmeasured) and one
    // priced row whose stored 0 overhead is also unmeasured.
    insertPosition(liveDb, {
      id: "live-unpriced-1",
      pool: POOLS[0]!,
      pubkey: "LiveUnpriced",
      closedAt: NOW - DAY_MS,
      realized: null,
      fees: 0,
      sol: null,
      overhead: 0,
    });
    insertPosition(liveDb, {
      id: "live-legacy-overhead",
      pool: POOLS[1]!,
      pubkey: "LiveLegacy",
      closedAt: NOW - DAY_MS,
      realized: 0.5,
      fees: 0,
      sol: null,
      overhead: 0,
    });
    // Role filtering: a paper row in the live DB and a live row in the paper
    // DB must never leak into the other cohort.
    insertPosition(liveDb, {
      id: "paper-shadow-in-live",
      pool: POOLS[2]!,
      pubkey: null,
      closedAt: NOW - DAY_MS,
      realized: 999,
    });
    insertPosition(paperDb, {
      id: "live-row-in-paper",
      pool: POOLS[2]!,
      pubkey: "LiveRowInPaper",
      closedAt: NOW - DAY_MS,
      realized: 999,
    });

    const report = readPaperDriftReport({
      paperDbPath: paperDb,
      liveDbPath: liveDb,
      now: NOW,
      windowDays: 30,
    });
    expect(report.matched.paper.closes).toBe(12);
    expect(report.matched.paper.pricedCloses).toBe(10);
    expect(report.matched.paper.unpricedCount).toBe(2);
    expect(report.matched.paper.realizedPnlUsd).toBeCloseTo(60, 12);
    expect(report.matched.paper.avgPnlUsd).toBeCloseTo(6, 12);
    expect(report.matched.paper.avgPnlPct).toBeCloseTo(6, 12);
    expect(report.matched.paper.winRate).toBeCloseTo(1, 12);
    expect(report.matched.paper.nullOverheadCount).toBe(2);
    expect(report.matched.paper.overheadSampleCloses).toBe(10);
    expect(report.matched.paper.unpricedSolCount).toBe(2);

    expect(report.matched.live.closes).toBe(12);
    expect(report.matched.live.pricedCloses).toBe(11);
    expect(report.matched.live.unpricedCount).toBe(1);
    expect(report.matched.live.realizedPnlUsd).toBeCloseTo(5.5, 12);
    expect(report.matched.live.avgPnlUsd).toBeCloseTo(0.5, 12);
    expect(report.matched.live.nullOverheadCount).toBe(2);
    expect(report.matched.live.overheadSampleCloses).toBe(10);
    expect(report.matched.live.overheadUsd).toBeCloseTo(15, 12);
    expect(report.matched.live.entryOverheadCloses).toBe(10);
    expect(report.matched.live.unpricedSolCount).toBe(2);

    const text = renderPaperDriftReport(report);
    expect(text).toContain("unpriced closes");
    expect(text).toContain("never booked as 0");
  });

  it("defaults to a 7-day window, resolves data directories and never mutates a DB", () => {
    const paperDb = makeDb("paper.db");
    const liveDb = makeDb("live.db");
    seedBasicCloses(paperDb, liveDb, {
      pools: 5,
      closesPerSide: 2,
      paperRealized: 1,
      liveRealized: 1,
    });
    insertPosition(paperDb, {
      id: "paper-old",
      pool: POOLS[0]!,
      pubkey: null,
      closedAt: NOW - 10 * DAY_MS,
      realized: 999,
    });
    insertPosition(liveDb, {
      id: "live-old",
      pool: POOLS[0]!,
      pubkey: "LiveOld",
      closedAt: NOW - 10 * DAY_MS,
      realized: 999,
    });

    const before = readFileSync(paperDb);
    const report = readPaperDriftReport({
      paperDbPath: paperDb,
      liveDbPath: liveDb,
      now: NOW,
    });
    const after = readFileSync(paperDb);
    expect(before.equals(after)).toBe(true);
    // Default window is 7 days: the 10-day-old close is excluded.
    expect(report.windowDays).toBe(7);
    expect(report.matched.paper.closes).toBe(10);
    expect(report.matched.live.closes).toBe(10);
    expect(report.matched.paper.realizedPnlUsd).toBeCloseTo(10, 12);

    const wide = readPaperDriftReport({
      paperDbPath: paperDb,
      liveDbPath: liveDb,
      now: NOW,
      windowDays: 30,
    });
    expect(wide.matched.paper.closes).toBe(11);
    expect(wide.matched.paper.realizedPnlUsd).toBeCloseTo(1009, 12);

    // A Prism data directory resolves to its prism.db.
    const profileDir = tempDir();
    const dirPaper = join(profileDir, "paper-profile");
    const dirLive = join(profileDir, "live-profile");
    mkdirSync(dirPaper, { recursive: true });
    mkdirSync(dirLive, { recursive: true });
    const dirPaperDb = join(dirPaper, "prism.db");
    const dirLiveDb = join(dirLive, "prism.db");
    const paperInit = createDatabase(dirPaperDb);
    paperInit.close();
    const liveInit = createDatabase(dirLiveDb);
    liveInit.close();
    seedBasicCloses(dirPaperDb, dirLiveDb, {
      pools: 5,
      closesPerSide: 2,
      paperRealized: 1,
      liveRealized: 1,
    });
    const fromDirs = readPaperDriftReport({
      paperDbPath: dirPaper,
      liveDbPath: dirLive,
      now: NOW,
      windowDays: 30,
    });
    expect(fromDirs.matchedPoolCount).toBe(5);

    expect(() =>
      readPaperDriftReport({
        paperDbPath: join(profileDir, "missing.db"),
        liveDbPath: liveDb,
        now: NOW,
      }),
    ).toThrow("Paper database not found");
    expect(() =>
      readPaperDriftReport({
        paperDbPath: profileDir,
        liveDbPath: liveDb,
        now: NOW,
      }),
    ).toThrow("No prism.db in paper data directory");
  });

  it("reads a legacy minimal schema without optional tables or columns", () => {
    const paperDb = makeMinimalDb("minimal-paper.db");
    const liveDb = makeMinimalDb("minimal-live.db");
    for (let i = 0; i < POOLS.length; i += 1) {
      const pool = POOLS[i]!;
      for (let j = 0; j < 2; j += 1) {
        insertMinimalPosition(paperDb, {
          id: `paper-${i}-${j}`,
          pool,
          pubkey: null,
          realized: 6,
        });
        insertMinimalPosition(liveDb, {
          id: `live-${i}-${j}`,
          pool,
          pubkey: `Live${i}${j}`,
          realized: 0.5,
        });
      }
    }
    const report = readPaperDriftReport({
      paperDbPath: paperDb,
      liveDbPath: liveDb,
      now: NOW,
      windowDays: 30,
    });
    expect(report.matchedPoolCount).toBe(5);
    expect(report.matched.paper.closes).toBe(10);
    expect(report.matched.live.closes).toBe(10);
    expect(report.matched.paper.realizedPnlUsd).toBeCloseTo(60, 12);
    expect(report.matched.live.realizedPnlUsd).toBeCloseTo(5, 12);
    expect(report.matched.paper.realizedPnlSol).toBeNull();
    expect(report.matched.paper.feesUsd).toBeNull();
    expect(report.matched.paper.feeYieldPct).toBeNull();
    expect(report.matched.paper.avgHoldHours).toBeNull();
    expect(report.matched.paper.overheadUsd).toBeNull();
    expect(report.matched.paper.nullOverheadCount).toBe(10);
    expect(report.matched.paper.fillRate).toBeNull();
    expect(report.dlmmPro).toBeNull();
    expect(report.verdict.status).toBe("paper_optimistic");
    expect(report.verdict.recommendedBufferBps).toBe(550);
  });

  it("emits schemaVersion 1 JSON and plain text through the real CLI", () => {
    const paperDb = makeDb("paper.db");
    const liveDb = makeDb("live.db");
    seedOptimisticFixture(paperDb, liveDb);

    const jsonRun = runCli([
      "forensics",
      "--paper-drift",
      paperDb,
      "--live-db",
      liveDb,
      "--window",
      "30",
      "--json",
    ]);
    expect(jsonRun.status, jsonRun.stderr).toBe(0);
    // SAFETY: the CLI emits the PaperDriftReport JSON document.
    const parsed = JSON.parse(jsonRun.stdout) as {
      readonly schemaVersion?: number;
      readonly kind?: string;
      readonly matchedPoolCount?: number;
      readonly matched?: { readonly drift?: { readonly avgPnlPctDeltaPp?: number | null } };
      readonly verdict?: {
        readonly status?: string;
        readonly recommendedBufferBps?: number | null;
      };
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.kind).toBe("paper-live-realism-drift");
    expect(parsed.matchedPoolCount).toBe(5);
    expect(parsed.matched?.drift?.avgPnlPctDeltaPp).toBeCloseTo(5.5, 8);
    expect(parsed.verdict?.status).toBe("paper_optimistic");
    expect(parsed.verdict?.recommendedBufferBps).toBe(550);

    const paperDir = join(tempDir(), "paper-profile");
    mkdirSync(paperDir, { recursive: true });
    const movedDb = join(paperDir, "prism.db");
    const source = new Database(paperDb);
    source.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    source.close();
    const copy = readFileSync(paperDb);
    writeFileSync(movedDb, copy);
    const dirRun = runCli([
      "forensics",
      "--paper-drift",
      paperDir,
      "--db",
      liveDb,
      "--window",
      "30",
      "--json",
    ]);
    expect(dirRun.status, dirRun.stderr).toBe(0);
    // SAFETY: the CLI emits the PaperDriftReport JSON document.
    const dirParsed = JSON.parse(dirRun.stdout) as { readonly matchedPoolCount?: number };
    expect(dirParsed.matchedPoolCount).toBe(5);

    const textRun = runCli([
      "forensics",
      "--paper-drift",
      paperDb,
      "--live-db",
      liveDb,
      "--window",
      "30",
    ]);
    expect(textRun.status, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain("Paper-vs-live realism drift");
    expect(textRun.stdout).toContain("verdict: paper_optimistic");
    expect(textRun.stdout).toContain("recommended slippage/overhead buffer: 550 bps");
    expect(textRun.stdout).toContain("MATCHED POOLS");
    expect(textRun.stdout).toContain("DLMM PRO PAPER BOOK");

    const defaultPaper = makeDb("default-paper.db");
    const defaultLive = makeDb("default-live.db");
    seedBasicCloses(defaultPaper, defaultLive, {
      pools: 5,
      closesPerSide: 2,
      paperRealized: 1,
      liveRealized: 1,
    });
    insertPosition(defaultPaper, {
      id: "paper-old",
      pool: POOLS[0]!,
      pubkey: null,
      closedAt: NOW - 10 * DAY_MS,
      realized: 999,
    });
    insertPosition(defaultLive, {
      id: "live-old",
      pool: POOLS[0]!,
      pubkey: "LiveOld",
      closedAt: NOW - 10 * DAY_MS,
      realized: 999,
    });
    const defaultRun = runCli([
      "forensics",
      "--paper-drift",
      defaultPaper,
      "--live-db",
      defaultLive,
      "--json",
    ]);
    expect(defaultRun.status, defaultRun.stderr).toBe(0);
    // SAFETY: the CLI emits the PaperDriftReport JSON document.
    const defaultParsed = JSON.parse(defaultRun.stdout) as {
      readonly windowDays?: number;
      readonly matched?: {
        readonly paper?: { readonly closes?: number; readonly realizedPnlUsd?: number | null };
      };
    };
    expect(defaultParsed.windowDays).toBe(7);
    expect(defaultParsed.matched?.paper?.closes).toBe(10);
    expect(defaultParsed.matched?.paper?.realizedPnlUsd).toBeCloseTo(10, 8);

    const missingRun = runCli([
      "forensics",
      "--paper-drift",
      join(tempDir(), "missing.db"),
      "--live-db",
      liveDb,
    ]);
    expect(missingRun.status).toBe(1);
    expect(missingRun.stderr).toContain("Paper database not found");
  }, 60_000);

  it("keeps the v0.26.0 --paper-drift --paper-db alias and rejects ambiguous paths", () => {
    const paperDb = makeDb("paper.db");
    const liveDb = makeDb("live.db");
    seedOptimisticFixture(paperDb, liveDb);

    const aliasRun = runCli([
      "forensics",
      "--paper-drift",
      "--paper-db",
      paperDb,
      "--live-db",
      liveDb,
      "--json",
    ]);
    expect(aliasRun.status, aliasRun.stderr).toBe(0);
    // SAFETY: the CLI emits the PaperDriftReport JSON document.
    const aliasParsed = JSON.parse(aliasRun.stdout) as {
      readonly kind?: string;
      readonly matchedPoolCount?: number;
    };
    expect(aliasParsed.kind).toBe("paper-live-realism-drift");
    expect(aliasParsed.matchedPoolCount).toBe(5);

    const inlineRun = runCli([
      "forensics",
      "--paper-drift",
      paperDb,
      "--live-db",
      liveDb,
      "--json",
    ]);
    expect(inlineRun.status, inlineRun.stderr).toBe(0);
    // SAFETY: the CLI emits the PaperDriftReport JSON document.
    const inlineParsed = JSON.parse(inlineRun.stdout) as { readonly matchedPoolCount?: number };
    expect(inlineParsed.matchedPoolCount).toBe(5);

    // The same path through both spellings stays unambiguous.
    const sameRun = runCli([
      "forensics",
      "--paper-drift",
      paperDb,
      "--paper-db",
      paperDb,
      "--live-db",
      liveDb,
      "--json",
    ]);
    expect(sameRun.status, sameRun.stderr).toBe(0);

    // Differing paths are refused instead of silently picking one.
    const otherPaperDb = makeDb("other-paper.db");
    const conflictRun = runCli([
      "forensics",
      "--paper-drift",
      paperDb,
      "--paper-db",
      otherPaperDb,
      "--live-db",
      liveDb,
      "--json",
    ]);
    expect(conflictRun.status).toBe(1);
    expect(conflictRun.stderr).toContain("Conflicting paper DB paths");
    expect(conflictRun.stderr).toContain("--paper-db");

    // A bare --paper-drift with no path names both supported forms.
    const bareRun = runCli(["forensics", "--paper-drift", "--json"]);
    expect(bareRun.status).toBe(1);
    expect(bareRun.stderr).toContain("--paper-drift requires a paper DB path");
    expect(bareRun.stderr).toContain("--paper-drift <paperDbPath>");
    expect(bareRun.stderr).toContain("--paper-db <path>");
  }, 90_000);

  it("keeps the pure aggregation identities exact under arbitrary finite rows", () => {
    const rowArbitrary = fc.record({
      realized: fc.double({ min: -100, max: 100, noNaN: true }),
      deposited: fc.double({ min: 1, max: 1_000, noNaN: true }),
      fees: fc.double({ min: 0, max: 50, noNaN: true }),
      overhead: fc.double({ min: 0, max: 2, noNaN: true }),
      sol: fc.double({ min: -1, max: 1, noNaN: true }),
    });
    return fc.assert(
      fc.property(
        fc.array(rowArbitrary, { minLength: 1, maxLength: 12 }),
        fc.array(rowArbitrary, { minLength: 1, maxLength: 12 }),
        (paperItems, liveItems) => {
          const toRow = (
            item: (typeof paperItems)[number],
            index: number,
            prefix: string,
          ): PaperDriftPositionRow => ({
            positionId: `${prefix}-${index}`,
            poolAddress: POOLS[0]!,
            tokenXSymbol: "SOL",
            tokenYSymbol: "TOKEN",
            openedAtMs: NOW - 2 * 3_600_000,
            closedAtMs: NOW - 1_000,
            depositedUsd: item.deposited,
            realizedPnlUsd: item.realized,
            realizedPnlSol: item.sol,
            cumulativeFeesClaimedUsd: item.fees,
            overheadUsd: item.overhead,
            entryOverheadUsd: item.overhead,
            settlementExecutionCostUsd: item.overhead,
            modeledCostsUsd: item.overhead,
            priorityFeeUsd: 0,
            slippageShortfallUsd: 0,
            quarantineReason: null,
          });
          const paper: PaperDriftSideInput = {
            enterDecisions: [{ poolAddress: POOLS[0]!, executed: true }],
            positions: paperItems.map((item, index) => toRow(item, index, "p")),
          };
          const live: PaperDriftSideInput = {
            enterDecisions: [{ poolAddress: POOLS[0]!, executed: true }],
            positions: liveItems.map((item, index) => toRow(item, index, "l")),
          };
          const report = buildPaperDriftReport({
            paper,
            live,
            window: { windowMs: 7 * DAY_MS, cutoff: NOW - 7 * DAY_MS, now: NOW },
          });
          const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
          const paperPnl = sum(paperItems.map((item) => item.realized));
          const livePnl = sum(liveItems.map((item) => item.realized));
          const paperPct =
            sum(paperItems.map((item) => (item.realized / item.deposited) * 100)) /
            paperItems.length;
          const livePct =
            sum(liveItems.map((item) => (item.realized / item.deposited) * 100)) / liveItems.length;
          expect(report.matched.paper.realizedPnlUsd).toBeCloseTo(paperPnl, 8);
          expect(report.matched.live.realizedPnlUsd).toBeCloseTo(livePnl, 8);
          expect(report.matched.drift.avgPnlPctDeltaPp).toBeCloseTo(paperPct - livePct, 8);
          expect(report.matched.drift.overheadDragUsdPerTrade).toBeCloseTo(
            sum(paperItems.map((item) => item.overhead)) / paperItems.length -
              sum(liveItems.map((item) => item.overhead)) / liveItems.length,
            8,
          );
          expect(report.verdict.status).toBe("insufficient_sample");
          expect(report.verdict.recommendedBufferBps).toBeNull();
        },
      ),
      { numRuns: 60 },
    );
  });
});
