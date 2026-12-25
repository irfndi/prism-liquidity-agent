import { describe, it, expect, beforeEach } from "vitest";
import { asOwner } from "./helpers.js";
import { Effect, Layer } from "effect";
import { DbLive, PRICE_SCALE_MIGRATION_KEY, type PositionRecord } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { PoolSnapshot, SettlementJobRecord } from "../engine/types.js";

function run<T, R>(effect: Effect.Effect<T, Error, R>, layer: Layer.Layer<R, never, never>): T {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Effect.runSync(Effect.provide(effect, layer) as Effect.Effect<T, Error, never>);
}

function makePosition(poolAddress: string, paperExitedAt: number | null = null): PositionRecord {
  return {
    positionId: `paper-${poolAddress}`,
    poolAddress,
    positionPubKey: null,
    depositedUsd: 1000,
    currentValueUsd: 1000,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    activeBinId: 5000,
    lowerBinId: 4980,
    upperBinId: 5020,
    timestamp: Date.now(),
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: Date.now(),
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt,
    entrySignalTimestamp: null,
    entrySignalSnapshotId: null,
    entryPriceUsd: null,
    entryAmountXUsd: null,
    entryAmountYUsd: null,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    closedAt: null,
    realizedPnlUsd: null,
  };
}

describe("DbService — paper-exit tracking", () => {
  beforeEach(() => {
    // Each test gets a fresh in-memory SQLite database via DbLive(":memory:").
  });

  it("saves a position with paperExitedAt=null and round-trips it as null", () => {
    const layer = DbLive(":memory:");
    const pos = makePosition("PoolA", null);

    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        return yield* db.getPosition(pos.positionId);
      }),
      layer,
    );

    expect(result).not.toBeNull();
    expect(result!.paperExitedAt).toBeNull();
  });

  it("round-trips entryDistribution/redistributionAnchorBinId and null upserts do not clobber them", () => {
    const layer = DbLive(":memory:");
    const pos = {
      ...makePosition("PoolShape", null),
      entryDistribution: "curve",
      redistributionAnchorBinId: 5000,
    };

    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        // A later write carrying nulls (e.g. a legacy-shaped record) must
        // not erase the stamped shape/anchor (COALESCE upsert contract).
        yield* db.savePosition({
          ...pos,
          entryDistribution: null,
          redistributionAnchorBinId: null,
        });
        return yield* db.getPosition(pos.positionId);
      }),
      layer,
    );

    expect(result).not.toBeNull();
    expect(result!.entryDistribution).toBe("curve");
    expect(result!.redistributionAnchorBinId).toBe(5000);
  });

  it("markPaperExited sets paperExitedAt to a recent timestamp", () => {
    const layer = DbLive(":memory:");
    const pos = makePosition("PoolB", null);
    const before = Date.now();

    const after = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(pos);
        yield* db.markPaperExited(pos.positionId);
        return yield* db.getPosition(pos.positionId);
      }),
      layer,
    );

    expect(after).not.toBeNull();
    expect(after!.paperExitedAt).not.toBeNull();
    expect(after!.paperExitedAt!).toBeGreaterThanOrEqual(before);
    expect(after!.paperExitedAt!).toBeLessThanOrEqual(Date.now());
  });

  it("getAllPositions excludes paper-exited positions", () => {
    const layer = DbLive(":memory:");

    const all = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePosition("PoolActive1"));
        yield* db.savePosition(makePosition("PoolActive2"));
        yield* db.savePosition(makePosition("PoolExited1"));
        yield* db.savePosition(makePosition("PoolExited2"));
        yield* db.markPaperExited("paper-PoolExited1");
        yield* db.markPaperExited("paper-PoolExited2");
        return yield* db.getAllPositions();
      }),
      layer,
    );

    const addresses = all.map((p) => p.poolAddress).sort();
    expect(addresses).toEqual(["PoolActive1", "PoolActive2"]);
  });

  it("getPaperExitedPositions returns only paper-exited positions, most recent first", () => {
    const layer = DbLive(":memory:");

    const exited = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePosition("PoolActive"));
        yield* db.savePosition(makePosition("PoolOld", 1000));
        yield* db.savePosition(makePosition("PoolNew", 2000));
        return yield* db.getPaperExitedPositions();
      }),
      layer,
    );

    expect(exited).toHaveLength(2);
    expect(exited[0]!.poolAddress).toBe("PoolNew");
    expect(exited[1]!.poolAddress).toBe("PoolOld");
    for (const pos of exited) {
      expect(pos.paperExitedAt).not.toBeNull();
    }
  });

  it("getPosition still returns paper-exited positions (so the startup warning can see them)", () => {
    const layer = DbLive(":memory:");

    const retrieved = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePosition("PoolExited"));
        yield* db.markPaperExited("paper-PoolExited");
        return yield* db.getPosition("paper-PoolExited");
      }),
      layer,
    );

    expect(retrieved).not.toBeNull();
    expect(retrieved!.paperExitedAt).not.toBeNull();
  });

  it("markPaperExited on a non-existent pool is a silent no-op", () => {
    const layer = DbLive(":memory:");

    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.markPaperExited("NonExistentPool");
        return yield* db.getPaperExitedPositions();
      }),
      layer,
    );

    expect(result).toEqual([]);
  });

  it("getPaperExitedPositions returns empty array when no positions are paper-exited", () => {
    const layer = DbLive(":memory:");

    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(makePosition("PoolActive1"));
        yield* db.savePosition(makePosition("PoolActive2"));
        return yield* db.getPaperExitedPositions();
      }),
      layer,
    );

    expect(result).toEqual([]);
  });
});

