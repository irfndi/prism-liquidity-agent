/**
 * Overhead repair from chain evidence:
 * - dry-run never mutates;
 * - a closed row with a missing entry overhead reconstructs adapter overhead
 *   from the confirmed entry tx native SOL delta + prep fees from prep tx
 *   fee lamports (receipt feeUsd null), then re-derives realized USD/SOL and
 *   passes the audit identity;
 * - a non-SOL pool derives overhead from native SOL rent/fee (token legs
 *   cancel against entryAmountUsd);
 * - missing/incomplete evidence skips the row (never fabricates);
 * - a second run sees no candidates (idempotent).
 */
import { describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import type { EnhancedTransaction } from "../engine/helius-transactions.js";
import { repairClosedOverheadsFromChain } from "../engine/overhead-repair.js";
import {
  RENT_BASIS_EPOCH_MS,
  auditRows,
  overheadNullRate,
  readClosedPositions,
  type AuditRow,
} from "../engine/pnl-audit.js";

const WALLET = "WalletOverheadRepair111111111111111111111111";
const POOL = "PoolOverheadRepair11111111111111111111111111";
const MEME = "MemeOverheadRepair11111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL = "So11111111111111111111111111111111111111112";
const CLOSED_AT = RENT_BASIS_EPOCH_MS + 86_400_000;
const ENTRY_SIG = "entry-sig-overhead";
const PREP_SIG = "prep-sig-overhead";

function makeDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY, pool_address TEXT, closed_at INTEGER, position_pubkey TEXT,
      deposited_usd REAL, realized_pnl_usd REAL, realized_pnl_sol REAL,
      entry_overhead_usd REAL, entry_amount_x_usd REAL, entry_amount_y_usd REAL,
      entry_sol_price_usd REAL, token_x_mint TEXT, token_y_mint TEXT,
      cumulative_fees_claimed_usd REAL, cumulative_rewards_claimed_usd REAL
    );
    CREATE TABLE position_events (
      id TEXT PRIMARY KEY, pool_address TEXT, position_id TEXT, event TEXT,
      value_usd REAL, fees_usd REAL, metadata TEXT, created_at INTEGER
    );
  `);
  return db;
}

function enterMetadata(input: {
  readonly tokenX: string;
  readonly tokenY: string;
  readonly prepFeeUsd?: number | null | undefined;
  readonly prepReceipts?: boolean | undefined;
}): string {
  const prepReceipts =
    input.prepReceipts === false
      ? []
      : [
          {
            inputMint: SOL,
            outputMint: input.tokenX,
            inputAmountAtomic: "1000000000",
            acquiredAmountAtomic: "900000000",
            txSignature: PREP_SIG,
            inputUsd: 50,
            acquiredUsd: 49.9,
            feeUsd: input.prepFeeUsd ?? null,
          },
        ];
  return JSON.stringify({
    txSignature: ENTRY_SIG,
    depositMode: "single-sided",
    entryOverheadUsd: null,
    prepCostUsd: input.prepReceipts === false ? 0 : null,
    prepReceipts,
  });
}

function seedClosedRow(
  db: Database,
  input: {
    readonly positionId: string;
    readonly tokenX: string;
    readonly tokenY: string;
    readonly entryAmountXUsd: number | null;
    readonly entryAmountYUsd: number | null;
    readonly depositedUsd?: number;
    readonly prepReceipts?: boolean;
    readonly exitSolPriceUsd?: number | null;
  },
): void {
  const deposited = input.depositedUsd ?? 20;
  const exitMeta = JSON.stringify({
    grossWithdrawnUsd: 21,
    modeledCostsUsd: 0.05,
    exitSolPriceUsd: input.exitSolPriceUsd === undefined ? 25 : input.exitSolPriceUsd,
    entryOverheadUsd: null,
    pricing: "rentUnresolved",
  });
  db.query(
    `INSERT INTO positions (
        position_id, pool_address, closed_at, position_pubkey, deposited_usd, realized_pnl_usd,
        realized_pnl_sol, entry_overhead_usd, entry_amount_x_usd, entry_amount_y_usd,
        entry_sol_price_usd, token_x_mint, token_y_mint,
        cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd
     ) VALUES (?, ?, ?, 'live-pubkey', ?, NULL, NULL, NULL, ?, ?, 50, ?, ?, 0.5, 0.2)`,
  ).run(
    input.positionId,
    POOL,
    CLOSED_AT,
    deposited,
    input.entryAmountXUsd,
    input.entryAmountYUsd,
    input.tokenX,
    input.tokenY,
  );
  const enter = enterMetadata({
    tokenX: input.tokenX,
    tokenY: input.tokenY,
    prepReceipts: input.prepReceipts,
  });
  db.query(
    `INSERT INTO position_events VALUES
      ('enter', ?, ?, 'ENTER', 20, NULL, ?, 1),
      ('exit', ?, ?, 'EXIT', 21, NULL, ?, 2),
      ('sweep', ?, ?, 'CLAIM', NULL, 0.1, '{"kind":"exit_sweep"}', 3)`,
  ).run(POOL, input.positionId, enter, POOL, input.positionId, exitMeta, POOL, input.positionId);
}

function chainWith(transactions: ReadonlyArray<EnhancedTransaction>) {
  return { fetchTransactions: async () => transactions };
}

function entryTx(input: {
  readonly signature?: string;
  readonly nativeLamports: bigint;
  readonly tokenTransfers?: EnhancedTransaction["tokenTransfers"];
  readonly feePayer?: string | null;
}): EnhancedTransaction {
  return {
    signature: input.signature ?? ENTRY_SIG,
    timestampMs: CLOSED_AT - 3_600_000,
    feeLamports: 5000n,
    feePayer: input.feePayer === undefined ? WALLET : input.feePayer,
    source: "METEORA",
    type: "SWAP",
    nativeTransfers: [
      {
        fromUserAccount: WALLET,
        toUserAccount: POOL,
        amountLamports: input.nativeLamports - 5000n,
      },
    ],
    tokenTransfers: input.tokenTransfers ?? [],
  };
}

function prepTx(): EnhancedTransaction {
  return {
    signature: PREP_SIG,
    timestampMs: CLOSED_AT - 3_700_000,
    feeLamports: 5000n,
    feePayer: WALLET,
    source: "JUPITER",
    type: "SWAP",
    nativeTransfers: [],
    tokenTransfers: [],
  };
}

describe("overhead repair from chain evidence", () => {
  it("reconstructs SOL-leg overhead + prep fee, re-derives USD/SOL realized, and audits clean", async () => {
    const db = makeDb();
    // Deposit 20 USD of SOL at $50 = 0.4 SOL; native spend 0.41 SOL => $20.50,
    // adapter overhead = $20.50 - $20 = $0.50.
    // Prep slippage = $50 - $49.90 = $0.10, prep fee = 5000 lamports @ $50 = $0.00025.
    // Total overhead = $0.60025.
    seedClosedRow(db, {
      positionId: "pos-sol-leg",
      tokenX: MEME,
      tokenY: SOL,
      entryAmountXUsd: 0,
      entryAmountYUsd: 20,
    });
    const chain = chainWith([entryTx({ nativeLamports: 410_000_000n }), prepTx()]);

    // Preview does not mutate.
    const preview = await repairClosedOverheadsFromChain({
      db,
      chain,
      walletAddress: WALLET,
      apply: false,
    });
    expect(preview.repairable).toBe(1);
    expect(preview.applied).toBe(0);
    const stillPending = await repairClosedOverheadsFromChain({
      db,
      chain,
      walletAddress: WALLET,
      apply: false,
    });
    expect(stillPending.candidates).toBe(1);

    const applied = await repairClosedOverheadsFromChain({
      db,
      chain,
      walletAddress: WALLET,
      apply: true,
    });
    expect(applied.applied).toBe(1);
    const expectedOverhead = 0.5 + 0.1 + 0.00025;
    const plan = applied.plans[0]!;
    expect(plan.entryOverheadUsd).toBeCloseTo(expectedOverhead, 10);
    // net = 21 - 0.60025 = 20.39975; prior fees 0.4; rewards 0.2; modeled 0.05;
    // realized = net + 0.4 + 0.2 - 20 - 0.05 = 0.94975.
    expect(plan.realizedPnlUsd).toBeCloseTo(0.94975, 10);
    // proceeds 20.94975 / 25 - basis 20 / 50 = 0.83799 - 0.4 = 0.43799.
    expect(plan.realizedPnlSol).toBeCloseTo(0.43799, 10);

    const rows = readClosedPositions(db);
    expect(rows[0]?.entryOverheadUsd).toBeCloseTo(expectedOverhead, 10);
    expect(rows[0]?.realizedPnlUsd).toBeCloseTo(0.94975, 10);
    const audit = auditRows(rows);
    expect(audit.counts.ok).toBe(1);
    expect(audit.counts["rent-unaccounted"]).toBe(0);
    // SAFETY: the fixture's EXIT event metadata is a JSON object string.
    const exitMeta = db.query("SELECT metadata FROM position_events WHERE id = 'exit'").get() as {
      metadata: string;
    };
    expect(exitMeta.metadata).toContain('"overheadRepaired":1');
    expect(exitMeta.metadata).toContain('"pricing":"overheadRepaired"');

    // Idempotent: the repaired row is no longer a candidate.
    const second = await repairClosedOverheadsFromChain({
      db,
      chain,
      walletAddress: WALLET,
      apply: true,
    });
    expect(second.candidates).toBe(0);
    expect(second.applied).toBe(0);
    db.close();
  });

  it("derives non-SOL pool overhead from native SOL rent/fee (no prep receipts)", async () => {
    const db = makeDb();
    seedClosedRow(db, {
      positionId: "pos-non-sol",
      tokenX: MEME,
      tokenY: USDC,
      entryAmountXUsd: 20,
      entryAmountYUsd: 0,
      prepReceipts: false,
      exitSolPriceUsd: null,
    });
    const entry = entryTx({
      nativeLamports: 20_000_000n, // 0.02 SOL @ $50 = $1.00 overhead
      tokenTransfers: [
        {
          mint: MEME,
          fromUserAccount: WALLET,
          toUserAccount: POOL,
          amountAtomic: 2_000_000n,
          decimals: 6,
        },
      ],
    });
    const report = await repairClosedOverheadsFromChain({
      db,
      chain: chainWith([entry]),
      walletAddress: WALLET,
      apply: true,
    });
    expect(report.repairable).toBe(1);
    expect(report.plans[0]?.entryOverheadUsd).toBeCloseTo(1, 10);
    // No exit SOL price stored: SOL twin stays unknown (never fabricated).
    expect(report.plans[0]?.realizedPnlSol).toBeNull();
    expect(auditRows(readClosedPositions(db)).counts.ok).toBe(1);
    db.close();
  });

  it("skips rows when prep fee evidence or entry tx is missing", async () => {
    const db = makeDb();
    seedClosedRow(db, {
      positionId: "pos-missing",
      tokenX: MEME,
      tokenY: SOL,
      entryAmountXUsd: 0,
      entryAmountYUsd: 20,
    });
    const entryOnly = await repairClosedOverheadsFromChain({
      db,
      chain: chainWith([entryTx({ nativeLamports: 410_000_000n })]),
      walletAddress: WALLET,
      apply: true,
    });
    expect(entryOnly.repairable).toBe(0);
    expect(entryOnly.candidates).toBe(1);
    expect(entryOnly.skipped).toHaveLength(1);
    expect(entryOnly.skipped[0]?.reason).toContain("prep cost");

    // Incomplete entry delta (no fee payer) also fails closed.
    const incompleteEntry = await repairClosedOverheadsFromChain({
      db,
      chain: chainWith([entryTx({ nativeLamports: 410_000_000n, feePayer: null }), prepTx()]),
      walletAddress: WALLET,
      apply: true,
    });
    expect(incompleteEntry.repairable).toBe(0);
    expect(incompleteEntry.skipped[0]?.reason).toContain("adapter overhead");
    db.close();
  });

  it("skips SOL-leg rows without a recorded SOL deposit amount instead of counting the deposit as overhead", async () => {
    const db = makeDb();
    seedClosedRow(db, {
      positionId: "pos-sol-missing-deposit",
      tokenX: MEME,
      tokenY: SOL,
      entryAmountXUsd: 0,
      entryAmountYUsd: null,
      prepReceipts: false,
    });
    const report = await repairClosedOverheadsFromChain({
      db,
      chain: chainWith([entryTx({ nativeLamports: 410_000_000n })]),
      walletAddress: WALLET,
      apply: true,
    });
    expect(report.repairable).toBe(0);
    expect(report.applied).toBe(0);
    expect(report.skipped[0]?.reason).toContain("adapter overhead");
    // SAFETY: the fixture reads back the declared positions columns.
    const stored = db
      .query(
        "SELECT entry_overhead_usd, realized_pnl_usd FROM positions WHERE position_id = 'pos-sol-missing-deposit'",
      )
      .get() as { entry_overhead_usd: number | null; realized_pnl_usd: number | null };
    expect(stored.entry_overhead_usd).toBeNull();
    expect(stored.realized_pnl_usd).toBeNull();
    db.close();
  });

  it("falls back to unambiguous pool_snapshots mints when position mints are missing", async () => {
    const db = makeDb();
    db.exec(`
      CREATE TABLE pool_snapshots (
        pool_address TEXT, timestamp INTEGER, token_x_mint TEXT, token_y_mint TEXT
      );
    `);
    db.query("INSERT INTO pool_snapshots VALUES (?, ?, ?, ?)").run(POOL, 1, MEME, SOL);
    db.query("INSERT INTO pool_snapshots VALUES (?, ?, ?, ?)").run(POOL, 2, MEME, SOL);
    seedClosedRow(db, {
      positionId: "pos-snapshot-mints",
      tokenX: MEME,
      tokenY: SOL,
      entryAmountXUsd: 0,
      entryAmountYUsd: 20,
    });
    db.query(
      "UPDATE positions SET token_x_mint = NULL, token_y_mint = NULL WHERE position_id = ?",
    ).run("pos-snapshot-mints");
    const report = await repairClosedOverheadsFromChain({
      db,
      chain: chainWith([entryTx({ nativeLamports: 410_000_000n }), prepTx()]),
      walletAddress: WALLET,
      apply: true,
    });
    expect(report.repairable).toBe(1);
    expect(report.applied).toBe(1);
    expect(report.plans[0]?.entryOverheadUsd).toBeCloseTo(0.60025, 10);
    expect(auditRows(readClosedPositions(db)).counts.ok).toBe(1);
    db.close();
  });

  it("skips fallback mints when pool_snapshots has conflicting pairs", async () => {
    const db = makeDb();
    db.exec(`
      CREATE TABLE pool_snapshots (
        pool_address TEXT, timestamp INTEGER, token_x_mint TEXT, token_y_mint TEXT
      );
    `);
    db.query("INSERT INTO pool_snapshots VALUES (?, ?, ?, ?)").run(POOL, 1, MEME, SOL);
    db.query("INSERT INTO pool_snapshots VALUES (?, ?, ?, ?)").run(POOL, 2, USDC, SOL);
    seedClosedRow(db, {
      positionId: "pos-ambiguous-mints",
      tokenX: MEME,
      tokenY: SOL,
      entryAmountXUsd: 0,
      entryAmountYUsd: 20,
    });
    db.query(
      "UPDATE positions SET token_x_mint = NULL, token_y_mint = NULL WHERE position_id = ?",
    ).run("pos-ambiguous-mints");
    const report = await repairClosedOverheadsFromChain({
      db,
      chain: chainWith([entryTx({ nativeLamports: 410_000_000n }), prepTx()]),
      walletAddress: WALLET,
      apply: true,
    });
    expect(report.repairable).toBe(0);
    expect(report.applied).toBe(0);
    expect(report.skipped[0]?.reason).toContain("adapter overhead");
    db.close();
  });
});

describe("overheadNullRate guardrail", () => {
  function row(overrides: Partial<AuditRow> = {}): AuditRow {
    return {
      positionId: "p",
      closedAt: RENT_BASIS_EPOCH_MS + 60_000,
      positionPubKey: "pub",
      depositedUsd: 20,
      realizedPnlUsd: null,
      entryOverheadUsd: 1.2,
      withdrawnUsd: null,
      modeledCostsUsd: 0,
      feesUsd: 0,
      rewardsUsd: 0,
      sweepFeeUsd: 0,
      ...overrides,
    };
  }

  it("alarms only above 5% once the minimum cohort size is met, ignoring pre-epoch and paper rows", () => {
    const healthy = Array.from({ length: 20 }, (_, index) => row({ positionId: `ok-${index}` }));
    expect(overheadNullRate(healthy).alarm).toBe(false);
    // Exactly 5% (1/20) is not > 5%.
    const atThreshold = [...healthy.slice(1), row({ positionId: "null", entryOverheadUsd: null })];
    expect(overheadNullRate(atThreshold).ratePct).toBeCloseTo(5);
    expect(overheadNullRate(atThreshold).alarm).toBe(false);
    // Two unmeasured of 20 = 10% -> alarm.
    const breach = [
      ...healthy.slice(2),
      row({ positionId: "null-a", entryOverheadUsd: null }),
      row({ positionId: "null-b", entryOverheadUsd: 0 }),
    ];
    const summary = overheadNullRate(breach);
    expect(summary.ratePct).toBeCloseTo(10);
    expect(summary.alarm).toBe(true);
    // Small cohorts stay quiet until the min-closes guard is met.
    expect(overheadNullRate([row({ entryOverheadUsd: null })]).alarm).toBe(false);
    // Pre-epoch and paper rows are not in the live cohort.
    const excluded = overheadNullRate([
      ...healthy,
      row({ positionId: "pre", closedAt: RENT_BASIS_EPOCH_MS - 1, entryOverheadUsd: null }),
      row({ positionId: "paper", positionPubKey: null, entryOverheadUsd: null }),
    ]);
    expect(excluded.liveCloses).toBe(20);
    expect(excluded.unmeasured).toBe(0);
  });

  it("excludes zero-basis and unverified zero-fill rows from the live overhead cohort", () => {
    const healthy = Array.from({ length: 20 }, (_, index) => row({ positionId: `ok-${index}` }));
    const summary = overheadNullRate([
      ...healthy,
      row({ positionId: "zero-basis", depositedUsd: 0, entryOverheadUsd: null }),
      row({ positionId: "null-deposit", depositedUsd: null, entryOverheadUsd: null }),
      row({
        positionId: "unverified-zero-fill",
        entryFillVerified: false,
        entryOverheadUsd: null,
      }),
    ]);
    expect(summary.liveCloses).toBe(20);
    expect(summary.unmeasured).toBe(0);
    expect(summary.ratePct).toBe(0);
    expect(summary.alarm).toBe(false);

    const verifiedMissing = overheadNullRate([
      ...healthy.slice(1),
      row({ positionId: "verified-null", entryFillVerified: true, entryOverheadUsd: null }),
    ]);
    expect(verifiedMissing.liveCloses).toBe(20);
    expect(verifiedMissing.unmeasured).toBe(1);
    expect(verifiedMissing.ratePct).toBeCloseTo(5);
    expect(verifiedMissing.alarm).toBe(false);
  });
});
