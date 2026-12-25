import { afterEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { createDatabase } from "../engine/db.js";
import {
  buildPaperDriftReport,
  type PaperDriftPositionRow,
  type PaperDriftSideInput,
} from "../engine/paper-drift-aggregate.js";
import { readPaperDriftReport, renderPaperDriftReport } from "../engine/paper-drift.js";

const CLI_PATH = join(process.cwd(), "cli", "index.ts");
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const POOL_A = "DriftPoolA111111111111111111111111111111111";
const POOL_B = "DriftPoolB111111111111111111111111111111111";
const POOL_C = "DriftPoolC111111111111111111111111111111111";
const POOL_D = "DriftPoolD111111111111111111111111111111111";

let tempDir: string | null = null;

function makeDb(): string {
  tempDir = mkdtempSync(join(tmpdir(), "prism-paper-drift-"));
  const dbPath = join(tempDir, "prism.db");
  const db = createDatabase(dbPath);
  db.close();
  return dbPath;
}

function insertAudit(
  dbPath: string,
  row: { id: string; pool: string; executed: number; timestamp: number; paperTrading: number },
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO audit (id, timestamp, cycle_id, pool_address, action, confidence, reasoning,
       metrics_json, risk_result_json, executed, paper_trading, tx_signature, error,
       rule_ids_json, policy_version, position_id)
     VALUES (?, ?, 'cycle-1', ?, 'ENTER', 0.8, 'test enter', NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL)`,
  ).run(row.id, row.timestamp, row.pool, row.executed, row.paperTrading);
  db.close();
}

function insertPosition(
  dbPath: string,
  row: {
    id: string;
    pool: string;
    pubkey: string | null;
    closedAt: number;
    fees: number;
    sol: number | null;
    realizedUsd?: number | null;
  },
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO positions (position_id, pool_address, position_pubkey, deposited_usd,
       current_value_usd, token_x_symbol, token_y_symbol, timestamp, cumulative_fees_claimed_usd,
       cumulative_rewards_claimed_usd, closed_at, realized_pnl_usd, realized_pnl_sol,
       entry_overhead_usd, entry_sol_price_usd, paper_exited_at)
     VALUES (?, ?, ?, 20, 20, 'SOL', 'TOKEN', ?, ?, 0, ?, ?, ?, 2.96, 150, ?)`,
  ).run(
    row.id,
    row.pool,
    row.pubkey,
    row.closedAt - 60_000,
    row.fees,
    row.closedAt,
    row.realizedUsd ?? 0,
    row.sol,
    row.pubkey === null ? row.closedAt : null,
  );
  db.close();
}

function insertEvent(
  dbPath: string,
  row: {
    id: string;
    pool: string;
    positionId: string;
    positionPubkey: string | null;
    event: "ENTER" | "EXIT";
    metadata: string;
    createdAt: number;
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
    row.metadata,
    row.createdAt,
  );
  db.close();
}

