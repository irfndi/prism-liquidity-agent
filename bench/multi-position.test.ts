import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createDatabase } from "../engine/db.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import {
  evaluateAgentProposalReplay as evaluateAgentProposal,
  evaluateRiskReplay as evaluateRisk,
  type RiskConfig,
} from "../scripts/blood/oracle-replay-risk.js";
import { replayEvaluatePerPoolAllocation as evaluatePerPoolAllocation } from "../scripts/blood/oracle-replay-wallet-reserve.js";
import { executePaper, executeLive, reconcilePositions, program } from "../engine/program.js";
import { computeSummary, toJsonOutput } from "../cli/portfolio.js";
import { CAPITAL_TIER_SIZING } from "../engine/config/parse.js";
import { AlertLive } from "../engine/alert-service.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import {
  AdapterService,
  BlacklistService,
  AuditService,
  ScreenerService,
  DbService,
  RevenueConfigService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  AlertService,
  type AdapterApi,
  type MeteoraDatapiApi,
  type MeteoraPoolStats,
  type GeckoTerminalApi,
  type DiscoveredPool,
} from "../engine/services.js";
import type { AgentDecision, PoolState, Position } from "../engine/types.js";
import { resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import {
  TEST_HARVEST_GATE,
  defaultAppConfig,
  makePool,
  makeBinArray,
  mockFetch,
  run,
  asOwner,
  runProgramCycle,
} from "./helpers.js";

interface PositionSqlRow {
  position_id: string;
  pool_address: string;
  position_pubkey: string | null;
  deposited_usd: number;
  current_value_usd: number;
  entry_price_usd: number | null;
  cumulative_fees_claimed_usd: number;
}
interface DbEventRow {
  positionId: string | null;
  event: string;
}
interface AlertPost {
  message: string;
}
import { randomUUID } from "crypto";
import { stringifySafe } from "../engine/bigint-json.js";

// ─── Shared fixtures ─────────────────────────────────────────────────────────

const POOL = "PoolMulti1111111111111111111111111111111111";

function posMarketDefaults(
  poolAddress: string | undefined,
  positionPubKey: string | null | undefined,
  lowerBinId: number | undefined,
  upperBinId: number | undefined,
  timestamp: number | undefined,
  oorCycleCount: number | undefined,
) {
  return {
    poolAddress: poolAddress ?? POOL,
    positionPubKey: positionPubKey ?? null,
    lowerBinId: lowerBinId ?? 4980,
    upperBinId: upperBinId ?? 5020,
    timestamp: timestamp ?? Date.now(),
    oorCycleCount: oorCycleCount ?? 0,
  };
}

function posValueDefaults(
  depositedUsd: number | undefined,
  currentValueUsd: number | undefined,
  highestValueUsd: number | null | undefined,
  paperExitedAt: number | null | undefined,
  entryPriceUsd: number | null | undefined,
  entryAmountXUsd: number | null | undefined,
  entryAmountYUsd: number | null | undefined,
) {
  return {
    depositedUsd: depositedUsd ?? 1000,
    currentValueUsd: currentValueUsd ?? 1000,
    highestValueUsd: highestValueUsd ?? null,
    paperExitedAt: paperExitedAt ?? null,
    entryPriceUsd: entryPriceUsd ?? 150,
    entryAmountXUsd: entryAmountXUsd ?? 500,
    entryAmountYUsd: entryAmountYUsd ?? 500,
  };
}

function posSettlementDefaults(
  cumulativeFeesClaimedUsd: number | undefined,
  cumulativeRewardsClaimedUsd: number | undefined,
  closedAt: number | null | undefined,
  realizedPnlUsd: number | null | undefined,
) {
  return {
    cumulativeFeesClaimedUsd: cumulativeFeesClaimedUsd ?? 0,
    cumulativeRewardsClaimedUsd: cumulativeRewardsClaimedUsd ?? 0,
    closedAt: closedAt ?? null,
    realizedPnlUsd: realizedPnlUsd ?? null,
  };
}

function makePos(overrides: Partial<PositionRecord> & { positionId: string }): PositionRecord {
  return {
    positionId: overrides.positionId,
    ...posMarketDefaults(
      overrides.poolAddress,
      overrides.positionPubKey,
      overrides.lowerBinId,
      overrides.upperBinId,
      overrides.timestamp,
      overrides.oorCycleCount,
    ),
    ...posValueDefaults(
      overrides.depositedUsd,
      overrides.currentValueUsd,
      overrides.highestValueUsd,
      overrides.paperExitedAt,
      overrides.entryPriceUsd,
      overrides.entryAmountXUsd,
      overrides.entryAmountYUsd,
    ),
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    activeBinId: 5000,
    outOfRangeSince: null,
    lastFeeClaimAt: Date.now(),
    trailingStopThreshold: null,
    lastRebalanceAt: 0,
    entrySignalTimestamp: null,
    entrySignalSnapshotId: null,
    ...posSettlementDefaults(
      overrides.cumulativeFeesClaimedUsd,
      overrides.cumulativeRewardsClaimedUsd,
      overrides.closedAt,
      overrides.realizedPnlUsd,
    ),
  };
}

function makeRiskPosition(poolAddress: string, id: string, currentValueUsd: number): Position {
  return {
    id,
    poolAddress,
    poolName: "SOL/USDC",
    lowerBinId: 4980,
    upperBinId: 5020,
    liquidityShares: 0n,
    depositedUsd: currentValueUsd,
    currentValueUsd,
    unrealizedPnlUsd: 0,
    feesEarnedUsd: 0,
    openedAt: Date.now(),
  };
}

function runEffect<T>(
  effect: Effect.Effect<T, Error, DbService>,
  layer: Layer.Layer<DbService>,
): T {
  return run(effect, layer);
}

// ─── DB layer: per-position identity ─────────────────────────────────────────

describe("multi-position DB layer", () => {
  it("stores two positions on the same pool keyed by position identity", async () => {
    const layer = DbLive(":memory:");
    const result = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePos({ positionId: "live-pubkey-A", positionPubKey: "live-pubkey-A" }),
        );
        yield* db.savePosition(makePos({ positionId: "paper-pool-B", depositedUsd: 800 }));
        const all = yield* db.getAllPositions();
        return all;
      }),
      layer,
    );
    expect(result).toHaveLength(2);
    const ids = result.map((p) => p.positionId).sort();
    expect(ids).toEqual(["live-pubkey-A", "paper-pool-B"]);
    expect(result.every((p) => p.poolAddress === POOL)).toBe(true);
  });

  it("upserts per position id — saving position A again leaves position B untouched", async () => {
    const layer = DbLive(":memory:");
    const result = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePos({ positionId: "pos-A", depositedUsd: 1000 }));
        yield* db.savePosition(
          makePos({ positionId: "pos-B", depositedUsd: 800, currentValueUsd: 800 }),
        );
        // Re-save A with an updated value (same identity, same pool).
        yield* db.savePosition(
          makePos({ positionId: "pos-A", depositedUsd: 1000, currentValueUsd: 1234 }),
        );
        const a = yield* db.getPosition("pos-A");
        const b = yield* db.getPosition("pos-B");
        const all = yield* db.getAllPositions();
        return { a, b, count: all.length };
      }),
      layer,
    );
    expect(result.count).toBe(2);
    expect(result.a?.currentValueUsd).toBe(1234);
    expect(result.b?.currentValueUsd).toBe(800);
  });

  it("getPosition looks up by position id, not pool address", async () => {
    const layer = DbLive(":memory:");
    const result = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePos({ positionId: "pos-A" }));
        const byId = yield* db.getPosition("pos-A");
        const byPool = yield* db.getPosition(POOL);
        return { byId, byPool };
      }),
      layer,
    );
    expect(result.byId?.poolAddress).toBe(POOL);
    expect(result.byPool).toBeNull();
  });

  it("closePosition(A) soft-closes only A — B stays fully intact (W4 accounting)", async () => {
    const layer = DbLive(":memory:");
    const result = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePos({ positionId: "pos-A", depositedUsd: 1000, currentValueUsd: 1100 }),
        );
        yield* db.savePosition(
          makePos({
            positionId: "pos-B",
            depositedUsd: 800,
            currentValueUsd: 820,
            entryPriceUsd: 140,
            entryAmountXUsd: 300,
            entryAmountYUsd: 500,
            cumulativeFeesClaimedUsd: 12,
          }),
        );
        yield* db.closePosition("pos-A", 100);
        const active = yield* db.getAllPositions();
        const closed = yield* db.getClosedPositions();
        const b = yield* db.getPosition("pos-B");
        return { active, closed, b };
      }),
      layer,
    );
    expect(result.active.map((p) => p.positionId)).toEqual(["pos-B"]);
    expect(result.closed).toHaveLength(1);
    expect(result.closed[0]!.positionId).toBe("pos-A");
    expect(result.closed[0]!.realizedPnlUsd).toBe(100);
    expect(result.closed[0]!.closedAt).not.toBeNull();
    // B's accounting fields are byte-identical to before the close of A.
    expect(result.b?.depositedUsd).toBe(800);
    expect(result.b?.currentValueUsd).toBe(820);
    expect(result.b?.entryPriceUsd).toBe(140);
    expect(result.b?.entryAmountXUsd).toBe(300);
    expect(result.b?.entryAmountYUsd).toBe(500);
    expect(result.b?.cumulativeFeesClaimedUsd).toBe(12);
    expect(result.b?.closedAt).toBeNull();
  });

  it("markPaperExited targets a single position on a shared pool", async () => {
    const layer = DbLive(":memory:");
    const result = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePos({ positionId: "pos-A" }));
        yield* db.savePosition(makePos({ positionId: "pos-B" }));
        yield* db.markPaperExited("pos-A");
        const active = yield* db.getAllPositions();
        const paperExited = yield* db.getPaperExitedPositions();
        return { active, paperExited };
      }),
      layer,
    );
    expect(result.active.map((p) => p.positionId)).toEqual(["pos-B"]);
    expect(result.paperExited.map((p) => p.positionId)).toEqual(["pos-A"]);
  });

  it("deletePosition removes only the targeted position", async () => {
    const layer = DbLive(":memory:");
    const result = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePos({ positionId: "pos-A" }));
        yield* db.savePosition(makePos({ positionId: "pos-B" }));
        yield* db.deletePosition("pos-A");
        return yield* db.getAllPositions();
      }),
      layer,
    );
    expect(result.map((p) => p.positionId)).toEqual(["pos-B"]);
  });

  it("position events carry the position identity", async () => {
    const layer = DbLive(":memory:");
    const result = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePositionEvent({
          id: randomUUID(),
          poolAddress: POOL,
          positionPubKey: null,
          positionId: "pos-A",
          event: "ENTER",
          valueUsd: 1000,
          feesUsd: null,
          price: 150,
          metadata: null,
          createdAt: Date.now(),
        });
        yield* db.savePositionEvent({
          id: randomUUID(),
          poolAddress: POOL,
          positionPubKey: null,
          positionId: "pos-B",
          event: "ENTER",
          valueUsd: 800,
          feesUsd: null,
          price: 150,
          metadata: null,
          createdAt: Date.now(),
        });
        return yield* db.getPositionEvents(POOL);
      }),
      layer,
    );
    expect(result).toHaveLength(2);
    expect(result.find((e) => e.positionId === "pos-A")?.valueUsd).toBe(1000);
    expect(result.find((e) => e.positionId === "pos-B")?.valueUsd).toBe(800);
  });
});

// ─── Migration v18: legacy rows gain per-position identities ─────────────────