describe("DbService — atomic settlement finalization", () => {
  it("closes the position and finalizes every settlement job in one operation", () => {
    const layer = DbLive(":memory:");
    const position = makePosition("PoolAtomic");
    const settlement: SettlementJobRecord = {
      id: "settlement-atomic",
      walletAddress: "wallet-1",
      agentInstanceId: "primary",
      positionId: position.positionId,
      poolAddress: position.poolAddress,
      tokenMint: "mint-1",
      amountAtomic: "1000000",
      destinationAsset: "SOL",
      status: "confirmed",
      attempts: 1,
      nextRetryAt: null,
      txSignature: "signature-1",
      confirmedOutputAtomic: "900000000",
      outputUsd: 90,
      executionCostUsd: 1,
      finalizedAt: null,
      realizedPnlUsd: null,
      expiresAt: 100_000,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    };

    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(position);
        yield* db.saveSettlementJob(settlement);
        yield* db.finalizeSettlementGroup({
          positionId: position.positionId,
          realizedPnlUsd: -10,
          jobIds: [settlement.id],
          finalizedAt: 10_000,
          signalSnapshotId: null,
        });
        return {
          position: yield* db.getPosition(position.positionId),
          settlement: yield* db.getSettlementJob(settlement.id),
        };
      }),
      layer,
    );

    expect(result.position?.closedAt).toBe(10_000);
    expect(result.position?.realizedPnlUsd).toBe(-10);
    expect(result.settlement?.finalizedAt).toBe(10_000);
    expect(result.settlement?.realizedPnlUsd).toBe(-10);
  });

  it("preserves an existing closed_at across re-finalization (idempotent close time)", () => {
    const layer = DbLive(":memory:");
    const position = { ...makePosition("PoolClosedAt"), closedAt: 5_000 };

    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(position);
        yield* db.finalizeSettlementGroup({
          positionId: position.positionId,
          realizedPnlUsd: -10,
          jobIds: [],
          finalizedAt: 10_000,
          signalSnapshotId: null,
        });
        // A second group finalization (e.g. a late sibling job) must not move
        // the original close timestamp forward.
        yield* db.finalizeSettlementGroup({
          positionId: position.positionId,
          realizedPnlUsd: -12,
          jobIds: [],
          finalizedAt: 20_000,
          signalSnapshotId: null,
        });
        return yield* db.getPosition(position.positionId);
      }),
      layer,
    );

    expect(result?.closedAt).toBe(5_000);
    expect(result?.realizedPnlUsd).toBe(-12);
  });
});

