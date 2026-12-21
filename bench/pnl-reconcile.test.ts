import { Database } from "bun:sqlite";
import { describe, expect, it } from "vitest";
import type { EnhancedTransaction } from "../engine/helius-transactions.js";
import {
  buildReconciliationReport,
  readReconciliationPositions,
  sealReconciliationArtifact,
  withinTolerance,
  type ReconcilePositionRow,
  type ReconciliationChain,
} from "../engine/pnl-reconcile.js";
import { PYTH_FEED_IDS } from "../engine/pyth-price-service.js";

const NOW = 1_800_000_000_000;
const WALLET = "wallet";

function row(overrides: Partial<ReconcilePositionRow> = {}): ReconcilePositionRow {
  return {
    positionId: "position-1",
    closedAt: NOW - 1_000,
    positionPubKey: "position-pubkey",
    depositedUsd: 1_000,
    realizedPnlUsd: 100,
    entryOverheadUsd: 1,
    withdrawnUsd: 1_100,
    modeledCostsUsd: 0,
    feesUsd: 0,
    rewardsUsd: 0,
    sweepFeeUsd: 0,
    entrySignatures: ["entry-sig"],
    exitSignatures: ["exit-sig"],
    activitySignatures: [],
    enterEventCount: 1,
    exitEventCount: 1,
    activityEventCount: 0,
    activitySignedEventCount: 0,
    paper: false,
    ...overrides,
  };
}

function transaction(signature: string, nativeTransfer: number): EnhancedTransaction {
  return {
    signature,
    timestampMs: NOW - 2_000,
    feeLamports: 0n,
    feePayer: WALLET,
    source: "METEORA",
    type: "UNKNOWN",
    nativeTransfers:
      nativeTransfer === 0
        ? []
        : [
            nativeTransfer > 0
              ? {
                  fromUserAccount: "vault",
                  toUserAccount: WALLET,
                  amountLamports: BigInt(nativeTransfer),
                }
              : {
                  fromUserAccount: WALLET,
                  toUserAccount: "vault",
                  amountLamports: BigInt(-nativeTransfer),
                },
          ],
    tokenTransfers: [],
  };
}

function chain(overrides: Partial<ReconciliationChain> = {}): ReconciliationChain {
  return {
    fetchTransactions: async () => [
      transaction("entry-sig", -1_000_000_000),
      transaction("exit-sig", 2_000_000_000),
    ],
    getPriceUsd: async (mint, timestampMs) => ({
      mint,
      feedId: PYTH_FEED_IDS.SOL,
      priceUsd: 100,
      requestedPublishTimeSec: Math.floor(timestampMs / 1000),
      publishTimeMs: timestampMs,
    }),
    ...overrides,
  };
}