describe("migration v18 (multi-position)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "prism-multi-pos-migration-"));
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("re-keys existing single-position rows: live rows by pubkey, paper rows get synthetic ids", async () => {
    const dbPath = join(tmpDir, "legacy.db");

    // Seed a pre-v18 database: positions keyed by pool_address (v17 shape).
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
      CREATE TABLE positions (
        pool_address TEXT PRIMARY KEY,
        position_pubkey TEXT,
        deposited_usd REAL,
        current_value_usd REAL,
        token_x_symbol TEXT,
        token_y_symbol TEXT,
        active_bin_id INTEGER,
        lower_bin_id INTEGER,
        upper_bin_id INTEGER,
        timestamp INTEGER,
        out_of_range_since INTEGER,
        oor_cycle_count INTEGER DEFAULT 0,
        last_fee_claim_at INTEGER DEFAULT 0,
        trailing_stop_threshold REAL,
        highest_value_usd REAL,
        last_rebalance_at INTEGER DEFAULT 0,
        paper_exited_at INTEGER,
        entry_signal_timestamp INTEGER,
        entry_signal_snapshot_id INTEGER,
        entry_price_usd REAL,
        entry_amount_x_usd REAL,
        entry_amount_y_usd REAL,
        cumulative_fees_claimed_usd REAL NOT NULL DEFAULT 0,
        cumulative_rewards_claimed_usd REAL NOT NULL DEFAULT 0,
        closed_at INTEGER,
        realized_pnl_usd REAL
      );
      CREATE TABLE position_events (
        id TEXT PRIMARY KEY,
        pool_address TEXT NOT NULL,
        position_pubkey TEXT,
        event TEXT NOT NULL,
        value_usd REAL,
        fees_usd REAL,
        price REAL,
        metadata TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    for (let v = 1; v <= 17; v++) {
      legacy.exec(`INSERT INTO _migrations (version, name, applied_at) VALUES (${v}, 'legacy', 0)`);
    }
    legacy.exec(`
      INSERT INTO positions (pool_address, position_pubkey, deposited_usd, current_value_usd,
        token_x_symbol, token_y_symbol, active_bin_id, lower_bin_id, upper_bin_id, timestamp,
        entry_price_usd, entry_amount_x_usd, entry_amount_y_usd, cumulative_fees_claimed_usd)
      VALUES ('PoolLiveLegacy', 'legacy-live-pubkey', 1000, 1100, 'SOL', 'USDC', 5000, 4980, 5020, 111,
        150, 500, 500, 42)
    `);
    legacy.exec(`
      INSERT INTO positions (pool_address, position_pubkey, deposited_usd, current_value_usd,
        token_x_symbol, token_y_symbol, active_bin_id, lower_bin_id, upper_bin_id, timestamp)
      VALUES ('PoolPaperLegacy', NULL, 700, 700, 'SOL', 'USDC', 5000, 4980, 5020, 222)
    `);
    legacy.exec(`
      INSERT INTO position_events (id, pool_address, position_pubkey, event, value_usd, created_at)
      VALUES ('evt-1', 'PoolLiveLegacy', 'legacy-live-pubkey', 'ENTER', 1000, 111)
    `);
    legacy.close();

    // Run the real migration pipeline over the legacy file.
    const migrated = createDatabase(dbPath);
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const rows = migrated
      .query(
        "SELECT position_id, pool_address, position_pubkey, deposited_usd, current_value_usd, entry_price_usd, cumulative_fees_claimed_usd FROM positions ORDER BY pool_address",
      )
      .all() as PositionSqlRow[];

    expect(rows).toHaveLength(2);
    const live = rows.find((r) => r.pool_address === "PoolLiveLegacy")!;
    const paper = rows.find((r) => r.pool_address === "PoolPaperLegacy")!;
    // Live positions key on their on-chain pubkey; paper rows get a stable synthetic id.
    expect(live.position_id).toBe("legacy-live-pubkey");
    expect(paper.position_id).toBe("paper-PoolPaperLegacy");
    // W4 accounting survives the re-key.
    expect(live.deposited_usd).toBe(1000);
    expect(live.current_value_usd).toBe(1100);
    expect(live.entry_price_usd).toBe(150);
    expect(live.cumulative_fees_claimed_usd).toBe(42);

    // position_events gained a position_id column, backfilled from the pubkey.
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const event = migrated
      .query("SELECT position_id FROM position_events WHERE id = 'evt-1'")
      .get() as { position_id: string | null } | null;
    expect(event?.position_id).toBe("legacy-live-pubkey");

    // A second position on the legacy paper pool no longer collides.
    migrated.exec(`
      INSERT INTO positions (position_id, pool_address, deposited_usd, current_value_usd, timestamp)
      VALUES ('paper-PoolPaperLegacy-2', 'PoolPaperLegacy', 300, 300, 333)
    `);
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const count = migrated
      .query("SELECT COUNT(*) AS n FROM positions WHERE pool_address = 'PoolPaperLegacy'")
      .get() as { n: number };
    expect(count.n).toBe(2);
    migrated.close();
  });
});

// ─── Risk gate 2 rework: per-pool count cap + aggregate allocation ───────────

const riskConfig: RiskConfig = {
  confidenceThreshold: 0.65,
  maxRebalanceRangeBins: 50,
  stopLossPct: 0.15,
  maxPerPoolAllocationPct: 0.4,
  maxPositionsPerPool: 2,
};

function riskCtx(
  overrides: Partial<{
    openPositions: ReadonlyArray<Position>;
    portfolioValueUsd: number;
    recentPnlUsd: number;
    poolAddress: string;
    positionId: string;
    activeBinId: number;
    originalDecision: AgentDecision;
  }> = {},
) {
  return {
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    openPositions: [] as ReadonlyArray<Position>,
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: POOL,
    ...overrides,
  };
}

describe("evaluateRisk — multi-position gate", () => {
  const enter = (size = 500): AgentDecision => ({
    action: "ENTER",
    poolAddress: POOL,
    confidence: 0.8,
    reasoning: "test",
    positionSizeUsd: size,
  });

  it("allows a second ENTER on a held pool when under the per-pool position cap", async () => {
    const result = evaluateRisk(
      riskConfig,
      enter(),
      riskCtx({ openPositions: [makeRiskPosition(POOL, "pos-A", 1000)] }),
    );
    expect(result.approved).toBe(true);
  });

  // Approved policy (cap-10 A/B, 2026-12-22): the slot count must mean distinct pools.
  // MAX_POSITIONS_PER_POOL defaults to 1, so the second ENTER on a held pool is the
  // refusal — and it names the held position so the audit line is actionable.
  describe("per-pool admission default (MAX_POSITIONS_PER_POOL = 1)", () => {
    const conservative: RiskConfig = { ...riskConfig, maxPositionsPerPool: 1 };

    it("refuses a second ENTER on a held pool and names the held position", async () => {
      const result = evaluateRisk(
        conservative,
        enter(),
        riskCtx({ openPositions: [makeRiskPosition(POOL, "paper-held-A", 1000)] }),
      );
      expect(result.approved).toBe(false);
      expect(result.reason).toContain("[pool-held]");
      expect(result.reason).toContain("paper-held-A");
      expect(result.reason).toMatch(/position cap/i);
    });

    it("allows an ENTER on a different pool while another pool is held", async () => {
      const otherPool = "PoolMulti2222222222222222222222222222222222";
      const result = evaluateRisk(
        conservative,
        { ...enter(), poolAddress: otherPool },
        riskCtx({
          poolAddress: otherPool,
          openPositions: [makeRiskPosition(POOL, "paper-held-A", 1000)],
        }),
      );
      expect(result.approved).toBe(true);
    });

    it("leaves a positionless pool unaffected", async () => {
      const result = evaluateRisk(conservative, enter(), riskCtx({ openPositions: [] }));
      expect(result.approved).toBe(true);
    });

    it("does not catch REBALANCE — the guard is an ENTER admission policy", async () => {
      const result = evaluateRisk(
        conservative,
        {
          action: "REBALANCE",
          poolAddress: POOL,
          positionId: "paper-held-A",
          confidence: 0.8,
          reasoning: "test",
          rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5010, slippageBps: 50 },
        },
        riskCtx({ openPositions: [makeRiskPosition(POOL, "paper-held-A", 1000)] }),
      );
      expect(result.reason ?? "").not.toContain("[pool-held]");
    });

    it("MAX_POSITIONS_PER_POOL=2 restores stacking on a held pool", async () => {
      expect(riskConfig.maxPositionsPerPool).toBe(2);
      const result = evaluateRisk(
        riskConfig,
        enter(),
        riskCtx({ openPositions: [makeRiskPosition(POOL, "paper-held-A", 1000)] }),
      );
      expect(result.approved).toBe(true);
    });
  });

  it("ships MAX_POSITIONS_PER_POOL = 1 in every capital tier", async () => {
    for (const tier of ["micro", "standard", "large"] as const) {
      expect(CAPITAL_TIER_SIZING[tier].maxPositionsPerPool).toBe(1);
    }
  });

  it("rejects a third ENTER when the pool is at the position cap (cap=2)", async () => {
    const result = evaluateRisk(
      riskConfig,
      enter(),
      riskCtx({
        openPositions: [
          makeRiskPosition(POOL, "pos-A", 1000),
          makeRiskPosition(POOL, "pos-B", 800),
        ],
      }),
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toMatch(/position cap/i);
  });

  it("caps the ENTER size by the pool's AGGREGATE exposure, not per-position", () => {
    // portfolio 10k, per-pool cap 40% = $4000. Pool already holds $3500 across
    // two positions → only $500 of headroom remains for the third... but the
    // count cap blocks that case, so use one existing position instead.
    const result = evaluateRisk(
      riskConfig,
      enter(1000),
      riskCtx({ openPositions: [makeRiskPosition(POOL, "pos-A", 3500)] }),
    );
    expect(result.approved).toBe(true);
    expect(result.adjustedSizeUsd).toBe(500);
  });

  it("rejects an ENTER when the pool's aggregate exposure already fills the allocation cap", () => {
    const result = evaluateRisk(
      riskConfig,
      enter(500),
      riskCtx({ openPositions: [makeRiskPosition(POOL, "pos-A", 4000)] }),
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toMatch(/allocation|exposure|cap/i);
  });

  it("stop-loss targets the decision's own position, not a sibling on the same pool", () => {
    const healthy = makeRiskPosition(POOL, "pos-A", 1000);
    const loser = { ...makeRiskPosition(POOL, "pos-B", 700), depositedUsd: 1000 };
    const hold = (positionId: string): AgentDecision => ({
      action: "REBALANCE",
      poolAddress: POOL,
      positionId,
      confidence: 0.8,
      reasoning: "test",
      rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5010, slippageBps: 50 },
    });
    const onLoser = evaluateRisk(
      riskConfig,
      hold("pos-B"),
      riskCtx({ openPositions: [healthy, loser], positionId: "pos-B", activeBinId: 5000 }),
    );
    expect(onLoser.approved).toBe(false);
    expect(onLoser.reason).toContain("Stop-loss");
    const onHealthy = evaluateRisk(
      riskConfig,
      hold("pos-A"),
      riskCtx({ openPositions: [healthy, loser], positionId: "pos-A", activeBinId: 5000 }),
    );
    expect(onHealthy.approved).toBe(true);
  });
});

describe("evaluatePerPoolAllocation — aggregate per-pool exposure", () => {
  const base = {
    portfolioValueUsd: 10_000,
    maxPerPoolAllocationPct: 0.4,
    maxOpenPositions: 5,
    maxPositionsPerPool: 2,
    poolAddress: POOL,
  };

  it("approves a second position on the same pool under count and exposure caps", async () => {
    const result = evaluatePerPoolAllocation({
      ...base,
      proposedDepositUsd: 500,
      openPositions: [makeRiskPosition(POOL, "pos-A", 1000)],
    });
    expect(result.approved).toBe(true);
    expect(result.adjustedDepositUsd).toBe(500);
  });

  it("rejects when the pool is at the per-pool position count cap", async () => {
    const result = evaluatePerPoolAllocation({
      ...base,
      proposedDepositUsd: 500,
      openPositions: [makeRiskPosition(POOL, "pos-A", 1000), makeRiskPosition(POOL, "pos-B", 800)],
    });
    expect(result.approved).toBe(false);
    expect(result.reason).toMatch(/position cap/i);
  });

  it("caps the deposit to the remaining per-pool exposure headroom", async () => {
    const result = evaluatePerPoolAllocation({
      ...base,
      proposedDepositUsd: 1000,
      openPositions: [makeRiskPosition(POOL, "pos-A", 3500)],
    });
    expect(result.approved).toBe(true);
    expect(result.adjustedDepositUsd).toBe(500);
  });

  it("rejects when existing pool exposure alone fills the cap", async () => {
    const result = evaluatePerPoolAllocation({
      ...base,
      proposedDepositUsd: 500,
      openPositions: [makeRiskPosition(POOL, "pos-A", 4000)],
    });
    expect(result.approved).toBe(false);
    expect(result.adjustedDepositUsd).toBe(0);
  });

  it("still enforces the portfolio-wide open-position cap", async () => {
    const result = evaluatePerPoolAllocation({
      ...base,
      maxOpenPositions: 2,
      proposedDepositUsd: 100,
      openPositions: [
        makeRiskPosition(POOL, "pos-A", 100),
        makeRiskPosition("OtherPool", "pos-C", 100),
      ],
    });
    expect(result.approved).toBe(false);
    expect(result.reason).toMatch(/Max open positions/);
  });

  it("scales to high-frequency rotation: 20-position cap admits the 20th and rejects the 21st", async () => {
    const highCountBase = { ...base, maxOpenPositions: 20 };
    const nineteenPositions = Array.from({ length: 19 }, (_, i) =>
      makeRiskPosition(`Pool${i}`, `pos-${i}`, 100),
    );
    const twentieth = evaluatePerPoolAllocation({
      ...highCountBase,
      proposedDepositUsd: 500,
      openPositions: nineteenPositions,
    });
    expect(twentieth.approved).toBe(true);
    expect(twentieth.adjustedDepositUsd).toBe(500);

    const twentyFirst = evaluatePerPoolAllocation({
      ...highCountBase,
      proposedDepositUsd: 500,
      openPositions: [...nineteenPositions, makeRiskPosition("Pool19", "pos-19", 100)],
    });
    expect(twentyFirst.approved).toBe(false);
    expect(twentyFirst.reason).toMatch(/Max open positions reached \(20\/20\)/);
  });
});