describe("DbService — setMetadataBatch (Gemini review)", () => {
  it("writes all entries in a single transaction", () => {
    const layer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadataBatch([
          { key: "paperTradingDaysAccumulated", value: "5" },
          { key: "paperTradingLastDayIso", value: "2026-07-01" },
        ]);
        const days = yield* db.getMetadata("paperTradingDaysAccumulated");
        const lastDay = yield* db.getMetadata("paperTradingLastDayIso");
        expect(days).toBe("5");
        expect(lastDay).toBe("2026-07-01");
      }),
      layer,
    );
  });

  it("overwrites existing keys (INSERT OR REPLACE)", () => {
    const layer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata("counter", "1");
        yield* db.setMetadataBatch([
          { key: "counter", value: "2" },
          { key: "other", value: "x" },
        ]);
        const counter = yield* db.getMetadata("counter");
        const other = yield* db.getMetadata("other");
        expect(counter).toBe("2");
        expect(other).toBe("x");
      }),
      layer,
    );
  });

  it("rolls back the entire batch when a mid-batch entry fails (atomicity)", () => {
    const layer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata("preexisting", "untouched");
        const result = yield* db
          .setMetadataBatch([
            { key: "first", value: "would_persist_if_no_rollback" },
            { key: asOwner<string>(Symbol("bad")), value: "triggers_failure" },
            { key: "third", value: "never_reached" },
          ])
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        const first = yield* db.getMetadata("first");
        const third = yield* db.getMetadata("third");
        const preexisting = yield* db.getMetadata("preexisting");
        expect(first).toBeNull();
        expect(third).toBeNull();
        expect(preexisting).toBe("untouched");
      }),
      layer,
    );
  });
});

describe("DbService — snapshot capture columns (v30)", () => {
  it("round-trips mints/farm/fee-windows/base-fee/bin-utilization", () => {
    const layer = DbLive(":memory:");
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSnapshot({
          poolAddress: "PoolV30",
          timestamp: 1_800_000_000_000,
          activeBinId: 5000,
          tvlUsd: 100_000,
          volume24hUsd: 30_000,
          fees24hUsd: 300,
          apr: 60,
          currentPrice: 150,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          binArray: {
            lowerBinId: 4980,
            upperBinId: 5020,
            bins: [],
            activeBinId: 5000,
            binStep: 10,
            reservesKnown: true,
          },
          statsSource: "datapi",
          tokenXMint: "MintX111",
          tokenYMint: "MintY222",
          hasFarm: true,
          farmAprPct: 42.5,
          feeTvlRatio30m: 0.01,
          feeTvlRatio1h: 0.05,
          feeTvlRatio2h: 0.09,
          feeTvlRatio4h: 0.1,
          feeTvlRatio12h: 0.12,
          feeTvlRatio24h: 0.3,
          baseFeePct: 0.35,
          binUtilization: 0.62,
          reservesKnown: true,
        });
        const snaps = yield* db.getSnapshots("PoolV30", 0, 1_900_000_000_000);
        return snaps[0];
      }),
      layer,
    );
    expect(result).toBeDefined();
    const snap = result!;
    expect(snap.tokenXMint).toBe("MintX111");
    expect(snap.tokenYMint).toBe("MintY222");
    expect(snap.hasFarm).toBe(true);
    expect(snap.farmAprPct).toBeCloseTo(42.5, 9);
    expect(snap.feeTvlRatio30m).toBeCloseTo(0.01, 12);
    expect(snap.feeTvlRatio1h).toBeCloseTo(0.05, 12);
    expect(snap.feeTvlRatio2h).toBeCloseTo(0.09, 12);
    expect(snap.feeTvlRatio4h).toBeCloseTo(0.1, 12);
    expect(snap.feeTvlRatio12h).toBeCloseTo(0.12, 12);
    expect(snap.feeTvlRatio24h).toBeCloseTo(0.3, 12);
    expect(snap.baseFeePct).toBeCloseTo(0.35, 12);
    expect(snap.binUtilization).toBeCloseTo(0.62, 12);
    expect(snap.reservesKnown).toBe(true);
  });

  it("legacy snapshots without v30 fields read back null/undefined (unknown)", () => {
    const layer = DbLive(":memory:");
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSnapshot({
          poolAddress: "PoolLegacy",
          timestamp: 1_800_000_000_000,
          activeBinId: 5000,
          tvlUsd: 100_000,
          volume24hUsd: 30_000,
          fees24hUsd: 300,
          apr: 60,
          currentPrice: 150,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          binArray: {
            lowerBinId: 4980,
            upperBinId: 5020,
            bins: [],
            activeBinId: 5000,
            binStep: 10,
          },
          statsSource: "datapi",
        });
        const snaps = yield* db.getSnapshots("PoolLegacy", 0, 1_900_000_000_000);
        return snaps[0];
      }),
      layer,
    );
    expect(result).toBeDefined();
    const snap = result!;
    expect(snap.tokenXMint).toBeUndefined();
    expect(snap.hasFarm).toBeNull();
    expect(snap.feeTvlRatio1h).toBeNull();
    expect(snap.binUtilization).toBeNull();
    expect(snap.reservesKnown).toBeNull();
  });
});