describe("PnL reconciliation", () => {
  it("matches database PnL to the valued entry and exit wallet deltas", async () => {
    const report = await buildReconciliationReport({
      rows: [row()],
      walletAddress: WALLET,
      chain: chain(),
      generatedAt: NOW,
      windowMs: 0,
    });
    expect(report.positions[0]?.status).toBe("matched");
    expect(report.positions[0]?.chainPnlUsd).toBe(100);
    expect(report.comparison.status).toBe("matched");
  });

  it("includes prior claim transactions in chain PnL", async () => {
    const report = await buildReconciliationReport({
      rows: [
        row({
          realizedPnlUsd: 125,
          feesUsd: 25,
          activitySignatures: ["claim-sig"],
          activityEventCount: 1,
          activitySignedEventCount: 1,
        }),
      ],
      walletAddress: WALLET,
      chain: chain({
        fetchTransactions: async () => [
          transaction("entry-sig", -1_000_000_000),
          transaction("claim-sig", 250_000_000),
          transaction("exit-sig", 2_000_000_000),
        ],
      }),
      generatedAt: NOW,
      windowMs: 0,
    });
    expect(report.positions[0]?.status).toBe("matched");
    expect(report.positions[0]?.chainPnlUsd).toBe(125);
    expect(report.positions[0]?.activitySignatures).toEqual(["claim-sig"]);
  });

  it("marks prior claims incomplete when their transaction signatures are missing", async () => {
    const report = await buildReconciliationReport({
      rows: [row({ feesUsd: 25, activityEventCount: 1 })],
      walletAddress: WALLET,
      chain: chain(),
      generatedAt: NOW,
      windowMs: 0,
    });
    expect(report.positions[0]?.status).toBe("incomplete");
    expect(report.positions[0]?.reasons.join(" ")).toContain("CLAIM/COMPOUND");
  });

  it("marks mixed signed and unsigned activity incomplete", async () => {
    const report = await buildReconciliationReport({
      rows: [
        row({
          feesUsd: 25,
          activitySignatures: ["claim-sig"],
          activityEventCount: 2,
          activitySignedEventCount: 1,
        }),
      ],
      walletAddress: WALLET,
      chain: chain({
        fetchTransactions: async () => [
          transaction("entry-sig", -1_000_000_000),
          transaction("claim-sig", 250_000_000),
          transaction("exit-sig", 2_000_000_000),
        ],
      }),
      generatedAt: NOW,
      windowMs: 0,
    });
    expect(report.positions[0]?.status).toBe("incomplete");
    expect(report.positions[0]?.reasons.join(" ")).toContain("1 CLAIM/COMPOUND event(s)");
  });

  it("reports drift when offsetting position errors hide in the aggregate", async () => {
    const report = await buildReconciliationReport({
      rows: [
        row({ positionId: "position-a", realizedPnlUsd: 110, withdrawnUsd: 1_110 }),
        row({ positionId: "position-b", realizedPnlUsd: 90, withdrawnUsd: 1_090 }),
      ],
      walletAddress: WALLET,
      chain: chain(),
      generatedAt: NOW,
      windowMs: 0,
    });
    expect(report.positions.map((position) => position.status)).toEqual(["drift", "drift"]);
    expect(report.comparison.driftUsd).toBe(0);
    expect(report.comparison.status).toBe("drift");
  });

  it("reports drift beyond two percent", async () => {
    const report = await buildReconciliationReport({
      rows: [row({ realizedPnlUsd: 90, withdrawnUsd: 1_090 })],
      walletAddress: WALLET,
      chain: chain(),
      generatedAt: NOW,
      windowMs: 0,
    });
    expect(report.positions[0]?.status).toBe("drift");
    expect(report.comparison.driftUsd).toBe(-10);
    expect(report.comparison.status).toBe("drift");
  });

  it("marks missing historical prices incomplete instead of valuing at zero", async () => {
    const report = await buildReconciliationReport({
      rows: [row()],
      walletAddress: WALLET,
      chain: chain({ getPriceUsd: async () => null }),
      generatedAt: NOW,
      windowMs: 0,
    });
    expect(report.positions[0]?.status).toBe("incomplete");
    expect(report.positions[0]?.chainPnlUsd).toBeNull();
    expect(report.comparison.status).toBe("incomplete");
  });

  it("marks missing signatures and paper positions honestly", async () => {
    const report = await buildReconciliationReport({
      rows: [
        row({ entrySignatures: [], exitSignatures: [] }),
        row({ positionId: "paper-1", positionPubKey: null, paper: true }),
      ],
      walletAddress: WALLET,
      chain: chain({ fetchTransactions: async () => [] }),
      generatedAt: NOW,
      windowMs: 0,
    });
    expect(report.positions[0]?.status).toBe("incomplete");
    expect(report.positions[1]?.status).toBe("not-applicable");
    expect(report.comparison.status).toBe("incomplete");
  });

  it("marks multiple lifecycle events ambiguous instead of choosing one", async () => {
    const report = await buildReconciliationReport({
      rows: [row({ exitEventCount: 2 })],
      walletAddress: WALLET,
      chain: chain(),
      generatedAt: NOW,
      windowMs: 0,
    });
    expect(report.positions[0]?.status).toBe("incomplete");
    expect(report.positions[0]?.reasons.join(" ")).toContain("multiple EXIT events");
  });

  it("uses the absolute tolerance near zero and the percentage tolerance elsewhere", () => {
    expect(withinTolerance(0, 0.005)).toBe(true);
    expect(withinTolerance(0, 0.02)).toBe(false);
    expect(withinTolerance(100, 102)).toBe(true);
    expect(withinTolerance(100, 103)).toBe(false);
  });

  it("seals a deterministic artifact hash", async () => {
    const report = await buildReconciliationReport({
      rows: [row()],
      walletAddress: WALLET,
      chain: chain(),
      generatedAt: NOW,
      windowMs: 0,
    });
    const first = sealReconciliationArtifact(report);
    const second = sealReconciliationArtifact(report);
    expect(first.artifactSha256).toBe(second.artifactSha256);
    expect(first.artifactSha256).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("reconciliation database reader", () => {
  it("reads signatures and applies an inclusive close-time window without writing", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY,
        closed_at INTEGER,
        position_pubkey TEXT,
        deposited_usd REAL,
        realized_pnl_usd REAL,
        entry_overhead_usd REAL,
        cumulative_fees_claimed_usd REAL,
        cumulative_rewards_claimed_usd REAL
      );
      CREATE TABLE position_events (
        id TEXT PRIMARY KEY,
        position_id TEXT,
        event TEXT,
        value_usd REAL,
        fees_usd REAL,
        metadata TEXT,
        created_at INTEGER
      );
    `);
    db.query("INSERT INTO positions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      "inside",
      NOW - 1_000,
      "pubkey",
      1_000,
      100,
      1,
      0,
      0,
    );
    db.query("INSERT INTO positions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      "outside",
      NOW - 20_000,
      "pubkey",
      1_000,
      100,
      1,
      0,
      0,
    );
    db.query("INSERT INTO position_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "enter",
      "inside",
      "ENTER",
      null,
      null,
      JSON.stringify({ txSignature: "entry-sig" }),
      NOW - 3_000,
    );
    db.query("INSERT INTO position_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "exit",
      "inside",
      "EXIT",
      1_100,
      null,
      JSON.stringify({ txSignature: "exit-sig", txSignatures: ["exit-sig", "exit-sig-2"] }),
      NOW - 1_000,
    );
    db.query("INSERT INTO position_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "claim",
      "inside",
      "CLAIM",
      null,
      null,
      JSON.stringify({
        txSignature: "claim-sig",
        feeTransferTxSignature: "fee-transfer-sig",
        txSignatures: ["claim-sig-2"],
      }),
      NOW - 2_000,
    );
    db.query("INSERT INTO position_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "compound",
      "inside",
      "COMPOUND",
      25,
      null,
      JSON.stringify({ txSignatures: ["compound-sig"] }),
      NOW - 1_500,
    );
    db.query("INSERT INTO position_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "exit-sweep",
      "inside",
      "CLAIM",
      null,
      3.5,
      JSON.stringify({ kind: "exit_sweep", txSignature: "exit-sweep:inside" }),
      NOW - 1_000,
    );
    // An unresolved fee conversion may still land on chain: it stays in the
    // activity count (unsigned under the recognized signature fields) so the
    // position reconciles incomplete. A terminal conversion failure is
    // excluded as before.
    db.query("INSERT INTO position_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "fee-unresolved",
      "inside",
      "CLAIM",
      null,
      null,
      JSON.stringify({ kind: "fee_conversion_unresolved", signature: "swap-sig" }),
      NOW - 900,
    );
    db.query("INSERT INTO position_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "fee-failure",
      "inside",
      "CLAIM",
      null,
      null,
      JSON.stringify({ kind: "fee_conversion_failure", signature: null }),
      NOW - 800,
    );

    const rows = readReconciliationPositions(db, {
      windowMs: 10_000,
      cutoff: NOW - 10_000,
      now: NOW,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.entrySignatures).toEqual(["entry-sig"]);
    expect(rows[0]?.exitSignatures).toEqual(["exit-sig", "exit-sig-2"]);
    expect(rows[0]?.activitySignatures).toEqual([
      "claim-sig",
      "fee-transfer-sig",
      "claim-sig-2",
      "compound-sig",
    ]);
    expect(rows[0]?.activityEventCount).toBe(3);
    expect(rows[0]?.activitySignedEventCount).toBe(2);
    expect(rows[0]?.sweepFeeUsd).toBe(3.5);
    expect(rows[0]?.paper).toBe(false);
    db.close();
  });
});