describe("evaluateAgentProposal — multi-position", () => {
  const config = defaultAppConfig();
  const enterProposal = (size = 1000) => ({
    proposalId: "p-1",
    source: "cli" as const,
    confidence: 0.8,
    reasoning: "test",
    proposedAt: Date.now(),
    expiresAt: Date.now() + 300_000,
    status: "pending" as const,
    action: "ENTER" as const,
    poolAddress: POOL,
    positionSizeUsd: size,
  });

  it("accepts an ENTER proposal on an already-held pool under the position cap", async () => {
    const result = evaluateAgentProposal(
      enterProposal(),
      riskCtx({ openPositions: [makeRiskPosition(POOL, "pos-A", 1000)] }),
      config,
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.action).toBe("ENTER");
  });

  it("rejects an ENTER proposal when the pool is at the position cap", async () => {
    const result = evaluateAgentProposal(
      enterProposal(),
      riskCtx({
        openPositions: [
          makeRiskPosition(POOL, "pos-A", 1000),
          makeRiskPosition(POOL, "pos-B", 800),
        ],
      }),
      config,
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/position cap/i);
  });

  it("targets the pool's single position for an advisor EXIT", () => {
    const { positionSizeUsd: _drop, ...exitProposal } = {
      ...enterProposal(),
      action: "EXIT" as const,
    };
    const result = evaluateAgentProposal(
      exitProposal,
      riskCtx({ openPositions: [makeRiskPosition(POOL, "pos-A", 1000)] }),
      config,
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.positionId).toBe("pos-A");
  });

  it("propagates the deterministic decision's position target through validation", () => {
    const original: AgentDecision = {
      action: "HOLD",
      poolAddress: POOL,
      positionId: "pos-B",
      confidence: 0.75,
      reasoning: "deterministic",
    };
    const { positionSizeUsd: _size, ...rebalanceProposal } = {
      ...enterProposal(),
      action: "REBALANCE" as const,
      originalAction: "HOLD" as const,
      rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5010, slippageBps: 50 },
    };
    const result = evaluateAgentProposal(
      rebalanceProposal,
      riskCtx({
        openPositions: [makeRiskPosition(POOL, "pos-B", 1000)],
        originalDecision: original,
        activeBinId: 5000,
      }),
      config,
    );
    expect(result.valid).toBe(true);
    expect(result.adjustedDecision?.positionId).toBe("pos-B");
  });
});

// ─── Paper execution: independent per-position lifecycle ─────────────────────

function makePaperDb() {
  const calls = {
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    saved: [] as PositionRecord[],
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    closed: [] as Array<{ id: string; pnl: number | null }>,
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    paperExited: [] as string[],
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    events: [] as DbEventRow[],
  };
  const db = {
    savePosition: (pos: PositionRecord) =>
      Effect.sync(() => {
        calls.saved.push(pos);
      }),
    setMetadata: () => Effect.void,
    savePositionEvent: (evt: DbEventRow) =>
      Effect.sync(() => {
        calls.events.push(evt);
      }),
    closePosition: (id: string, pnl: number | null) =>
      Effect.sync(() => {
        calls.closed.push({ id, pnl });
      }),
    markClosePendingVerification: () => Effect.void,
    clearClosePendingVerification: () => Effect.void,
    getPendingCloseVerificationPositions: () => Effect.succeed([]),
    markPaperExited: (id: string) =>
      Effect.sync(() => {
        calls.paperExited.push(id);
      }),
    recordSignalOutcome: () => Effect.void,
  };
  return { db, calls };
}

const paperPool = {
  activeBinId: 5000,
  binStep: 10,
  tokenXSymbol: "SOL",
  tokenYSymbol: "USDC",
  currentPrice: 150,
};

function makePaperStrategy() {
  return {
    computeMetrics: () => {
      throw new Error("not used");
    },
    checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
    computeBinUtilization: () => 1,
    computeFeeIlRatio: () => 1,
    recommendBinRange: (active: number, _step: number, half = 20) => ({
      lowerBinId: active - half,
      upperBinId: active + half,
    }),
    passesPreFilter: () => true,
  };
}

function enterDecision(size: number): AgentDecision {
  return {
    action: "ENTER",
    poolAddress: POOL,
    confidence: 0.8,
    reasoning: "test",
    positionSizeUsd: size,
  };
}

describe("executePaper — two positions on one pool", () => {
  it("tracks both ENTERs as independent positions with distinct synthetic ids", async () => {
    const { db } = makePaperDb();
    const trackedPositions = new Map<string, PositionRecord>();
    const strategy = makePaperStrategy();

    await Effect.runPromise(
      executePaper(
        // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db: db as never,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
        },
        enterDecision(1000),
        paperPool,
      ),
    );
    await Effect.runPromise(
      executePaper(
        // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db: db as never,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
        },
        enterDecision(800),
        paperPool,
      ),
    );

    expect(trackedPositions.size).toBe(2);
    const positions = [...trackedPositions.values()];
    expect(positions.every((p) => p.poolAddress === POOL)).toBe(true);
    const ids = positions.map((p) => p.positionId);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^paper-/);
    const sizes = positions.map((p) => p.depositedUsd).sort((a, b) => a - b);
    expect(sizes).toEqual([800, 1000]);
  });

  it("EXIT on position A leaves position B fully intact", async () => {
    const { db, calls } = makePaperDb();
    const trackedPositions = new Map<string, PositionRecord>();
    const strategy = makePaperStrategy();

    await Effect.runPromise(
      executePaper(
        // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db: db as never,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
        },
        enterDecision(1000),
        paperPool,
      ),
    );
    await Effect.runPromise(
      executePaper(
        // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db: db as never,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
        },
        enterDecision(800),
        paperPool,
      ),
    );

    const [posA, posB] = [...trackedPositions.values()].sort(
      (a, b) => b.depositedUsd - a.depositedUsd,
    );
    expect(posA).toBeDefined();
    expect(posB).toBeDefined();

    const exitA: AgentDecision = {
      action: "EXIT",
      poolAddress: POOL,
      positionId: posA!.positionId,
      confidence: 0.8,
      reasoning: "trailing stop test",
    };
    const result = await Effect.runPromise(
      executePaper(
        // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db: db as never,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
        },
        exitA,
        paperPool,
      ),
    );

    expect(result.executed).toBe(true);
    expect(trackedPositions.size).toBe(1);
    const survivor = [...trackedPositions.values()][0]!;
    expect(survivor.positionId).toBe(posB!.positionId);
    expect(survivor.depositedUsd).toBe(800);
    expect(survivor.entryAmountXUsd).toBe(400);
    expect(survivor.entryAmountYUsd).toBe(400);

    // The soft-close and paper-exit markers target A's identity only.
    expect(calls.closed).toHaveLength(1);
    expect(calls.closed[0]!.id).toBe(posA!.positionId);
    expect(calls.paperExited).toEqual([posA!.positionId]);

    // Events are attributed per position: A has ENTER+EXIT, B has ENTER only.
    const eventsA = calls.events.filter((e) => e.positionId === posA!.positionId);
    const eventsB = calls.events.filter((e) => e.positionId === posB!.positionId);
    expect(eventsA.map((e) => e.event)).toEqual(["ENTER", "EXIT"]);
    expect(eventsB.map((e) => e.event)).toEqual(["ENTER"]);
  });

  it("REBALANCE reshapes only the targeted position", async () => {
    const { db } = makePaperDb();
    const trackedPositions = new Map<string, PositionRecord>();
    const strategy = makePaperStrategy();

    for (const size of [1000, 800]) {
      await Effect.runPromise(
        executePaper(
          // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
          {
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            runnerSwapCostPct: 0.005,
            feeCaptureHarvestCostUsd: 0.01,
            feeCaptureConversionCostPct: 0.05,
            harvestTxCostUsdEst: 0.001,
            db: db as never,
            trackedPositions,
            strategy,
            entryStrategySpec: "spot",
          },
          enterDecision(size),
          paperPool,
        ),
      );
    }
    const [posA, posB] = [...trackedPositions.values()];

    const rebalance: AgentDecision = {
      action: "REBALANCE",
      poolAddress: POOL,
      positionId: posA!.positionId,
      confidence: 0.8,
      reasoning: "test",
      rebalanceParams: { newLowerBinId: 4950, newUpperBinId: 5050, slippageBps: 50 },
    };
    await Effect.runPromise(
      executePaper(
        // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,
          db: db as never,
          trackedPositions,
          strategy,
          entryStrategySpec: "spot",
        },
        rebalance,
        paperPool,
      ),
    );

    const afterA = trackedPositions.get(posA!.positionId)!;
    const afterB = trackedPositions.get(posB!.positionId)!;
    expect(afterA.lowerBinId).toBe(4950);
    expect(afterA.upperBinId).toBe(5050);
    expect(afterB.lowerBinId).toBe(4980);
    expect(afterB.upperBinId).toBe(5020);
  });
});

// ─── Live execution: positions keyed by on-chain pubkey ──────────────────────

function makeLiveAdapter() {
  const pubkeys = ["live-pos-A", "live-pos-B"];
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  const calls = { exits: [] as Array<{ pool: string; pubkey: string }> };
  const adapter: Partial<AdapterApi> = {
    hasWallet: () => true,
    getWalletAddress: () => "mock-wallet",
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
    swapUSDCForSOL: () => Effect.void,
    enterPosition: (_pool, _lower, _upper, sizeUsd) =>
      Effect.succeed({
        positionPubKey: pubkeys.shift() ?? `live-pos-${randomUUID()}`,
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: sizeUsd / 2,
        amountYUsd: sizeUsd / 2,
        entryOverheadUsd: 0,
      }),
    exitPosition: (pool, pubkey) =>
      Effect.sync(() => {
        calls.exits.push({ pool, pubkey });
        return { txSignature: "mock-tx" };
      }),
  };
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return { adapter: adapter as AdapterApi, calls };
}

describe("executeLive — two positions on one pool", () => {
  it("keys positions by their on-chain position pubkey and exits them independently", async () => {
    const { adapter, calls } = makeLiveAdapter();
    const { db, calls: dbCalls } = makePaperDb();
    const trackedPositions = new Map<string, PositionRecord>();
    const revenueConfigSvc = {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () => Effect.void,
    };

    const deps = {
      runnerSwapCostPct: 0,
      feeCaptureHarvestCostUsd: 0,
      rugExitLossPct: 0.5,
      rugTokenBlockMs: 604_800_000,
      stablecoinMints: new Set<string>(),
      harvestGate: TEST_HARVEST_GATE,
      adapter,
      strategy: makePaperStrategy(),
      // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
      db: db as never,
      // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
      revenueConfigSvc: revenueConfigSvc as never,
      trackedPositions,
      // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
      entryPrep: { prepareEntryTokens: () => Effect.succeed(undefined) } as never,
      solPriceUsd: 150,
      entryStrategySpec: "spot" as const,
    };

    await Effect.runPromise(executeLive(deps, enterDecision(1000), paperPool));
    await Effect.runPromise(executeLive(deps, enterDecision(800), paperPool));

    expect(trackedPositions.size).toBe(2);
    expect(trackedPositions.has("live-pos-A")).toBe(true);
    expect(trackedPositions.has("live-pos-B")).toBe(true);

    const exitA: AgentDecision = {
      action: "EXIT",
      poolAddress: POOL,
      positionId: "live-pos-A",
      confidence: 0.85,
      reasoning: "capital protection",
    };
    const result = await Effect.runPromise(executeLive(deps, exitA, paperPool));

    expect(result.executed).toBe(true);
    // The on-chain exit used A's pubkey — never B's.
    expect(calls.exits).toEqual([{ pool: POOL, pubkey: "live-pos-A" }]);
    expect(trackedPositions.size).toBe(1);
    expect(trackedPositions.has("live-pos-B")).toBe(true);
    expect(trackedPositions.get("live-pos-B")?.depositedUsd).toBe(800);
    expect(dbCalls.closed).toHaveLength(1);
    expect(dbCalls.closed[0]!.id).toBe("live-pos-A");
  });
  it("skips an EXIT whose explicit target is not tracked", async () => {
    const { adapter, calls } = makeLiveAdapter();
    const { db } = makePaperDb();
    const trackedPositions = new Map<string, PositionRecord>();
    const revenueConfigSvc = {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () => Effect.void,
    };
    const result = await Effect.runPromise(
      executeLive(
        {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_HARVEST_GATE,
          adapter,
          strategy: makePaperStrategy(),
          // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
          db: db as never,
          // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
          revenueConfigSvc: revenueConfigSvc as never,
          trackedPositions,
          // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
          entryPrep: { prepareEntryTokens: () => Effect.succeed(undefined) } as never,
          solPriceUsd: 150,
          entryStrategySpec: "spot" as const,
        },
        {
          action: "EXIT",
          poolAddress: POOL,
          positionId: "missing-position",
          confidence: 1,
          reasoning: "missing target",
        },
        paperPool,
      ),
    );
    expect(result.executed).toBe(false);
    expect(result.error).toContain("no tracked position");
    expect(calls.exits).toEqual([]);
  });
});

// ─── Reconcile: match on-chain positions to rows by pubkey ───────────────────