describe("DbService — snapshot stats producer (v53)", () => {
  function baseSnapshot(poolAddress: string, overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
    return {
      poolAddress,
      timestamp: 1_800_000_000_000,
      activeBinId: 5000,
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000, binStep: 10 },
      statsSource: "geckoterminal",
      ...overrides,
    };
  }

  it("round-trips the secondary provider through both the full and light reads", () => {
    const layer = DbLive(":memory:");
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSnapshot(baseSnapshot("PoolV53", { statsProvider: "dexscreener" }));
        const full = yield* db.getSnapshots("PoolV53", 0, 1_900_000_000_000);
        const light = yield* db.getLightSnapshots("PoolV53", 0, 1_900_000_000_000);
        return { full: full[0], light: light[0] };
      }),
      layer,
    );
    expect(result.full?.statsSource).toBe("geckoterminal");
    expect(result.full?.statsProvider).toBe("dexscreener");
    // The light projection is what TVL velocity is computed from — it must
    // carry the producer too, or the compare silently degrades to tag-only.
    expect(result.light?.statsProvider).toBe("dexscreener");
  });

  it("reads a row without a recorded producer as unknown, never as a guess", () => {
    const layer = DbLive(":memory:");
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveSnapshot(baseSnapshot("PoolV53Legacy"));
        const snaps = yield* db.getSnapshots("PoolV53Legacy", 0, 1_900_000_000_000);
        return snaps[0];
      }),
      layer,
    );
    expect(result?.statsSource).toBe("geckoterminal");
    expect(result?.statsProvider).toBeUndefined();
  });
});

describe("DbService — price-scale migration", () => {
  it("rescales legacy raw entry_price_usd and current_price and marks applied", () => {
    const layer = DbLive(":memory:");
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pos = makePosition("PoolA", null);
        pos.entryPriceUsd = 0.0758; // legacy raw pricePerLamport (SOL/USDC)
        yield* db.savePosition(pos);
        yield* db.saveSnapshot({
          poolAddress: "PoolA",
          timestamp: Date.now(),
          activeBinId: 5000,
          tvlUsd: 1000,
          volume24hUsd: 100,
          fees24hUsd: 10,
          apr: 1,
          currentPrice: 0.0737,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          binArray: {
            lowerBinId: 4980,
            upperBinId: 5020,
            bins: [{ binId: 5000, price: 0.0737, reserveX: 1n, reserveY: 1n, liquiditySupply: 1n }],
            activeBinId: 5000,
            binStep: 10,
            reservesKnown: true,
          },
          statsSource: "heuristic",
        });

        const applied = yield* db.applyPriceScaleMigration!([
          { poolAddress: "PoolA", factor: 1000 },
        ]);
        return {
          applied,
          position: yield* db.getPosition(pos.positionId),
          latestPrice: yield* db.getLatestSnapshotPrice("PoolA"),
          flag: yield* db.getMetadata(PRICE_SCALE_MIGRATION_KEY),
        };
      }),
      layer,
    );

    expect(result.applied).toEqual({ positions: 1, snapshots: 1 });
    expect(result.position?.entryPriceUsd).toBeCloseTo(75.8, 6);
    expect(result.latestPrice).toBeCloseTo(73.7, 6);
    expect(result.flag).toBe("applied");
  });

  it("factor 1 (equal-decimals pool) is a no-op but still marks applied", () => {
    const layer = DbLive(":memory:");
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pos = makePosition("PoolB", null);
        pos.entryPriceUsd = 42.5; // already real (meme/USDC, 6/6 decimals)
        yield* db.savePosition(pos);

        const applied = yield* db.applyPriceScaleMigration!([{ poolAddress: "PoolB", factor: 1 }]);
        return {
          applied,
          position: yield* db.getPosition(pos.positionId),
          flag: yield* db.getMetadata(PRICE_SCALE_MIGRATION_KEY),
        };
      }),
      layer,
    );

    expect(result.applied).toEqual({ positions: 1, snapshots: 0 });
    expect(result.position?.entryPriceUsd).toBeCloseTo(42.5, 6);
    expect(result.flag).toBe("applied");
  });
});

