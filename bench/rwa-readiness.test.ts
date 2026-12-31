/**
 * Issue #576 Slice 2 — read-only `prism forensics --rwa-readiness` report.
 *
 * Failure modes enumerated before the code:
 * - ticker-only impostors must classify `stock-lookalike`, never `verified-rwa`;
 * - every pool is evaluated across all three session postures for both an
 *   NYSE-open and a weekend timestamp (posture flips the reject reason);
 * - non-datapi stats (`heuristic`, `geckoterminal`) fail closed as
 *   `unmeasured-stats`; TVL/APR floors and invalid timestamps reject;
 * - unpriced closed positions (`realized_pnl_usd` NULL) are never zero-filled:
 *   every monetary summary stays `null` / `n/a` when pricedCloses is 0;
 * - SQLite access is strictly `{ readonly: true }` (works on a read-only file,
 *   writes zero rows, never migrates) and tolerates missing tables/columns;
 * - CLI option exclusivity rejects every incompatible flag, `--rwa-mints`
 *   requires `--rwa-readiness`, and the default `--top` is not a conflict.
 */
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  buildRwaReadinessReport,
  renderRwaReadinessReport,
  type RwaReadinessClosedPositionRow,
  type RwaReadinessPoolRow,
} from "../engine/rwa-readiness.js";

const CLI = join(import.meta.dirname, "..", "cli", "index.ts");

// Well-formed Solana base58 addresses lifted from `bench/rwa-registry.test.ts`.
// NONE is a canonical RWA mint; the operator allowlist is supplied per test.
const TEST_MINT_A = "RBLXDGRD64AtRamHMFVcjqne3Ar7NLWtFtYNtsrf1cE";
const TEST_MINT_B = "Pren1FvFX6J3E4kXhJuCiAD5aDmGEb7qJRncwA8Lkhw";

const OPEN_NOW = Date.UTC(2026, 0, 15, 15, 0); // Thu 10:00 EST (NYSE open)
const OFF_HOURS_NOW = Date.UTC(2026, 0, 17, 15, 0); // Sat 10:00 EST

const POOL_VERIFIED = "PoolVerified1111111111111111111111111111111111";
const POOL_MIXED = "PoolMixed111111111111111111111111111111111111";
const POOL_LOOKALIKE = "PoolLookalike11111111111111111111111111111111";
const POOL_NON_RWA = "PoolNonRwa11111111111111111111111111111111111";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-rwa-readiness-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function poolRow(overrides: Partial<RwaReadinessPoolRow> = {}): RwaReadinessPoolRow {
  return {
    poolAddress: POOL_VERIFIED,
    tokenXMint: TEST_MINT_A,
    tokenYMint: USDC_MINT,
    tokenXSymbol: "TSLAx",
    tokenYSymbol: "USDC",
    tvlUsd: 100_000,
    fees24hUsd: 4_109.58904109589,
    feeAprPct: 1_500,
    statsSource: "datapi",
    observedAtMs: OPEN_NOW - 60_000,
    ...overrides,
  };
}

function closedRow(
  overrides: Partial<RwaReadinessClosedPositionRow> = {},
): RwaReadinessClosedPositionRow {
  return {
    poolAddress: POOL_VERIFIED,
    tokenXMint: TEST_MINT_A,
    tokenYMint: USDC_MINT,
    tokenXSymbol: "TSLAx",
    tokenYSymbol: "USDC",
    realizedPnlUsd: 2.5,
    feesClaimedUsd: 0.5,
    depositedUsd: 100,
    ...overrides,
  };
}

function basePools(): RwaReadinessPoolRow[] {
  return [
    poolRow(),
    poolRow({
      poolAddress: POOL_MIXED,
      tokenXMint: TEST_MINT_A,
      tokenYMint: TEST_MINT_B,
      tokenXSymbol: "NVDAx",
      tokenYSymbol: "SPY",
    }),
    poolRow({
      poolAddress: POOL_LOOKALIKE,
      tokenXMint: TEST_MINT_B,
      tokenYMint: USDC_MINT,
      tokenXSymbol: "TSLA",
      tokenYSymbol: "USDC",
      tvlUsd: 200_000,
    }),
    poolRow({
      poolAddress: POOL_NON_RWA,
      tokenXMint: SOL_MINT,
      tokenYMint: USDC_MINT,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      feeAprPct: 250,
    }),
  ];
}

