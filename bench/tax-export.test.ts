import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonValue } from "../engine/types.js";
import { buildTaxExport, renderTaxExport, type TaxExportReport } from "../engine/tax-export.js";

const CLI = join(import.meta.dirname, "..", "cli", "index.ts");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function requireRow<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`expected ${label}`);
  return value;
}

function initLedgerSchema(db: Database): void {
  db.exec(`
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY,
      pool_address TEXT NOT NULL,
      position_pubkey TEXT,
      token_x_symbol TEXT,
      token_y_symbol TEXT,
      deposited_usd REAL,
      current_value_usd REAL,
      timestamp INTEGER,
      closed_at INTEGER,
      paper_exited_at INTEGER,
      realized_pnl_usd REAL,
      realized_pnl_sol REAL,
      entry_sol_price_usd REAL,
      entry_overhead_usd REAL,
      cumulative_fees_claimed_usd REAL DEFAULT 0,
      cumulative_rewards_claimed_usd REAL DEFAULT 0
    );
    CREATE TABLE position_events (
      id TEXT PRIMARY KEY,
      pool_address TEXT NOT NULL,
      position_pubkey TEXT,
      position_id TEXT,
      event TEXT NOT NULL,
      value_usd REAL,
      fees_usd REAL,
      value_sol REAL,
      fees_sol REAL,
      sol_price_usd REAL,
      price REAL,
      metadata TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE fee_claims (
      id TEXT PRIMARY KEY,
      pool_address TEXT NOT NULL,
      position_pubkey TEXT,
      net_fees_usd REAL,
      sol_price_usd REAL,
      net_fees_sol REAL,
      tx_signature TEXT,
      fee_transfer_tx_signature TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE settlement_jobs (
      id TEXT PRIMARY KEY,
      position_id TEXT NOT NULL,
      pool_address TEXT NOT NULL,
      status TEXT NOT NULL,
      tx_signature TEXT,
      output_usd REAL,
      execution_cost_usd REAL,
      finalized_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER
    );
  `);
}

function createLedgerDb() {
  const dir = makeTempDir("prism-tax-export-");
  const path = join(dir, "ledger.db");
  const db = new Database(path);
  initLedgerSchema(db);
  return { db, path };
}

interface SeedPosition {
  readonly id: string;
  readonly pool?: string | undefined;
  readonly pubkey?: string | null | undefined;
  readonly tokenX?: string | undefined;
  readonly tokenY?: string | undefined;
  readonly depositedUsd?: number | null | undefined;
  readonly timestamp: number;
  readonly closedAt?: number | null | undefined;
  readonly paperExitedAt?: number | null | undefined;
  readonly realizedPnlUsd?: number | null | undefined;
  readonly realizedPnlSol?: number | null | undefined;
  readonly entrySolPriceUsd?: number | null | undefined;
  readonly entryOverheadUsd?: number | null | undefined;
  readonly paper?: boolean | undefined;
}

