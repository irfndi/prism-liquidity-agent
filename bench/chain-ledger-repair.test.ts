/**
 * Chain-evidence ledger repair + quarantine classification:
 * - stored-deposit unpriced row reconstructs exact USD/SOL realized from
 *   entry/exit wallet deltas priced at event time (preview never mutates,
 *   apply is transactional + idempotent, audit identity holds after);
 * - tx_history_backfill row reconstructs deposit + overhead + realized and
 *   flips to economic in the audit (repaired provenance);
 * - missing price / missing exit evidence skips fail-closed (NULL kept);
 * - empty reaps are quarantined, never candidates;
 * - quarantined rows never change audit/LP/hold-bucket/attribution totals
 *   (invariance) and are counted with reasons everywhere;
 * - the ledger-repair CLI runs preview/apply over a file DB, writes a
 *   backup + JSON artifact, and a second apply changes nothing.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  repairChainLedgerFromEvidence,
  type ChainLedgerRepairChain,
} from "../engine/chain-ledger-repair.js";
import { SOL_MINT } from "../engine/constants.js";
import type { WalletTransactionDelta } from "../engine/helius-transactions.js";
import { buildHoldBucketReport } from "../engine/hold-buckets.js";
import { classifyLedgerRow } from "../engine/ledger-classification.js";
import { buildReportLpScore } from "../engine/lp-score.js";
import { auditRows, readClosedPositions, type AuditRow } from "../engine/pnl-audit.js";
import { buildRuleAttribution } from "../engine/rule-attribution.js";
import { normalizeDecodedTransaction } from "../engine/tx-history/rpc-pool.js";
import { runLedgerRepair } from "../cli/ledger-repair.js";

const WALLET = "WalletChainRepair111111111111111111111111111";
const POOL = "PoolChainRepair11111111111111111111111111111";
const MEME = "MemeChainRepair11111111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ENTRY_TS = 1_800_000_000_000;
const EXIT_TS = ENTRY_TS + 3_600_000;
const CLOSED_AT = EXIT_TS + 60_000;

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

function delta(
  signature: string,
  timestampMs: number,
  input: {
    readonly nativeDeltaLamports: bigint;
    readonly tokenDeltas?: WalletTransactionDelta["tokenDeltas"];
    readonly complete?: boolean;
  },
): WalletTransactionDelta {
  const complete = input.complete ?? true;
  return {
    signature,
    timestampMs,
    feeLamports: 5000n,
    nativeDeltaLamports: input.nativeDeltaLamports,
    tokenDeltas: input.tokenDeltas ?? [],
    complete,
    tokenComplete: complete,
    reasons: complete ? [] : ["fixture incomplete"],
  };
}

function priceBook(prices: ReadonlyMap<string, number>): ChainLedgerRepairChain["getPriceUsd"] {
  return async (mint) => prices.get(mint) ?? null;
}

function seedStoredDepositRow(db: Database, positionId: string): void {
  db.query(
    `INSERT INTO positions (
        position_id, pool_address, closed_at, position_pubkey, deposited_usd, realized_pnl_usd,
        realized_pnl_sol, entry_overhead_usd, entry_amount_x_usd, entry_amount_y_usd,
        entry_sol_price_usd, token_x_mint, token_y_mint,
        cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd
     ) VALUES (?, ?, ?, 'live-pubkey-stored', 100, NULL, NULL, NULL, 0, 100, NULL, ?, ?, 0, 0)`,
  ).run(positionId, POOL, CLOSED_AT, MEME, SOL_MINT);
  db.query(
    `INSERT INTO position_events VALUES
      ('enter-stored', ?, ?, 'ENTER', NULL, NULL, ?, ?),
      ('exit-stored', ?, ?, 'EXIT', NULL, NULL, ?, ?)`,
  ).run(
    POOL,
    positionId,
    JSON.stringify({ txSignature: "entry-sig-stored", prepReceipts: [] }),
    ENTRY_TS,
    POOL,
    positionId,
    JSON.stringify({ txSignature: "exit-sig-stored", modeledCostsUsd: 0, pricing: "unresolved" }),
    EXIT_TS,
  );
}

function storedDepositChain(): ChainLedgerRepairChain {
  const deltas = new Map<string, WalletTransactionDelta>([
    // 1 SOL deposit + 0.01 SOL overhead (fee/rent) at $100/SOL.
    [
      "entry-sig-stored",
      delta("entry-sig-stored", ENTRY_TS, { nativeDeltaLamports: -1_010_000_000n }),
    ],
    // 1.10 SOL back at $100/SOL.
    ["exit-sig-stored", delta("exit-sig-stored", EXIT_TS, { nativeDeltaLamports: 1_100_000_000n })],
  ]);
  return {
    fetchWalletDeltas: async () => deltas,
    getPriceUsd: priceBook(new Map([[SOL_MINT, 100]])),
  };
}

function seedBackfillRow(db: Database, positionId: string, signatureSuffix: string): void {
  db.query(
    `INSERT INTO positions (
        position_id, pool_address, closed_at, position_pubkey, deposited_usd, realized_pnl_usd,
        realized_pnl_sol, entry_overhead_usd, entry_amount_x_usd, entry_amount_y_usd,
        entry_sol_price_usd, token_x_mint, token_y_mint,
        cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd
     ) VALUES (?, ?, ?, 'live-pubkey-backfill', 0, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, 0, 0)`,
  ).run(positionId, POOL, CLOSED_AT, USDC, MEME);
  const meta = (signature: string) =>
    JSON.stringify({
      kind: "tx_history_backfill",
      txSignature: signature,
      claimSignatures: [],
      tokenDeltas: null,
      complete: true,
      pricing: "unresolved",
    });
  db.query(
    `INSERT INTO position_events VALUES
      ('enter-bf', ?, ?, 'ENTER', NULL, NULL, ?, ?),
      ('exit-bf', ?, ?, 'EXIT', NULL, NULL, ?, ?)`,
  ).run(
    POOL,
    positionId,
    meta(`entry-sig-${signatureSuffix}`),
    ENTRY_TS,
    POOL,
    positionId,
    meta(`exit-sig-${signatureSuffix}`),
    EXIT_TS,
  );
}

function backfillChain(suffix: string, memePrice: number | null): ChainLedgerRepairChain {
  const prices = new Map<string, number>([
    [SOL_MINT, 100],
    [USDC, 1],
  ]);
  if (memePrice !== null) prices.set(MEME, memePrice);
  const deltas = new Map<string, WalletTransactionDelta>([
    [
      `entry-sig-${suffix}`,
      delta(`entry-sig-${suffix}`, ENTRY_TS, {
        nativeDeltaLamports: -2_000_000n,
        tokenDeltas: [
          { mint: USDC, amountAtomic: -50_000_000n, decimals: 6 },
          { mint: MEME, amountAtomic: -25_000_000n, decimals: 6 },
        ],
      }),
    ],
    [
      `exit-sig-${suffix}`,
      delta(`exit-sig-${suffix}`, EXIT_TS, {
        nativeDeltaLamports: 1_000_000n,
        tokenDeltas: [
          { mint: USDC, amountAtomic: 55_000_000n, decimals: 6 },
          { mint: MEME, amountAtomic: 30_000_000n, decimals: 6 },
        ],
      }),
    ],
  ]);
  return { fetchWalletDeltas: async () => deltas, getPriceUsd: priceBook(prices) };
}

describe("chain-ledger repair (engine)", () => {
  it("reconstructs stored-deposit USD+SOL exactly; preview never mutates; apply audits clean; second apply is a no-op", async () => {
    const db = makeDb();
    seedStoredDepositRow(db, "pos-stored");
    const chain = storedDepositChain();

    const preview = await repairChainLedgerFromEvidence({ db, chain, apply: false });
    expect(preview.repairable).toBe(1);
    expect(preview.applied).toBe(0);
    const storedPlan = preview.plans[0]!;
    expect(storedPlan.positionId).toBe("pos-stored");
    expect(storedPlan.source).toBe("stored-deposit");
    expect(storedPlan.depositedUsd).toBe(100);
    expect(storedPlan.entryOverheadUsd).toBeCloseTo(1, 10);
    expect(storedPlan.grossWithdrawnUsd).toBeCloseTo(110, 10);
    expect(storedPlan.withdrawnUsd).toBeCloseTo(109, 10);
    expect(storedPlan.realizedPnlUsd).toBeCloseTo(9, 10);
    expect(storedPlan.realizedPnlSol).toBeCloseTo(0.09, 10);
    // Preview wrote nothing.
    // SAFETY: the SELECT projects exactly these REAL columns (NULL = unpriced).
    const before = db
      .query("SELECT realized_pnl_usd FROM positions WHERE position_id = 'pos-stored'")
      .get() as { realized_pnl_usd: number | null };
    expect(before.realized_pnl_usd).toBeNull();

    const applied = await repairChainLedgerFromEvidence({ db, chain, apply: true });
    expect(applied.applied).toBe(1);

    const rows = readClosedPositions(db);
    expect(rows[0]?.realizedPnlUsd).toBeCloseTo(9, 10);
    expect(rows[0]?.entryOverheadUsd).toBeCloseTo(1, 10);
    const audit = auditRows(rows);
    expect(audit.counts.ok).toBe(1);
    expect(audit.quarantined.count).toBe(0);

    const second = await repairChainLedgerFromEvidence({ db, chain, apply: true });
    expect(second.candidates).toBe(0);
    expect(second.applied).toBe(0);
  });

  it("reconstructs a backfill deposit from entry/exit deltas and flips it economic after repair", async () => {
    const db = makeDb();
    seedBackfillRow(db, "pos-backfill", "bf1");
    const chain = backfillChain("bf1", 2);

    // Before repair the audit quarantines it.
    const beforeAudit = auditRows(readClosedPositions(db));
    expect(beforeAudit.quarantined.byReason.tx_history_backfill).toBe(1);

    const applied = await repairChainLedgerFromEvidence({ db, chain, apply: true });
    expect(applied.repairable).toBe(1);
    expect(applied.applied).toBe(1);
    // Deposit: 50 USDC + 25 MEME×$2 = 100. Overhead: 0.002 SOL×$100 = 0.20.
    // Gross: 55 + 30×$2 + 0.001 SOL×$100 = 115.10. Net: 114.90. Realized: 14.90.
    const backfillPlan = applied.plans[0]!;
    expect(backfillPlan.source).toBe("reconstructed-deposit");
    expect(backfillPlan.depositedUsd).toBeCloseTo(100, 10);
    expect(backfillPlan.entryOverheadUsd).toBeCloseTo(0.2, 10);
    expect(backfillPlan.grossWithdrawnUsd).toBeCloseTo(115.1, 10);
    expect(backfillPlan.withdrawnUsd).toBeCloseTo(114.9, 10);
    expect(backfillPlan.realizedPnlUsd).toBeCloseTo(14.9, 10);
    expect(applied.plans[0]?.realizedPnlSol).toBeCloseTo(0.149, 10);

    const afterAudit = auditRows(readClosedPositions(db));
    expect(afterAudit.counts.ok).toBe(1);
    expect(afterAudit.quarantined.count).toBe(0);
    expect(afterAudit.economicClosedCount).toBe(1);
  });

  it("fails closed on a missing event-time price: no plan, NULL kept, explicit reason", async () => {
    const db = makeDb();
    seedBackfillRow(db, "pos-noprice", "np1");
    const report = await repairChainLedgerFromEvidence({
      db,
      chain: backfillChain("np1", null),
      apply: true,
    });
    expect(report.repairable).toBe(0);
    expect(report.applied).toBe(0);
    expect(report.skipped[0]?.reason).toContain("no event-time price");
    // SAFETY: the SELECT projects exactly these REAL columns (NULL = unpriced).
    const row = db
      .query(
        "SELECT deposited_usd, realized_pnl_usd FROM positions WHERE position_id = 'pos-noprice'",
      )
      .get() as { deposited_usd: number; realized_pnl_usd: number | null };
    expect(row.deposited_usd).toBe(0);
    expect(row.realized_pnl_usd).toBeNull();
  });

  it("fails closed when exit evidence is unavailable", async () => {
    const db = makeDb();
    seedStoredDepositRow(db, "pos-noexit");
    const chain: ChainLedgerRepairChain = {
      fetchWalletDeltas: async () =>
        new Map([
          [
            "entry-sig-stored",
            delta("entry-sig-stored", ENTRY_TS, { nativeDeltaLamports: -1_010_000_000n }),
          ],
        ]),
      getPriceUsd: priceBook(new Map([[SOL_MINT, 100]])),
    };
    const report = await repairChainLedgerFromEvidence({ db, chain, apply: true });
    expect(report.applied).toBe(0);
    expect(report.skipped[0]?.reason).toContain("exit transaction evidence unavailable");
  });

  it("quarantines empty reaps: never candidates, counted with reason", async () => {
    const db = makeDb();
    db.query(
      `INSERT INTO positions (position_id, pool_address, closed_at, position_pubkey, deposited_usd,
         realized_pnl_usd, realized_pnl_sol, entry_overhead_usd, entry_amount_x_usd,
         entry_amount_y_usd, entry_sol_price_usd, token_x_mint, token_y_mint,
         cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd)
       VALUES ('pos-reap', ?, ?, 'live-pubkey-reap', 50, NULL, NULL, 1, 25, 25, 100, ?, ?, 0, 0)`,
    ).run(POOL, CLOSED_AT, MEME, SOL_MINT);
    db.query(
      `INSERT INTO position_events VALUES
        ('enter-reap', ?, 'pos-reap', 'ENTER', NULL, NULL, '{"txSignature":"entry-sig-reap"}', ?),
        ('exit-reap', ?, 'pos-reap', 'EXIT', NULL, NULL, ?, ?)`,
    ).run(
      POOL,
      ENTRY_TS,
      POOL,
      JSON.stringify({ txSignature: "empty-reap", emptyReap: true, pricing: "unresolved" }),
      EXIT_TS,
    );
    const report = await repairChainLedgerFromEvidence({
      db,
      chain: storedDepositChain(),
      apply: true,
    });
    expect(report.candidates).toBe(0);
    expect(report.quarantined.count).toBe(1);
    expect(report.quarantined.byReason.empty_reap).toBe(1);
    expect(report.quarantined.positionIds).toEqual(["pos-reap"]);
  });
});

describe("quarantine invariance across audit / LP / buckets / attribution", () => {
  const NOW = 1_800_100_000_000;

  function auditRow(overrides: Partial<AuditRow>): AuditRow {
    return {
      positionId: "eco-1",
      closedAt: NOW - 3_600_000,
      positionPubKey: "live-pubkey",
      depositedUsd: 100,
      realizedPnlUsd: 10,
      entryOverheadUsd: 1,
      withdrawnUsd: 110,
      modeledCostsUsd: 0,
      feesUsd: 0,
      rewardsUsd: 0,
      sweepFeeUsd: 0,
      ...overrides,
    };
  }

  it("adding quarantined rows changes no economic total anywhere", () => {
    const economic = auditRow({});
    const backfill = auditRow({
      positionId: "bf-1",
      depositedUsd: 0,
      realizedPnlUsd: null,
      withdrawnUsd: null,
      provenanceKind: "tx_history_backfill",
    });
    const emptyReap = auditRow({
      positionId: "reap-1",
      depositedUsd: 50,
      realizedPnlUsd: 0,
      withdrawnUsd: null,
      emptyReap: true,
    });

    const onlyEconomic = auditRows([economic]);
    const mixed = auditRows([economic, backfill, emptyReap]);
    expect(mixed.reportedUsd).toBe(onlyEconomic.reportedUsd);
    expect(mixed.adjustedUsd).toBe(onlyEconomic.adjustedUsd);
    expect(mixed.quarantined.count).toBe(2);
    expect(mixed.quarantined.byReason.tx_history_backfill).toBe(1);
    expect(mixed.quarantined.byReason.empty_reap).toBe(1);
    expect(mixed.economicClosedCount).toBe(1);
    expect(mixed.counts.drift).toBe(0);

    const lpBase = {
      positionId: "eco-1",
      poolAddress: POOL,
      depositedUsd: 100,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      closedAt: NOW - 3_600_000,
      realizedPnlUsd: 10,
      realizedPnlSol: 0.1,
      entrySolPriceUsd: 100,
      positionPubKey: "live-pubkey",
      entryOverheadUsd: 1,
    };
    const lpOnly = buildReportLpScore([lpBase], NOW).usd;
    const lpMixed = buildReportLpScore(
      [
        lpBase,
        {
          ...lpBase,
          positionId: "bf-1",
          depositedUsd: 0,
          realizedPnlUsd: null,
          provenanceKind: "tx_history_backfill",
        },
        { ...lpBase, positionId: "reap-1", realizedPnlUsd: 0, emptyReap: true },
      ],
      NOW,
    ).usd;
    expect(lpMixed.coverage.scored).toBe(lpOnly.coverage.scored);
    expect(lpMixed.coverage.excludedIncomplete).toBe(lpOnly.coverage.excludedIncomplete);
    expect(lpMixed.coverage.excludedQuarantined).toBe(2);
    expect(lpMixed.coverage.quarantinedByReason.tx_history_backfill).toBe(1);
    expect(lpMixed.metrics.netPnl).toBe(lpOnly.metrics.netPnl);

    const holdOnly = buildHoldBucketReport([
      {
        openedAtMs: NOW - 7_200_000,
        closedAtMs: NOW - 3_600_000,
        realizedPnlUsd: 10,
        depositedUsd: 100,
        positionMode: "normal",
        exitReason: "timebox",
      },
    ]);
    const holdMixed = buildHoldBucketReport([
      {
        openedAtMs: NOW - 7_200_000,
        closedAtMs: NOW - 3_600_000,
        realizedPnlUsd: 10,
        depositedUsd: 100,
        positionMode: "normal",
        exitReason: "timebox",
      },
      {
        openedAtMs: NOW - 7_200_000,
        closedAtMs: NOW - 3_600_000,
        realizedPnlUsd: null,
        depositedUsd: 0,
        provenanceKind: "tx_history_backfill",
        positionMode: "normal",
        exitReason: "unknown",
      },
    ]);
    expect(holdMixed.rows).toEqual(holdOnly.rows);
    expect(holdMixed.quarantinedCloses).toBe(1);

    const attrOnly = buildRuleAttribution({
      decisions: [],
      positions: [
        {
          positionId: "eco-1",
          poolAddress: POOL,
          openedAt: NOW - 7_200_000,
          closedAt: NOW - 3_600_000,
          realizedPnlUsd: 10,
          depositedUsd: 100,
          tokenXSymbol: "MEME",
          tokenYSymbol: "SOL",
        },
      ],
      now: NOW,
    });
    const attrMixed = buildRuleAttribution({
      decisions: [],
      positions: [
        {
          positionId: "eco-1",
          poolAddress: POOL,
          openedAt: NOW - 7_200_000,
          closedAt: NOW - 3_600_000,
          realizedPnlUsd: 10,
          depositedUsd: 100,
          tokenXSymbol: "MEME",
          tokenYSymbol: "SOL",
        },
        {
          positionId: "bf-1",
          poolAddress: POOL,
          openedAt: NOW - 7_200_000,
          closedAt: NOW - 3_600_000,
          realizedPnlUsd: null,
          depositedUsd: 0,
          tokenXSymbol: "MEME",
          tokenYSymbol: "SOL",
          provenanceKind: "tx_history_backfill",
        },
      ],
      now: NOW,
    });
    expect(attrMixed.closes).toBe(attrOnly.closes);
    expect(attrMixed.netPnlUsd).toBe(attrOnly.netPnlUsd);
    expect(attrMixed.quarantinedCloses).toBe(1);
    expect(attrMixed.quarantinedByReason.tx_history_backfill).toBe(1);
  });

  it("classifier property: empty-reap wins, repaired-economic flips back, backfill otherwise quarantines", async () => {
    await fc.assert(
      fc.property(
        fc.record({
          depositedUsd: fc.double({ min: -10, max: 500, noNaN: true }),
          realizedPnlUsd: fc.oneof(
            fc.constant(null),
            fc.double({ min: -100, max: 100, noNaN: true }),
          ),
          provenanceKind: fc.oneof(
            fc.constant(null),
            fc.constant("tx_history_backfill"),
            fc.constant("other"),
          ),
          emptyReap: fc.boolean(),
          repaired: fc.boolean(),
          entryFillVerified: fc.oneof(fc.constant(null), fc.boolean()),
        }),
        (input) => {
          const result = classifyLedgerRow(input);
          if (input.emptyReap) {
            expect(result).toEqual({ economic: false, quarantineReason: "empty_reap" });
            return;
          }
          const repairedEconomic =
            input.repaired && input.depositedUsd > 0 && input.realizedPnlUsd !== null;
          if (repairedEconomic) {
            expect(result.economic).toBe(true);
            return;
          }
          if (input.provenanceKind === "tx_history_backfill") {
            expect(result).toEqual({ economic: false, quarantineReason: "tx_history_backfill" });
          }
        },
      ),
    );
  });
});

describe("keyless standard-RPC normalization carries native delta + fee", () => {
  it("normalizeDecodedTransaction surfaces wallet nativeDeltaLamports and feeLamports", () => {
    // SAFETY: the fixture literal matches the decoded getTransaction shape the normalizer consumes.
    const raw = {
      transaction: {
        message: {
          accountKeys: [WALLET, POOL],
          instructions: [],
        },
      },
      meta: {
        err: null,
        fee: 5000,
        preBalances: [1_000_000, 0],
        postBalances: [990_000, 5_000],
        preTokenBalances: [],
        postTokenBalances: [],
      },
      blockTime: 1_800_000_000,
    } as Parameters<typeof normalizeDecodedTransaction>[0];
    const normalized = normalizeDecodedTransaction(raw, "sig-native", WALLET);
    expect(normalized.nativeDeltaLamports).toBe("-10000");
    expect(normalized.feeLamports).toBe("5000");
    expect(normalized.tokenDeltas).toEqual([]);
  });
});

describe("ledger-repair CLI (file DB, preview/apply, backup, artifact, idempotent)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("previews without mutating, applies with backup + artifact, and second apply changes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-ledger-repair-"));
    dirs.push(dir);
    const dbPath = join(dir, "prism.db");
    const seed = new Database(dbPath);
    seed.exec(`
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
    seedStoredDepositRow(seed, "pos-cli");
    seed.close();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const outPath = join(dir, "report.json");
      const preview = await runLedgerRepair(
        { dbPath, apply: false, outPath },
        { chain: storedDepositChain(), walletAddress: WALLET, now: ENTRY_TS },
      );
      expect(preview).toBe(0);
      // SAFETY: the artifact is this command's own JSON report written above.
      const previewArtifact = JSON.parse(readFileSync(outPath, "utf8")) as {
        mode: string;
        chainLedgerRepair: { repairable: number; applied: number };
      };
      expect(previewArtifact.mode).toBe("preview");
      expect(previewArtifact.chainLedgerRepair.repairable).toBe(1);
      expect(previewArtifact.chainLedgerRepair.applied).toBe(0);

      const check = new Database(dbPath, { readonly: true });
      // SAFETY: the SELECT projects exactly these REAL columns (NULL = unpriced).
      const still = check
        .query("SELECT realized_pnl_usd FROM positions WHERE position_id = 'pos-cli'")
        .get() as { realized_pnl_usd: number | null };
      expect(still.realized_pnl_usd).toBeNull();
      check.close();

      const applied = await runLedgerRepair(
        { dbPath, apply: true, outPath },
        { chain: storedDepositChain(), walletAddress: WALLET, now: EXIT_TS },
      );
      expect(applied).toBe(0);
      // SAFETY: the artifact is this command's own JSON report written above.
      const artifact = JSON.parse(readFileSync(outPath, "utf8")) as {
        mode: string;
        backupPath: string | null;
        chainLedgerRepair: { applied: number };
      };
      expect(artifact.mode).toBe("apply");
      expect(artifact.chainLedgerRepair.applied).toBe(1);
      expect(artifact.backupPath).not.toBeNull();
      expect(existsSync(artifact.backupPath!)).toBe(true);

      const second = new Database(dbPath, { readonly: true });
      // SAFETY: the SELECT projects exactly these REAL columns (NULL = unpriced).
      const row = second
        .query(
          "SELECT realized_pnl_usd, realized_pnl_sol, entry_overhead_usd FROM positions WHERE position_id = 'pos-cli'",
        )
        .get() as {
        realized_pnl_usd: number;
        realized_pnl_sol: number;
        entry_overhead_usd: number;
      };
      expect(row.realized_pnl_usd).toBeCloseTo(9, 10);
      expect(row.realized_pnl_sol).toBeCloseTo(0.09, 10);
      expect(row.entry_overhead_usd).toBeCloseTo(1, 10);
      second.close();

      const again = await runLedgerRepair(
        { dbPath, apply: true, outPath },
        { chain: storedDepositChain(), walletAddress: WALLET, now: EXIT_TS + 1 },
      );
      expect(again).toBe(0);
      // SAFETY: the artifact is this command's own JSON report written above.
      const againArtifact = JSON.parse(readFileSync(outPath, "utf8")) as {
        overheadRepair: { applied: number };
        chainLedgerRepair: { candidates: number; applied: number };
      };
      expect(againArtifact.chainLedgerRepair.candidates).toBe(0);
      expect(againArtifact.chainLedgerRepair.applied).toBe(0);
      expect(againArtifact.overheadRepair.applied).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
  });
});