describe("buildRwaReadinessReport rows mode", () => {
  it("classifies verified-rwa vs stock-lookalike vs non-rwa and evaluates every posture at NYSE open", () => {
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools: basePools(),
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });

    expect(report.rwaMintsConfiguredCount).toBe(1);
    expect(report.warnings).toEqual([]);
    expect(report.counts).toEqual({
      totalPools: 4,
      verifiedRwa: 2,
      stockLookalike: 1,
      nonRwa: 1,
    });
    expect(report.verifiedRwaPools.map((pool) => pool.poolAddress)).toEqual([
      POOL_MIXED,
      POOL_VERIFIED,
    ]);
    expect(report.lookalikePools).toEqual([
      {
        poolAddress: POOL_LOOKALIKE,
        pair: "TSLA/USDC",
        matchedTickers: ["TSLA"],
        tvlUsd: 200_000,
      },
    ]);

    const verified = report.verifiedRwaPools.find((pool) => pool.poolAddress === POOL_VERIFIED);
    if (verified === undefined) throw new Error("expected verified pool");
    expect(verified.provenance).toBe("operator-allowlist");
    expect(verified.matchedMints).toEqual([TEST_MINT_A]);
    expect(verified.eligibilityByPosture["market-hours-only"]).toMatchObject({
      eligible: true,
      reason: "eligible",
    });
    expect(verified.eligibilityByPosture["off-hours-only"]).toMatchObject({
      eligible: false,
      reason: "market-hours-open",
    });
    expect(verified.eligibilityByPosture.always).toMatchObject({
      eligible: true,
      reason: "eligible",
    });

    const mixed = report.verifiedRwaPools.find((pool) => pool.poolAddress === POOL_MIXED);
    expect(mixed?.lookalikeLeg).toBe("y");
    expect(mixed?.lookalikeSymbol).toBe("SPY");
    for (const posture of ["market-hours-only", "off-hours-only", "always"] as const) {
      expect(mixed?.eligibilityByPosture[posture]).toMatchObject({
        eligible: false,
        reason: "lookalike-leg",
      });
    }

    expect(report.eligibilityByPosture["market-hours-only"]).toMatchObject({
      eligible: 1,
      rejected: 3,
    });
    expect(report.eligibilityByPosture["market-hours-only"].byReason).toMatchObject({
      "non-rwa-pool": 1,
      "stock-lookalike": 1,
      "lookalike-leg": 1,
    });
    expect(report.eligibilityByPosture["off-hours-only"]).toMatchObject({
      eligible: 0,
      rejected: 4,
    });
    expect(report.eligibilityByPosture["off-hours-only"].byReason).toMatchObject({
      "market-hours-open": 1,
      "non-rwa-pool": 1,
      "stock-lookalike": 1,
      "lookalike-leg": 1,
    });
    expect(report.eligibilityByPosture.always).toMatchObject({ eligible: 1, rejected: 3 });
  });

  it("flips market-hours-only vs off-hours-only eligibility on a weekend timestamp", () => {
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools: [poolRow()],
      rwaMints: TEST_MINT_A,
      nowMs: OFF_HOURS_NOW,
      generatedAtMs: OFF_HOURS_NOW,
    });
    const pool = report.verifiedRwaPools[0];
    expect(pool?.eligibilityByPosture["market-hours-only"]).toMatchObject({
      eligible: false,
      reason: "market-hours-closed",
    });
    expect(pool?.eligibilityByPosture["off-hours-only"]).toMatchObject({
      eligible: true,
      reason: "eligible",
    });
    expect(pool?.eligibilityByPosture.always).toMatchObject({ eligible: true, reason: "eligible" });
    expect(report.eligibilityByPosture["market-hours-only"].byReason["market-hours-closed"]).toBe(
      1,
    );
    expect(report.eligibilityByPosture["off-hours-only"].eligible).toBe(1);
  });

  it("fails closed on unmeasured stats, floors, invalid stats, and invalid timestamps", () => {
    const pools = [
      poolRow({ poolAddress: "PoolHeuristic", statsSource: "heuristic" }),
      poolRow({ poolAddress: "PoolGecko", statsSource: "geckoterminal" }),
      poolRow({ poolAddress: "PoolLowTvl", tvlUsd: 10_000 }),
      poolRow({ poolAddress: "PoolLowApr", fees24hUsd: 136.99 }),
      poolRow({ poolAddress: "PoolMissingFees", fees24hUsd: null }),
      poolRow({ poolAddress: "PoolUnknownStats", statsSource: null }),
    ];
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools,
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    const verdictFor = (poolAddress: string) =>
      report.verifiedRwaPools.find((pool) => pool.poolAddress === poolAddress)
        ?.eligibilityByPosture["always"];
    expect(verdictFor("PoolHeuristic")).toMatchObject({
      eligible: false,
      reason: "unmeasured-stats",
    });
    expect(verdictFor("PoolGecko")).toMatchObject({
      eligible: false,
      reason: "unmeasured-stats",
    });
    expect(verdictFor("PoolUnknownStats")).toMatchObject({
      eligible: false,
      reason: "unmeasured-stats",
    });
    expect(verdictFor("PoolLowTvl")).toMatchObject({ eligible: false, reason: "tvl-below-floor" });
    expect(verdictFor("PoolLowApr")).toMatchObject({
      eligible: false,
      reason: "fee-apr-below-floor",
    });
    expect(verdictFor("PoolMissingFees")).toMatchObject({
      eligible: false,
      reason: "invalid-stats",
    });

    for (const nowMs of [Number.NaN, null, 1e20]) {
      const invalid = buildRwaReadinessReport({
        kind: "rows",
        pools: [poolRow()],
        rwaMints: TEST_MINT_A,
        nowMs,
        generatedAtMs: OPEN_NOW,
      });
      expect(invalid.evaluatedAtMs).toBeNull();
      for (const posture of ["market-hours-only", "off-hours-only", "always"] as const) {
        expect(invalid.verifiedRwaPools[0]?.eligibilityByPosture[posture]).toMatchObject({
          eligible: false,
          reason: "invalid-timestamp",
        });
      }
    }
  });

  it("hides modeled feeAprPct for non-datapi pools while keeping their rejection", () => {
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools: [
        poolRow({ poolAddress: "PoolHeuristic", statsSource: "heuristic", feeAprPct: 999 }),
        poolRow({
          poolAddress: "PoolGecko",
          statsSource: "geckoterminal",
          feeAprPct: 750,
        }),
      ],
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    const heuristic = report.verifiedRwaPools.find((pool) => pool.poolAddress === "PoolHeuristic");
    const gecko = report.verifiedRwaPools.find((pool) => pool.poolAddress === "PoolGecko");
    expect(heuristic?.feeAprPct).toBeNull();
    expect(gecko?.feeAprPct).toBeNull();
    expect(heuristic?.eligibilityByPosture.always).toMatchObject({
      eligible: false,
      reason: "unmeasured-stats",
    });
    expect(renderRwaReadinessReport(report)).toContain("feeApr n/a stats heuristic");
  });

  it("excludes quarantined closed rows via classifyLedgerRow and counts them separately", () => {
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools: [poolRow()],
      closedPositions: [
        closedRow({ realizedPnlUsd: 2.5, feesClaimedUsd: 0.5 }),
        // Empty reap with a manual-close realized 0 must never enter priced closes.
        closedRow({ realizedPnlUsd: 0, feesClaimedUsd: 0, emptyReap: true }),
        // Synthetic backfill row (zero deposit, NULL realized) is quarantined too.
        closedRow({
          realizedPnlUsd: null,
          feesClaimedUsd: null,
          depositedUsd: 0,
          provenanceKind: "tx_history_backfill",
        }),
      ],
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(report.closedPnlByClass.verifiedRwa).toEqual({
      closes: 1,
      pricedCloses: 1,
      unpricedCloses: 0,
      quarantinedCloses: 2,
      wins: 1,
      winRatePct: 100,
      netPnlUsd: 2.5,
      grossFeesUsd: 0.5,
    });
    const rendered = renderRwaReadinessReport(report);
    expect(rendered).toContain("verified-rwa: closes 1 (priced 1, unpriced 0, quarantined 2)");
  });

  it("keeps grossFeesUsd null when any economic priced close lacks measured fees", () => {
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools: [poolRow()],
      closedPositions: [
        closedRow({ realizedPnlUsd: 2.5, feesClaimedUsd: 0.5 }),
        closedRow({ realizedPnlUsd: -1, feesClaimedUsd: null }),
      ],
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(report.closedPnlByClass.verifiedRwa).toMatchObject({
      closes: 2,
      pricedCloses: 2,
      quarantinedCloses: 0,
      netPnlUsd: 1.5,
      grossFeesUsd: null,
    });
    expect(renderRwaReadinessReport(report)).toContain("gross fees n/a");
  });

  it("warns when RWA_MINTS is empty and reports invalid allowlist entries", () => {
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools: [poolRow()],
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(report.rwaMintsConfiguredCount).toBe(0);
    expect(report.counts.stockLookalike).toBe(1);
    expect(report.warnings).toContain(
      "No RWA_MINTS configured — all ticker-matching pools classify as stock-lookalike; pass --rwa-mints or configure RWA_MINTS.",
    );

    const invalid = buildRwaReadinessReport({
      kind: "rows",
      pools: [poolRow()],
      rwaMints: `not-a-key,${TEST_MINT_A}`,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(invalid.rwaMintsConfiguredCount).toBe(1);
    expect(invalid.invalidRwaMints).toEqual(["not-a-key"]);
    expect(invalid.warnings.some((warning) => warning.includes("not-a-key"))).toBe(true);
  });

  it("splits closed PnL by class and keeps unpriced summaries null (never $0.00)", () => {
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools: basePools(),
      closedPositions: [
        closedRow(),
        closedRow({
          poolAddress: POOL_VERIFIED,
          realizedPnlUsd: -1,
          feesClaimedUsd: 0.25,
        }),
        closedRow({
          poolAddress: POOL_VERIFIED,
          realizedPnlUsd: null,
          feesClaimedUsd: 0.1,
        }),
        closedRow({
          poolAddress: POOL_LOOKALIKE,
          tokenXMint: TEST_MINT_B,
          tokenYMint: USDC_MINT,
          tokenXSymbol: "TSLA",
          tokenYSymbol: "USDC",
          realizedPnlUsd: null,
          feesClaimedUsd: null,
        }),
        closedRow({
          poolAddress: POOL_NON_RWA,
          tokenXMint: SOL_MINT,
          tokenYMint: USDC_MINT,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          realizedPnlUsd: 1,
          feesClaimedUsd: 0.1,
        }),
      ],
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });

    expect(report.closedPnlByClass.verifiedRwa).toEqual({
      closes: 3,
      pricedCloses: 2,
      unpricedCloses: 1,
      quarantinedCloses: 0,
      wins: 1,
      winRatePct: 50,
      netPnlUsd: 1.5,
      grossFeesUsd: 0.75,
    });
    expect(report.closedPnlByClass.stockLookalike).toEqual({
      closes: 1,
      pricedCloses: 0,
      unpricedCloses: 1,
      quarantinedCloses: 0,
      wins: 0,
      winRatePct: null,
      netPnlUsd: null,
      grossFeesUsd: null,
    });
    expect(report.closedPnlByClass.nonRwa).toEqual({
      closes: 1,
      pricedCloses: 1,
      unpricedCloses: 0,
      quarantinedCloses: 0,
      wins: 1,
      winRatePct: 100,
      netPnlUsd: 1,
      grossFeesUsd: 0.1,
    });

    const rendered = renderRwaReadinessReport(report);
    expect(rendered).toContain("evidence only");
    expect(rendered).toContain(
      "stock-lookalike: closes 1 (priced 0, unpriced 1, quarantined 0) | wins 0 | win rate n/a | net PnL n/a | gross fees n/a",
    );
    expect(rendered).toContain("verified-rwa: closes 3 (priced 2, unpriced 1, quarantined 0)");
    expect(rendered).toContain("net PnL $1.50");
    expect(rendered).toContain("market-hours-only: eligible 1 | rejected 3");
    expect(rendered).not.toContain("$0.00");
  });

  it("uses observed pool metadata to classify a legacy closed row with missing leg columns", () => {
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools: [poolRow()],
      closedPositions: [
        closedRow({
          tokenXMint: null,
          tokenYMint: null,
          tokenXSymbol: null,
          tokenYSymbol: null,
          realizedPnlUsd: 3,
          feesClaimedUsd: 0.2,
        }),
      ],
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(report.closedPnlByClass.verifiedRwa).toMatchObject({
      closes: 1,
      pricedCloses: 1,
      netPnlUsd: 3,
    });
  });

  it("renders the empty-allowlist warning and n/a summaries deterministically", () => {
    const report = buildRwaReadinessReport({
      kind: "rows",
      pools: basePools(),
      rwaMints: "",
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    const rendered = renderRwaReadinessReport(report);
    expect(rendered).toContain("No RWA_MINTS configured");
    expect(rendered).toContain("evidence only");
    expect(rendered).toContain("non-rwa: closes 0");
    expect(rendered).toContain("net PnL n/a");
  });
});

function seedFullDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE pool_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pool_address TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      tvl_usd REAL,
      fees_24h_usd REAL,
      apr REAL,
      stats_source TEXT,
      token_x_mint TEXT,
      token_y_mint TEXT,
      token_x_symbol TEXT,
      token_y_symbol TEXT
    );
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY,
      pool_address TEXT NOT NULL,
      timestamp INTEGER,
      closed_at INTEGER,
      paper_exited_at INTEGER,
      realized_pnl_usd REAL,
      cumulative_fees_claimed_usd REAL,
      deposited_usd REAL,
      token_x_mint TEXT,
      token_y_mint TEXT,
      token_x_symbol TEXT,
      token_y_symbol TEXT
    );
  `);
  const insertSnapshot = db.query(
    `INSERT INTO pool_snapshots (pool_address, timestamp, tvl_usd, fees_24h_usd, apr,
      stats_source, token_x_mint, token_y_mint, token_x_symbol, token_y_symbol)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertSnapshot.run(
    POOL_VERIFIED,
    OPEN_NOW - 3_600_000,
    10_000,
    10,
    36.5,
    "datapi",
    TEST_MINT_A,
    USDC_MINT,
    "TSLAx",
    "USDC",
  );
  insertSnapshot.run(
    POOL_VERIFIED,
    OPEN_NOW - 60_000,
    100_000,
    4_109.59,
    1_500,
    "datapi",
    TEST_MINT_A,
    USDC_MINT,
    "TSLAx",
    "USDC",
  );
  insertSnapshot.run(
    POOL_LOOKALIKE,
    OPEN_NOW - 60_000,
    200_000,
    4_109.59,
    750,
    "datapi",
    TEST_MINT_B,
    USDC_MINT,
    "TSLA",
    "USDC",
  );
  insertSnapshot.run(
    POOL_NON_RWA,
    OPEN_NOW - 60_000,
    300_000,
    2_000,
    243.3,
    "heuristic",
    SOL_MINT,
    USDC_MINT,
    "SOL",
    "USDC",
  );
  const insertPosition = db.query(
    `INSERT INTO positions (position_id, pool_address, timestamp, closed_at, paper_exited_at,
      realized_pnl_usd, cumulative_fees_claimed_usd, deposited_usd,
      token_x_mint, token_y_mint, token_x_symbol, token_y_symbol)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertPosition.run(
    "p-live-priced",
    POOL_VERIFIED,
    OPEN_NOW - 7_200_000,
    OPEN_NOW - 3_600_000,
    null,
    2.5,
    0.5,
    100,
    TEST_MINT_A,
    USDC_MINT,
    "TSLAx",
    "USDC",
  );
  insertPosition.run(
    "p-paper-unpriced",
    POOL_LOOKALIKE,
    OPEN_NOW - 7_200_000,
    null,
    OPEN_NOW - 3_600_000,
    null,
    0.2,
    100,
    TEST_MINT_B,
    USDC_MINT,
    "TSLA",
    "USDC",
  );
  insertPosition.run(
    "p-open",
    POOL_NON_RWA,
    OPEN_NOW - 1_800_000,
    null,
    null,
    null,
    0,
    100,
    SOL_MINT,
    USDC_MINT,
    "SOL",
    "USDC",
  );
  // Position-only pool with no snapshot row: observed via positions, stats unknown.
  insertPosition.run(
    "p-position-only",
    "PoolPositionOnly11111111111111111111111111111",
    OPEN_NOW - 1_200_000,
    null,
    null,
    null,
    0,
    100,
    TEST_MINT_A,
    USDC_MINT,
    "TSLAx",
    "USDC",
  );
  db.close();
}

describe("buildRwaReadinessReport sqlite mode", () => {
  it("reads latest snapshots, closed positions, and tolerates missing tables read-only", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "prism.db");
    seedFullDb(dbPath);
    chmodSync(dbPath, 0o444);
    const beforeBytes = readFileSync(dbPath);
    const beforeTables = (() => {
      const db = new Database(dbPath, { readonly: true });
      try {
        // SAFETY: sqlite_master rows carry the projected TEXT `name` column.
        return db
          .query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>;
      } finally {
        db.close();
      }
    })();

    const report = buildRwaReadinessReport({
      kind: "sqlite",
      dbPath,
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });

    expect(report.counts).toEqual({
      totalPools: 4,
      verifiedRwa: 2,
      stockLookalike: 1,
      nonRwa: 1,
    });
    const verified = report.verifiedRwaPools.find((pool) => pool.poolAddress === POOL_VERIFIED);
    expect(verified?.tvlUsd).toBe(100_000);
    expect(verified?.observedAtMs).toBe(OPEN_NOW - 60_000);
    expect(verified?.statsSource).toBe("datapi");
    expect(verified?.eligibilityByPosture["market-hours-only"]).toMatchObject({
      eligible: true,
      reason: "eligible",
    });

    const positionOnly = report.verifiedRwaPools.find(
      (pool) => pool.poolAddress === "PoolPositionOnly11111111111111111111111111111",
    );
    expect(positionOnly?.tvlUsd).toBeNull();
    expect(positionOnly?.feeAprPct).toBeNull();
    expect(positionOnly?.eligibilityByPosture.always).toMatchObject({
      eligible: false,
      reason: "unmeasured-stats",
    });

    expect(report.closedPnlByClass.verifiedRwa).toMatchObject({
      closes: 1,
      pricedCloses: 1,
      quarantinedCloses: 0,
      netPnlUsd: 2.5,
    });
    expect(report.closedPnlByClass.stockLookalike).toEqual({
      closes: 1,
      pricedCloses: 0,
      unpricedCloses: 1,
      quarantinedCloses: 0,
      wins: 0,
      winRatePct: null,
      netPnlUsd: null,
      grossFeesUsd: null,
    });
    expect(report.closedPnlByClass.nonRwa.closes).toBe(0);

    expect(readFileSync(dbPath).equals(beforeBytes)).toBe(true);
    const afterTables = (() => {
      const db = new Database(dbPath, { readonly: true });
      try {
        // SAFETY: sqlite_master rows carry the projected TEXT `name` column.
        return db
          .query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>;
      } finally {
        db.close();
      }
    })();
    expect(afterTables).toEqual(beforeTables);
    expect(statSync(dbPath).isFile()).toBe(true);
  });

  it("handles missing optional columns on a legacy schema and an empty database", () => {
    const dir = makeTempDir();
    const legacyPath = join(dir, "legacy.db");
    const legacy = new Database(legacyPath);
    legacy.exec(`
      CREATE TABLE pool_snapshots (
        pool_address TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        tvl_usd REAL,
        fees_24h_usd REAL,
        token_x_symbol TEXT,
        token_y_symbol TEXT
      );
      CREATE TABLE positions (
        pool_address TEXT NOT NULL,
        closed_at INTEGER,
        realized_pnl_usd REAL,
        cumulative_fees_claimed_usd REAL
      );
      INSERT INTO pool_snapshots (pool_address, timestamp, tvl_usd, fees_24h_usd,
        token_x_symbol, token_y_symbol)
        VALUES ('${POOL_LOOKALIKE}', ${OPEN_NOW - 1000}, 100000, 4000, 'TSLA', 'USDC');
      INSERT INTO positions (pool_address, closed_at, realized_pnl_usd,
        cumulative_fees_claimed_usd)
        VALUES ('${POOL_LOOKALIKE}', ${OPEN_NOW - 500}, -2, 0.5);
    `);
    legacy.close();

    const legacyReport = buildRwaReadinessReport({
      kind: "sqlite",
      dbPath: legacyPath,
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(legacyReport.counts).toEqual({
      totalPools: 1,
      verifiedRwa: 0,
      stockLookalike: 1,
      nonRwa: 0,
    });
    expect(legacyReport.lookalikePools).toHaveLength(1);
    expect(legacyReport.closedPnlByClass.stockLookalike).toMatchObject({
      closes: 1,
      pricedCloses: 1,
      netPnlUsd: -2,
    });

    const emptyPath = join(dir, "empty.db");
    const empty = new Database(emptyPath);
    empty.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    empty.close();
    const emptyReport = buildRwaReadinessReport({
      kind: "sqlite",
      dbPath: emptyPath,
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(emptyReport.counts.totalPools).toBe(0);
    expect(emptyReport.closedPnlByClass.verifiedRwa.netPnlUsd).toBeNull();
  });

  it("reads quarantine metadata from position_events and separates empty reaps", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "quarantine.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE pool_snapshots (
        pool_address TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        tvl_usd REAL,
        fees_24h_usd REAL,
        apr REAL,
        stats_source TEXT,
        token_x_mint TEXT,
        token_y_mint TEXT,
        token_x_symbol TEXT,
        token_y_symbol TEXT
      );
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY,
        pool_address TEXT NOT NULL,
        timestamp INTEGER,
        closed_at INTEGER,
        realized_pnl_usd REAL,
        cumulative_fees_claimed_usd REAL,
        deposited_usd REAL,
        token_x_mint TEXT,
        token_y_mint TEXT,
        token_x_symbol TEXT,
        token_y_symbol TEXT
      );
      CREATE TABLE position_events (
        id TEXT PRIMARY KEY,
        position_id TEXT,
        event TEXT NOT NULL,
        metadata TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO pool_snapshots (pool_address, timestamp, tvl_usd, fees_24h_usd, apr,
        stats_source, token_x_mint, token_y_mint, token_x_symbol, token_y_symbol)
        VALUES ('${POOL_VERIFIED}', ${OPEN_NOW - 1000}, 100000, 4000, 1460, 'datapi',
          '${TEST_MINT_A}', '${USDC_MINT}', 'TSLAx', 'USDC');
      INSERT INTO positions (position_id, pool_address, timestamp, closed_at,
        realized_pnl_usd, cumulative_fees_claimed_usd, deposited_usd,
        token_x_mint, token_y_mint, token_x_symbol, token_y_symbol)
        VALUES ('p-empty-reap', '${POOL_VERIFIED}', ${OPEN_NOW - 5000}, ${OPEN_NOW - 1000},
          0, 0, 100, '${TEST_MINT_A}', '${USDC_MINT}', 'TSLAx', 'USDC');
      INSERT INTO position_events (id, position_id, event, metadata, created_at)
        VALUES ('e-exit', 'p-empty-reap', 'EXIT', '{"emptyReap":true,"kind":"normal"}', ${OPEN_NOW - 1000});
    `);
    db.close();

    const report = buildRwaReadinessReport({
      kind: "sqlite",
      dbPath,
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(report.closedPnlByClass.verifiedRwa).toEqual({
      closes: 0,
      pricedCloses: 0,
      unpricedCloses: 0,
      quarantinedCloses: 1,
      wins: 0,
      winRatePct: null,
      netPnlUsd: null,
      grossFeesUsd: null,
    });
  });

  it("coalesces pre-v30 NULL snapshot mints from the positions row", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "pre-v30.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE pool_snapshots (
        pool_address TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        tvl_usd REAL,
        fees_24h_usd REAL,
        stats_source TEXT,
        token_x_mint TEXT,
        token_y_mint TEXT,
        token_x_symbol TEXT,
        token_y_symbol TEXT
      );
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY,
        pool_address TEXT NOT NULL,
        timestamp INTEGER,
        token_x_mint TEXT,
        token_y_mint TEXT,
        token_x_symbol TEXT,
        token_y_symbol TEXT
      );
      INSERT INTO pool_snapshots (pool_address, timestamp, tvl_usd, fees_24h_usd,
        stats_source, token_x_mint, token_y_mint, token_x_symbol, token_y_symbol)
        VALUES ('${POOL_VERIFIED}', ${OPEN_NOW - 1000}, 100000, 4000, 'datapi',
          NULL, NULL, 'TSLAx', 'USDC');
      INSERT INTO positions (position_id, pool_address, timestamp,
        token_x_mint, token_y_mint, token_x_symbol, token_y_symbol)
        VALUES ('p-v45', '${POOL_VERIFIED}', ${OPEN_NOW - 2000},
          '${TEST_MINT_A}', '${USDC_MINT}', 'TSLAx', 'USDC');
    `);
    db.close();

    const report = buildRwaReadinessReport({
      kind: "sqlite",
      dbPath,
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(report.counts).toEqual({
      totalPools: 1,
      verifiedRwa: 1,
      stockLookalike: 0,
      nonRwa: 0,
    });
    expect(report.verifiedRwaPools[0]?.matchedMints).toEqual([TEST_MINT_A]);
  });

  it("fails closed when raw fees_24h_usd is NULL even if stored apr looks high", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "null-fees.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE pool_snapshots (
        pool_address TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        tvl_usd REAL,
        fees_24h_usd REAL,
        apr REAL,
        stats_source TEXT,
        token_x_mint TEXT,
        token_y_mint TEXT,
        token_x_symbol TEXT,
        token_y_symbol TEXT
      );
      INSERT INTO pool_snapshots (pool_address, timestamp, tvl_usd, fees_24h_usd, apr,
        stats_source, token_x_mint, token_y_mint, token_x_symbol, token_y_symbol)
        VALUES ('${POOL_VERIFIED}', ${OPEN_NOW - 1000}, 100000, NULL, 500, 'datapi',
          '${TEST_MINT_A}', '${USDC_MINT}', 'TSLAx', 'USDC');
    `);
    db.close();

    const report = buildRwaReadinessReport({
      kind: "sqlite",
      dbPath,
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    const verified = report.verifiedRwaPools[0];
    expect(verified?.feeAprPct).toBeNull();
    expect(verified?.eligibilityByPosture.always).toMatchObject({
      eligible: false,
      reason: "invalid-stats",
    });
  });

  it("breaks equal-timestamp snapshot ties deterministically by newest rowid", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "tie.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE pool_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pool_address TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        tvl_usd REAL,
        fees_24h_usd REAL,
        apr REAL,
        stats_source TEXT,
        token_x_mint TEXT,
        token_y_mint TEXT,
        token_x_symbol TEXT,
        token_y_symbol TEXT
      );
      INSERT INTO pool_snapshots (pool_address, timestamp, tvl_usd, fees_24h_usd, apr,
        stats_source, token_x_mint, token_y_mint, token_x_symbol, token_y_symbol)
        VALUES ('${POOL_VERIFIED}', ${OPEN_NOW - 1000}, 100000, 4000, 1460, 'datapi',
          '${TEST_MINT_A}', '${USDC_MINT}', 'TSLAx', 'USDC');
      INSERT INTO pool_snapshots (pool_address, timestamp, tvl_usd, fees_24h_usd, apr,
        stats_source, token_x_mint, token_y_mint, token_x_symbol, token_y_symbol)
        VALUES ('${POOL_VERIFIED}', ${OPEN_NOW - 1000}, 90000, 3000, 1216.67, 'datapi',
          '${TEST_MINT_A}', '${USDC_MINT}', 'TSLAx', 'USDC');
    `);
    db.close();

    const report = buildRwaReadinessReport({
      kind: "sqlite",
      dbPath,
      rwaMints: TEST_MINT_A,
      nowMs: OPEN_NOW,
      generatedAtMs: OPEN_NOW,
    });
    expect(report.verifiedRwaPools[0]?.tvlUsd).toBe(90_000);
  });

  it("throws safe errors for missing, directory, and corrupt databases", () => {
    const dir = makeTempDir();
    expect(() =>
      buildRwaReadinessReport({
        kind: "sqlite",
        dbPath: join(dir, "missing.db"),
        nowMs: OPEN_NOW,
      }),
    ).toThrow(/not found/);
    expect(() => buildRwaReadinessReport({ kind: "sqlite", dbPath: dir, nowMs: OPEN_NOW })).toThrow(
      /not a regular file/,
    );

    const corruptPath = join(dir, "not-sqlite.db");
    writeFileSync(corruptPath, "not a sqlite database");
    expect(() =>
      buildRwaReadinessReport({ kind: "sqlite", dbPath: corruptPath, nowMs: OPEN_NOW }),
    ).toThrow(/unreadable/);
  });
});

describe("prism forensics --rwa-readiness CLI", () => {
  function cliEnv(dir: string, rwaMints: string) {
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
      RWA_MINTS: rwaMints,
    })) {
      if (value !== undefined) env[key] = value;
    }
    return env;
  }

  function runCli(args: string[], env: Readonly<Record<string, string>>) {
    return Bun.spawnSync([process.execPath, CLI, ...args], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
  }

  // oxlint-disable-next-line complexity -- CLI journey assertion bundle (text, JSON, fallback env, conflicts).
  it("renders text/JSON, falls back to configured RWA_MINTS, and rejects conflicting flags", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "cli.db");
    seedFullDb(dbPath);
    const envWithMints = cliEnv(dir, TEST_MINT_A);
    const envWithoutMints = cliEnv(dir, "");

    const textResult = runCli(
      ["forensics", "--rwa-readiness", "--rwa-mints", TEST_MINT_A, "--db", dbPath],
      envWithoutMints,
    );
    const textStdout = new TextDecoder().decode(textResult.stdout);
    const textStderr = new TextDecoder().decode(textResult.stderr);
    expect(textResult.exitCode, textStderr).toBe(0);
    expect(textStdout).toContain("RWA readiness report (evidence only;");
    expect(textStdout).toContain("verified-rwa 2 | stock-lookalike 1 | non-rwa 1");
    expect(textStdout).toContain(POOL_VERIFIED);
    expect(textStdout).toContain("net PnL n/a");

    const jsonResult = runCli(
      ["forensics", "--rwa-readiness", "--rwa-mints", TEST_MINT_A, "--json", "--db", dbPath],
      envWithoutMints,
    );
    const jsonStderr = new TextDecoder().decode(jsonResult.stderr);
    expect(jsonResult.exitCode, jsonStderr).toBe(0);
    // SAFETY: stdout is the CLI's own JSON report document; fields are asserted below.
    const parsed = JSON.parse(new TextDecoder().decode(jsonResult.stdout)) as {
      rwaMintsConfiguredCount: number;
      counts: { totalPools: number; verifiedRwa: number };
      eligibilityByPosture: Record<string, { eligible: number; rejected: number }>;
      closedPnlByClass: {
        verifiedRwa: { netPnlUsd: number | null };
        stockLookalike: { netPnlUsd: number | null; unpricedCloses: number };
      };
    };
    expect(parsed.rwaMintsConfiguredCount).toBe(1);
    expect(parsed.counts).toMatchObject({ totalPools: 4, verifiedRwa: 2 });
    expect(Object.keys(parsed.eligibilityByPosture)).toEqual([
      "market-hours-only",
      "off-hours-only",
      "always",
    ]);
    expect(parsed.closedPnlByClass.verifiedRwa.netPnlUsd).toBe(2.5);
    expect(parsed.closedPnlByClass.stockLookalike.netPnlUsd).toBeNull();
    expect(parsed.closedPnlByClass.stockLookalike.unpricedCloses).toBe(1);

    const fallbackResult = runCli(
      ["forensics", "--rwa-readiness", "--json", "--db", dbPath],
      envWithMints,
    );
    const fallbackStderr = new TextDecoder().decode(fallbackResult.stderr);
    expect(fallbackResult.exitCode, fallbackStderr).toBe(0);
    // SAFETY: stdout is the CLI's own JSON report document; field is asserted below.
    const fallbackParsed = JSON.parse(new TextDecoder().decode(fallbackResult.stdout)) as {
      rwaMintsConfiguredCount: number;
    };
    expect(fallbackParsed.rwaMintsConfiguredCount).toBe(1);

    const noMints = runCli(
      ["forensics", "--rwa-readiness", "--json", "--db", dbPath],
      envWithoutMints,
    );
    const noMintsStdout = new TextDecoder().decode(noMints.stdout);
    expect(noMints.exitCode).toBe(0);
    expect(noMintsStdout).toContain("No RWA_MINTS configured");

    const conflicts = [
      ["forensics", "--rwa-readiness", "--reconcile", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--strategy-scorecard", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--venue-scorecard", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--damm-db", join(dir, "damm.db"), "--db", dbPath],
      ["forensics", "--rwa-readiness", "--paper-drift", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--paper-db", dbPath, "--db", dbPath],
      ["forensics", "--rwa-readiness", "--live-db", join(dir, "live.db"), "--db", dbPath],
      ["forensics", "--rwa-readiness", "--epoch-attribution", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--window", "7", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--all", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--out", join(dir, "out.json"), "--db", dbPath],
      ["forensics", "--rwa-readiness", "--wallet", "Foo", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--top", "1", "--db", dbPath],
    ];
    for (const args of conflicts) {
      const result = runCli(args, envWithoutMints);
      const stderr = new TextDecoder().decode(result.stderr);
      expect(result.exitCode).toBe(1);
      expect(stderr).toContain("forensics failed:");
      expect(stderr).toContain("cannot be combined");
    }

    const missingFlag = runCli(
      ["forensics", "--rwa-mints", TEST_MINT_A, "--db", dbPath],
      envWithoutMints,
    );
    const missingFlagStderr = new TextDecoder().decode(missingFlag.stderr);
    expect(missingFlag.exitCode).toBe(1);
    expect(missingFlagStderr).toContain("--rwa-mints requires --rwa-readiness");

    const missingDb = runCli(
      ["forensics", "--rwa-readiness", "--db", join(dir, "missing.db")],
      envWithoutMints,
    );
    const missingDbStderr = new TextDecoder().decode(missingDb.stderr);
    expect(missingDb.exitCode).toBe(1);
    expect(missingDbStderr).toContain("forensics failed:");
    expect(missingDbStderr).toContain("not found");
  }, 120_000);
});
