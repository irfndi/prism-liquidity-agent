import { describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { netWithdrawnUsd } from "../engine/adapter-service.js";
import { computeLedgerExitRealized } from "../engine/program.js";
import { makePosition } from "./helpers.js";
import { computeRealizedPnlSol, computeRealizedPnlUsd } from "../engine/pnl.js";
import {
  RENT_BASIS_EPOCH_MS,
  applyRentBackfill,
  auditRow,
  auditRows,
  deriveRealizedUsd,
  readClosedPositions,
  type AuditRow,
} from "../engine/pnl-audit.js";

const BEFORE_FIX = RENT_BASIS_EPOCH_MS - 86_400_000;
const AFTER_FIX = RENT_BASIS_EPOCH_MS + 86_400_000;

function row(overrides: Partial<AuditRow> = {}): AuditRow {
  return {
    positionId: "p1",
    closedAt: AFTER_FIX,
    positionPubKey: "LivePubkey111",
    depositedUsd: 19.88,
    realizedPnlUsd: 3.0,
    entryOverheadUsd: 3.0,
    withdrawnUsd: 22.88,
    modeledCostsUsd: 0,
    feesUsd: 0,
    rewardsUsd: 0,
    sweepFeeUsd: 0,
    ...overrides,
  };
}

describe("deriveRealizedUsd", () => {
  it("re-derives the ledger identity", () => {
    expect(deriveRealizedUsd(row())).toBeCloseTo(3.0, 9);
  });

  it("is null when the cost basis is unknown", () => {
    expect(deriveRealizedUsd(row({ depositedUsd: null }))).toBeNull();
    expect(deriveRealizedUsd(row({ withdrawnUsd: null }))).toBeNull();
  });
});

describe("auditRow", () => {
  it("passes a close whose withdrawal is net of the measured overhead", () => {
    // gross 22.88 = deposit 19.88 + rent 3.00, net 19.88 -> realized 0.
    const finding = auditRow(
      row({ withdrawnUsd: 19.88, realizedPnlUsd: 0, entryOverheadUsd: 3.0 }),
    );
    expect(finding.status).toBe("ok");
  });

  it("flags the exact 2026-11 regression shape as rent-unaccounted", () => {
    // Post-fix close with NO measured overhead and a rent-inflated gain.
    const finding = auditRow(
      row({ closedAt: AFTER_FIX, entryOverheadUsd: null, realizedPnlUsd: 3.0 }),
    );
    expect(finding.status).toBe("rent-unaccounted");
  });

  it("does not flag a pre-fix close for missing overhead (it was measured symmetrically)", () => {
    const finding = auditRow(
      row({ closedAt: BEFORE_FIX, entryOverheadUsd: null, realizedPnlUsd: 0, withdrawnUsd: 19.88 }),
    );
    expect(finding.status).toBe("ok");
  });

  it("flags arithmetic that no longer closes", () => {
    const finding = auditRow(row({ realizedPnlUsd: 5, withdrawnUsd: 22.88 }));
    expect(finding.status).toBe("drift");
    expect(finding.driftUsd).toBeCloseTo(2.0, 9);
  });

  it("flags non-finite USD as drift instead of letting NaN compare equal", () => {
    const finding = auditRow(row({ realizedPnlUsd: Number.NaN }));
    expect(finding.status).toBe("drift");
    expect(finding.reason).toContain("non-finite realizedPnlUsd");

    const audit = auditRows([row({ realizedPnlUsd: Number.POSITIVE_INFINITY })]);
    expect(audit.counts.drift).toBe(1);
    expect(audit.reportedUsd).toBe(0);
    expect(audit.adjustedUsd).toBe(0);
  });

  it("treats an unpriced close as n/a, never as drift", () => {
    const finding = auditRow(row({ realizedPnlUsd: null, withdrawnUsd: null }));
    expect(finding.status).toBe("unpriced");
    expect(finding.driftUsd).toBeNull();
  });

  it("tolerates sub-cent rounding", () => {
    const finding = auditRow(row({ realizedPnlUsd: 3.01 }));
    expect(finding.status).toBe("ok");
  });

  it("flags a stored zero overhead as rent-unaccounted (field: oh=0 legacy rows)", () => {
    // A funded live entry always pays rent + tx fee, so a stored 0 is an
    // unmeasured overhead wearing a measured value's clothes: the withdrawal
    // still contains the rent refund and realized books it as profit.
    const finding = auditRow(
      row({ closedAt: AFTER_FIX, entryOverheadUsd: 0, realizedPnlUsd: 3.0 }),
    );
    expect(finding.status).toBe("rent-unaccounted");
  });

  it("flags the full-loss signature: net withdrawn 0 despite a priced gross withdrawal", () => {
    // Field shape: DB realized = −100% of deposit while chain truth was flat.
    // The stored legs balance (0 + fees − deposit = realized), so the identity
    // alone passes — the gross EXIT-basis figure proves value was withdrawn.
    const finding = auditRow(
      row({
        depositedUsd: 25,
        withdrawnUsd: 0,
        grossWithdrawnUsd: 27.96,
        realizedPnlUsd: -25.134,
        modeledCostsUsd: 0.134,
        entryOverheadUsd: 2.96,
      }),
    );
    expect(finding.status).toBe("drift");
    expect(finding.reason).toContain("full-loss");
  });

  it("does not flag a genuine zero-withdrawal close with no gross withdrawal recorded", () => {
    const finding = auditRow(
      row({ depositedUsd: 25, withdrawnUsd: 0, realizedPnlUsd: -25, modeledCostsUsd: 0 }),
    );
    expect(finding.status).toBe("ok");
  });

  it("passes a matching SOL dual-PnL twin and flags SOL drift after the USD identity passes", () => {
    const base = row({
      depositedUsd: 100,
      withdrawnUsd: 100,
      realizedPnlUsd: 0,
      entryOverheadUsd: 3,
      modeledCostsUsd: 0,
      feesUsd: 0,
      rewardsUsd: 0,
      sweepFeeUsd: 0,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 125,
    });
    const expected = computeRealizedPnlSol({
      proceedsUsd: 100,
      basisUsd: 100,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 125,
    });
    expect(expected).toBeCloseTo(-0.2, 10);
    expect(auditRow({ ...base, realizedPnlSol: expected }).status).toBe("ok");
    // Null SOL twin (no live SOL price) stays honest, never drift.
    expect(auditRow({ ...base, realizedPnlSol: null }).status).toBe("ok");
    const drift = auditRow({ ...base, realizedPnlSol: -0.1 });
    expect(drift.status).toBe("drift");
    expect(drift.reason).toContain("SOL dual-PnL");
    expect(drift.driftUsd).toBeNull();
  });

  it("flags settlement actualization provenance that disagrees with the stored realized figures", () => {
    expect(auditRow(row({ actualizedToUsd: 3 })).status).toBe("ok");
    const usdDrift = auditRow(row({ actualizedToUsd: 2.5 }));
    expect(usdDrift.status).toBe("drift");
    expect(usdDrift.reason).toContain("settlement actualization recorded");
    expect(usdDrift.driftUsd).toBeCloseTo(0.5, 9);

    const solBase = row({
      depositedUsd: 100,
      withdrawnUsd: 100,
      realizedPnlUsd: 0,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 125,
      realizedPnlSol: -0.2,
      actualizedToUsd: 0,
    });
    expect(auditRow({ ...solBase, actualizedToSol: -0.2 }).status).toBe("ok");
    const solDrift = auditRow({ ...solBase, actualizedToSol: -0.1 });
    expect(solDrift.status).toBe("drift");
    expect(solDrift.reason).toContain("settlement actualization recorded");
  });
});

describe("actualized-row segregation (F5)", () => {
  function actualized(overrides: Partial<AuditRow> = {}): AuditRow {
    return row({
      realizedPnlUsd: 3,
      withdrawnUsd: 22.88,
      actualizedToUsd: 3,
      actualizedResidualUsd: 0.4,
      actualizedNegativeResidual: false,
      ...overrides,
    });
  }

  it("separates residual-forced rows from independently verified ones", () => {
    const audit = auditRows([
      actualized({ positionId: "actualized" }),
      row({ positionId: "verified", withdrawnUsd: 19.88, realizedPnlUsd: 0 }),
    ]);
    expect(audit.findings.map((finding) => finding.identitySource)).toEqual([
      "actualization-residual",
      "measured",
    ]);
    // counts keep their historical meaning (Blood frame compatibility).
    expect(audit.counts).toEqual({ ok: 2, drift: 0, unpriced: 0, "rent-unaccounted": 0 });
    expect(audit.actualization).toMatchObject({
      actualizedRows: 1,
      residualForcedRows: 1,
      negativeResidualRows: 0,
      independentlyVerifiedRows: 1,
      actualizedUsd: 3,
      independentlyVerifiedUsd: 0,
    });
  });

  it("reports negative residuals instead of letting forced zero drift hide them", () => {
    const audit = auditRows([
      actualized({
        positionId: "neg",
        actualizedResidualUsd: -0.7,
        actualizedNegativeResidual: true,
      }),
    ]);
    expect(audit.counts.drift).toBe(0);
    expect(audit.actualization.negativeResidualRows).toBe(1);
    expect(audit.actualization.negativeResidualUsd).toBeCloseTo(-0.7, 9);
  });

  it("cross-checks actualized proceeds against confirmed settlement job outputs", () => {
    const matching = auditRows([
      actualized({
        positionId: "match",
        withdrawnUsd: 22.88,
        entryOverheadUsd: 3,
        directLegProceedsUsd: 0,
        settlementSaleGrossUsd: 25.88,
        settlementConfirmedJobs: 2,
      }),
    ]);
    expect(matching.actualization.crossCheckedRows).toBe(1);
    expect(matching.actualization.crossCheckMismatches).toBe(0);

    // The F4 shape: the confirmed sale covered more inventory than the close
    // withdrew (a folded orphan / re-booked fee leg).
    const excess = auditRows([
      actualized({
        positionId: "excess",
        withdrawnUsd: 22.88,
        entryOverheadUsd: 3,
        directLegProceedsUsd: 0,
        settlementSaleGrossUsd: 30,
        settlementConfirmedJobs: 2,
      }),
    ]);
    expect(excess.actualization.crossCheckMismatches).toBe(1);
    expect(excess.actualization.maxSaleExcessUsd).toBeCloseTo(4.12, 9);
  });

  it("does not cross-check rows without a stored direct leg or confirmation evidence", () => {
    const audit = auditRows([
      actualized({
        positionId: "no-direct",
        directLegProceedsUsd: null,
        settlementSaleGrossUsd: 30,
        settlementConfirmedJobs: 2,
      }),
      actualized({
        positionId: "no-jobs",
        settlementSaleGrossUsd: 30,
        settlementConfirmedJobs: 0,
      }),
    ]);
    expect(audit.actualization.crossCheckedRows).toBe(0);
    expect(audit.actualization.crossCheckMismatches).toBe(0);
    expect(audit.actualization.maxSaleExcessUsd).toBeNull();
  });

  it("reads the lineage and settlement-sale evidence from the ledger", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY, closed_at INTEGER, position_pubkey TEXT,
        deposited_usd REAL, realized_pnl_usd REAL, realized_pnl_sol REAL, entry_overhead_usd REAL,
        cumulative_fees_claimed_usd REAL, cumulative_rewards_claimed_usd REAL,
        settlement_direct_leg_proceeds_usd REAL
      );
      CREATE TABLE position_events (
        id TEXT PRIMARY KEY, pool_address TEXT, position_id TEXT, event TEXT,
        value_usd REAL, fees_usd REAL, metadata TEXT, created_at INTEGER
      );
      CREATE TABLE settlement_jobs (
        id TEXT PRIMARY KEY, position_id TEXT, status TEXT,
        output_usd REAL, execution_cost_usd REAL
      );
      INSERT INTO positions VALUES ('p1', ${AFTER_FIX}, 'pub', 20, -4.1, -0.041, 3, 0, 0, 0);
      INSERT INTO position_events VALUES (
        'e1', 'pool', 'p1', 'EXIT', 16, NULL,
        '{"modeledCostsUsd":0.1,"settlementActualized":{"to":-4.1,"modeledCostsUsd":0.1,"negativeResidual":false},"feeConversionLineage":{"bookedUsd":0.98}}',
        1
      );
      INSERT INTO settlement_jobs VALUES ('j1', 'p1', 'confirmed', 18, 1);
      INSERT INTO settlement_jobs VALUES ('j2', 'p1', 'confirmed', 0.9, 0.1);
      INSERT INTO settlement_jobs VALUES ('j3', 'p1', 'terminal', NULL, NULL);
    `);
    const rows = readClosedPositions(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actualizedResidualUsd).toBeCloseTo(0.1, 9);
    expect(rows[0]?.feeConversionLineageUsd).toBeCloseTo(0.98, 9);
    expect(rows[0]?.settlementSaleGrossUsd).toBeCloseTo(20, 9);
    expect(rows[0]?.settlementConfirmedJobs).toBe(2);
    expect(rows[0]?.directLegProceedsUsd).toBe(0);
    const audit = auditRows(rows);
    expect(audit.counts.ok).toBe(1);
    expect(audit.actualization).toMatchObject({
      actualizedRows: 1,
      lineageRows: 1,
      crossCheckedRows: 1,
    });
    expect(audit.actualization.lineageBookedUsd).toBeCloseTo(0.98, 9);
    expect(audit.actualization.maxSaleExcessUsd).toBeCloseTo(1, 9);
    db.close();
  });
});

describe("auditRows", () => {
  it("separates reported from adjusted PnL for rent-unaccounted rows", () => {
    const audit = auditRows([
      row({ positionId: "phantom", entryOverheadUsd: null, realizedPnlUsd: 3.0 }),
      row({ positionId: "honest", withdrawnUsd: 19.88, realizedPnlUsd: 0 }),
    ]);
    expect(audit.counts["rent-unaccounted"]).toBe(1);
    expect(audit.reportedUsd).toBeCloseTo(3.0, 9);
    expect(audit.adjustedUsd).toBeCloseTo(0, 9);
    expect(audit.rentBackfill).toEqual(["phantom"]);
  });
});

describe("persistence", () => {
  function makeDb(): Database {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY, closed_at INTEGER, position_pubkey TEXT,
        deposited_usd REAL, realized_pnl_usd REAL, realized_pnl_sol REAL, entry_overhead_usd REAL,
        cumulative_fees_claimed_usd REAL, cumulative_rewards_claimed_usd REAL
      );
      CREATE TABLE position_events (
        id TEXT PRIMARY KEY, pool_address TEXT, position_id TEXT, event TEXT,
        value_usd REAL, fees_usd REAL, metadata TEXT, created_at INTEGER
      );
    `);
    return db;
  }

  it("reads closed positions with their EXIT leg", () => {
    const db = makeDb();
    db.exec(`
      INSERT INTO positions VALUES ('p1', ${AFTER_FIX}, 'pub', 19.88, 3.0, 0.0, 3.0, 0.0, 0.0);
      INSERT INTO position_events VALUES ('e1', 'pool', 'p1', 'EXIT', 22.88, NULL, '{"modeledCostsUsd":0}', 1);
    `);
    const rows = readClosedPositions(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.withdrawnUsd).toBeCloseTo(22.88, 9);
    expect(rows[0]?.entryOverheadUsd).toBeCloseTo(3.0, 9);
    db.close();
  });

  it("reads ENTER fillVerified provenance for the overhead guardrail", () => {
    const db = makeDb();
    db.exec(`
      INSERT INTO positions VALUES ('p1', ${AFTER_FIX}, 'pub', 19.88, 3.0, 0.0, 3.0, 0.0, 0.0);
      INSERT INTO position_events VALUES ('e1', 'pool', 'p1', 'EXIT', 22.88, NULL, '{"modeledCostsUsd":0}', 1);
      INSERT INTO position_events VALUES ('e2', 'pool', 'p1', 'ENTER', NULL, NULL, '{"fillVerified":false}', 0);
    `);
    const rows = readClosedPositions(db);
    expect(rows[0]?.entryFillVerified).toBe(false);
    db.close();
  });

  it("voids a rent-unaccounted row to NULL and tags the EXIT, idempotently", () => {
    const db = makeDb();
    db.exec(`
      INSERT INTO positions VALUES ('p1', ${AFTER_FIX}, 'pub', 19.88, 3.0, 0.05, NULL, 0.0, 0.0);
      INSERT INTO position_events VALUES ('e1', 'pool', 'p1', 'EXIT', 22.88, NULL, '{"modeledCostsUsd":0}', 1);
    `);
    const audit = auditRows(readClosedPositions(db));
    expect(applyRentBackfill(db, audit.rentBackfill)).toBe(1);
    const after = readClosedPositions(db);
    expect(after[0]?.realizedPnlUsd).toBeNull();
    // SAFETY: the query selects the realized_pnl_sol column from the fixture table.
    const solRow = db
      .query("SELECT realized_pnl_sol FROM positions WHERE position_id = 'p1'")
      .get() as { realized_pnl_sol: number | null };
    expect(solRow.realized_pnl_sol).toBeNull();
    // SAFETY: 'e1' was inserted above with a metadata JSON object, so the
    // single projected column is a non-null TEXT value.
    const meta = db.query("SELECT metadata FROM position_events WHERE id = 'e1'").get() as {
      metadata: string;
    };
    expect(meta.metadata).toContain("rentUnaccounted");
    // Second run plans nothing.
    expect(auditRows(readClosedPositions(db)).rentBackfill).toHaveLength(0);
    db.close();
  });

  it("voids USD PnL on a pre-v33 database without realized_pnl_sol", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY, closed_at INTEGER, position_pubkey TEXT,
        deposited_usd REAL, realized_pnl_usd REAL, entry_overhead_usd REAL,
        cumulative_fees_claimed_usd REAL, cumulative_rewards_claimed_usd REAL
      );
      CREATE TABLE position_events (
        id TEXT PRIMARY KEY, pool_address TEXT, position_id TEXT, event TEXT,
        value_usd REAL, fees_usd REAL, metadata TEXT, created_at INTEGER
      );
      INSERT INTO positions VALUES ('p1', ${AFTER_FIX}, 'pub', 19.88, 3.0, NULL, 0.0, 0.0);
      INSERT INTO position_events VALUES ('e1', 'pool', 'p1', 'EXIT', 22.88, NULL, '{"modeledCostsUsd":0}', 1);
    `);
    expect(applyRentBackfill(db, ["p1"])).toBe(1);
    expect(readClosedPositions(db)[0]?.realizedPnlUsd).toBeNull();
    // SAFETY: 'e1' was inserted above with a metadata JSON object, so the
    // single projected column is a non-null TEXT value.
    const meta = db.query("SELECT metadata FROM position_events WHERE id = 'e1'").get() as {
      metadata: string;
    };
    expect(meta.metadata).toContain("rentUnaccounted");
    db.close();
  });
});

describe("writer -> auditor round trip (end to end)", () => {
  function makeDb(): Database {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY, closed_at INTEGER, position_pubkey TEXT,
        deposited_usd REAL, realized_pnl_usd REAL, realized_pnl_sol REAL, entry_overhead_usd REAL,
        cumulative_fees_claimed_usd REAL, cumulative_rewards_claimed_usd REAL
      );
      CREATE TABLE position_events (
        id TEXT PRIMARY KEY, pool_address TEXT, position_id TEXT, event TEXT,
        value_usd REAL, fees_usd REAL, metadata TEXT, created_at INTEGER
      );
    `);
    return db;
  }

  it("writes a flat close with the real writers, then audits it clean", () => {
    const db = makeDb();
    const deposit = 19.88;
    const overhead = 3.0; // rent + wrap + entry fee, measured at entry
    const gross = deposit + overhead; // what the wallet got back: deposit + rent
    const sweptFee = 0.25; // claimed by shouldClaimAndClose, credited AFTER realized

    // The writer path, exactly as the engine runs it.
    const withdrawnUsd = netWithdrawnUsd(gross, overhead);
    expect(withdrawnUsd).toBeCloseTo(deposit, 9);
    const realized = computeRealizedPnlUsd(withdrawnUsd ?? Number.NaN, 0, deposit, 0);
    expect(realized).toBeCloseTo(0, 9);

    db.exec(`
      INSERT INTO positions VALUES (
        'p1', ${AFTER_FIX}, 'LivePubkey111', ${deposit}, ${realized}, 0.0, ${overhead},
        ${sweptFee}, 0.0
      );
      INSERT INTO position_events VALUES (
        'exit', 'pool', 'p1', 'EXIT', ${withdrawnUsd}, ${sweptFee},
        '{"modeledCostsUsd":0}', 1
      );
      INSERT INTO position_events VALUES (
        'sweep', 'pool', 'p1', 'CLAIM', NULL, ${sweptFee},
        '{"kind":"exit_sweep"}', 2
      );
    `);

    const audit = auditRows(readClosedPositions(db));
    expect(audit.findings[0]?.status).toBe("ok");
    expect(audit.counts.ok).toBe(1);
    // The sweep is inside the withdrawal and also in the lifetime fee total;
    // the auditor must not add it twice.
    expect(audit.adjustedUsd).toBeCloseTo(0, 9);
    expect(audit.reportedUsd).toBeCloseTo(0, 9);
    db.close();
  });

  it("reports the pre-fix shape as rent-unaccounted rather than profit", () => {
    const db = makeDb();
    // No overhead recorded, withdrawal gross of rent: the exact 2026-11 row.
    db.exec(`
      INSERT INTO positions VALUES ('p2', ${AFTER_FIX}, 'LivePubkey222', 19.88, 3.0, 0.05, NULL, 0.0, 0.0);
      INSERT INTO position_events VALUES ('e2', 'pool', 'p2', 'EXIT', 22.88, NULL, '{}', 1);
    `);
    const audit = auditRows(readClosedPositions(db));
    expect(audit.findings[0]?.status).toBe("rent-unaccounted");
    expect(audit.rentBackfill).toEqual(["p2"]);
    expect(audit.adjustedUsd).toBeCloseTo(0, 9);
    db.close();
  });
});