// oxlint-disable-next-line complexity -- test fixture builder with optional column defaults.
function insertPosition(db: Database, input: SeedPosition): void {
  const paper = input.paper === true;
  db.query(
    `INSERT INTO positions (
       position_id, pool_address, position_pubkey, token_x_symbol, token_y_symbol,
       deposited_usd, current_value_usd, timestamp, closed_at, paper_exited_at,
       realized_pnl_usd, realized_pnl_sol, entry_sol_price_usd, entry_overhead_usd,
       cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
  ).run(
    input.id,
    input.pool ?? "POOL_A",
    input.pubkey === undefined ? (paper ? null : `pub-${input.id}`) : input.pubkey,
    input.tokenX ?? "SOL",
    input.tokenY ?? "USDC",
    input.depositedUsd === undefined ? 100 : input.depositedUsd,
    input.depositedUsd === undefined ? 100 : input.depositedUsd,
    input.timestamp,
    input.closedAt ?? null,
    input.paperExitedAt ?? null,
    input.realizedPnlUsd ?? null,
    input.realizedPnlSol ?? null,
    input.entrySolPriceUsd === undefined ? 100 : input.entrySolPriceUsd,
    input.entryOverheadUsd ?? null,
  );
}

interface SeedEvent {
  readonly id: string;
  readonly pool?: string | undefined;
  readonly pubkey?: string | null | undefined;
  readonly positionId: string | null;
  readonly event: "ENTER" | "EXIT" | "CLAIM" | "COMPOUND" | "REBALANCE" | "EXIT_ATTEMPT";
  readonly valueUsd?: number | null | undefined;
  readonly feesUsd?: number | null | undefined;
  readonly valueSol?: number | null | undefined;
  readonly feesSol?: number | null | undefined;
  readonly solPriceUsd?: number | null | undefined;
  readonly metadata?: JsonValue | null | undefined;
  readonly createdAt: number;
}

// oxlint-disable-next-line complexity -- test fixture builder with optional column defaults.
function insertEvent(db: Database, input: SeedEvent): void {
  db.query(
    `INSERT INTO position_events (
       id, pool_address, position_pubkey, position_id, event, value_usd, fees_usd,
       value_sol, fees_sol, sol_price_usd, price, metadata, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    input.id,
    input.pool ?? "POOL_A",
    input.pubkey === undefined
      ? input.positionId === null
        ? null
        : `pub-${input.positionId}`
      : input.pubkey,
    input.positionId,
    input.event,
    input.valueUsd ?? null,
    input.feesUsd ?? null,
    input.valueSol ?? null,
    input.feesSol ?? null,
    input.solPriceUsd ?? null,
    input.metadata === undefined || input.metadata === null ? null : JSON.stringify(input.metadata),
    input.createdAt,
  );
}

function insertFeeClaim(
  db: Database,
  input: {
    readonly id: string;
    readonly pool?: string;
    readonly pubkey: string | null;
    readonly netFeesUsd: number | null;
    readonly txSignature: string | null;
    readonly createdAt: number;
  },
): void {
  db.query(
    `INSERT INTO fee_claims (
       id, pool_address, position_pubkey, net_fees_usd, sol_price_usd, net_fees_sol,
       tx_signature, fee_transfer_tx_signature, created_at
     ) VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL, ?)`,
  ).run(
    input.id,
    input.pool ?? "POOL_A",
    input.pubkey,
    input.netFeesUsd,
    input.txSignature,
    input.createdAt,
  );
}

function insertSettlementJob(
  db: Database,
  input: {
    readonly id: string;
    readonly positionId: string;
    readonly pool?: string;
    readonly status: string;
    readonly txSignature: string | null;
    readonly executionCostUsd: number | null;
    readonly finalizedAt?: number | null;
    readonly createdAt: number;
  },
): void {
  db.query(
    `INSERT INTO settlement_jobs (
       id, position_id, pool_address, status, tx_signature, output_usd,
       execution_cost_usd, finalized_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.positionId,
    input.pool ?? "POOL_A",
    input.status,
    input.txSignature,
    input.executionCostUsd,
    input.finalizedAt ?? null,
    input.createdAt,
    input.createdAt,
  );
}

interface SeedClosedPosition {
  readonly id: string;
  readonly pool?: string | undefined;
  readonly paper?: boolean | undefined;
  readonly depositedUsd?: number | undefined;
  readonly realizedPnlUsd?: number | undefined;
  readonly entryAt: number;
  readonly closeAt: number;
  readonly entryOverheadUsd?: number | undefined;
  readonly modeledCostsUsd?: number | undefined;
  readonly entrySolPriceUsd?: number | undefined;
  readonly exitSolPriceUsd?: number | undefined;
  readonly entryTx?: string | undefined;
  readonly exitTx?: string | undefined;
  readonly tokenX?: string | undefined;
  readonly tokenY?: string | undefined;
  readonly realizedPnlSol?: number | null | undefined;
}

// oxlint-disable-next-line complexity -- test fixture builder with optional accounting defaults.
function seedCompleteClosedPosition(db: Database, input: SeedClosedPosition): void {
  const paper = input.paper === true;
  const deposited = input.depositedUsd ?? 100;
  const realized = input.realizedPnlUsd ?? 0;
  const modeledCosts = input.modeledCostsUsd ?? 0;
  const entryOverhead = input.entryOverheadUsd ?? 0;
  const entrySol = input.entrySolPriceUsd ?? 100;
  const exitSol = input.exitSolPriceUsd ?? 100;
  const pool = input.pool ?? "POOL_A";
  const pubkey = paper ? null : `pub-${input.id}`;
  insertPosition(db, {
    id: input.id,
    pool,
    pubkey,
    paper,
    depositedUsd: deposited,
    timestamp: input.entryAt,
    closedAt: paper ? null : input.closeAt,
    paperExitedAt: paper ? input.closeAt : null,
    realizedPnlUsd: realized,
    realizedPnlSol: input.realizedPnlSol ?? null,
    entrySolPriceUsd: entrySol,
    entryOverheadUsd: paper ? null : entryOverhead,
    tokenX: input.tokenX,
    tokenY: input.tokenY,
  });
  insertEvent(db, {
    id: `enter-${input.id}`,
    pool,
    pubkey,
    positionId: input.id,
    event: "ENTER",
    valueUsd: deposited,
    solPriceUsd: entrySol,
    metadata: {
      txSignature: input.entryTx ?? `enter-tx-${input.id}`,
      entryOverheadUsd: entryOverhead,
    },
    createdAt: input.entryAt,
  });
  // The EXIT event carries the net withdrawal (before entry-overhead add-back)
  // plus the modeled close costs that the stored realized identity debits.
  const baseExitMetadata: JsonValue = {
    modeledCostsUsd: modeledCosts,
    exitSolPriceUsd: exitSol,
    txSignature: input.exitTx ?? `exit-tx-${input.id}`,
  };
  const exitMetadata: JsonValue = paper
    ? {
        modeledCostsUsd: modeledCosts,
        exitSolPriceUsd: exitSol,
        txSignature: input.exitTx ?? `exit-tx-${input.id}`,
        entryOverheadUsd: entryOverhead,
        pnlDecomposition: { gasAndRentUsd: 0 },
        rentLockRefundUsd: 0,
      }
    : baseExitMetadata;
  insertEvent(db, {
    id: `exit-${input.id}`,
    pool,
    pubkey,
    positionId: input.id,
    event: "EXIT",
    valueUsd: deposited + realized + modeledCosts,
    solPriceUsd: exitSol,
    metadata: exitMetadata,
    createdAt: input.closeAt,
  });
}

describe("tax ledger export — modes, categories and completeness", () => {
  it("defaults to live-only and excludes paper positions and events", () => {
    const { db } = createLedgerDb();
    seedCompleteClosedPosition(db, {
      id: "live-1",
      pool: "POOL_LIVE",
      entryAt: Date.UTC(2026, 0, 1),
      closeAt: Date.UTC(2026, 1, 1),
      realizedPnlUsd: 20,
    });
    seedCompleteClosedPosition(db, {
      id: "paper-POOL_PAPER-1",
      pool: "POOL_PAPER",
      paper: true,
      entryAt: Date.UTC(2026, 0, 10),
      closeAt: Date.UTC(2026, 1, 10),
      realizedPnlUsd: 5,
    });
    insertPosition(db, {
      id: "live-open",
      pool: "POOL_LIVE",
      timestamp: Date.UTC(2026, 0, 1),
      depositedUsd: 50,
    });
    insertPosition(db, {
      id: "paper-POOL_PAPER-2",
      pool: "POOL_PAPER",
      paper: true,
      timestamp: Date.UTC(2026, 0, 10),
      depositedUsd: 25,
    });
    insertEvent(db, {
      id: "live-claim",
      pool: "POOL_LIVE",
      positionId: "live-open",
      event: "CLAIM",
      feesUsd: 2.5,
      metadata: { kind: "periodic_claim", txSignature: "live-claim-tx" },
      createdAt: Date.UTC(2026, 0, 5),
    });
    insertEvent(db, {
      id: "paper-claim",
      pool: "POOL_PAPER",
      pubkey: null,
      positionId: "paper-POOL_PAPER-2",
      event: "CLAIM",
      feesUsd: 1.5,
      metadata: { kind: "paper_accrual" },
      createdAt: Date.UTC(2026, 0, 12),
    });

    const liveReport = buildTaxExport(db, {});
    expect(liveReport.filter.mode).toBe("live");
    expect(liveReport.filter.method).toBe("fifo");
    expect(liveReport.filter.format).toBe("csv");
    expect(liveReport.filter.preset).toBe("generic");
    expect(liveReport.disposals.map((row) => row.positionId)).toEqual(["live-1"]);
    expect(liveReport.income.map((row) => row.id)).toEqual(["live-claim"]);
    expect(liveReport.disposals.every((row) => !row.positionId.startsWith("paper-"))).toBe(true);

    const paperReport = buildTaxExport(db, { mode: "paper" });
    expect(paperReport.disposals.map((row) => row.positionId)).toEqual(["paper-POOL_PAPER-1"]);
    expect(paperReport.income.map((row) => row.id)).toEqual(["paper-claim"]);

    const allReport = buildTaxExport(db, { mode: "all" });
    expect(allReport.disposals.map((row) => row.positionId)).toEqual([
      "live-1",
      "paper-POOL_PAPER-1",
    ]);
    expect(allReport.income.map((row) => row.id)).toEqual(["live-claim", "paper-claim"]);
    db.close();
  });

  it("filters by UTC year and inclusive from/to bounds", () => {
    const { db } = createLedgerDb();
    const entries: ReadonlyArray<readonly [string, number]> = [
      ["d-2025", Date.UTC(2025, 11, 31, 23, 59, 59, 999)],
      ["d-2026-start", Date.UTC(2026, 0, 1, 0, 0, 0, 0)],
      ["d-2026-mid", Date.UTC(2026, 5, 15, 12, 0, 0, 0)],
      ["d-2027", Date.UTC(2027, 0, 1, 0, 0, 0, 0)],
    ];
    for (const [id, closeAt] of entries) {
      seedCompleteClosedPosition(db, {
        id,
        pool: `POOL_${id}`,
        entryAt: closeAt - 30 * 86_400_000,
        closeAt,
        realizedPnlUsd: 10,
      });
      insertEvent(db, {
        id: `claim-${id}`,
        pool: `POOL_${id}`,
        positionId: id,
        event: "CLAIM",
        feesUsd: 1,
        metadata: { kind: "periodic_claim", txSignature: `tx-${id}` },
        createdAt: closeAt,
      });
    }

    const yearReport = buildTaxExport(db, { year: 2026 });
    expect(yearReport.disposals.map((row) => row.positionId)).toEqual([
      "d-2026-start",
      "d-2026-mid",
    ]);
    expect(yearReport.income.map((row) => row.id)).toEqual([
      "claim-d-2026-start",
      "claim-d-2026-mid",
    ]);
    expect(yearReport.filter.year).toBe(2026);
    expect(yearReport.filter.fromMs).toBe(Date.UTC(2026, 0, 1));
    expect(yearReport.filter.toMs).toBe(Date.UTC(2027, 0, 1) - 1);

    const dayReport = buildTaxExport(db, {
      from: "2026-06-15",
      to: "2026-06-15",
    });
    expect(dayReport.disposals.map((row) => row.positionId)).toEqual(["d-2026-mid"]);
    expect(dayReport.income.map((row) => row.id)).toEqual(["claim-d-2026-mid"]);

    const instantReport = buildTaxExport(db, {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-06-15T00:00:00.000Z",
    });
    expect(instantReport.disposals.map((row) => row.positionId)).toEqual(["d-2026-start"]);
    expect(instantReport.income.map((row) => row.id)).toEqual(["claim-d-2026-start"]);

    expect(() => buildTaxExport(db, { from: "2026-02-30" })).toThrow(/valid calendar date/);
    expect(() => buildTaxExport(db, { to: "not-a-date" })).toThrow(/valid ISO/);
    expect(() => buildTaxExport(db, { year: 20 })).toThrow(/4-digit UTC year/);
    expect(() => buildTaxExport(db, { from: "2026-06-01", to: "2026-01-01" })).toThrow(/empty/);
    db.close();
  });

  it("separates capital gain, ordinary income, and execution overhead with fee_claims dedupe and settlement gas", () => {
    const { db } = createLedgerDb();
    const entryAt = Date.UTC(2025, 0, 1);
    const closeAt = Date.UTC(2026, 0, 1);
    seedCompleteClosedPosition(db, {
      id: "live-1",
      pool: "POOL_1",
      entryAt,
      closeAt,
      depositedUsd: 100,
      realizedPnlUsd: 17,
      entryOverheadUsd: 2,
      modeledCostsUsd: 1,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 100,
    });
    // Replace the EXIT metadata with detailed cost provenance + no tx sig;
    // the confirmed settlement job supplies the exit tx signature.
    db.query("DELETE FROM position_events WHERE id = ?").run("exit-live-1");
    insertEvent(db, {
      id: "exit-live-1",
      pool: "POOL_1",
      positionId: "live-1",
      event: "EXIT",
      valueUsd: 118,
      solPriceUsd: 100,
      metadata: {
        modeledCostsUsd: 1,
        exitSolPriceUsd: 100,
        closeCostSource: "modeled",
        modeledSwapCostUsd: 0.5,
      },
      createdAt: closeAt,
    });
    insertSettlementJob(db, {
      id: "job-1",
      positionId: "live-1",
      pool: "POOL_1",
      status: "confirmed",
      txSignature: "settle-tx",
      executionCostUsd: 0.25,
      finalizedAt: closeAt + 1_000,
      createdAt: closeAt + 500,
    });
    insertSettlementJob(db, {
      id: "job-pending",
      positionId: "live-1",
      pool: "POOL_1",
      status: "pending",
      txSignature: "pending-tx",
      executionCostUsd: 9,
      createdAt: closeAt + 500,
    });

    // Open income position with a periodic CLAIM event mirrored by fee_claims,
    // plus unmatched fee_claims rows and a reward claim.
    insertPosition(db, {
      id: "income-pos",
      pool: "POOL_INCOME",
      timestamp: Date.UTC(2026, 0, 2),
      depositedUsd: 50,
    });
    const claimAt = Date.UTC(2026, 0, 3);
    insertEvent(db, {
      id: "claim-ev-1",
      pool: "POOL_INCOME",
      positionId: "income-pos",
      event: "CLAIM",
      feesUsd: 3,
      metadata: { kind: "periodic_claim", txSignature: "claim-tx" },
      createdAt: claimAt,
    });
    insertFeeClaim(db, {
      id: "fc-1",
      pool: "POOL_INCOME",
      pubkey: "pub-income-pos",
      netFeesUsd: 3,
      txSignature: "claim-tx",
      createdAt: claimAt,
    });
    insertFeeClaim(db, {
      id: "fc-2",
      pool: "POOL_INCOME",
      pubkey: "pub-income-pos",
      netFeesUsd: 4,
      txSignature: "claim-2",
      createdAt: claimAt + 1_000,
    });
    insertFeeClaim(db, {
      id: "fc-3",
      pool: "POOL_INCOME",
      pubkey: "pub-income-pos",
      netFeesUsd: 2,
      txSignature: "claim-3",
      createdAt: claimAt + 2_000,
    });
    insertEvent(db, {
      id: "reward-ev-1",
      pool: "POOL_INCOME",
      positionId: "income-pos",
      event: "CLAIM",
      valueUsd: 1.5,
      metadata: { kind: "lm_reward", txSignatures: ["reward-tx"] },
      createdAt: claimAt + 3_000,
    });

    const report = buildTaxExport(db, {});
    expect(report.disposals).toHaveLength(1);
    const disposal = requireRow(report.disposals[0], "disposal");
    expect(disposal.isComplete).toBe(true);
    expect(disposal.proceedsUsd).toBe(120);
    expect(disposal.costBasisUsd).toBe(100);
    expect(disposal.realizedGainLossUsd).toBe(20);
    expect(disposal.realizedGainLossSol).toBe(0.2);
    expect(disposal.holdingPeriod).toBe("short-term");
    expect(disposal.holdingDays).toBe(365);
    expect(disposal.entryTxSignature).toBe("enter-tx-live-1");
    expect(disposal.exitTxSignature).toBe("settle-tx");

    // 1 periodic CLAIM event + 2 unmatched fee_claims + 1 reward event.
    expect(report.income.map((row) => row.id)).toEqual([
      "claim-ev-1",
      "fee-claim:fc-2",
      "fee-claim:fc-3",
      "reward-ev-1",
    ]);
    expect(report.income.map((row) => row.feeUsd)).toEqual([3, 4, 2, null]);
    expect(report.income.map((row) => row.rewardUsd)).toEqual([null, null, null, 1.5]);
    expect(report.summary.totals.feeIncomeUsd).toBe(9);
    expect(report.summary.totals.rewardIncomeUsd).toBe(1.5);
    expect(report.summary.totals.totalIncomeUsd).toBe(10.5);

    const entryOverhead = report.overhead.find((row) => row.kind === "entry_overhead");
    const exitOverhead = report.overhead.find((row) => row.kind === "exit_cost");
    const settlementOverhead = report.overhead.find((row) => row.kind === "settlement_cost");
    expect(entryOverhead?.totalUsd).toBe(2);
    expect(exitOverhead?.totalUsd).toBe(1);
    expect(exitOverhead?.gasUsd).toBe(0.5);
    expect(exitOverhead?.gasSol).toBe(0.005);
    expect(settlementOverhead?.totalUsd).toBe(0.25);
    expect(settlementOverhead?.gasUsd).toBe(0.25);
    expect(settlementOverhead?.gasSol).toBe(0.0025);
    expect(settlementOverhead?.txSignature).toBe("settle-tx");
    expect(report.overhead.some((row) => row.id.includes("job-pending"))).toBe(false);
    expect(report.summary.totals.overheadUsd).toBe(3.25);
    expect(report.summary.totals.gasUsd).toBe(0.75);
    expect(report.summary.totals.gasSol).toBe(0.0075);
    db.close();
  });

  // oxlint-disable-next-line complexity -- one fixture asserting every incomplete-row field.
  it("flags unpriced and backfill rows as incomplete without fabricating zero cost basis", () => {
    const { db } = createLedgerDb();
    const entryAt = Date.UTC(2025, 5, 1);
    const closeAt = Date.UTC(2026, 5, 1);
    insertPosition(db, {
      id: "unpriced-1",
      pool: "POOL_UNPRICED",
      depositedUsd: 100,
      timestamp: entryAt,
      closedAt: closeAt,
      realizedPnlUsd: null,
      realizedPnlSol: null,
      entrySolPriceUsd: 100,
    });
    insertEvent(db, {
      id: "exit-unpriced-1",
      pool: "POOL_UNPRICED",
      positionId: "unpriced-1",
      event: "EXIT",
      valueUsd: null,
      metadata: { pricing: "unresolved", modeledCostsUsd: 0 },
      createdAt: closeAt,
    });
    insertPosition(db, {
      id: "backfill-1",
      pool: "POOL_BACKFILL",
      depositedUsd: 0,
      timestamp: entryAt,
      closedAt: closeAt,
      realizedPnlUsd: null,
    });
    insertEvent(db, {
      id: "exit-backfill-1",
      pool: "POOL_BACKFILL",
      positionId: "backfill-1",
      event: "EXIT",
      valueUsd: null,
      metadata: { kind: "tx_history_backfill", pricing: "unresolved" },
      createdAt: closeAt,
    });
    insertPosition(db, {
      id: "reward-pos",
      pool: "POOL_REWARD",
      depositedUsd: 50,
      timestamp: entryAt,
    });
    insertEvent(db, {
      id: "unpriced-reward",
      pool: "POOL_REWARD",
      positionId: "reward-pos",
      event: "CLAIM",
      valueUsd: null,
      metadata: { kind: "lm_reward" },
      createdAt: Date.UTC(2026, 2, 1),
    });

    const report = buildTaxExport(db, {});
    const unpriced = report.disposals.find((row) => row.positionId === "unpriced-1");
    expect(unpriced).toBeDefined();
    expect(unpriced?.isComplete).toBe(false);
    expect(unpriced?.proceedsUsd).toBeNull();
    expect(unpriced?.realizedGainLossUsd).toBeNull();
    expect(unpriced?.costBasisUsd).toBe(100);
    expect(unpriced?.notes).toContain("unpriced");
    expect(unpriced?.notes).not.toContain("missing cost basis");

    const backfill = report.disposals.find((row) => row.positionId === "backfill-1");
    expect(backfill).toBeDefined();
    expect(backfill?.isComplete).toBe(false);
    expect(backfill?.proceedsUsd).toBeNull();
    expect(backfill?.costBasisUsd).toBeNull();
    expect(backfill?.realizedGainLossUsd).toBeNull();
    expect(backfill?.notes).toContain("tx-history backfill");
    expect(backfill?.notes).toContain("missing cost basis");

    const reward = requireRow(
      report.income.find((row) => row.id === "unpriced-reward"),
      "reward income",
    );
    expect(reward).toBeDefined();
    expect(reward.isComplete).toBe(false);
    expect(reward.rewardUsd).toBeNull();
    expect(reward.totalUsd).toBeNull();
    expect(reward.notes).toContain("unpriced reward");

    expect(report.summary.completeness.complete).toBe(false);
    expect(report.summary.completeness.incompleteDisposals).toBe(2);
    expect(report.summary.completeness.incompleteIncome).toBe(1);
    expect(report.summary.completeness.warnings.some((w) => w.includes("unpriced-1"))).toBe(true);
    expect(report.summary.completeness.warnings.some((w) => w.includes("backfill-1"))).toBe(true);
    expect(report.summary.totals.realizedGainLossUsd).toBe(0);
    db.close();
  });
});

describe("cost-basis lot methods and holding periods", () => {
  it("produces distinct deterministic cost bases for fifo, lifo, and hifo on multi-lot acquisitions", () => {
    const { db } = createLedgerDb();
    const pool = "POOL_LOTS";
    // Acquisition order: A (Jan), D (Feb, the disposal), B (Mar), C (Apr).
    insertPosition(db, {
      id: "lot-a",
      pool,
      depositedUsd: 100,
      timestamp: Date.UTC(2025, 0, 1),
      entrySolPriceUsd: 100,
    });
    insertPosition(db, {
      id: "lot-b",
      pool,
      depositedUsd: 300,
      timestamp: Date.UTC(2025, 2, 1),
      entrySolPriceUsd: 100,
    });
    insertPosition(db, {
      id: "lot-c",
      pool,
      depositedUsd: 200,
      timestamp: Date.UTC(2025, 3, 1),
      entrySolPriceUsd: 100,
    });
    seedCompleteClosedPosition(db, {
      id: "lot-d",
      pool,
      depositedUsd: 150,
      realizedPnlUsd: 30,
      entryAt: Date.UTC(2025, 1, 1),
      closeAt: Date.UTC(2026, 1, 1),
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 100,
    });

    const fifo = buildTaxExport(db, { method: "fifo" });
    const lifo = buildTaxExport(db, { method: "lifo" });
    const hifo = buildTaxExport(db, { method: "hifo" });
    const fifoRow = requireRow(fifo.disposals[0], "fifo disposal");
    const lifoRow = requireRow(lifo.disposals[0], "lifo disposal");
    const hifoRow = requireRow(hifo.disposals[0], "hifo disposal");

    expect(fifoRow.proceedsUsd).toBe(180);
    expect(fifoRow.costBasisLotId).toBe("lot-a");
    expect(fifoRow.costBasisUsd).toBe(100);
    expect(fifoRow.realizedGainLossUsd).toBe(80);
    expect(fifoRow.realizedGainLossSol).toBe(0.8);

    expect(lifoRow.costBasisLotId).toBe("lot-c");
    expect(lifoRow.costBasisUsd).toBe(200);
    expect(lifoRow.realizedGainLossUsd).toBe(-20);
    expect(lifoRow.realizedGainLossSol).toBe(-0.2);

    expect(hifoRow.costBasisLotId).toBe("lot-b");
    expect(hifoRow.costBasisUsd).toBe(300);
    expect(hifoRow.realizedGainLossUsd).toBe(-120);
    expect(hifoRow.realizedGainLossSol).toBe(-1.2);

    expect(fifo.summary.totals.realizedGainLossUsd).toBe(80);
    expect(lifo.summary.totals.realizedGainLossUsd).toBe(-20);
    expect(hifo.summary.totals.realizedGainLossUsd).toBe(-120);

    // Deterministic: repeated runs render byte-identical payloads and manifests.
    const first = renderTaxExport(buildTaxExport(db, { method: "hifo", format: "json" }));
    const second = renderTaxExport(buildTaxExport(db, { method: "hifo", format: "json" }));
    expect(first.payload).toBe(second.payload);
    expect(first.manifest.sha256).toBe(second.manifest.sha256);
    db.close();
  });

  it("classifies holding period at the <= 365d short-term boundary", () => {
    const { db } = createLedgerDb();
    const entryAt = Date.UTC(2025, 0, 1);
    const dayMs = 86_400_000;
    seedCompleteClosedPosition(db, {
      id: "short-365",
      pool: "POOL_SHORT",
      entryAt,
      closeAt: entryAt + 365 * dayMs,
      realizedPnlUsd: 10,
    });
    seedCompleteClosedPosition(db, {
      id: "long-365plus",
      pool: "POOL_LONG",
      entryAt,
      closeAt: entryAt + 365 * dayMs + 1,
      realizedPnlUsd: 25,
    });
    const report = buildTaxExport(db, {});
    const shortRow = report.disposals.find((row) => row.positionId === "short-365");
    const longRow = report.disposals.find((row) => row.positionId === "long-365plus");
    expect(shortRow?.holdingPeriod).toBe("short-term");
    expect(shortRow?.holdingDays).toBe(365);
    expect(longRow?.holdingPeriod).toBe("long-term");
    expect(longRow?.holdingDays).toBe(365);
    expect(report.summary.shortTerm).toEqual({
      count: 1,
      proceedsUsd: 110,
      costBasisUsd: 100,
      gainLossUsd: 10,
      gainLossSol: 0.1,
    });
    expect(report.summary.longTerm).toEqual({
      count: 1,
      proceedsUsd: 125,
      costBasisUsd: 100,
      gainLossUsd: 25,
      gainLossSol: 0.25,
    });
    db.close();
  });

  it("paper mode splits entry/exit overhead from modeled costs without double counting", () => {
    const { db } = createLedgerDb();
    const entryAt = Date.UTC(2026, 0, 1);
    const closeAt = Date.UTC(2026, 0, 15);
    insertPosition(db, {
      id: "paper-POOL_P-1",
      pool: "POOL_P",
      paper: true,
      depositedUsd: 100,
      timestamp: entryAt,
      paperExitedAt: closeAt,
      realizedPnlUsd: 7,
      entrySolPriceUsd: 100,
    });
    insertEvent(db, {
      id: "enter-paper",
      pool: "POOL_P",
      pubkey: null,
      positionId: "paper-POOL_P-1",
      event: "ENTER",
      valueUsd: 100,
      solPriceUsd: 100,
      metadata: {
        entryOverheadUsd: 1,
        entrySwapCostUsd: 0.4,
        entryTxGasUsd: 0.5,
        entryPriorityFeeUsd: 0.1,
        rentLockUsd: 0.5,
      },
      createdAt: entryAt,
    });
    insertEvent(db, {
      id: "exit-paper",
      pool: "POOL_P",
      pubkey: null,
      positionId: "paper-POOL_P-1",
      event: "EXIT",
      valueUsd: 110,
      solPriceUsd: 100,
      metadata: {
        modeledCostsUsd: 3,
        entryOverheadUsd: 1,
        entryTxGasUsd: 0.5,
        entryPriorityFeeUsd: 0.1,
        rentLockRefundUsd: 0.5,
        pnlDecomposition: { gasAndRentUsd: 1.2 },
        exitSolPriceUsd: 100,
      },
      createdAt: closeAt,
    });

    const report = buildTaxExport(db, { mode: "paper" });
    const disposal = requireRow(report.disposals[0], "disposal");
    expect(disposal.isComplete).toBe(true);
    expect(disposal.proceedsUsd).toBe(110);
    expect(disposal.costBasisUsd).toBe(100);
    expect(disposal.realizedGainLossUsd).toBe(10);
    expect(report.overhead).toHaveLength(2);
    const entry = requireRow(
      report.overhead.find((row) => row.kind === "entry_overhead"),
      "entry overhead",
    );
    const exit = requireRow(
      report.overhead.find((row) => row.kind === "exit_cost"),
      "exit overhead",
    );
    expect(entry.totalUsd).toBe(1);
    expect(entry.gasUsd).toBe(0.6);
    expect(entry.gasSol).toBe(0.006);
    expect(entry.rentBurnedUsd).toBe(0);
    expect(exit.totalUsd).toBe(2);
    expect(exit.gasUsd).toBe(0.6);
    expect(exit.rentReclaimedUsd).toBe(0.5);
    expect(report.summary.totals.overheadUsd).toBe(3);
    db.close();
  });
});

describe("CSV presets, integrity manifest, and CLI", () => {
  function seedCsvFixture(db: Database): void {
    seedCompleteClosedPosition(db, {
      id: "pos-csv",
      pool: 'POOL,"A"',
      tokenX: "=CMD()",
      tokenY: "@evil",
      depositedUsd: 100,
      realizedPnlUsd: 20,
      entryAt: Date.UTC(2026, 0, 1),
      closeAt: Date.UTC(2026, 1, 1),
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 100,
      entryTx: "=EVIL()",
      exitTx: "+SUM(1,1)",
    });
    seedCompleteClosedPosition(db, {
      id: "-neg-pos",
      pool: "POOL_NEG",
      depositedUsd: 100,
      realizedPnlUsd: -12.5,
      entryAt: Date.UTC(2026, 0, 2),
      closeAt: Date.UTC(2026, 1, 2),
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 100,
    });
    insertPosition(db, {
      id: "fee-open",
      pool: "POOL_FEE",
      depositedUsd: 40,
      timestamp: Date.UTC(2026, 0, 3),
    });
    insertEvent(db, {
      id: "csv-claim",
      pool: "POOL_FEE",
      positionId: "fee-open",
      event: "CLAIM",
      feesUsd: 1.25,
      metadata: { kind: "periodic_claim", txSignature: "=CLAIM()" },
      createdAt: Date.UTC(2026, 0, 15),
    });
    insertPosition(db, {
      id: "reward-open",
      pool: "POOL_REWARD",
      depositedUsd: 50,
      timestamp: Date.UTC(2026, 0, 3),
    });
    insertEvent(db, {
      id: "csv-reward",
      pool: "POOL_REWARD",
      positionId: "reward-open",
      event: "CLAIM",
      valueUsd: 0.5,
      metadata: { kind: "lm_reward", txSignatures: ["reward-tx"] },
      createdAt: Date.UTC(2026, 0, 20),
    });
    insertSettlementJob(db, {
      id: "csv-settlement",
      positionId: "pos-csv",
      pool: 'POOL,"A"',
      status: "confirmed",
      txSignature: "settle-csv",
      executionCostUsd: 0.25,
      finalizedAt: Date.UTC(2026, 1, 3),
      createdAt: Date.UTC(2026, 1, 3),
    });
  }

  it("renders generic, koinly, and cointracker headers with RFC 4180 quoting and formula neutralization", () => {
    const { db } = createLedgerDb();
    seedCsvFixture(db);

    const generic = renderTaxExport(buildTaxExport(db, { format: "csv", preset: "generic" }));
    expect(generic.payload.split("\n")[0]).toBe(
      "category,id,timestamp,date_utc,pool,position_id,token_x_symbol,token_y_symbol,holding_period,holding_days,entry_at,close_at,proceeds_usd,cost_basis_usd,realized_gain_loss_usd,realized_gain_loss_sol,fee_income_usd,reward_income_usd,income_usd,gas_usd,gas_sol,rent_burned_usd,rent_reclaimed_usd,overhead_usd,entry_tx_signature,exit_tx_signature,tx_signature,is_complete,notes",
    );
    // RFC 4180: comma + embedded quotes are wrapped and doubled.
    expect(generic.payload).toContain('"POOL,""A"""');
    // Formula injection neutralization on non-numeric cells.
    expect(generic.payload).toContain("'=CMD()");
    expect(generic.payload).toContain("'@evil");
    expect(generic.payload).toContain("'=EVIL()");
    expect(generic.payload).toContain('"\'+SUM(1,1)"');
    expect(generic.payload).toContain("'-neg-pos");
    expect(generic.payload).toContain("'=CLAIM()");
    // Numeric negative cells are not prefixed as formulas.
    expect(generic.payload).toContain(",-12.5,");
    expect(generic.payload).toContain(",-0.125,");
    expect(generic.payload).not.toContain("'-12.5");
    expect(generic.payload).not.toContain("'-0.125");

    // Rows are globally ordered by timestamp ASC, id ASC.
    const lines = generic.payload.trimEnd().split("\n");
    const dataRows = lines.slice(1);
    expect(dataRows[0]).toContain("csv-claim");
    expect(dataRows[1]).toContain("csv-reward");
    expect(dataRows[2]).toContain("pos-csv");
    expect(dataRows[3]).toContain("-neg-pos");
    expect(dataRows[4]).toContain("overhead:settlement:csv-settlement");

    const koinly = renderTaxExport(buildTaxExport(db, { format: "csv", preset: "koinly" }));
    expect(koinly.payload.split("\n")[0]).toBe(
      "Date,Label,Description,Asset,Amount,Cost basis,Proceeds,Fee,Gain/Loss,Net value in currency,Value in currency,Currency",
    );
    expect(koinly.payload).toContain(",sell,");
    expect(koinly.payload).toContain(",income,");
    expect(koinly.payload).toContain(",reward,");
    expect(koinly.payload).toContain(",cost,");

    const cointracker = renderTaxExport(
      buildTaxExport(db, { format: "csv", preset: "cointracker" }),
    );
    expect(cointracker.payload.split("\n")[0]).toBe(
      "Date,Received Quantity,Received Currency,Sent Quantity,Sent Currency,Fee Amount,Fee Currency,Net Worth Amount,Net Worth Currency,Label,Description,TxHash",
    );
    expect(cointracker.payload).toContain(",Sell,");
    expect(cointracker.payload).toContain(",Income,");
    expect(cointracker.payload).toContain(",Fee,");
    db.close();
  });

  it("builds a deterministic SHA-256 manifest over the canonical payload", () => {
    const { db, path } = createLedgerDb();
    seedCsvFixture(db);
    db.close();
    const readonlyDb = new Database(path, { readonly: true });
    const csvReport = buildTaxExport(readonlyDb, { format: "csv", preset: "koinly" });
    const csvArtifact = renderTaxExport(csvReport);
    const csvAgain = renderTaxExport(
      buildTaxExport(readonlyDb, { format: "csv", preset: "koinly" }),
    );
    expect(csvArtifact.payload).toBe(csvAgain.payload);
    expect(csvArtifact.manifest.sha256).toBe(
      createHash("sha256").update(csvArtifact.payload, "utf8").digest("hex"),
    );
    expect(csvArtifact.manifest.sha256).toBe(csvAgain.manifest.sha256);
    expect(csvArtifact.manifest.format).toBe("csv");
    expect(csvArtifact.manifest.preset).toBe("koinly");
    expect(csvArtifact.manifest.rowCounts).toEqual({
      disposals: 2,
      income: 2,
      overhead: 1,
      total: 5,
    });
    expect(csvArtifact.manifest.totals.realizedGainLossUsd).toBe(7.5);
    expect(csvArtifact.manifest.shortTerm.count).toBe(2);
    expect(csvArtifact.manifest.longTerm.count).toBe(0);
    expect(csvArtifact.manifest.completeness.complete).toBe(true);
    expect(csvArtifact.manifest.completeness.warnings).toEqual([]);

    const jsonArtifact = renderTaxExport(buildTaxExport(readonlyDb, { format: "json" }));
    expect(jsonArtifact.manifest.sha256).toBe(
      createHash("sha256").update(jsonArtifact.payload, "utf8").digest("hex"),
    );
    // SAFETY: the CLI/JSON renderer emits this module's own TaxExportReport JSON.
    const parsed = JSON.parse(jsonArtifact.payload) as TaxExportReport;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.filter.format).toBe("json");
    expect(parsed.disposals).toHaveLength(2);
    expect(parsed.summary.totals.realizedGainLossUsd).toBe(7.5);
    expect(parsed.summary.totals.realizedGainLossSol).toBe(0.075);
    expect(jsonArtifact.manifest.sha256).toBe(
      createHash("sha256").update(jsonArtifact.payload, "utf8").digest("hex"),
    );
    readonlyDb.close();
  });

  // oxlint-disable-next-line complexity -- one end-to-end CLI scenario covering all flags.
  it("CLI streams JSON, writes atomic 0600 CSV + manifest, validates flags, and exposes help", () => {
    const dir = makeTempDir("prism-tax-cli-");
    const dbPath = join(dir, "ledger.db");
    const db = new Database(dbPath);
    initLedgerSchema(db);
    seedCsvFixture(db);
    seedCompleteClosedPosition(db, {
      id: "old-pos",
      pool: "POOL_OLD",
      entryAt: Date.UTC(2025, 0, 1),
      closeAt: Date.UTC(2025, 6, 1),
      realizedPnlUsd: 5,
    });
    db.close();

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      NO_COLOR: "1",
      HOME: dir,
      PRISM_CONFIG_DIR: join(dir, "config"),
      PRISM_DATA_DIR: join(dir, "data"),
      PRISM_LOGS_DIR: join(dir, "logs"),
      PRISM_INSTALL_DIR: join(dir, "install"),
      PRISM_VEC0_PATH: join(dir, "missing-vec0.so"),
    })) {
      if (value !== undefined) env[key] = value;
    }
    const runCli = (args: readonly string[]) =>
      Bun.spawnSync([process.execPath, CLI, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      });

    const help = runCli(["--help"]);
    expect(help.exitCode, new TextDecoder().decode(help.stderr)).toBe(0);
    expect(new TextDecoder().decode(help.stdout)).toContain("export [options]");

    const exportHelp = runCli(["export", "--help"]);
    expect(exportHelp.exitCode, new TextDecoder().decode(exportHelp.stderr)).toBe(0);
    const exportHelpOut = new TextDecoder().decode(exportHelp.stdout);
    expect(exportHelpOut).toContain("--tax");
    expect(exportHelpOut).toContain("--method");
    expect(exportHelpOut).toContain("--preset");
    expect(exportHelpOut).toContain("--manifest");

    const jsonRun = runCli([
      "export",
      "--tax",
      "--db",
      dbPath,
      "--year",
      "2026",
      "--format",
      "json",
    ]);
    expect(jsonRun.exitCode, new TextDecoder().decode(jsonRun.stderr)).toBe(0);
    // SAFETY: the CLI emits this module's own TaxExportReport JSON document.
    const jsonReport = JSON.parse(new TextDecoder().decode(jsonRun.stdout)) as TaxExportReport;
    expect(jsonReport.filter.mode).toBe("live");
    expect(jsonReport.filter.year).toBe(2026);
    expect(jsonReport.disposals.map((row) => row.positionId).sort()).toEqual([
      "-neg-pos",
      "pos-csv",
    ]);

    const outPath = join(dir, "tax-2026.csv");
    const csvRun = runCli([
      "export",
      "--tax",
      "--db",
      dbPath,
      "--year",
      "2026",
      "--preset",
      "koinly",
      "--out",
      outPath,
      "--manifest",
    ]);
    expect(csvRun.exitCode, new TextDecoder().decode(csvRun.stderr)).toBe(0);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    const manifestPath = `${outPath}.manifest.json`;
    expect(statSync(manifestPath).mode & 0o777).toBe(0o600);
    const csvText = readFileSync(outPath, "utf8");
    expect(csvText.split("\n")[0]).toContain("Date,Label,Description,Asset,Amount");
    // SAFETY: the manifest is this module's own TaxExportManifest JSON document.
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      sha256: string;
      format: string;
      preset: string;
      rowCounts: { total: number };
    };
    expect(manifest.format).toBe("csv");
    expect(manifest.preset).toBe("koinly");
    expect(manifest.rowCounts.total).toBe(5);
    expect(manifest.sha256).toBe(createHash("sha256").update(csvText, "utf8").digest("hex"));

    const noTax = runCli(["export", "--db", dbPath]);
    expect(noTax.exitCode).toBe(1);
    expect(new TextDecoder().decode(noTax.stderr)).toContain("--tax");

    const manifestNoOut = runCli(["export", "--tax", "--db", dbPath, "--manifest"]);
    expect(manifestNoOut.exitCode).toBe(1);
    expect(new TextDecoder().decode(manifestNoOut.stderr)).toContain("--out");

    const badMethod = runCli(["export", "--tax", "--db", dbPath, "--method", "avg"]);
    expect(badMethod.exitCode).toBe(1);
    expect(new TextDecoder().decode(badMethod.stderr)).toContain("--method");

    const badYear = runCli(["export", "--tax", "--db", dbPath, "--year", "26"]);
    expect(badYear.exitCode).toBe(1);
    expect(new TextDecoder().decode(badYear.stderr)).toContain("--year");

    const missingDb = runCli(["export", "--tax", "--db", join(dir, "missing.db")]);
    expect(missingDb.exitCode).toBe(1);
    expect(new TextDecoder().decode(missingDb.stderr)).toContain("database not found");
  }, 60_000);
});