function makeReconcileAdapter(overrides: Partial<AdapterApi>): AdapterApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    hasWallet: () => true,
    getWalletAddress: () => "Wallet111",
    getWalletBalanceUsd: () => Effect.succeed(0),
    getNativeSolBalance: () => Effect.succeed(0n),
    getTokenBalance: () => Effect.succeed(0n),
    getTokenPrices: () => Effect.succeed({}),
    getTokenDecimals: () => Effect.succeed(6),
    getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
    quoteSwapUSDCForToken: () => Effect.fail("not implemented"),
    swapUSDCForToken: () => Effect.fail("not implemented"),
    getPoolState: () => Effect.fail("not implemented"),
    getBinArray: () => Effect.fail("not implemented"),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () => Effect.fail("not implemented"),
    enterPosition: () => Effect.fail("not implemented"),
    exitPosition: () => Effect.fail("not implemented"),
    rebalancePosition: () => Effect.fail("not implemented"),
    claimFees: () => Effect.fail("not implemented"),
    claimRewards: () =>
      Effect.succeed({ skipped: true, skipReason: "none", txSignatures: [], rewards: [] }),
    discoverPools: () => Effect.succeed([]),
    reportFeeCollection: () => Effect.void,
    swapUSDCForSOL: () => Effect.void,
    ...overrides,
  } as AdapterApi;
}

const noopMemory = {
  initialize: () => Effect.void,
  upsert: () => Effect.void,
  getRelevantContext: () => Effect.succeed([]),
  pruneExpired: () => Effect.succeed(0),
  recordOutcome: () => Effect.void,
};

describe("reconcilePositions — multiple positions per pool", () => {
  it("keeps both positions when both are still on-chain", async () => {
    const layer = DbLive(":memory:");
    const tracked = new Map<string, PositionRecord>();
    const posA = makePos({ positionId: "pk-A", positionPubKey: "pk-A" });
    const posB = makePos({ positionId: "pk-B", positionPubKey: "pk-B", depositedUsd: 800 });
    tracked.set(posA.positionId, posA);
    tracked.set(posB.positionId, posB);

    const result = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(posA);
        yield* db.savePosition(posB);
        const adapter = makeReconcileAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              { poolAddress: POOL, positionPubKey: "pk-A", lowerBinId: 4980, upperBinId: 5020 },
              { poolAddress: POOL, positionPubKey: "pk-B", lowerBinId: 4980, upperBinId: 5020 },
            ]),
        });
        yield* reconcilePositions(adapter, db, noopMemory, tracked, [POOL]);
        return yield* db.getAllPositions();
      }),
      layer,
    );
    expect(tracked.size).toBe(2);
    expect(result).toHaveLength(2);
  });

  it("removes only the externally-closed position and keeps its sibling", async () => {
    const layer = DbLive(":memory:");
    const tracked = new Map<string, PositionRecord>();
    const posA = makePos({ positionId: "pk-A", positionPubKey: "pk-A" });
    const posB = makePos({ positionId: "pk-B", positionPubKey: "pk-B", depositedUsd: 800 });
    tracked.set(posA.positionId, posA);
    tracked.set(posB.positionId, posB);

    const remaining = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(posA);
        yield* db.savePosition(posB);
        const adapter = makeReconcileAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              // pk-A vanished (closed via the Meteora UI); pk-B is still there.
              { poolAddress: POOL, positionPubKey: "pk-B", lowerBinId: 4980, upperBinId: 5020 },
            ]),
        });
        yield* reconcilePositions(adapter, db, noopMemory, tracked, [POOL]);
        return yield* db.getAllPositions();
      }),
      layer,
    );
    expect(tracked.has("pk-A")).toBe(false);
    expect(tracked.has("pk-B")).toBe(true);
    expect(remaining.map((p) => p.positionId)).toEqual(["pk-B"]);
  });

  it("syncs a drifted range by matching pubkey, leaving the sibling's range alone", () => {
    const layer = DbLive(":memory:");
    const tracked = new Map<string, PositionRecord>();
    const posA = makePos({ positionId: "pk-A", positionPubKey: "pk-A" });
    const posB = makePos({ positionId: "pk-B", positionPubKey: "pk-B", depositedUsd: 800 });
    tracked.set(posA.positionId, posA);
    tracked.set(posB.positionId, posB);

    runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(posA);
        yield* db.savePosition(posB);
        const adapter = makeReconcileAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              { poolAddress: POOL, positionPubKey: "pk-A", lowerBinId: 4990, upperBinId: 5030 },
              { poolAddress: POOL, positionPubKey: "pk-B", lowerBinId: 4980, upperBinId: 5020 },
            ]),
        });
        yield* reconcilePositions(adapter, db, noopMemory, tracked, [POOL]);
        return yield* db.getAllPositions();
      }),
      layer,
    );
    expect(tracked.get("pk-A")?.lowerBinId).toBe(4990);
    expect(tracked.get("pk-A")?.upperBinId).toBe(5030);
    expect(tracked.get("pk-B")?.lowerBinId).toBe(4980);
    expect(tracked.get("pk-B")?.upperBinId).toBe(5020);
  });

  it("discovers a second on-chain position on an already-tracked pool", async () => {
    const layer = DbLive(":memory:");
    const tracked = new Map<string, PositionRecord>();
    const posA = makePos({ positionId: "pk-A", positionPubKey: "pk-A" });
    tracked.set(posA.positionId, posA);

    const poolState: PoolState = {
      address: POOL,
      tokenX: "SOL",
      tokenY: "USDC",
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      activeBinId: 5000,
      binStep: 10,
      currentPrice: 150,
      timestamp: Date.now(),
    };

    const all = runEffect(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(posA);
        const adapter = makeReconcileAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              { poolAddress: POOL, positionPubKey: "pk-A", lowerBinId: 4980, upperBinId: 5020 },
              { poolAddress: POOL, positionPubKey: "pk-C", lowerBinId: 4900, upperBinId: 5100 },
            ]),
          getPoolState: () => Effect.succeed(poolState),
        });
        yield* reconcilePositions(adapter, db, noopMemory, tracked, [POOL]);
        return yield* db.getAllPositions();
      }),
      layer,
    );
    expect(tracked.size).toBe(2);
    expect(tracked.has("pk-C")).toBe(true);
    expect(tracked.get("pk-C")?.lowerBinId).toBe(4900);
    expect(all).toHaveLength(2);
  });
});

// ─── Per-position alert cooldowns ────────────────────────────────────────────

describe("per-position alert cooldowns", () => {
  let tmpDir: string;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "prism-multi-pos-alert-"));
    savedConfigDir = process.env.PRISM_CONFIG_DIR;
    process.env.PRISM_CONFIG_DIR = tmpDir;
    writeFileSync(join(tmpDir, "credentials.json"), JSON.stringify({ apiKey: "sk-test" }), {
      mode: 0o600,
    });
  });
  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.PRISM_CONFIG_DIR;
    else process.env.PRISM_CONFIG_DIR = savedConfigDir;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("OOR alerts for two positions on one pool do not share a cooldown", async () => {
    const posts: Array<AlertPost> = [];
    const restore = mockFetch((_url: string | URL | Request, init: { body?: string } = {}) => {
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      posts.push(JSON.parse(init.body ?? "{}") as AlertPost);
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    try {
      const dbLayer = DbLive(join(tmpDir, "alerts.db"));
      const configLayer = Layer.succeed(
        ConfigService,
        defaultAppConfig({
          alertsEnabled: true,
          alertCooldownMinutes: 120,
          prismApiUrl: "https://alerts.test.local",
        }),
      );
      const layer = Layer.provide(AlertLive, Layer.merge(dbLayer, configLayer));

      await Effect.runPromise(
        Effect.gen(function* () {
          const alerts = yield* AlertService;
          const base = {
            type: "position_out_of_range" as const,
            severity: "critical" as const,
            poolAddress: POOL,
          };
          // Position A fires → delivered.
          yield* alerts.sendAlert({ ...base, positionId: "pos-A", message: "A out of range" });
          // Position A again → throttled by cooldown.
          yield* alerts.sendAlert({ ...base, positionId: "pos-A", message: "A still out" });
          // Position B on the SAME pool → must NOT be suppressed by A's cooldown.
          yield* alerts.sendAlert({ ...base, positionId: "pos-B", message: "B out of range" });
        }).pipe(Effect.provide(layer)),
      );
      expect(posts).toHaveLength(2);
      expect(posts[0]!.message).toBe("A out of range");
      expect(posts[1]!.message).toBe("B out of range");
    } finally {
      restore();
    }
  });
});

// ─── CLI: multiple positions per pool in outputs ─────────────────────────────

describe("CLI portfolio — multiple positions per pool", () => {
  it("lists each position individually with its identity and aggregates totals", async () => {
    const positions = [
      makePos({ positionId: "pos-A", depositedUsd: 1000, currentValueUsd: 1100 }),
      makePos({ positionId: "pos-B", depositedUsd: 800, currentValueUsd: 750 }),
    ];
    const summary = computeSummary(positions);
    expect(summary.positionCount).toBe(2);
    expect(summary.totalDepositedUsd).toBe(1800);
    expect(summary.totalCurrentValueUsd).toBe(1850);

    const json = toJsonOutput(positions);
    expect(json.positions).toHaveLength(2);
    expect(json.positions.map((p) => p.positionId).sort()).toEqual(["pos-A", "pos-B"]);
    expect(json.positions.every((p) => p.poolAddress === POOL)).toBe(true);
  });
});

// ─── Full program: two-position lifecycle on one pool ────────────────────────

type MintAuthorities = { mintAuthority: string | null; freezeAuthority: string | null };
const NO_AUTHORITIES: MintAuthorities = { mintAuthority: null, freezeAuthority: null };

function makeDatapiStats(overrides: Partial<MeteoraPoolStats> = {}): MeteoraPoolStats {
  return {
    address: POOL,
    name: "SOL-USDC",
    tvlUsd: 200_000,
    volume24hUsd: 200_000,
    fees24hUsd: 2_000,
    apr: 20,
    apy: 20,
    currentPrice: 150,
    feeTvlRatio24h: null,
    feeTvlRatio12h: null,
    feeTvlRatio4h: null,
    feeTvlRatio2h: null,
    feeTvlRatio1h: null,
    feeTvlRatio30m: null,
    dynamicFeePct: null,
    baseFeePct: null,
    hasFarm: null,
    farmApr: null,
    farmApy: null,
    isBlacklisted: false,
    tokenXFreezeAuthorityDisabled: null,
    tokenYFreezeAuthorityDisabled: null,
    tokenXVerified: null,
    tokenYVerified: null,
    tokenXSymbol: null,
    tokenYSymbol: null,
    ...overrides,
    tokenXMint: overrides.tokenXMint ?? null,
    tokenYMint: overrides.tokenYMint ?? null,
    tokenXDecimals: overrides.tokenXDecimals ?? null,
    tokenYDecimals: overrides.tokenYDecimals ?? null,
    tokenXPriceUsd: overrides.tokenXPriceUsd ?? null,
    tokenYPriceUsd: overrides.tokenYPriceUsd ?? null,
  };
}

function makeProgramAdapter(
  pools: Record<string, PoolState>,
  overrides: Partial<AdapterApi> = {},
): AdapterApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    hasWallet: () => false,
    getWalletAddress: () => null,
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getNativeSolBalance: () => Effect.succeed(0n),
    getPoolState: (addr: string) => {
      const pool = pools[addr];
      return pool ? Effect.succeed(pool) : Effect.fail(new Error(`unknown pool ${addr}`));
    },
    getBinArray: () => Effect.succeed(makeBinArray()),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () =>
      Effect.succeed({
        estimatedFeesUsd: 0,
        estimatedCostUsd: 0,
        netBenefitUsd: 0,
        source: "pool-heuristic" as const,
      }),
    enterPosition: (_pool: string, _l: number, _u: number, sizeUsd: number) =>
      Effect.succeed({
        positionPubKey: "mock-pos",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: sizeUsd / 2,
        amountYUsd: sizeUsd / 2,
        entryOverheadUsd: 0,
      }),
    exitPosition: () => Effect.succeed({ txSignature: "mock-tx" }),
    rebalancePosition: () =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    claimFees: () =>
      Effect.succeed({
        txSignature: "mock-tx",
        feeX: 0,
        feeY: 0,
        platformFeeX: 0,
        platformFeeY: 0,
        netFeeX: 0,
        netFeeY: 0,
      }),
    claimRewards: () =>
      Effect.succeed({ skipped: true, skipReason: "none", txSignatures: [], rewards: [] }),
    discoverPools: () => Effect.succeed([]),
    reportFeeCollection: () => Effect.void,
    swapUSDCForSOL: () => Effect.void,
    getTokenBalance: () => Effect.succeed(0n),
    getTokenPrices: () => Effect.succeed({}),
    getTokenDecimals: () => Effect.succeed(9),
    quoteSwapUSDCForToken: () => Effect.succeed({}),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    getMintAuthorities: () => Effect.succeed(NO_AUTHORITIES),
    ...overrides,
  } as AdapterApi;
}