describe("writer -> auditor agreement (settlement-path regression)", () => {
  // Regression shape found live 2026-12-09: the autonomous settlement path
  // booked realized from post-swap settlement output while the EXIT event
  // recorded net withdrawn — every attributable close drifted by exactly its
  // entry overhead (~$2.96) and the ledger reported +$123.60 against an
  // on-chain cash flow of ~$0. The fix books computeLedgerExitRealized on
  // BOTH paths; this test pins that the booked figure re-derives clean.
  const COSTS = {
    positionSizeUsd: 20,
    ageDays: 0.1,
    swapCostPct: 0.005,
    harvestCostUsd: 0.01,
    txCostUsd: 0.004,
  };

  it("booked realized re-derives exactly from the EXIT event legs", () => {
    const deposit = 20;
    const overhead = 2.96;
    const gross = 23.4; // token value incl. swept fees, rent refund inside
    const net = netWithdrawnUsd(gross, overhead) ?? Number.NaN;
    const pos = makePosition({
      positionId: "p-settle",
      positionPubKey: "LivePubkey333",
      depositedUsd: deposit,
      cumulativeFeesClaimedUsd: 0.5,
      cumulativeRewardsClaimedUsd: 0.2,
      entryOverheadUsd: overhead,
    });
    // SAFETY: only the fields computeLedgerExitRealized reads are populated;
    // the cast stands in for the full adapter exit result.
    const exitData = {
      withdrawnUsd: net,
      sweptRewards: [{ amountUsd: 0.1 }],
      isEmptyReap: false,
    } as never;
    const computed = computeLedgerExitRealized(pos, exitData, COSTS);
    expect(computed.realizedPnlUsd).not.toBeNull();
    const finding = auditRow({
      positionId: "p-settle",
      closedAt: AFTER_FIX,
      positionPubKey: "LivePubkey333",
      depositedUsd: deposit,
      realizedPnlUsd: computed.realizedPnlUsd,
      entryOverheadUsd: overhead,
      withdrawnUsd: net,
      modeledCostsUsd: computed.modeledCostsUsd,
      // Lifetime cumulatives after the sweep credit (0.3 fees / 0.1 reward):
      feesUsd: 0.8,
      rewardsUsd: 0.3,
      sweepFeeUsd: 0.3,
    });
    expect(finding.status).toBe("ok");
  });

  it("debits the receipt actual over the modeled swap leg and records provenance", () => {
    const pos = makePosition({
      positionId: "p-actual-cost",
      positionPubKey: "LivePubkey555",
      depositedUsd: 20,
      entryOverheadUsd: 1,
    });
    // SAFETY: same minimal exit-result stand-in as above.
    const exitData = { withdrawnUsd: 21, sweptRewards: [], isEmptyReap: false } as never;
    const modeled = computeLedgerExitRealized(pos, exitData, COSTS);
    const actual = computeLedgerExitRealized(pos, exitData, {
      ...COSTS,
      actualSwapCostUsd: 2.5,
    });
    expect(modeled.closeCostSource).toBe("modeled");
    expect(modeled.actualSwapCostUsd).toBeNull();
    expect(modeled.modeledSwapCostUsd).toBeCloseTo(0.1, 10);
    expect(actual.closeCostSource).toBe("actual");
    expect(actual.actualSwapCostUsd).toBe(2.5);
    expect(actual.modeledSwapCostUsd).toBeCloseTo(0.1, 10);
    // Realized debits $2.50 actual instead of the $0.10 modeled leg.
    expect(actual.realizedPnlUsd).toBeCloseTo((modeled.realizedPnlUsd ?? 0) - (2.5 - 0.1), 10);
  });

  it("books null (never gross) when entry overhead was never measured", () => {
    const pos = makePosition({
      positionId: "p-no-overhead",
      positionPubKey: "LivePubkey444",
      depositedUsd: 20,
      entryOverheadUsd: null,
    });
    // SAFETY: same minimal exit-result stand-in as above.
    const exitData = { withdrawnUsd: 22, sweptRewards: [], isEmptyReap: false } as never;
    const computed = computeLedgerExitRealized(pos, exitData, COSTS);
    expect(computed.realizedPnlUsd).toBeNull();
    expect(computed.overheadUnknown).toBe(true);
  });

  it("books null when the stored entry overhead is a legacy 0 (field: oh=0 rows)", () => {
    // Rows written by the pre-2026-12-09 measurement stored 0 for a funded
    // entry whose snapshot gap failed to measure. Treating that 0 as measured
    // books the rent refund inside the gross withdrawal as profit.
    const pos = makePosition({
      positionId: "p-zero-overhead",
      positionPubKey: "LivePubkey666",
      depositedUsd: 20,
      entryOverheadUsd: 0,
    });
    // SAFETY: same minimal exit-result stand-in as above.
    const exitData = { withdrawnUsd: 22.96, sweptRewards: [], isEmptyReap: false } as never;
    const computed = computeLedgerExitRealized(pos, exitData, COSTS);
    expect(computed.realizedPnlUsd).toBeNull();
    expect(computed.overheadUnknown).toBe(true);
  });

  it("books null when the priced gross withdrawal is below the measured overhead", () => {
    // netWithdrawnUsd floors gross−overhead at 0; booking that 0 realizes a
    // full-deposit loss from a measurement inconsistency. Both-legs-or-NULL:
    // a negative net withdrawal is unpriceable, never a $0 leg.
    const pos = makePosition({
      positionId: "p-gross-below-overhead",
      positionPubKey: "LivePubkey777",
      depositedUsd: 20,
      entryOverheadUsd: 3,
    });
    // SAFETY: same minimal exit-result stand-in as above.
    const exitData = {
      withdrawnUsd: 0,
      grossWithdrawnUsd: 2,
      entryOverheadUsd: 3,
      sweptRewards: [],
      isEmptyReap: false,
    } as never;
    const computed = computeLedgerExitRealized(pos, exitData, COSTS);
    expect(computed.realizedPnlUsd).toBeNull();
    expect(computed.pricingUnresolved).toBe(true);
  });

  it("books the normal both-legs-priced close unchanged", () => {
    const pos = makePosition({
      positionId: "p-normal",
      positionPubKey: "LivePubkey888",
      depositedUsd: 20,
      entryOverheadUsd: 2.96,
    });
    // SAFETY: same minimal exit-result stand-in as above.
    const exitData = {
      withdrawnUsd: 20.4,
      grossWithdrawnUsd: 23.36,
      entryOverheadUsd: 2.96,
      sweptRewards: [{ amountUsd: 0.1 }],
      isEmptyReap: false,
    } as never;
    const computed = computeLedgerExitRealized(pos, exitData, COSTS);
    expect(computed.realizedPnlUsd).not.toBeNull();
    expect(computed.pricingUnresolved).toBe(false);
  });
});