describe("DbService — audit retention prune (AX-T)", () => {
  function makeAudit(id: string, timestamp: number) {
    return {
      id,
      timestamp,
      cycleId: "1",
      poolAddress: "PoolA",
      action: "HOLD",
      confidence: 0.5,
      reasoning: "test",
      metricsJson: "{}",
      riskResultJson: "{}",
      executed: false,
      paperTrading: true,
      txSignature: null,
      error: null,
      ruleIdsJson: "[]",
      policyVersion: "1",
      positionId: null,
    };
  }

  it("pruneAudit deletes only rows older than the cutoff and reports the count", () => {
    const layer = DbLive(":memory:");
    const now = Date.now();
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveAudit(makeAudit("old-1", now - 40 * 86_400_000));
        yield* db.saveAudit(makeAudit("old-2", now - 31 * 86_400_000));
        yield* db.saveAudit(makeAudit("fresh", now - 1 * 86_400_000));
        const pruned = yield* db.pruneAudit(now - 30 * 86_400_000);
        const remaining = yield* db.getRecentAudit(10);
        return { pruned, ids: remaining.map((r) => r.id) };
      }),
      layer,
    );
    expect(result.pruned).toBe(2);
    expect(result.ids).toEqual(["fresh"]);
  });

  it("pruneAudit with a cutoff before all rows deletes nothing", () => {
    const layer = DbLive(":memory:");
    const now = Date.now();
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveAudit(makeAudit("fresh", now));
        return yield* db.pruneAudit(now - 365 * 86_400_000);
      }),
      layer,
    );
    expect(result).toBe(0);
  });
});

describe("DbService — bounded price-anchor read (R20)", () => {
  function anchorSnapshot(timestamp: number) {
    return {
      poolAddress: "PoolAnchor",
      timestamp,
      activeBinId: 5000,
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      binArray: {
        lowerBinId: 4980,
        upperBinId: 5020,
        bins: [],
        activeBinId: 5000,
        binStep: 10,
        reservesKnown: true,
      },
      statsSource: "datapi" as const,
    };
  }

  it("returns the oldest row plus the newest N, deduplicated and ascending", () => {
    const layer = DbLive(":memory:");
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        for (let timestamp = 1_000; timestamp < 1_005; timestamp += 1) {
          yield* db.saveSnapshot(anchorSnapshot(timestamp));
        }
        const anchors = db.getSnapshotPriceAnchors;
        if (anchors === undefined) throw new Error("getSnapshotPriceAnchors missing");
        const rows = yield* anchors("PoolAnchor", 0, 10_000, 2);
        const shortRows = yield* anchors("PoolAnchor", 0, 1_001, 2);
        return {
          timestamps: rows.map((row) => row.timestamp),
          short: shortRows.map((row) => row.timestamp),
        };
      }),
      layer,
    );
    expect(result.timestamps).toEqual([1_000, 1_003, 1_004]);
    expect(result.short).toEqual([1_000, 1_001]);
  });
});

describe("DbService — narrow snapshot series", () => {
  it("projects timestamp/price/volume/source within the window, ascending", () => {
    const layer = DbLive(":memory:");
    const result = run(
      Effect.gen(function* () {
        const db = yield* DbService;
        for (const [timestamp, statsSource] of [
          [1_000, "heuristic"],
          [2_000, "datapi"],
          [3_000, "geckoterminal"],
          [4_000, "datapi"],
        ] as const) {
          yield* db.saveSnapshot({
            poolAddress: "PoolSeries",
            timestamp,
            activeBinId: 5000,
            tvlUsd: 100_000,
            volume24hUsd: timestamp / 10,
            fees24hUsd: 300,
            apr: 60,
            currentPrice: timestamp / 100,
            binStep: 10,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            binArray: { lowerBinId: 4980, upperBinId: 5020, bins: [], activeBinId: 5000 },
            statsSource,
          });
        }
        const series = db.getSnapshotSeries;
        if (series === undefined) throw new Error("getSnapshotSeries missing");
        return yield* series("PoolSeries", 2_000, 3_000);
      }),
      layer,
    );
    expect(result).toEqual([
      { timestamp: 2_000, currentPrice: 20, volume24hUsd: 200, statsSource: "datapi" },
      { timestamp: 3_000, currentPrice: 30, volume24hUsd: 300, statsSource: "geckoterminal" },
    ]);
    expect(Object.keys(result[0] ?? {}).sort()).toEqual([
      "currentPrice",
      "statsSource",
      "timestamp",
      "volume24hUsd",
    ]);
  });
});