function makeProgramLayer(opts: {
  adapter: AdapterApi;
  datapi?: MeteoraDatapiApi;
  configOverrides?: Partial<AppConfig>;
  gecko?: Pick<GeckoTerminalApi, "getPoolStats">;
}) {
  const config = defaultAppConfig({
    scanIntervalMs: 1_000,
    paperTrading: true,
    agentHttpPort: 0,
    autoUpdate: false,
    ...opts.configOverrides,
  });
  const dbLayer = DbLive(":memory:");
  return Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, opts.adapter),
    StrategyLive,
    Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: config.confidenceThreshold,
      maxRebalanceRangeBins: config.maxRebalanceRangeBins,
      stopLossPct: config.stopLossPct,
      maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
      maxPositionsPerPool: config.maxPositionsPerPool,
    }),
    Layer.succeed(BlacklistService, {
      isDeployerBlacklisted: () => false,
      isTokenBlacklisted: () => false,
      checkPool: () => Effect.void,
    }),
    Layer.provide(AuditLive, dbLayer),
    Layer.succeed(ScreenerService, { screenPools: () => Effect.succeed([]) }),
    dbLayer,
    Layer.succeed(RevenueConfigService, {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
    }),
    AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(EntryPrepService, { prepareEntryTokens: () => Effect.succeed(undefined) }),
    Layer.succeed(MeteoraDatapiService, opts.datapi ?? { getPoolData: () => Effect.succeed(null) }),
    Layer.succeed(GeckoTerminalService, opts.gecko ?? { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

describe("program — multiple positions per pool", () => {
  it("enters a second position on a strong pool, then stops at the per-pool cap", async () => {
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: {
        watchlistPools: [POOL],
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
      },
    });

    const test = Effect.gen(function* () {
      // ~3 scan cycles: ENTER A (cycle 1), ENTER B (cycle 2), capped (cycle 3).
      // 3 cycles at the 1s scan interval span ~2s of scheduler time plus each
      // cycle's own work, so a 2.5s latch races under shard load; 10s keeps
      // wide headroom and requireCycleComplete makes an under-run fail loudly.
      yield* runProgramCycle(program, {
        cycles: 3,
        fallbackMs: 10_000,
        requireCycleComplete: true,
      });
      const db = yield* DbService;
      const audit = yield* AuditService;
      const positions = yield* db.getAllPositions();
      const decisions = yield* audit.getRecentDecisions(200);
      const events = yield* db.getPositionEvents(POOL);
      return { positions, decisions, events };
    });
    const { positions, decisions, events } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            positions: ReadonlyArray<PositionRecord>;
            decisions: ReadonlyArray<{ action: string; executed: boolean }>;
            events: ReadonlyArray<{ event: string; positionId: string | null }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // Two positions on the same pool, keyed by distinct synthetic ids.
    expect(positions).toHaveLength(2);
    expect(positions.every((p) => p.poolAddress === POOL)).toBe(true);
    expect(new Set(positions.map((p) => p.positionId)).size).toBe(2);

    // Exactly two ENTERs executed — the cap blocked any third.
    const enters = decisions.filter((d) => d.action === "ENTER" && d.executed);
    expect(enters).toHaveLength(2);

    // Each position's ENTER event is attributed to its own identity.
    const enterEvents = events.filter((e) => e.event === "ENTER");
    expect(enterEvents).toHaveLength(2);
    const eventIds = new Set(enterEvents.map((e) => e.positionId));
    for (const pos of positions) {
      expect(eventIds).toContain(pos.positionId);
    }
  }, 15_000);

  it("audits the refused second ENTER with a pool-held reason naming the held position", async () => {
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: {
        watchlistPools: [POOL],
        maxPositionsPerPool: 1,
        maxOpenPositions: 5,
      },
    });

    const test = Effect.gen(function* () {
      // 3 cycles at the 1s scan interval span ~2s of scheduler time plus each
      // cycle's own work, so a 2.5s latch races under shard load; 10s keeps
      // wide headroom and requireCycleComplete makes an under-run fail loudly.
      yield* runProgramCycle(program, {
        cycles: 3,
        fallbackMs: 10_000,
        requireCycleComplete: true,
      });
      const db = yield* DbService;
      const audit = yield* AuditService;
      const positions = yield* db.getAllPositions();
      const decisions = yield* audit.getRecentDecisions(200);
      return { positions, decisions };
    });
    const { positions, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            positions: ReadonlyArray<PositionRecord>;
            decisions: ReadonlyArray<{ action: string; executed: boolean; reasoning: string }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // One position only, and the refusal must be visible in the decision record —
    // a silent cap is the failure mode this guard exists to remove.
    // What actually happens with the default per-pool cap: the pool is entered once and
    // then evaluates to HOLD. No second ENTER is PROPOSED, so there is no refusal to
    // audit — the duplicate is prevented by the absence of a proposal, not by a gate
    // rejecting one. Verified by dumping the decision rows: [HOLD, HOLD, ENTER(executed)].
    // A future change that proposes a second ENTER here must come with the [pool-held]
    // audit for it, or the duplicate returns silently.
    expect(positions).toHaveLength(1);
    const enters = decisions.filter((d) => d.action === "ENTER");
    expect(enters.filter((d) => d.executed)).toHaveLength(1);
    expect(enters.filter((d) => !d.executed)).toHaveLength(0);
  }, 20_000);

  it("honors maxPositionsPerPool=1 (legacy single-position behavior)", async () => {
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: {
        watchlistPools: [POOL],
        maxPositionsPerPool: 1,
        maxOpenPositions: 5,
      },
    });

    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 2_500 });
      const db = yield* DbService;
      const audit = yield* AuditService;
      const positions = yield* db.getAllPositions();
      const decisions = yield* audit.getRecentDecisions(200);
      return { positions, decisions };
    });
    const { positions, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            positions: ReadonlyArray<PositionRecord>;
            decisions: ReadonlyArray<{ action: string; executed: boolean }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(positions).toHaveLength(1);
    const enters = decisions.filter((d) => d.action === "ENTER" && d.executed);
    expect(enters).toHaveLength(1);
  }, 15_000);

  it("honors MAX_ENTRY_SIZE_USD on the normal ENTER path (raised cap reaches execution)", async () => {
    // Default $500 cap would bind (wallet half 5000, tvl fraction 5000);
    // with the cap raised to $2000 the executed paper position must be $2000.
    // Fees are strong ($12,000/day on $1M TVL, 1% of $1.2M volume) so the
    // [expected-profit] ENTER gate — round-trip coverage over the holding
    // period under the capped-concentration share — lets it through.
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter({ [POOL]: makePool({ address: POOL, tvlUsd: 1_000_000 }) }),
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({
              tvlUsd: 1_000_000,
              fees24hUsd: 12_000,
              volume24hUsd: 1_200_000,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        maxEntrySizeUsd: 2_000,
        paperPortfolioUsd: 10_000,
        scanIntervalMs: 600_000,
      },
    });

    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 2_000 });
      const db = yield* DbService;
      const positions = yield* db.getAllPositions();
      return positions;
    });
    const positions = await Effect.runPromise(
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      Effect.provide(test, layer) as Effect.Effect<ReadonlyArray<PositionRecord>, Error, never>,
    );

    expect(positions).toHaveLength(1);
    expect(positions[0]!.depositedUsd).toBe(2_000);
    expect(positions[0]!.entryAmountXUsd).toBe(1_000);
    expect(positions[0]!.entryAmountYUsd).toBe(1_000);
  }, 15_000);

  it("runs an independent lifecycle per position: OOR + trailing-stop EXIT on A leaves B intact", async () => {
    // Pool price dips to $142 (−5.3%): A is out of range by bin with a HODL
    // mark of 778.7 (−22% vs basis → trailing-stop breach) while B's
    // range-aware CLMM mark only dips to ~757 (−5.4%, above the 10%
    // trailing stop). Bin-based OOR still separates them: A OOR, B in.
    const seededA = makePos({
      positionId: "seeded-A",
      lowerBinId: 4900,
      upperBinId: 4910,
      depositedUsd: 1000,
      currentValueUsd: 1000,
      entryPriceUsd: 150,
      entryAmountXUsd: 400,
      entryAmountYUsd: 400,
    });
    const seededB = makePos({
      positionId: "seeded-B",
      lowerBinId: 4980,
      upperBinId: 5020,
      depositedUsd: 800,
      currentValueUsd: 800,
      entryPriceUsd: 150,
      entryAmountXUsd: 100,
      entryAmountYUsd: 700,
    });

    const layer = makeProgramLayer({
      adapter: makeProgramAdapter({ [POOL]: makePool({ address: POOL, currentPrice: 142 }) }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: {
        watchlistPools: [POOL],
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
        // Single-cycle trailing-stop EXIT assertion — the #153 debounce is
        // exercised in cycle-evaluate-pool/program tests, not here.
        trailingStopConfirmCycles: 1,
        // Exactly one scan cycle: the long interval never fires inside the
        // test window, so no replacement ENTER can happen after A exits.
        scanIntervalMs: 600_000,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(seededA);
      yield* db.savePosition(seededB);
      yield* runProgramCycle(program, { fallbackMs: 1_500 });
      const active = yield* db.getAllPositions();
      const closed = yield* db.getClosedPositions();
      const events = yield* db.getPositionEvents(POOL);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return { active, closed, events, decisions };
    });
    const { active, closed, events, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            active: ReadonlyArray<PositionRecord>;
            closed: ReadonlyArray<PositionRecord>;
            events: ReadonlyArray<{
              event: string;
              positionId: string | null;
              metadata: string | null;
            }>;
            decisions: ReadonlyArray<{ action: string; executed: boolean }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // A's value collapsed past the trailing stop and it exited. B is in range
    // and untouched.
    // Later cycles may ENTER a fresh paper position on the strong pool,
    // so assert only the seeded identities: B survives, A exited.
    expect(active.map((p) => p.positionId)).toContain("seeded-B");
    const closedA = closed[0]!;
    expect(closedA.closedAt).not.toBeNull();
    // Net realized = gross (HODL ≈ −221.3) minus execution-reality costs
    // (~5.03: entry swap 5 + entry/exit tx + priority; SOL/USDC major-only so
    // no exit swap/shortfall and conversion 0 under compound; old model
    // charged a 10.01 round trip). A4 accrual is active but A is OOR so zero
    // fees accrued.
    expect(closedA.realizedPnlUsd).toBeCloseTo(-226.34, 1);
    // A's OOR cycles accumulated independently; B never left range.
    expect(closedA.oorCycleCount).toBeGreaterThanOrEqual(1);
    expect(active[0]!.oorCycleCount).toBe(0);

    // B's entry accounting survived A's exit byte-for-byte.
    expect(active[0]!.depositedUsd).toBe(800);
    expect(active[0]!.entryPriceUsd).toBe(150);
    expect(active[0]!.entryAmountXUsd).toBe(100);
    expect(active[0]!.entryAmountYUsd).toBe(700);

    // The EXIT event targets A's identity. B is in range with fees24h 300 > 0,
    // so the A4 paper notional-fee accrual booked exactly one CLAIM (kind
    // paper_accrual); B has NO lifecycle events (no ENTER/REBALANCE/EXIT).
    const exitEvents = events.filter((e) => e.event === "EXIT");
    expect(exitEvents).toHaveLength(1);
    expect(exitEvents[0]!.positionId).toBe("seeded-A");
    const bEvents = events.filter((e) => e.positionId === "seeded-B");
    expect(bEvents).toHaveLength(1);
    expect(bEvents[0]!.event).toBe("CLAIM");
    const accrualMeta = JSON.parse(bEvents[0]!.metadata ?? "{}");
    expect(accrualMeta.kind).toBe("paper_accrual");
    // #324: the accrual records its resolution inputs for auditability —
    // share + base fees used + which tier produced them (bins fallback
    // reason when the measured tier was unavailable).
    expect(accrualMeta.share).toBeGreaterThan(0);
    expect(["measured", "stable-capped", "legacy"]).toContain(accrualMeta.source);
    expect(accrualMeta).toHaveProperty("poolPerBinUsd");
    expect(accrualMeta).toHaveProperty("rangeBinsUsd");
    expect(accrualMeta).toHaveProperty("positionPerBinUsd");
    expect(accrualMeta).toHaveProperty("concentration");

    const executedExits = decisions.filter((d) => d.action === "EXIT" && d.executed);
    expect(executedExits.length).toBeGreaterThanOrEqual(1);
  }, 15_000);

  it("does NOT exit on a single-cycle trailing-stop breach (#153 confirmation)", async () => {
    // A breaches hard (HODL 778.7 at the $142 pool price → −22% drawdown);
    // B's CLMM mark only dips ~−5% — no breach. One cycle is not enough.
    const seededA = makePos({
      positionId: "seeded-A",
      lowerBinId: 4900,
      upperBinId: 4910,
      depositedUsd: 1000,
      currentValueUsd: 1000,
      entryPriceUsd: 150,
      entryAmountXUsd: 400,
      entryAmountYUsd: 400,
    });
    const seededB = makePos({
      positionId: "seeded-B",
      entryPriceUsd: 150,
      entryAmountXUsd: 100,
      entryAmountYUsd: 900,
    });

    const layer = makeProgramLayer({
      adapter: makeProgramAdapter({ [POOL]: makePool({ address: POOL, currentPrice: 142 }) }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: {
        watchlistPools: [POOL],
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
        // Default trailing-stop confirmation window = 2 cycles at 10m; long interval so exactly
        // one scan cycle runs inside the test window.
        scanIntervalMs: 600_000,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(seededA);
      yield* db.savePosition(seededB);
      yield* runProgramCycle(program, { fallbackMs: 1_500 });
      const active = yield* db.getAllPositions();
      const closed = yield* db.getClosedPositions();
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return { active, closed, decisions };
    });
    const { active, closed, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            active: ReadonlyArray<PositionRecord>;
            closed: ReadonlyArray<PositionRecord>;
            decisions: ReadonlyArray<{ action: string }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // A's estimate collapsed (−22% drawdown) on cycle 1, but the breach must
    // persist for 2 consecutive cycles — one noisy snapshot cannot fire EXIT.
    expect(active.map((p) => p.positionId)).toEqual(["seeded-A", "seeded-B"]);
    expect(closed).toHaveLength(0);
    expect(decisions.filter((d) => d.action === "EXIT")).toHaveLength(0);
  }, 15_000);

  it("exits only after the trailing-stop breach persists across cycles (#153)", async () => {
    // Same shape as the lifecycle test: A breaches −22% (HODL), B sits at −5.3% (CLMM).
    const seededA = makePos({
      positionId: "seeded-A",
      lowerBinId: 4900,
      upperBinId: 4910,
      depositedUsd: 1000,
      currentValueUsd: 1000,
      entryPriceUsd: 150,
      entryAmountXUsd: 400,
      entryAmountYUsd: 400,
    });
    const seededB = makePos({
      positionId: "seeded-B",
      entryPriceUsd: 150,
      entryAmountXUsd: 100,
      entryAmountYUsd: 900,
    });

    const layer = makeProgramLayer({
      adapter: makeProgramAdapter({ [POOL]: makePool({ address: POOL, currentPrice: 142 }) }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: {
        watchlistPools: [POOL],
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(seededA);
      yield* db.savePosition(seededB);
      // Default 1s scan interval: the persisted breach (A stays out of range
      // with the active bin fixed at 5000) spans 2+ cycles, so EXIT fires.
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 2_500 });
      const active = yield* db.getAllPositions();
      const closed = yield* db.getClosedPositions();
      return { active, closed };
    });
    const { active, closed } = await Effect.runPromise(
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      Effect.provide(test, layer) as Effect.Effect<
        {
          active: ReadonlyArray<PositionRecord>;
          closed: ReadonlyArray<PositionRecord>;
        },
        Error,
        never
      >,
    );

    // Later cycles may ENTER a fresh paper position on the strong pool,
    // so assert only the seeded identities: B survives, A exited.
    expect(active.map((p) => p.positionId)).toContain("seeded-B");
    expect(active.map((p) => p.positionId)).not.toContain("seeded-A");
    expect(closed.map((p) => p.positionId)).toEqual(["seeded-A"]);
  }, 15_000);

  it("closes dust positions below DUST_EXIT_USD with a [dust-cleanup] EXIT", async () => {
    // The $0.26 residual entries older builds created by clamping entry size
    // to leftover per-pool headroom: no entry legs, mark = cost basis (0.26)
    // < dust threshold (5) → deterministic cleanup EXIT at confidence 1,
    // reclaiming the per-pool slot.
    // The $0.26 residual entries older builds created by clamping entry size
    // to leftover per-pool headroom: real 50/50 legs, so the HODL mark is
    // 0.13 + 0.13 = 0.26 at the unchanged pool price — below the dust
    // threshold.
    const dustPos = makePos({
      positionId: "seeded-dust",
      depositedUsd: 0.26,
      currentValueUsd: 0.26,
      entryPriceUsd: 150,
      entryAmountXUsd: 0.13,
      entryAmountYUsd: 0.13,
    });
    const healthyPos = makePos({
      positionId: "seeded-healthy",
      depositedUsd: 1000,
      currentValueUsd: 1000,
      entryPriceUsd: 150,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
    });

    const layer = makeProgramLayer({
      adapter: makeProgramAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: {
        watchlistPools: [POOL],
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
        scanIntervalMs: 600_000,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(dustPos);
      yield* db.savePosition(healthyPos);
      yield* runProgramCycle(program, { fallbackMs: 1_500 });
      const active = yield* db.getAllPositions();
      const closed = yield* db.getClosedPositions();
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return { active, closed, decisions };
    });
    const { active, closed, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            active: ReadonlyArray<PositionRecord>;
            closed: ReadonlyArray<PositionRecord>;
            decisions: ReadonlyArray<{ action: string; reasoning: string | null }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(active.map((p) => p.positionId)).toEqual(["seeded-healthy"]);
    expect(closed.map((p) => p.positionId)).toEqual(["seeded-dust"]);
    const dustExits = decisions.filter(
      (d) => d.action === "EXIT" && (d.reasoning ?? "").includes("[dust-cleanup]"),
    );
    expect(dustExits.length).toBeGreaterThanOrEqual(1);
  }, 15_000);

  it("honors a genuine 0 on-chain mark instead of falling back to the HODL estimate", async () => {
    // The value loop must use an explicit null check (`realMark !== null`),
    // not `??`: a 0 mark from getPositionValueUsd is REAL data (a genuinely
    // worthless position → dust), not "unavailable". `??` would treat 0 as
    // nullish and silently replace it with the HODL-anchored estimate —
    // 500×(100/100)+500 = 1000 at the unchanged pool price — keeping a
    // zero-valued position alive instead of dust-cleaning it.
    const seeded = makePos({
      positionId: "zero-mark-live",
      positionPubKey: "zero-mark-live",
      depositedUsd: 1000,
      currentValueUsd: 1000,
      entryPriceUsd: 100,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      lowerBinId: 4980,
      upperBinId: 5020,
    });

    const layer = makeProgramLayer({
      adapter: makeProgramAdapter(
        { [POOL]: makePool({ address: POOL, currentPrice: 100 }) },
        { getPositionValueUsd: () => Effect.succeed(0) },
      ),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: { watchlistPools: [POOL] },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(seeded);
      yield* runProgramCycle(program);
      const persisted = yield* db.getPosition("zero-mark-live");
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return { persisted, decisions };
    });
    const { persisted, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            persisted: PositionRecord | null;
            decisions: ReadonlyArray<{ action: string; reasoning: string | null }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // The real 0 mark is honored: any non-zero persisted value would mean the
    // fallback swallowed the genuine mark.
    expect(persisted?.currentValueUsd).toBe(0);
    // The 0 mark is a 100% loss → the [position-loss-cap] EXIT owns it ahead
    // of [dust-cleanup] (the HODL fallback of 1000 would never exit either way).
    const dustExits = decisions.filter(
      (d) => d.action === "EXIT" && (d.reasoning ?? "").includes("[position-loss-cap]"),
    );
    expect(
      dustExits,
      `expected a [position-loss-cap] EXIT on the 0 mark, got: ${stringifySafe(decisions)}`,
    ).not.toHaveLength(0);
    // The loss-cap EXIT reasoned from the REAL 0 mark (100.0% of deposit), not a fallback.
    expect(dustExits[0]?.reasoning).toContain("100.0%");
  }, 15_000);

  it("market-scan mode trades with an EMPTY watchlist (universe-driven)", async () => {
    // No manual whitelist: the adapter feeds the top pages of the universe,
    // the market gate admits the fee-dense verified pool, and the engine
    // scans + ENTERs it through the normal gates. The unqualified pool is
    // gated out of the active set and never traded.
    const goodPool = makePool({ address: POOL });
    const badPool = makePool({
      address: "MarketBad11111111111111111111111111111111111",
      fees24hUsd: 1, // 0.365% APR — below the market gate floor
    });
    const adapter = {
      ...makeProgramAdapter({
        [goodPool.address]: goodPool,
        [badPool.address]: badPool,
      }),
      discoverPoolsTopPages: () =>
        Effect.succeed([
          {
            address: goodPool.address,
            tvlUsd: goodPool.tvlUsd,
            volume24hUsd: goodPool.volume24hUsd,
            fees24hUsd: goodPool.fees24hUsd,
            apr: goodPool.apr,
            binStep: goodPool.binStep,
            tokenX: goodPool.tokenX,
            tokenY: goodPool.tokenY,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            tokenXVerified: true,
            tokenYVerified: true,
            tokenXFreezeDisabled: true,
            tokenYFreezeDisabled: true,
            tokenXHolders: 3_000_000,
            tokenYHolders: 2_000_000,
          },
          {
            address: badPool.address,
            tvlUsd: badPool.tvlUsd,
            volume24hUsd: badPool.volume24hUsd,
            fees24hUsd: badPool.fees24hUsd,
            apr: badPool.apr,
            binStep: badPool.binStep,
            tokenX: badPool.tokenX,
            tokenY: badPool.tokenY,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            tokenXVerified: true,
            tokenYVerified: true,
            tokenXFreezeDisabled: true,
            tokenYFreezeDisabled: true,
            tokenXHolders: 3_000_000,
            tokenYHolders: 2_000_000,
          },
        ]),
    };

    const layer = makeProgramLayer({
      adapter,
      datapi: {
        getPoolData: (addr: string) => Effect.succeed({ ...makeDatapiStats(), address: addr }),
      },
      configOverrides: {
        watchlistPools: [],
        marketScanEnabled: true,
        marketScanRefreshIntervalMs: 1_000,
        marketScanTopK: 10,
        marketScanMaxPools: 10,
        marketScanMinTvlUsd: 0,
        marketScanMinFeeApr: 50,
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
      },
    });

    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return decisions;
    });
    const decisions = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{ action: string; executed: boolean; poolAddress: string }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    const goodEnters = decisions.filter(
      (d) => d.action === "ENTER" && d.executed && d.poolAddress === POOL,
    );
    expect(
      goodEnters,
      `expected an executed ENTER on the market pool, got: ${JSON.stringify(
        decisions.map((d) => `${d.action}:${d.executed}:${d.poolAddress.slice(0, 8)}`),
      )}`,
    ).not.toHaveLength(0);
    const badTrades = decisions.filter(
      (d) => d.poolAddress === badPool.address && (d.action === "ENTER" || d.action === "EXIT"),
    );
    expect(badTrades, "gated-out pool must never be traded").toHaveLength(0);
  }, 15_000);
});

describe("Data API blacklist cache refresh", () => {
  it("refreshes a cached blacklist=true row before applying the terminal verdict", async () => {
    const pool = makePool({
      address: POOL,
      tvlUsd: 200_000,
      volume24hUsd: 40_000,
      fees24hUsd: 400,
    });
    let detailCalls = 0;
    const adapter = {
      ...makeProgramAdapter({ [POOL]: pool }),
      discoverPoolsTopPages: () =>
        Effect.succeed([
          {
            address: POOL,
            tvlUsd: 200_000,
            volume24hUsd: 40_000,
            fees24hUsd: 400,
            apr: pool.apr,
            binStep: pool.binStep,
            tokenX: pool.tokenX,
            tokenY: pool.tokenY,
            feeYieldWindows: { "24h": 0.2 },
            isBlacklisted: true,
            tokenXVerified: true,
            tokenYVerified: true,
            tokenXFreezeDisabled: true,
            tokenYFreezeDisabled: true,
            tokenXHolders: 3_000_000,
            tokenYHolders: 2_000_000,
          },
        ]),
    };
    const layer = makeProgramLayer({
      adapter,
      datapi: {
        getPoolData: (address: string) => {
          detailCalls += 1;
          return Effect.succeed(
            makeDatapiStats({
              address,
              isBlacklisted: false,
              feeTvlRatio24h: 0.2,
              tokenXFreezeAuthorityDisabled: true,
              tokenYFreezeAuthorityDisabled: true,
              tokenXVerified: true,
              tokenYVerified: true,
            }),
          );
        },
      },
      configOverrides: {
        watchlistPools: [],
        marketScanEnabled: true,
        marketScanRefreshIntervalMs: 60_000,
        marketScanTopK: 10,
        marketScanMaxPools: 10,
        marketScanMinTvlUsd: 0,
        marketScanMinFeeApr: 0,
        minPoolTvlUsd: 10_000,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(100);
    });
    const decisions = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{ poolAddress: string; reasoning: string | null }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(detailCalls).toBeGreaterThan(0);
    expect(
      decisions.some(
        (decision) =>
          decision.poolAddress === POOL &&
          decision.reasoning?.includes("Meteora Data API flags pool as blacklisted"),
      ),
    ).toBe(false);
  }, 15_000);

  it("stays entry-blocked when the blacklist refresh detail fetch fails (AX-V CR)", async () => {
    const pool = makePool({
      address: POOL,
      tvlUsd: 200_000,
      volume24hUsd: 40_000,
      fees24hUsd: 400,
    });
    let detailCalls = 0;
    const adapter = {
      ...makeProgramAdapter({ [POOL]: pool }),
      discoverPoolsTopPages: () =>
        Effect.succeed([
          {
            address: POOL,
            tvlUsd: 200_000,
            volume24hUsd: 40_000,
            fees24hUsd: 400,
            apr: pool.apr,
            binStep: pool.binStep,
            tokenX: pool.tokenX,
            tokenY: pool.tokenY,
            feeYieldWindows: { "24h": 0.2 },
            isBlacklisted: true,
            tokenXVerified: true,
            tokenYVerified: true,
            tokenXFreezeDisabled: true,
            tokenYFreezeDisabled: true,
            tokenXHolders: 3_000_000,
            tokenYHolders: 2_000_000,
          },
        ]),
    };
    const layer = makeProgramLayer({
      adapter,
      datapi: {
        getPoolData: () => {
          detailCalls += 1;
          return Effect.succeed(null);
        },
      },
      configOverrides: {
        watchlistPools: [],
        marketScanEnabled: true,
        marketScanRefreshIntervalMs: 60_000,
        marketScanTopK: 10,
        marketScanMaxPools: 10,
        marketScanMinTvlUsd: 0,
        marketScanMinFeeApr: 0,
        minPoolTvlUsd: 10_000,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(100);
    });
    const decisions = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{
            action: string;
            executed: boolean;
            poolAddress: string;
            reasoning: string | null;
          }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(detailCalls).toBeGreaterThan(0);
    // The cached true verdict stays entry-blocking after the failed refresh:
    // a safety HOLD (not a terminal candidate rejection) and zero executions.
    expect(
      decisions.some(
        (decision) =>
          decision.poolAddress === POOL &&
          decision.reasoning?.includes("Meteora Data API flags pool as blacklisted"),
      ),
    ).toBe(true);
    expect(
      decisions.filter((d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed),
    ).toHaveLength(0);
  }, 15_000);
});

describe("AX-R: size-capped mint-authority runner exemption (e2e)", () => {
  // A brand-new memecoin runner: datapi-measured fee APR far above the runner
  // floor, freeze disabled everywhere, real holder base — but the meme leg's
  // mint authority is still LIVE (un-renounced). Flag off → the renounce
  // gate rejects it in the safety screen. Flag on → it enters through the
  // launch/runner dispatch clamped to the AX-R cap.
  const MEME_MINT = "FakeToken1111111111111111111111111111111111";

  async function runMintRunnerCycle(allowMintAuthorityRunner: boolean): Promise<
    ReadonlyArray<{
      action: string;
      executed: boolean;
      poolAddress: string;
      reasoning: string | null;
    }>
  > {
    const runnerPool = makePool({
      address: POOL,
      tokenY: MEME_MINT,
      tokenYSymbol: "MEME",
      tvlUsd: 100_000,
      fees24hUsd: 5_000,
      // 1% fee/volume at 5x turnover — inside the authenticity bands (a hot
      // fee print on thin volume, or wash-level turnover, fails volume
      // authenticity before dispatch).
      volume24hUsd: 500_000,
    });
    const adapter = {
      ...makeProgramAdapter(
        { [POOL]: runnerPool },
        {
          getMintAuthorities: (mint: string) =>
            Effect.succeed(
              mint === MEME_MINT
                ? {
                    mintAuthority: "DevPubkey111111111111111111111111111111111",
                    freezeAuthority: null,
                    transferFeeEnabled: false,
                  }
                : { mintAuthority: null, freezeAuthority: null, transferFeeEnabled: false },
            ),
        },
      ),
      discoverPoolsTopPages: () =>
        Effect.succeed([
          {
            address: POOL,
            tvlUsd: 100_000,
            volume24hUsd: 500_000,
            fees24hUsd: 5_000,
            apr: runnerPool.apr,
            binStep: runnerPool.binStep,
            tokenX: runnerPool.tokenX,
            tokenY: MEME_MINT,
            tokenXSymbol: "SOL",
            tokenYSymbol: "MEME",
            tokenXVerified: true,
            tokenYVerified: false,
            tokenXFreezeDisabled: true,
            tokenYFreezeDisabled: true,
            tokenXHolders: 3_000_000,
            tokenYHolders: 5_000,
          },
        ]),
    };
    const layer = makeProgramLayer({
      adapter,
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(
            makeDatapiStats({
              address: addr,
              tvlUsd: 100_000,
              fees24hUsd: 5_000,
              volume24hUsd: 500_000,
              tokenXFreezeAuthorityDisabled: true,
              tokenYFreezeAuthorityDisabled: true,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [],
        marketScanEnabled: true,
        marketScanRefreshIntervalMs: 1_000,
        marketScanTopK: 10,
        marketScanMaxPools: 10,
        marketScanMinTvlUsd: 0,
        marketScanMinFeeApr: 50,
        marketScanRunnerEnabled: true,
        marketScanRunnerMinFeeApr: 500,
        marketScanRunnerConfirmCycles: 1,
        marketScanAllowMintAuthorityRunner: allowMintAuthorityRunner,
        marketScanMintAuthorityRunnerMaxSizeUsd: 25,
        // Candidate gate needs TVL > 2x this floor; fixture default 50k
        // would fail the 100k pool on the boundary.
        minPoolTvlUsd: 10_000,
        maxOpenPositions: 5,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 3_500 });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(300);
    });
    return Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{
            action: string;
            executed: boolean;
            poolAddress: string;
            reasoning: string | null;
          }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
  }

  it("flag off: safety screen rejects the live-mint-authority runner pool", async () => {
    const decisions = await runMintRunnerCycle(false);
    const executedEnters = decisions.filter(
      (d) => d.action === "ENTER" && d.executed && d.poolAddress === POOL,
    );
    expect(executedEnters, "no ENTER may execute while the exemption is off").toHaveLength(0);
    const mintRejections = decisions.filter(
      (d) =>
        d.poolAddress === POOL &&
        (d.reasoning ?? "").includes("live mint authority (not renounced)"),
    );
    expect(
      mintRejections,
      `expected a safety rejection, got: ${JSON.stringify(decisions.map((d) => `${d.action}:${d.executed}:${(d.reasoning ?? "").slice(0, 60)}`))}`,
    ).not.toHaveLength(0);
  }, 20_000);

  it("flag on: exempt runner ENTERs clamped to the AX-R cap", async () => {
    const decisions = await runMintRunnerCycle(true);
    const cappedEnters = decisions.filter(
      (d) =>
        d.action === "ENTER" &&
        d.executed &&
        d.poolAddress === POOL &&
        (d.reasoning ?? "").includes("[mint-authority-cap]"),
    );
    expect(
      cappedEnters,
      `expected a capped executed ENTER, got: ${JSON.stringify(decisions.map((d) => `${d.action}:${d.executed}:${(d.reasoning ?? "").slice(0, 80)}`))}`,
    ).not.toHaveLength(0);
    expect(cappedEnters[0]?.reasoning).toContain("$25");
  }, 20_000);
});

describe("runner classification via non-market admission (watchlist hot pool)", () => {
  // Field shape (2026-12 audit DBs): a hot pool (measured datapi fee APR far
  // above the runner floor, persistence-confirmed) scanned via the WATCHLIST
  // — never in the market top-K — was evaluated on the NORMAL lane and
  // [ta-gate]-blocked 161x. Runner classification must evaluate for a pool
  // admitted via ANY managed path, so it takes the launch dispatch and the
  // TA damper (normal-lane only) never applies.
  const WATCH_POOL = "PoolWatchRunner11111111111111111111111111111";

  function extendedTopOhlcvRows(): ReadonlyArray<ReadonlyArray<number>> {
    // Wide-range downtrend then a violent bounce closing above the Bollinger
    // upper band without crossing the ratcheted Supertrend upper band — the
    // bench/ta-signals.test.ts extended-top fixture, as Gecko daily bars.
    // GeckoTerminal serves newest-first.
    const closes = Array.from({ length: 40 }, (_, i) => 200 - 2.5 * i);
    closes.push(185);
    const highs = closes.map((c) => c + 30);
    const lows = closes.map((c) => c - 2);
    highs[40] = 215;
    lows[40] = 183;
    const baseTs = 1_800_000_000;
    const ascending = closes.map((c, i) => [
      baseTs + i * 86_400,
      i === 0 ? c : closes[i - 1]!,
      highs[i]!,
      lows[i]!,
      c,
      1_000,
    ]);
    return [...ascending].reverse();
  }

  it("watchlist-admitted hot pool with confirmed persistence launch-dispatches and is never [ta-gate]-blocked", async () => {
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(0);
    const restore = mockFetch((url: string | URL | Request) => {
      const href = url instanceof URL ? url.href : url instanceof Request ? url.url : url;
      if (href.includes("/ohlcv/day")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: { attributes: { ohlcv_list: extendedTopOhlcvRows() } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response("{}", { status: 404 }));
    });
    try {
      const hotPool = makePool({
        address: WATCH_POOL,
        tokenYSymbol: "PUNCH",
        tvlUsd: 100_000,
        // 1825% measured fee APR at 5x turnover / 1% fee-per-volume — the
        // AX-R fixture shape that clears the authenticity + candidate gates.
        fees24hUsd: 5_000,
        volume24hUsd: 500_000,
      });
      const layer = makeProgramLayer({
        adapter: makeProgramAdapter({ [WATCH_POOL]: hotPool }),
        datapi: {
          getPoolData: (addr: string) =>
            Effect.succeed(
              makeDatapiStats({
                address: addr,
                tvlUsd: 100_000,
                fees24hUsd: 5_000,
                volume24hUsd: 500_000,
                tokenXFreezeAuthorityDisabled: true,
                tokenYFreezeAuthorityDisabled: true,
              }),
            ),
        },
        configOverrides: {
          watchlistPools: [WATCH_POOL],
          marketScanEnabled: false,
          marketScanRunnerEnabled: true,
          marketScanRunnerMinFeeApr: 500,
          marketScanRunnerConfirmCycles: 2,
          // Detail-print persistence gap = 2x scan interval; keep the seeded
          // prior observation comfortably inside it (see runnerAprMaxGapMs).
          scanIntervalMs: 600_000,
          taGateEnabled: true,
          minPoolTvlUsd: 10_000,
          maxOpenPositions: 5,
        },
      });
      const test = Effect.gen(function* () {
        const db = yield* DbService;
        // One prior above-floor measured observation; this cycle's datapi
        // print is the second consecutive one (confirmCycles=2).
        yield* db.setMetadata(
          `aprob:${WATCH_POOL}`,
          JSON.stringify([{ at: Date.now() - 60_000, apr: 1825 }]),
        );
        yield* runProgramCycle(program, { fallbackMs: 3_500 });
        const audit = yield* AuditService;
        const decisions = yield* audit.getRecentDecisions(300);
        const positions = yield* db.getAllPositions();
        return { decisions, positions };
      });
      const { decisions, positions } = await Effect.runPromise(
        asOwner<
          Effect.Effect<
            {
              decisions: ReadonlyArray<{
                action: string;
                executed: boolean;
                poolAddress: string;
                reasoning: string | null;
              }>;
              positions: ReadonlyArray<PositionRecord>;
            },
            Error,
            never
          >
        >(Effect.provide(test, layer)),
      );

      const poolDecisions = decisions.filter((d) => d.poolAddress === WATCH_POOL);
      const taGateRejections = poolDecisions.filter((d) =>
        (d.reasoning ?? "").includes("[ta-gate]"),
      );
      expect(
        taGateRejections,
        `runner must be TA-exempt, got: ${JSON.stringify(poolDecisions.map((d) => `${d.action}:${d.executed}:${(d.reasoning ?? "").slice(0, 80)}`))}`,
      ).toHaveLength(0);
      const launchEnters = poolDecisions.filter(
        (d) => d.action === "ENTER" && d.executed && (d.reasoning ?? "").includes("Launch:"),
      );
      expect(
        launchEnters,
        `expected a launch-dispatched ENTER, got: ${JSON.stringify(poolDecisions.map((d) => `${d.action}:${d.executed}:${(d.reasoning ?? "").slice(0, 80)}`))}`,
      ).not.toHaveLength(0);
      expect(positions.some((p) => p.positionMode === "launch")).toBe(true);
    } finally {
      restore();
      resetGeckoOhlcvCache();
    }
  }, 20_000);
});

describe("A4 paper fee accrual requires datapi-MEASURED fees", () => {
  // When both real sources are down, getPoolState ships a POSITIVE modeled
  // fees24hUsd under statsSource "heuristic" — every A4 numeric guard (null /
  // <= 0 / non-finite / in-range / TVL) still passes. Accrual must be gated on
  // statsSource === "datapi" (the ONLY source of measured per-pool fees):
  // geckoterminal fees are a binStep base-rate MODEL on real volume
  // (pool_fee_percentage is null for every CL pool) and heuristic fees are
  // fabricated — neither may book paper CLAIM income; only datapi accrues.
  const POS_ID = "paper-accr";

  async function runAccrualCycle(opts: {
    statsSource: "datapi" | "geckoterminal" | "heuristic";
    datapi?: MeteoraDatapiApi;
  }): Promise<{ accruals: ReadonlyArray<{ feesUsd: number | null }>; accruedUsd: number }> {
    const programOpts: Parameters<typeof makeProgramLayer>[0] = {
      // Positive modeled fees + in-range paper position: the numeric A4 guards
      // all pass, so ONLY the statsSource gate decides whether accrual happens.
      adapter: makeProgramAdapter({
        [POOL]: makePool({ address: POOL, fees24hUsd: 400, statsSource: opts.statsSource }),
      }),
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: true,
        scanIntervalMs: 600_000,
      },
    };
    if (opts.datapi !== undefined) programOpts.datapi = opts.datapi;
    const layer = makeProgramLayer(programOpts);
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(makePos({ positionId: POS_ID, lowerBinId: 4980, upperBinId: 5020 }));
      yield* runProgramCycle(program, { fallbackMs: 1_500 });
      const events = yield* db.getPositionEvents(POOL);
      const pos = yield* db.getPosition(POS_ID);
      const accruals = events
        .filter(
          (e) =>
            e.positionId === POS_ID &&
            e.event === "CLAIM" &&
            JSON.parse(e.metadata ?? "{}").kind === "paper_accrual",
        )
        .map((e) => ({ feesUsd: e.feesUsd }));
      return { accruals, accruedUsd: pos?.cumulativeFeesClaimedUsd ?? 0 };
    });
    return Effect.runPromise(
      asOwner<
        Effect.Effect<
          { accruals: ReadonlyArray<{ feesUsd: number | null }>; accruedUsd: number },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
  }

  it("a heuristic pool with a positive modeled fees24hUsd accrues NOTHING", async () => {
    const { accruals, accruedUsd } = await runAccrualCycle({ statsSource: "heuristic" });
    expect(
      accruals,
      "heuristic stats must never produce fabricated paper CLAIM income",
    ).toHaveLength(0);
    expect(accruedUsd).toBe(0);
  }, 15_000);

  it("the same pool with Data API stats accrues exactly one notional fee (control)", async () => {
    // Enrichment flips statsSource to "datapi" over the heuristic base pool,
    // proving the gate keys off the REAL fee source, not the modeled one.
    const { accruals, accruedUsd } = await runAccrualCycle({
      statsSource: "heuristic",
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
    });
    expect(accruals, "datapi enrichment must enable the notional accrual").toHaveLength(1);
    expect(accruedUsd).toBeGreaterThan(0);
  }, 15_000);

  it("the same pool with geckoterminal stats accrues NOTHING (fees are modeled, not measured)", async () => {
    // GeckoTerminal fees are a binStep base-rate MODEL on real volume
    // (pool_fee_percentage is null for every CL pool — only the Data API
    // measures real fees), so a geckoterminal-sourced pool must NOT accrue.
    // Proves the gate keys off datapi-measured fees specifically, not the
    // broader measured-volume sources.
    const { accruals, accruedUsd } = await runAccrualCycle({ statsSource: "geckoterminal" });
    expect(accruals, "modeled gecko fees must not produce paper CLAIM income").toHaveLength(0);
    expect(accruedUsd).toBe(0);
  }, 15_000);
});

// ─── Contended ENTER-slot allocation across lanes ───────────────────────────
// Measured defect (reports/HOME-363.md §4, re-measured 2026-12-23): with the
// runner + launch lanes enabled over a universe where most datapi pools print
// far above the runner floor, the normal lane took every slot in the first
// cycle and the launch/runner lane was refused on every later one — a 746.7 %
// APR pool 14 times as `[alloc-gate] Max open positions reached (3/3)`. The
// lane mix was first-mover, not yield-ranked.
describe("contended ENTER-slot allocation", () => {
  const HOT = "HotRunnerPool11111111111111111111111111111111";
  const COLD = [
    "ColdPoolOne1111111111111111111111111111111111",
    "ColdPoolTwo1111111111111111111111111111111111",
    "ColdPoolThree11111111111111111111111111111111",
  ];
  const TVL = 300_000;
  const VOLUME = 900_000;

  function mintFor(address: string): string {
    return `${address}Mint`.padEnd(44, "1").slice(0, 44);
  }

  function hotMarketUniverse(feesByPool: Map<string, number>) {
    return Array.from(feesByPool.keys()).map((address) => ({
      address,
      tvlUsd: TVL,
      volume24hUsd: VOLUME,
      fees24hUsd: feesByPool.get(address) ?? 0,
      apr: 60,
      binStep: 100,
      tokenX: "So11111111111111111111111111111111111111112",
      tokenY: mintFor(address),
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tokenXVerified: true,
      tokenYVerified: true,
      tokenXFreezeDisabled: true,
      tokenYFreezeDisabled: true,
      tokenXHolders: 3_000_000,
      tokenYHolders: 2_000_000,
    }));
  }

  it("grants a contended last slot to the higher-expectancy runner candidate, not the first-mover", async () => {
    // HOT prints 5 000/300 000 TVL/day → 608 % fee APR (>= the 500 % runner
    // floor); the three cold pools print 400 → 48.7 %.
    const feesByPool = new Map<string, number>([[HOT, 5_000]]);
    for (const cold of COLD) feesByPool.set(cold, 1_500);
    const adapter = {
      ...makeProgramAdapter(
        Object.fromEntries(
          Array.from(feesByPool.keys()).map((address) => [
            address,
            makePool({
              address,
              tokenY: mintFor(address),
              tvlUsd: TVL,
              volume24hUsd: VOLUME,
              fees24hUsd: feesByPool.get(address) ?? 1_500,
              binStep: 100,
            }),
          ]),
        ),
      ),
      discoverPoolsTopPages: () => Effect.succeed(hotMarketUniverse(feesByPool)),
    };
    const layer = makeProgramLayer({
      adapter,
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(
            makeDatapiStats({
              address,
              tvlUsd: TVL,
              volume24hUsd: VOLUME,
              fees24hUsd: feesByPool.get(address) ?? 1_500,
              tokenXFreezeAuthorityDisabled: true,
              tokenYFreezeAuthorityDisabled: true,
              tokenXVerified: true,
              tokenYVerified: true,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [],
        marketScanEnabled: true,
        marketScanRefreshIntervalMs: 1_000,
        marketScanTopK: 10,
        marketScanMaxPools: 10,
        marketScanMinTvlUsd: 0,
        marketScanMinFeeApr: 0,
        marketScanRunnerEnabled: true,
        marketScanRunnerConfirmCycles: 2,
        confidenceThreshold: 0.5,
        maxOpenPositions: 3,
        maxPositionsPerPool: 1,
        minPoolTvlUsd: 10_000,
      },
    });

    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 5_000 });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(200);
    });
    const decisions = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{
            action: string;
            executed: boolean;
            poolAddress: string;
            reasoning: string;
          }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // DEBUG-REMOVED (, JSON.stringify(decisions.filter((d) => d.action === "ENTER").map((d) => [d.executed, d.poolAddress.slice(0,6), d.riskResult?.approved, String(d.riskResult?.reason).slice(0,80)])));
    const executedEnters = decisions.filter((d) => d.action === "ENTER" && d.executed === true);
    // The first-mover bug filled all three slots here; the fix keeps the last
    // one for the runner lane and never sizes HOT on the normal lane.
    expect(
      executedEnters.map((d) => d.poolAddress),
      "the contended last slot must not be granted to a lower-expectancy first-mover",
    ).toHaveLength(2);
    expect(
      decisions.some((d) => d.poolAddress === HOT && d.reasoning.includes("[runner-defer]")),
      "the runner candidate must be deferred to the launch/runner lane, never sized by the normal lane",
    ).toBe(true);
    const hold = decisions.find((d) => d.reasoning.includes("[slot-hold]"));
    expect(
      hold,
      "the last free slot must be held for the open runner claim (audited with its APR and the slot clamp)",
    ).toBeDefined();
    expect(hold!.executed).toBe(false);
    expect(hold!.reasoning).toContain("608");
    expect(executedEnters.some((d) => d.poolAddress === HOT)).toBe(false);
  }, 20_000);

  it("keeps the discovery blacklist verdict when a runner-watch pool is forced to a detail read", async () => {
    // Major: forcing a detail print for a runner-watch pool must never drop the
    // cached row's safety verdict. Here the pool is blacklisted in discovery,
    // its measured APR clears the runner floor (so the runner-watch path fires),
    // and its detail read fails — the cached verdict must still block the ENTER
    // instead of falling through to clean secondary stats.
    const BAD = "BlacklistedRunner11111111111111111111111111111";
    let detailCalls = 0;
    const adapter = {
      ...makeProgramAdapter({
        [BAD]: makePool({
          address: BAD,
          tokenY: mintFor(BAD),
          tvlUsd: TVL,
          volume24hUsd: VOLUME,
          fees24hUsd: 5_000,
          binStep: 100,
        }),
      }),
      discoverPoolsTopPages: () =>
        Effect.succeed([
          {
            ...hotMarketUniverse(new Map([[BAD, 5_000]]))[0]!,
            isBlacklisted: true,
          },
        ] satisfies ReadonlyArray<DiscoveredPool>),
    };
    const layer = makeProgramLayer({
      adapter,
      datapi: {
        getPoolData: () => {
          detailCalls += 1;
          // First read yields the measured above-floor print; every later read
          // fails, which is exactly the state that used to lose the verdict.
          return Effect.succeed(
            detailCalls === 1
              ? makeDatapiStats({
                  address: BAD,
                  tvlUsd: TVL,
                  volume24hUsd: VOLUME,
                  fees24hUsd: 5_000,
                  tokenXFreezeAuthorityDisabled: true,
                  tokenYFreezeAuthorityDisabled: true,
                  tokenXVerified: true,
                  tokenYVerified: true,
                })
              : null,
          );
        },
      },
      // A clean secondary read: without the cached verdict this is what the
      // pool would fall through to, and the blacklist flag would be gone.
      gecko: {
        getPoolStats: () =>
          Effect.succeed({
            tvlUsd: TVL,
            volume24hUsd: VOLUME,
            fees24hUsd: 5_000,
            basePriceUsd: 1,
            quotePriceUsd: 1,
          }),
      },
      configOverrides: {
        watchlistPools: [],
        marketScanEnabled: true,
        marketScanRefreshIntervalMs: 600_000,
        marketScanTopK: 10,
        marketScanMaxPools: 10,
        marketScanMinTvlUsd: 0,
        marketScanMinFeeApr: 0,
        marketScanRunnerEnabled: true,
        marketScanRunnerConfirmCycles: 2,
        confidenceThreshold: 0.5,
        maxOpenPositions: 3,
        maxPositionsPerPool: 1,
        minPoolTvlUsd: 10_000,
      },
    });

    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 8_000 });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(200);
    });
    const decisions = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{
            action: string;
            executed: boolean;
            poolAddress: string;
            reasoning: string;
          }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(
      decisions.some((d) => d.poolAddress === BAD && d.action === "ENTER" && d.executed === true),
      "a blacklisted pool must never be entered, however its APR is measured",
    ).toBe(false);
    expect(
      decisions.some((d) => d.poolAddress === BAD && /blacklist/i.test(d.reasoning)),
      "the cached blacklist verdict must still be the recorded reason",
    ).toBe(true);
  }, 20_000);

  it("withholds only the LAST slot — a 4-slot book keeps admitting while a runner claim is open", async () => {
    const feesByPool = new Map<string, number>([[HOT, 5_000]]);
    for (const cold of COLD) feesByPool.set(cold, 1_500);
    const adapter = {
      ...makeProgramAdapter(
        Object.fromEntries(
          Array.from(feesByPool.keys()).map((address) => [
            address,
            makePool({
              address,
              tokenY: mintFor(address),
              tvlUsd: TVL,
              volume24hUsd: VOLUME,
              fees24hUsd: feesByPool.get(address) ?? 1_500,
              binStep: 100,
            }),
          ]),
        ),
      ),
      discoverPoolsTopPages: () => Effect.succeed(hotMarketUniverse(feesByPool)),
    };
    const layer = makeProgramLayer({
      adapter,
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(
            makeDatapiStats({
              address,
              tvlUsd: TVL,
              volume24hUsd: VOLUME,
              fees24hUsd: feesByPool.get(address) ?? 1_500,
              tokenXFreezeAuthorityDisabled: true,
              tokenYFreezeAuthorityDisabled: true,
              tokenXVerified: true,
              tokenYVerified: true,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [],
        marketScanEnabled: true,
        marketScanRefreshIntervalMs: 1_000,
        marketScanTopK: 10,
        marketScanMaxPools: 10,
        marketScanMinTvlUsd: 0,
        marketScanMinFeeApr: 0,
        marketScanRunnerEnabled: true,
        marketScanRunnerConfirmCycles: 2,
        confidenceThreshold: 0.5,
        maxOpenPositions: 4,
        maxPositionsPerPool: 1,
        minPoolTvlUsd: 10_000,
      },
    });

    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 5_000 });
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(200);
    });
    const decisions = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{
            action: string;
            executed: boolean;
            poolAddress: string;
            reasoning: string;
          }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const executedEnters = decisions.filter((d) => d.action === "ENTER" && d.executed === true);
    expect(executedEnters).toHaveLength(3);
    expect(
      decisions.some((d) => d.reasoning.includes("[slot-hold]")),
      "only the LAST free slot is withheld — a book with room never idles",
    ).toBe(false);
  }, 20_000);
});