function insertSettlementJob(
  dbPath: string,
  row: {
    id: string;
    pool: string;
    positionId: string;
    status: string;
    executionCostUsd: number | null;
    createdAt: number;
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

function seedPaperDb(dbPath: string): void {
  // Pool A: 5 ENTER attempts, 4 executed → 0.8 fill.
  for (let i = 0; i < 4; i += 1) {
    insertAudit(dbPath, {
      id: `pa-exec-${i}`,
      pool: POOL_A,
      executed: 1,
      timestamp: NOW - 2 * DAY_MS + i,
      paperTrading: 1,
    });
  }
  insertAudit(dbPath, {
    id: "pa-rej-0",
    pool: POOL_A,
    executed: 0,
    timestamp: NOW - 2 * DAY_MS + 5,
    paperTrading: 1,
  });
  // Pool B: 4 ENTER attempts, 3 executed → 0.75 fill.
  for (let i = 0; i < 3; i += 1) {
    insertAudit(dbPath, {
      id: `pb-exec-${i}`,
      pool: POOL_B,
      executed: 1,
      timestamp: NOW - 2 * DAY_MS + 10 + i,
      paperTrading: 1,
    });
  }
  insertAudit(dbPath, {
    id: "pb-rej-0",
    pool: POOL_B,
    executed: 0,
    timestamp: NOW - 2 * DAY_MS + 15,
    paperTrading: 1,
  });
  insertAudit(dbPath, {
    id: "pc-exec-0",
    pool: POOL_C,
    executed: 1,
    timestamp: NOW - DAY_MS,
    paperTrading: 1,
  });

  // Pool A paper closes: fees 2.0, SOL 0.03, slippage/shortfall 0.40, priority 0.004.
  insertPosition(dbPath, {
    id: "paper-a-1",
    pool: POOL_A,
    pubkey: null,
    closedAt: NOW - DAY_MS,
    fees: 1.5,
    sol: 0.02,
  });
  insertPosition(dbPath, {
    id: "paper-a-2",
    pool: POOL_A,
    pubkey: null,
    closedAt: NOW - DAY_MS + 1_000,
    fees: 0.5,
    sol: 0.01,
  });
  insertEvent(dbPath, {
    id: "paper-a-1-enter",
    pool: POOL_A,
    positionId: "paper-a-1",
    positionPubkey: null,
    event: "ENTER",
    metadata: JSON.stringify({ entryPriorityFeeUsd: 0.002 }),
    createdAt: NOW - 2 * DAY_MS,
  });
  insertEvent(dbPath, {
    id: "paper-a-1-exit",
    pool: POOL_A,
    positionId: "paper-a-1",
    positionPubkey: null,
    event: "EXIT",
    metadata: JSON.stringify({
      exitShortfallUsd: 0.1,
      exitSlippageUsd: 0.15,
      entryPriorityFeeUsd: 0.002,
    }),
    createdAt: NOW - DAY_MS,
  });
  insertEvent(dbPath, {
    id: "paper-a-2-enter",
    pool: POOL_A,
    positionId: "paper-a-2",
    positionPubkey: null,
    event: "ENTER",
    metadata: JSON.stringify({ entryPriorityFeeUsd: 0.002 }),
    createdAt: NOW - 2 * DAY_MS + 1_000,
  });
  insertEvent(dbPath, {
    id: "paper-a-2-exit",
    pool: POOL_A,
    positionId: "paper-a-2",
    positionPubkey: null,
    event: "EXIT",
    metadata: JSON.stringify({
      exitShortfallUsd: 0.05,
      exitSlippageUsd: 0.1,
      entryPriorityFeeUsd: 0.002,
    }),
    createdAt: NOW - DAY_MS + 1_000,
  });

  // Pool B paper close: fees 1.0, SOL 0.01, slippage 0.15, priority 0.001.
  insertPosition(dbPath, {
    id: "paper-b-1",
    pool: POOL_B,
    pubkey: null,
    closedAt: NOW - DAY_MS,
    fees: 1,
    sol: 0.01,
  });
  insertEvent(dbPath, {
    id: "paper-b-1-enter",
    pool: POOL_B,
    positionId: "paper-b-1",
    positionPubkey: null,
    event: "ENTER",
    metadata: JSON.stringify({ entryPriorityFeeUsd: 0.001 }),
    createdAt: NOW - 2 * DAY_MS,
  });
  insertEvent(dbPath, {
    id: "paper-b-1-exit",
    pool: POOL_B,
    positionId: "paper-b-1",
    positionPubkey: null,
    event: "EXIT",
    metadata: JSON.stringify({
      exitShortfallUsd: 0.1,
      exitSlippageUsd: 0.05,
      entryPriorityFeeUsd: 0.001,
    }),
    createdAt: NOW - DAY_MS,
  });

  // Pool C unmatched paper-only pool.
  insertPosition(dbPath, {
    id: "paper-c-1",
    pool: POOL_C,
    pubkey: null,
    closedAt: NOW - DAY_MS,
    fees: 9,
    sol: 9,
  });
}

function seedLiveDb(dbPath: string): void {
  // Pool A: 4 ENTER attempts, 2 executed → 0.5 fill.
  for (let i = 0; i < 2; i += 1) {
    insertAudit(dbPath, {
      id: `la-exec-${i}`,
      pool: POOL_A,
      executed: 1,
      timestamp: NOW - 2 * DAY_MS + i,
      paperTrading: 0,
    });
  }
  for (let i = 0; i < 2; i += 1) {
    insertAudit(dbPath, {
      id: `la-rej-${i}`,
      pool: POOL_A,
      executed: 0,
      timestamp: NOW - 2 * DAY_MS + 5 + i,
      paperTrading: 0,
    });
  }
  // Pool B: 2 ENTER attempts, 2 executed → 1.0 fill.
  for (let i = 0; i < 2; i += 1) {
    insertAudit(dbPath, {
      id: `lb-exec-${i}`,
      pool: POOL_B,
      executed: 1,
      timestamp: NOW - 2 * DAY_MS + 10 + i,
      paperTrading: 0,
    });
  }
  insertAudit(dbPath, {
    id: "ld-exec-0",
    pool: POOL_D,
    executed: 1,
    timestamp: NOW - DAY_MS,
    paperTrading: 0,
  });

  // Pool A live closes: fees 1.6, SOL 0.02, settlement slippage 0.20, prep fees 0.008.
  insertPosition(dbPath, {
    id: "live-a-1",
    pool: POOL_A,
    pubkey: "LiveA1",
    closedAt: NOW - DAY_MS,
    fees: 0.9,
    sol: 0.01,
  });
  insertPosition(dbPath, {
    id: "live-a-2",
    pool: POOL_A,
    pubkey: "LiveA2",
    closedAt: NOW - DAY_MS + 1_000,
    fees: 0.7,
    sol: 0.01,
  });
  insertEvent(dbPath, {
    id: "live-a-1-enter",
    pool: POOL_A,
    positionId: "live-a-1",
    positionPubkey: "LiveA1",
    event: "ENTER",
    metadata: JSON.stringify({ prepReceipts: [{ feeUsd: 0.003 }, { feeUsd: 0.002 }] }),
    createdAt: NOW - 2 * DAY_MS,
  });
  insertEvent(dbPath, {
    id: "live-a-2-enter",
    pool: POOL_A,
    positionId: "live-a-2",
    positionPubkey: "LiveA2",
    event: "ENTER",
    metadata: JSON.stringify({ prepReceipts: [{ feeUsd: 0.002 }, { feeUsd: 0.001 }] }),
    createdAt: NOW - 2 * DAY_MS + 1_000,
  });
  insertSettlementJob(dbPath, {
    id: "job-live-a-1",
    pool: POOL_A,
    positionId: "live-a-1",
    status: "confirmed",
    executionCostUsd: 0.12,
    createdAt: NOW - DAY_MS,
  });
  insertSettlementJob(dbPath, {
    id: "job-live-a-2",
    pool: POOL_A,
    positionId: "live-a-2",
    status: "confirmed",
    executionCostUsd: 0.08,
    createdAt: NOW - DAY_MS + 1_000,
  });

  // Pool B live close: fees 1.0, SOL 0.01, settlement slippage 0.15, prep fee 0.001.
  insertPosition(dbPath, {
    id: "live-b-1",
    pool: POOL_B,
    pubkey: "LiveB1",
    closedAt: NOW - DAY_MS,
    fees: 1,
    sol: 0.01,
  });
  insertEvent(dbPath, {
    id: "live-b-1-enter",
    pool: POOL_B,
    positionId: "live-b-1",
    positionPubkey: "LiveB1",
    event: "ENTER",
    metadata: JSON.stringify({ prepReceipts: [{ feeUsd: 0.001 }] }),
    createdAt: NOW - 2 * DAY_MS,
  });
  insertSettlementJob(dbPath, {
    id: "job-live-b-1",
    pool: POOL_B,
    positionId: "live-b-1",
    status: "confirmed",
    executionCostUsd: 0.15,
    createdAt: NOW - DAY_MS,
  });
}

function isolatedCliEnv(extra: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "prism-paper-drift-cli-"));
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
    ...extra,
  });
  return {
    env,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

afterEach(() => {
  if (tempDir !== null) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe("paper-vs-live realism drift (readPaperDriftReport)", () => {
  it("computes exact per-pool and aggregate drift identities on matched pools", () => {
    const paperDb = makeDb();
    const liveDb = join(tempDir!, "live.db");
    const liveInit = createDatabase(liveDb);
    liveInit.close();
    seedPaperDb(paperDb);
    seedLiveDb(liveDb);

    const report = readPaperDriftReport({
      paperDbPath: paperDb,
      liveDbPath: liveDb,
      now: NOW,
      windowDays: 30,
    });
    expect(report.kind).toBe("paper-live-realism-drift");
    expect(report.status).toBe("ok");
    expect(report.reason).toBeNull();
    expect(report.matchedPoolCount).toBe(2);
    expect(report.paperOnlyPoolCount).toBe(1);
    expect(report.liveOnlyPoolCount).toBe(1);
    expect(report.paperOnlyPools).toEqual([POOL_C]);
    expect(report.liveOnlyPools).toEqual([POOL_D]);
    expect(report.pools.map((row) => row.poolAddress)).toEqual([POOL_A, POOL_B]);

    const a = report.pools[0]!;
    expect(a.paperEnterAttempts).toBe(5);
    expect(a.paperEnterExecuted).toBe(4);
    expect(a.liveEnterAttempts).toBe(4);
    expect(a.liveEnterExecuted).toBe(2);
    expect(a.paperFillRate).toBeCloseTo(0.8, 12);
    expect(a.liveFillRate).toBeCloseTo(0.5, 12);
    expect(a.fillRateDriftPctPoints).toBeCloseTo(-30, 12);
    expect(a.paperFeesUsd).toBeCloseTo(2, 12);
    expect(a.liveFeesUsd).toBeCloseTo(1.6, 12);
    expect(a.feeAccrualErrorUsd).toBeCloseTo(0.4, 12);
    expect(a.feeAccrualErrorPct).toBeCloseTo(25, 12);
    expect(a.paperSlippageShortfallUsd).toBeCloseTo(0.4, 12);
    expect(a.liveSettlementSlippageShortfallUsd).toBeCloseTo(0.2, 12);
    expect(a.slippageShortfallDriftUsd).toBeCloseTo(0.2, 12);
    expect(a.paperPriorityFeeUsd).toBeCloseTo(0.004, 12);
    expect(a.livePriorityFeeUsd).toBeCloseTo(0.008, 12);
    expect(a.priorityFeeDragDriftUsd).toBeCloseTo(-0.004, 12);
    expect(a.paperNetPnlSol).toBeCloseTo(0.03, 12);
    expect(a.liveNetPnlSol).toBeCloseTo(0.02, 12);
    expect(a.netPnlSolDrift).toBeCloseTo(0.01, 12);

    const b = report.pools[1]!;
    expect(b.paperFillRate).toBeCloseTo(0.75, 12);
    expect(b.liveFillRate).toBeCloseTo(1, 12);
    expect(b.fillRateDriftPctPoints).toBeCloseTo(25, 12);
    expect(b.feeAccrualErrorUsd).toBeCloseTo(0, 12);
    expect(b.slippageShortfallDriftUsd).toBeCloseTo(0, 12);
    expect(b.priorityFeeDragDriftUsd).toBeCloseTo(0, 12);
    expect(b.netPnlSolDrift).toBeCloseTo(0, 12);

    const totals = report.totals;
    // Fill: paper 7/9, live 4/6; drift = (4/6 - 7/9)*100 = -11.111... pp.
    expect(totals.paperEnterAttempts).toBe(9);
    expect(totals.paperEnterExecuted).toBe(7);
    expect(totals.liveEnterAttempts).toBe(6);
    expect(totals.liveEnterExecuted).toBe(4);
    expect(totals.paperFillRate).toBeCloseTo(7 / 9, 12);
    expect(totals.liveFillRate).toBeCloseTo(4 / 6, 12);
    expect(totals.fillRateDriftPctPoints).toBeCloseTo((4 / 6 - 7 / 9) * 100, 10);
    expect(totals.paperFeesUsd).toBeCloseTo(3, 12);
    expect(totals.liveFeesUsd).toBeCloseTo(2.6, 12);
    expect(totals.feeAccrualErrorUsd).toBeCloseTo(0.4, 12);
    expect(totals.feeAccrualErrorPct).toBeCloseTo((0.4 / 2.6) * 100, 10);
    expect(totals.paperSlippageShortfallUsd).toBeCloseTo(0.55, 12);
    expect(totals.liveSettlementSlippageShortfallUsd).toBeCloseTo(0.35, 12);
    expect(totals.slippageShortfallDriftUsd).toBeCloseTo(0.2, 12);
    expect(totals.paperPriorityFeeUsd).toBeCloseTo(0.005, 12);
    expect(totals.livePriorityFeeUsd).toBeCloseTo(0.009, 12);
    expect(totals.priorityFeeDragDriftUsd).toBeCloseTo(-0.004, 12);
    expect(totals.paperNetPnlSol).toBeCloseTo(0.04, 12);
    expect(totals.liveNetPnlSol).toBeCloseTo(0.03, 12);
    expect(totals.netPnlSolDrift).toBeCloseTo(0.01, 12);
    expect(totals.coverage).toEqual({
      fillRatePools: 2,
      feePools: 2,
      slippagePools: 2,
      priorityFeePools: 2,
      netSolPools: 2,
    });

    const text = renderPaperDriftReport(report);
    expect(text).toContain("matched pools: 2 (paper-only: 1, live-only: 1)");
    expect(text).toContain("fee accrual: paper +$3.00");
    expect(text).toContain("net SOL PnL: paper +0.040000 SOL");
    expect(text).not.toContain("unknown");
  });

  it("fails closed to unknown on empty or mismatched pools (never fabricated zero)", () => {
    const paperDb = makeDb();
    const liveDb = join(tempDir!, "live.db");
    const liveInit = createDatabase(liveDb);
    liveInit.close();

    const empty = readPaperDriftReport({ paperDbPath: paperDb, liveDbPath: liveDb, now: NOW });
    expect(empty.status).toBe("no-matched-pools");
    expect(empty.matchedPoolCount).toBe(0);
    expect(empty.totals.paperFillRate).toBeNull();
    expect(empty.totals.liveFillRate).toBeNull();
    expect(empty.totals.fillRateDriftPctPoints).toBeNull();
    expect(empty.totals.paperFeesUsd).toBeNull();
    expect(empty.totals.feeAccrualErrorUsd).toBeNull();
    expect(empty.totals.slippageShortfallDriftUsd).toBeNull();
    expect(empty.totals.priorityFeeDragDriftUsd).toBeNull();
    expect(empty.totals.netPnlSolDrift).toBeNull();
    expect(empty.totals.coverage.fillRatePools).toBe(0);
    expect(renderPaperDriftReport(empty)).toContain("status: unknown");

    // Paper has pool A; live has only pool B → mismatched, all metrics unknown.
    insertPosition(paperDb, {
      id: "paper-only",
      pool: POOL_A,
      pubkey: null,
      closedAt: NOW - DAY_MS,
      fees: 1,
      sol: 0.01,
    });
    insertPosition(liveDb, {
      id: "live-only",
      pool: POOL_B,
      pubkey: "LiveOnly",
      closedAt: NOW - DAY_MS,
      fees: 1,
      sol: 0.01,
    });
    const mismatched = readPaperDriftReport({
      paperDbPath: paperDb,
      liveDbPath: liveDb,
      now: NOW,
    });
    expect(mismatched.status).toBe("no-matched-pools");
    expect(mismatched.paperOnlyPools).toEqual([POOL_A]);
    expect(mismatched.liveOnlyPools).toEqual([POOL_B]);
    expect(mismatched.totals.paperFeesUsd).toBeNull();
    expect(mismatched.totals.netPnlSolDrift).toBeNull();
  });

  it("keeps unmeasured fields unknown and excludes out-of-window activity", () => {
    const paperDb = makeDb();
    const liveDb = join(tempDir!, "live.db");
    const liveInit = createDatabase(liveDb);
    liveInit.close();

    insertAudit(paperDb, {
      id: "pa",
      pool: POOL_A,
      executed: 1,
      timestamp: NOW - DAY_MS,
      paperTrading: 1,
    });
    insertAudit(liveDb, {
      id: "la",
      pool: POOL_A,
      executed: 1,
      timestamp: NOW - DAY_MS,
      paperTrading: 0,
    });
    // Closed positions without EXIT cost metadata / prep receipts / SOL figure.
    insertPosition(paperDb, {
      id: "paper-no-meta",
      pool: POOL_A,
      pubkey: null,
      closedAt: NOW - DAY_MS,
      fees: 1,
      sol: null,
    });
    insertPosition(liveDb, {
      id: "live-no-meta",
      pool: POOL_A,
      pubkey: "LiveNoMeta",
      closedAt: NOW - DAY_MS,
      fees: 1,
      sol: null,
    });
    insertEvent(paperDb, {
      id: "paper-no-meta-enter",
      pool: POOL_A,
      positionId: "paper-no-meta",
      positionPubkey: null,
      event: "ENTER",
      metadata: JSON.stringify({}),
      createdAt: NOW - 2 * DAY_MS,
    });
    insertEvent(liveDb, {
      id: "live-no-meta-enter",
      pool: POOL_A,
      positionId: "live-no-meta",
      positionPubkey: "LiveNoMeta",
      event: "ENTER",
      metadata: JSON.stringify({}),
      createdAt: NOW - 2 * DAY_MS,
    });
    // Pending settlement job (not confirmed) leaves live slippage unknown.
    insertSettlementJob(liveDb, {
      id: "pending-job",
      pool: POOL_A,
      positionId: "live-no-meta",
      status: "pending",
      executionCostUsd: 0.5,
      createdAt: NOW - DAY_MS,
    });
    // Old activity outside the 30d window must not enter metrics.
    insertAudit(paperDb, {
      id: "old-pa",
      pool: POOL_A,
      executed: 0,
      timestamp: NOW - 90 * DAY_MS,
      paperTrading: 1,
    });
    insertPosition(paperDb, {
      id: "old-paper-close",
      pool: POOL_A,
      pubkey: null,
      closedAt: NOW - 90 * DAY_MS,
      fees: 100,
      sol: 100,
    });

    const report = readPaperDriftReport({
      paperDbPath: paperDb,
      liveDbPath: liveDb,
      now: NOW,
      windowDays: 30,
    });
    expect(report.status).toBe("ok");
    const row = report.pools[0]!;
    expect(row.paperFillRate).toBe(1);
    expect(row.liveFillRate).toBe(1);
    expect(row.fillRateDriftPctPoints).toBe(0);
    expect(row.paperFeesUsd).toBe(1);
    expect(row.liveFeesUsd).toBe(1);
    expect(row.feeAccrualErrorUsd).toBe(0);
    expect(row.paperSlippageShortfallUsd).toBeNull();
    expect(row.liveSettlementSlippageShortfallUsd).toBeNull();
    expect(row.slippageShortfallDriftUsd).toBeNull();
    expect(row.paperPriorityFeeUsd).toBeNull();
    expect(row.livePriorityFeeUsd).toBeNull();
    expect(row.priorityFeeDragDriftUsd).toBeNull();
    expect(row.paperNetPnlSol).toBeNull();
    expect(row.liveNetPnlSol).toBeNull();
    expect(row.netPnlSolDrift).toBeNull();
    expect(report.totals.feeAccrualErrorUsd).toBe(0);
    expect(report.totals.slippageShortfallDriftUsd).toBeNull();
    expect(report.totals.priorityFeeDragDriftUsd).toBeNull();
    expect(report.totals.netPnlSolDrift).toBeNull();
    expect(report.totals.coverage).toEqual({
      fillRatePools: 1,
      feePools: 1,
      slippagePools: 0,
      priorityFeePools: 0,
      netSolPools: 0,
    });

    expect(() =>
      readPaperDriftReport({
        paperDbPath: join(tempDir!, "missing.db"),
        liveDbPath: liveDb,
        now: NOW,
      }),
    ).toThrow("Database not found");
  });
});

describe("paper-drift aggregation properties", () => {
  const positionArb = fc.record({
    fees: fc.double({ min: 0, max: 50, noNaN: true }),
    sol: fc.double({ min: -5, max: 5, noNaN: true }),
    shortfall: fc.double({ min: 0, max: 2, noNaN: true }),
    slippage: fc.double({ min: 0, max: 2, noNaN: true }),
    priority: fc.double({ min: 0, max: 0.5, noNaN: true }),
    livePrep: fc.double({ min: 0, max: 0.5, noNaN: true }),
    liveCost: fc.double({ min: 0, max: 2, noNaN: true }),
  });

  it("drift fields are exactly paper − live and fill drift is (live − paper) * 100", async () => {
    await fc.assert(
      fc.property(
        fc.array(positionArb, { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 0, max: 20 }),
        (items, paperAttempts, paperExecRaw, liveAttempts, liveExecRaw) => {
          const paperExec = Math.min(paperExecRaw, paperAttempts);
          const liveExec = Math.min(liveExecRaw, liveAttempts);
          const paperPositions: PaperDriftPositionRow[] = items.map((item, index) => ({
            positionId: `p-${index}`,
            poolAddress: POOL_A,
            realizedPnlUsd: null,
            realizedPnlSol: item.sol,
            cumulativeFeesClaimedUsd: item.fees,
            exitShortfallUsd: item.shortfall,
            exitSlippageUsd: item.slippage,
            entryPriorityFeeUsd: item.priority,
            livePrepFeeUsd: null,
          }));
          const livePositions: PaperDriftPositionRow[] = items.map((item, index) => ({
            positionId: `l-${index}`,
            poolAddress: POOL_A,
            realizedPnlUsd: null,
            realizedPnlSol: item.sol / 2,
            cumulativeFeesClaimedUsd: item.fees / 2,
            exitShortfallUsd: null,
            exitSlippageUsd: null,
            entryPriorityFeeUsd: null,
            livePrepFeeUsd: item.livePrep,
          }));
          const paper: PaperDriftSideInput = {
            enterDecisions: Array.from({ length: paperAttempts }, (_, i) => ({
              poolAddress: POOL_A,
              executed: i < paperExec,
            })),
            positions: paperPositions,
            settlementJobs: [],
          };
          const live: PaperDriftSideInput = {
            enterDecisions: Array.from({ length: liveAttempts }, (_, i) => ({
              poolAddress: POOL_A,
              executed: i < liveExec,
            })),
            positions: livePositions,
            settlementJobs: items.map((item, index) => ({
              poolAddress: POOL_A,
              positionId: `l-${index}`,
              confirmed: true,
              executionCostUsd: item.liveCost,
            })),
          };
          const report = buildPaperDriftReport({
            paper,
            live,
            window: { windowMs: 30 * DAY_MS, cutoff: NOW - 30 * DAY_MS, now: NOW },
          });
          const row = report.pools[0]!;
          const paperFees = items.reduce((sum, item) => sum + item.fees, 0);
          const liveFees = items.reduce((sum, item) => sum + item.fees / 2, 0);
          const paperSlippage = items.reduce(
            (sum, item) => sum + item.shortfall + item.slippage,
            0,
          );
          const liveSlippage = items.reduce((sum, item) => sum + item.liveCost, 0);
          const paperPriority = items.reduce((sum, item) => sum + item.priority, 0);
          const livePriority = items.reduce((sum, item) => sum + item.livePrep, 0);
          const paperSol = items.reduce((sum, item) => sum + item.sol, 0);
          const liveSol = items.reduce((sum, item) => sum + item.sol / 2, 0);
          expect(row.paperFillRate).toBeCloseTo(paperExec / paperAttempts, 10);
          expect(row.liveFillRate).toBeCloseTo(liveExec / liveAttempts, 10);
          expect(row.fillRateDriftPctPoints).toBeCloseTo(
            (liveExec / liveAttempts - paperExec / paperAttempts) * 100,
            8,
          );
          expect(row.feeAccrualErrorUsd).toBeCloseTo(paperFees - liveFees, 8);
          expect(row.slippageShortfallDriftUsd).toBeCloseTo(paperSlippage - liveSlippage, 8);
          expect(row.priorityFeeDragDriftUsd).toBeCloseTo(paperPriority - livePriority, 8);
          expect(row.netPnlSolDrift).toBeCloseTo(paperSol - liveSol, 8);
          expect(report.totals.feeAccrualErrorUsd).toBeCloseTo(paperFees - liveFees, 8);
          expect(report.totals.slippageShortfallDriftUsd).toBeCloseTo(
            paperSlippage - liveSlippage,
            8,
          );
          expect(report.totals.netPnlSolDrift).toBeCloseTo(paperSol - liveSol, 8);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("prism forensics --paper-drift CLI", () => {
  it("emits JSON and concise text, and refuses a missing --paper-db", () => {
    const paperDb = makeDb();
    const liveDb = join(tempDir!, "live.db");
    const liveInit = createDatabase(liveDb);
    liveInit.close();
    seedPaperDb(paperDb);
    seedLiveDb(liveDb);

    const jsonRun = isolatedCliEnv({});
    try {
      const result = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          "forensics",
          "--paper-drift",
          "--paper-db",
          paperDb,
          "--live-db",
          liveDb,
          "--window",
          "30",
          "--json",
        ],
        { cwd: process.cwd(), env: jsonRun.env, encoding: "utf8", timeout: 30_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      // SAFETY: the CLI emits the PaperDriftReport JSON document.
      const parsed = JSON.parse(result.stdout) as {
        readonly kind?: string;
        readonly status?: string;
        readonly matchedPoolCount?: number;
        readonly totals?: { readonly feeAccrualErrorUsd?: number | null };
      };
      expect(parsed.kind).toBe("paper-live-realism-drift");
      expect(parsed.status).toBe("ok");
      expect(parsed.matchedPoolCount).toBe(2);
      expect(parsed.totals?.feeAccrualErrorUsd).toBeCloseTo(0.4, 8);
    } finally {
      jsonRun.cleanup();
    }

    const textRun = isolatedCliEnv({});
    try {
      const result = spawnSync(
        process.execPath,
        [CLI_PATH, "forensics", "--paper-drift", "--paper-db", paperDb, "--live-db", liveDb],
        { cwd: process.cwd(), env: textRun.env, encoding: "utf8", timeout: 30_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Paper-vs-live realism drift");
      expect(result.stdout).toContain("matched pools: 2");
      expect(result.stdout).toContain("priority-fee drag:");
    } finally {
      textRun.cleanup();
    }

    const missingRun = isolatedCliEnv({});
    try {
      const result = spawnSync(
        process.execPath,
        [CLI_PATH, "forensics", "--paper-drift", "--live-db", liveDb],
        { cwd: process.cwd(), env: missingRun.env, encoding: "utf8", timeout: 30_000 },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("--paper-db <path> is required");
    } finally {
      missingRun.cleanup();
    }
  }, 60_000);
});
