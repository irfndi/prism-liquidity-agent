import { describe, it, expect } from "vitest";
import { Effect, Layer } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";

async function runAsync<T, E>(
  effect: Effect.Effect<T, E, DbService>,
  layer: Layer.Layer<DbService, never, never>,
): Promise<T> {
  return Effect.runPromise(Effect.provide(effect, layer));
}
import {
  computeClosedTradeStats,
  computePoolReconciliation,
  computeSummary,
  displaySymbolFor,
  enrichPositionSymbols,
  enterEvidenceFromMetadata,
  exitEconomicsFromMetadata,
  exitReasonFromMetadata,
  exitReasonTag,
  foldHistoryEvents,
  formatAge,
  type HistoryEventView,
  formatPosition,
  groupClosedTradeUnits,
  readPositionsWithPending,
  toJsonOutput,
  toHistoryJsonOutput,
} from "../cli/portfolio.js";
import {
  serializeCache,
  metaCacheKey,
  TOKEN_META_CACHE_NAMESPACE,
} from "../engine/token-metadata-cache.js";
import type { PositionRecord } from "../engine/db-service.js";
// Per-field defaulting split out of makePosition to stay under the complexity cap;
// each helper returns a partial of the same defaulted values makePosition always produced.
function marketIdentityDefaults(
  tokenXSymbol: string | undefined,
  tokenYSymbol: string | undefined,
  activeBinId: number | undefined,
  lowerBinId: number | undefined,
  upperBinId: number | undefined,
) {
  return {
    tokenXSymbol: tokenXSymbol ?? "SOL",
    tokenYSymbol: tokenYSymbol ?? "USDC",
    activeBinId: activeBinId ?? 5000,
    lowerBinId: lowerBinId ?? 4980,
    upperBinId: upperBinId ?? 5020,
  };
}

function marketLedgerDefaults(
  depositedUsd: number | undefined,
  currentValueUsd: number | undefined,
  timestamp: number | undefined,
  outOfRangeSince: number | null | undefined,
  oorCycleCount: number | undefined,
  lastFeeClaimAt: number | undefined,
) {
  return {
    depositedUsd: depositedUsd ?? 1000,
    currentValueUsd: currentValueUsd ?? 1000,
    timestamp: timestamp ?? Date.now(),
    outOfRangeSince: outOfRangeSince ?? null,
    oorCycleCount: oorCycleCount ?? 0,
    lastFeeClaimAt: lastFeeClaimAt ?? Date.now(),
  };
}

function positionMarketDefaults(overrides: Partial<PositionRecord>) {
  return {
    ...marketLedgerDefaults(
      overrides.depositedUsd,
      overrides.currentValueUsd,
      overrides.timestamp,
      overrides.outOfRangeSince,
      overrides.oorCycleCount,
      overrides.lastFeeClaimAt,
    ),
    ...marketIdentityDefaults(
      overrides.tokenXSymbol,
      overrides.tokenYSymbol,
      overrides.activeBinId,
      overrides.lowerBinId,
      overrides.upperBinId,
    ),
  };
}

function lifecycleExitDefaults(
  trailingStopThreshold: number | null | undefined,
  highestValueUsd: number | null | undefined,
  lastRebalanceAt: number | undefined,
  paperExitedAt: number | null | undefined,
  closedAt: number | null | undefined,
  realizedPnlUsd: number | null | undefined,
) {
  return {
    trailingStopThreshold: trailingStopThreshold ?? null,
    highestValueUsd: highestValueUsd ?? null,
    lastRebalanceAt: lastRebalanceAt ?? 0,
    paperExitedAt: paperExitedAt ?? null,
    closedAt: closedAt ?? null,
    realizedPnlUsd: realizedPnlUsd ?? null,
  };
}

function lifecycleEntryDefaults(
  entrySignalTimestamp: number | null | undefined,
  entrySignalSnapshotId: number | null | undefined,
  entryPriceUsd: number | null | undefined,
  entryAmountXUsd: number | null | undefined,
  entryAmountYUsd: number | null | undefined,
  cumulativeFeesClaimedUsd: number | undefined,
  cumulativeRewardsClaimedUsd: number | undefined,
) {
  return {
    entrySignalTimestamp: entrySignalTimestamp ?? null,
    entrySignalSnapshotId: entrySignalSnapshotId ?? null,
    entryPriceUsd: entryPriceUsd ?? null,
    entryAmountXUsd: entryAmountXUsd ?? null,
    entryAmountYUsd: entryAmountYUsd ?? null,
    cumulativeFeesClaimedUsd: cumulativeFeesClaimedUsd ?? 0,
    cumulativeRewardsClaimedUsd: cumulativeRewardsClaimedUsd ?? 0,
  };
}

function positionLifecycleDefaults(overrides: Partial<PositionRecord>) {
  return {
    ...lifecycleExitDefaults(
      overrides.trailingStopThreshold,
      overrides.highestValueUsd,
      overrides.lastRebalanceAt,
      overrides.paperExitedAt,
      overrides.closedAt,
      overrides.realizedPnlUsd,
    ),
    ...lifecycleEntryDefaults(
      overrides.entrySignalTimestamp,
      overrides.entrySignalSnapshotId,
      overrides.entryPriceUsd,
      overrides.entryAmountXUsd,
      overrides.entryAmountYUsd,
      overrides.cumulativeFeesClaimedUsd,
      overrides.cumulativeRewardsClaimedUsd,
    ),
  };
}

function makePosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  const poolAddress = overrides.poolAddress ?? "Pool111111111111111111111111111111111111111";
  const positionPubKey = overrides.positionPubKey ?? null;
  return {
    positionId: overrides.positionId ?? positionPubKey ?? `paper-${poolAddress}`,
    poolAddress,
    positionPubKey,
    ...positionMarketDefaults(overrides),
    ...positionLifecycleDefaults(overrides),
  };
}

describe("computeSummary", () => {
  it("returns zeros for empty positions", () => {
    const summary = computeSummary([]);
    expect(summary.totalDepositedUsd).toBe(0);
    expect(summary.totalCurrentValueUsd).toBe(0);
    expect(summary.totalUnrealizedPnlUsd).toBe(0);
    expect(summary.totalUnrealizedPnlPct).toBe(0);
    expect(summary.positionCount).toBe(0);
  });

  it("computes correct P&L for a single profitable position", () => {
    const positions = [makePosition({ depositedUsd: 1000, currentValueUsd: 1200 })];
    const summary = computeSummary(positions);
    expect(summary.totalDepositedUsd).toBe(1000);
    expect(summary.totalCurrentValueUsd).toBe(1200);
    expect(summary.totalUnrealizedPnlUsd).toBe(200);
    expect(summary.totalUnrealizedPnlPct).toBeCloseTo(20, 5);
    expect(summary.positionCount).toBe(1);
  });

  it("computes correct P&L for a single losing position", () => {
    const positions = [makePosition({ depositedUsd: 1000, currentValueUsd: 800 })];
    const summary = computeSummary(positions);
    expect(summary.totalUnrealizedPnlUsd).toBe(-200);
    expect(summary.totalUnrealizedPnlPct).toBeCloseTo(-20, 5);
  });

  it("aggregates multiple positions correctly", () => {
    const positions = [
      makePosition({ poolAddress: "pool1", depositedUsd: 1000, currentValueUsd: 1200 }),
      makePosition({ poolAddress: "pool2", depositedUsd: 2000, currentValueUsd: 1900 }),
      makePosition({ poolAddress: "pool3", depositedUsd: 500, currentValueUsd: 600 }),
    ];
    const summary = computeSummary(positions);
    expect(summary.totalDepositedUsd).toBe(3500);
    expect(summary.totalCurrentValueUsd).toBe(3700);
    expect(summary.totalUnrealizedPnlUsd).toBe(200);
    expect(summary.totalUnrealizedPnlPct).toBeCloseTo(5.714, 2);
    expect(summary.positionCount).toBe(3);
  });

  it("handles position with zero deposited", () => {
    const positions = [makePosition({ depositedUsd: 0, currentValueUsd: 100 })];
    const summary = computeSummary(positions);
    expect(summary.totalUnrealizedPnlPct).toBe(0);
  });

  it("(v) includes claimed rewards in totals (additive to P&L, separate from fees)", () => {
    const positions = [
      makePosition({
        poolAddress: "pool1",
        depositedUsd: 1000,
        currentValueUsd: 1200,
        cumulativeFeesClaimedUsd: 25,
        cumulativeRewardsClaimedUsd: 40,
      }),
      makePosition({ poolAddress: "pool2", depositedUsd: 2000, currentValueUsd: 1900 }),
    ];
    const summary = computeSummary(positions);
    expect(summary.totalFeesClaimedUsd).toBe(25);
    expect(summary.totalRewardsClaimedUsd).toBe(40);
    // 3100 current + 25 fees + 40 rewards − 3000 deposited
    expect(summary.totalUnrealizedPnlUsd).toBe(165);
  });
});

describe("formatAge", () => {
  it("returns minutes for recent timestamps", () => {
    const ts = Date.now() - 5 * 60 * 1000; // 5 minutes ago
    expect(formatAge(ts)).toBe("5m");
  });

  it("returns hours and minutes", () => {
    const ts = Date.now() - 2 * 60 * 60 * 1000 - 30 * 60 * 1000; // 2h 30m ago
    expect(formatAge(ts)).toBe("2h 30m");
  });

  it("returns days and hours", () => {
    const ts = Date.now() - 3 * 24 * 60 * 60 * 1000 - 5 * 60 * 60 * 1000; // 3d 5h ago
    expect(formatAge(ts)).toBe("3d 5h");
  });

  it("returns 'just now' for future timestamps", () => {
    const ts = Date.now() + 60000; // 1 minute in the future
    expect(formatAge(ts)).toBe("just now");
  });

  it("returns '0m' for current timestamp", () => {
    const ts = Date.now();
    expect(formatAge(ts)).toBe("0m");
  });
});

describe("toJsonOutput", () => {
  it("includes pending-close exposure with an explicit marker", async () => {
    const layer = DbLive(":memory:");
    const positions = await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        const position = makePosition({
          positionId: "pending-position",
          positionPubKey: "pending-position",
          depositedUsd: 1_000,
          currentValueUsd: 900,
        });
        yield* db.savePosition(position);
        yield* db.markClosePendingVerification(position.positionId, 123);
        return yield* readPositionsWithPending(db);
      }),
      layer,
    );
    expect(positions).toHaveLength(1);
    expect(positions[0]?.closePendingVerificationAt).toBe(123);
    const json = toJsonOutput(positions);
    expect(json.equity.positionCount).toBe(1);
    expect(json.positions[0]?.closePendingVerificationAt).toBe(123);
    expect(formatPosition(positions[0]!, null)).toContain("EXIT PENDING");
  });

  it("produces correct JSON structure for active positions", () => {
    const positions = [
      makePosition({
        poolAddress: "pool1",
        positionPubKey: "PubKey123",
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        depositedUsd: 1000,
        currentValueUsd: 1200,
        lowerBinId: 4980,
        upperBinId: 5020,
        activeBinId: 5000,
        timestamp: 1700000000000,
      }),
    ];

    const json = toJsonOutput(positions);
    expect(json.positions).toHaveLength(1);
    expect(json.positions[0]).toBeDefined();
    if (json.positions[0]) {
      expect(json.positions[0].poolAddress).toBe("pool1");
      expect(json.positions[0].poolName).toBe("SOL/USDC");
      expect(json.positions[0].positionPubKey).toBe("PubKey123");
      expect(json.positions[0].depositedUsd).toBe(1000);
      expect(json.positions[0].currentValueUsd).toBe(1200);
      expect(json.positions[0].unrealizedPnlUsd).toBe(200);
      expect(json.positions[0].unrealizedPnlPct).toBe(20);
      expect(json.positions[0].activeBinId).toBe(5000);
      expect(json.positions[0].lowerBinId).toBe(4980);
      expect(json.positions[0].upperBinId).toBe(5020);
      expect(json.positions[0].timestamp).toBe(1700000000000);
      expect(json.positions[0].outOfRangeSince).toBeNull();
    }
    expect(json.summary.totalDepositedUsd).toBe(1000);
    expect(json.summary.totalUnrealizedPnlUsd).toBe(200);
  });

  it("includes positionPubKey null when not set", () => {
    const positions = [makePosition({ positionPubKey: null })];
    const json = toJsonOutput(positions);
    expect(json.positions[0]).toBeDefined();
    if (json.positions[0]) {
      expect(json.positions[0].positionPubKey).toBeNull();
    }
  });

  it("handles empty positions", () => {
    const json = toJsonOutput([]);
    expect(json.positions).toHaveLength(0);
    expect(json.summary.positionCount).toBe(0);
    expect(json.summary.totalDepositedUsd).toBe(0);
  });
});

describe("toHistoryJsonOutput", () => {
  it("produces correct JSON structure for exited positions", () => {
    const positions = [
      makePosition({
        poolAddress: "pool1",
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        depositedUsd: 1000,
        currentValueUsd: 900,
        paperExitedAt: 1700000000000,
      }),
    ];

    const json = toHistoryJsonOutput(positions);
    expect(json.positions).toHaveLength(1);
    expect(json.positions[0]).toBeDefined();
    if (json.positions[0]) {
      expect(json.positions[0].poolAddress).toBe("pool1");
      expect(json.positions[0].poolName).toBe("SOL/USDC");
      expect(json.positions[0].depositedUsd).toBe(1000);
      expect(json.positions[0].exitValueUsd).toBe(900);
      expect(json.positions[0].realizedPnlUsd).toBeNull();
      expect(json.positions[0].realizedPnlPct).toBeNull();
      expect(json.positions[0].paperExitedAt).toBe(1700000000000);
    }
    expect(json.summary.totalDepositedUsd).toBe(1000);
    expect(json.summary.totalUnrealizedPnlUsd).toBe(-100);
    expect(json.summary.positionCount).toBe(1);
  });

  it("handles empty positions", () => {
    const json = toHistoryJsonOutput([]);
    expect(json.positions).toHaveLength(0);
    expect(json.summary.positionCount).toBe(0);
    expect(json.summary.totalDepositedUsd).toBe(0);
  });

  it("prefers the stored realizedPnlUsd over the legacy fallback", () => {
    const positions = [
      makePosition({
        poolAddress: "pool1",
        depositedUsd: 1000,
        currentValueUsd: 1100,
        cumulativeFeesClaimedUsd: 25,
        closedAt: 1700000000000,
        realizedPnlUsd: 125,
      }),
    ];
    const json = toHistoryJsonOutput(positions);
    expect(json.positions[0]).toBeDefined();
    if (json.positions[0]) {
      expect(json.positions[0].realizedPnlUsd).toBe(125);
      expect(json.positions[0].realizedPnlPct).toBeCloseTo(12.5, 5);
      expect(json.positions[0].feesClaimedUsd).toBe(25);
      expect(json.positions[0].closedAt).toBe(1700000000000);
    }
  });
});

describe("Wave 4 — PnL accounting fields", () => {
  it("toJsonOutput surfaces entry price, fees, HODL benchmark, IL and time-in-range", () => {
    const positions = [
      makePosition({
        poolAddress: "pool1",
        depositedUsd: 1000,
        currentValueUsd: 1100,
        cumulativeFeesClaimedUsd: 25,
        entryPriceUsd: 100,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        timestamp: Date.now() - 24 * 60 * 60 * 1000,
      }),
    ];
    const prices = new Map([["pool1", 110]]);
    const json = toJsonOutput(positions, prices);

    expect(json.positions[0]).toBeDefined();
    const p = json.positions[0]!;
    expect(p.entryPriceUsd).toBe(100);
    expect(p.feesClaimedUsd).toBe(25);
    // unrealized = 1100 + 25 − 1000 = 125
    expect(p.unrealizedPnlUsd).toBeCloseTo(125, 6);
    expect(p.unrealizedPnlPct).toBeCloseTo(12.5, 4);
    // HODL = 500 × (110/100) + 500 = 1050 → IL vs HODL = 1100 − 1050 = 50
    expect(p.hodlValueUsd).toBeCloseTo(1050, 6);
    expect(p.ilVsHodlUsd).toBeCloseTo(50, 6);
    expect(p.timeInRangePct).toBe(100);
    expect(p.feeAprPct).toBeCloseTo(912.5, 1);
    expect(json.summary.totalFeesClaimedUsd).toBe(25);
    expect(json.summary.totalUnrealizedPnlUsd).toBeCloseTo(125, 6);
  });

  it("toJsonOutput degrades to null benchmarks for pre-migration rows", () => {
    const positions = [
      makePosition({ poolAddress: "pool1", depositedUsd: 1000, currentValueUsd: 1200 }),
    ];
    const json = toJsonOutput(positions, new Map([["pool1", 110]]));
    const p = json.positions[0]!;
    expect(p.entryPriceUsd).toBeNull();
    expect(p.hodlValueUsd).toBeNull();
    expect(p.ilVsHodlUsd).toBeNull();
    // Legacy PnL model still works.
    expect(p.unrealizedPnlUsd).toBeCloseTo(200, 6);
  });

  it("formatPosition renders fees, IL-vs-HODL and time-in-range lines", () => {
    const pos = makePosition({
      poolAddress: "pool1",
      depositedUsd: 1000,
      currentValueUsd: 1100,
      cumulativeFeesClaimedUsd: 25,
      entryPriceUsd: 100,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      timestamp: Date.now() - 3_600_000,
    });
    const text = formatPosition(pos, 110);
    expect(text).toContain("Fees:");
    expect(text).toContain("$25.00");
    expect(text).toContain("IL vs HODL:");
    expect(text).toContain("In range:");
    expect(text).toContain("100.0%");
  });

  it("formatPosition shows n/a for IL-vs-HODL when entry data is missing", () => {
    const pos = makePosition({ poolAddress: "pool1" });
    const text = formatPosition(pos, 110);
    expect(text).toContain("IL vs HODL: n/a");
  });
});

describe("portfolio — DB integration", () => {
  function buildLayer() {
    return DbLive(":memory:");
  }

  it("retrieves active positions from DB", async () => {
    const layer = buildLayer();
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({ poolAddress: "pool1", depositedUsd: 1000, currentValueUsd: 1100 }),
      );
      yield* db.savePosition(
        makePosition({ poolAddress: "pool2", depositedUsd: 2000, currentValueUsd: 1900 }),
      );
      const positions = yield* db.getAllPositions();
      return positions;
    });
    const positions = await runAsync(effect, layer);
    expect(positions).toHaveLength(2);
    const addresses = positions.map((p) => p.poolAddress);
    expect(addresses).toContain("pool1");
    expect(addresses).toContain("pool2");
  });

  it("excludes paper-exited positions from active list", async () => {
    const layer = buildLayer();
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(makePosition({ poolAddress: "active1" }));
      yield* db.savePosition(makePosition({ poolAddress: "active2" }));
      yield* db.savePosition(makePosition({ poolAddress: "exited1", paperExitedAt: Date.now() }));
      const active = yield* db.getAllPositions();
      const exited = yield* db.getPaperExitedPositions();
      return { active, exited };
    });
    const result = await runAsync(effect, layer);
    expect(result.active).toHaveLength(2);
    expect(result.exited).toHaveLength(1);
    expect(result.exited[0]).toBeDefined();
    if (result.exited[0]) {
      expect(result.exited[0].poolAddress).toBe("exited1");
    }
  });

  it("computes P&L from stored positions", async () => {
    const layer = buildLayer();
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({ poolAddress: "pool1", depositedUsd: 1000, currentValueUsd: 1200 }),
      );
      yield* db.savePosition(
        makePosition({ poolAddress: "pool2", depositedUsd: 2000, currentValueUsd: 1800 }),
      );
      const positions = yield* db.getAllPositions();
      const summary = computeSummary(positions);
      return summary;
    });
    const summary = await runAsync(effect, layer);
    expect(summary.totalDepositedUsd).toBe(3000);
    expect(summary.totalCurrentValueUsd).toBe(3000);
    expect(summary.totalUnrealizedPnlUsd).toBe(0);
    expect(summary.positionCount).toBe(2);
  });
});

describe("legacy mint-prefix symbol enrichment", () => {
  const STONK_MINT = "6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx";
  const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

  function enrichmentSnapshot(poolAddress: string, tokenXSymbol: string) {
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
      tokenXSymbol,
      tokenYSymbol: "USDC",
      binArray: {
        lowerBinId: 4980,
        upperBinId: 5020,
        bins: [],
        activeBinId: 5000,
        binStep: 10,
        reservesKnown: true,
      },
      tokenXMint: STONK_MINT,
      tokenYMint: USDC_MINT,
    };
  }

  it("displaySymbolFor only replaces a stored mint-prefix symbol", () => {
    expect(displaySymbolFor("6GmA", STONK_MINT, "STONK")).toBe("STONK");
    expect(displaySymbolFor("STONK", STONK_MINT, "OTHER")).toBe("STONK");
    expect(displaySymbolFor("6GmA", STONK_MINT, "6GmA")).toBe("6GmA");
    expect(displaySymbolFor("6GmA", undefined, "STONK")).toBe("6GmA");
    expect(displaySymbolFor("6GmA", STONK_MINT, undefined)).toBe("6GmA");
  });

  it("enrichPositionSymbols resolves per-pool leg mints without mutating inputs", () => {
    const pos = makePosition({
      poolAddress: "pool-stonk",
      tokenXSymbol: "6GmA",
      tokenYSymbol: "USDC",
    });
    const enriched = enrichPositionSymbols(
      [pos],
      new Map([["pool-stonk", { tokenXMint: STONK_MINT, tokenYMint: USDC_MINT }]]),
      new Map([[STONK_MINT, "STONK"]]),
    );
    expect(enriched[0]?.tokenXSymbol).toBe("STONK");
    expect(enriched[0]?.tokenYSymbol).toBe("USDC");
    expect(pos.tokenXSymbol).toBe("6GmA");
  });

  it("readPositionsWithPending enriches from the latest snapshot symbol", async () => {
    const positions = await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            poolAddress: "pool-stonk",
            tokenXSymbol: "6GmA",
            tokenYSymbol: "USDC",
          }),
        );
        yield* db.saveSnapshot(enrichmentSnapshot("pool-stonk", "STONK"));
        return yield* readPositionsWithPending(db);
      }),
      DbLive(":memory:"),
    );
    expect(positions[0]?.tokenXSymbol).toBe("STONK");
    expect(positions[0]?.tokenYSymbol).toBe("USDC");
  });

  it("readPositionsWithPending enriches from the persisted metadata cache", async () => {
    const positions = await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            poolAddress: "pool-stonk",
            tokenXSymbol: "6GmA",
            tokenYSymbol: "USDC",
          }),
        );
        // Snapshot itself was written during the bug window (prefix symbol),
        // but the persisted adapter cache now carries the real symbol.
        yield* db.saveSnapshot(enrichmentSnapshot("pool-stonk", "6GmA"));
        yield* db.setMetadata(
          metaCacheKey(TOKEN_META_CACHE_NAMESPACE),
          serializeCache(
            new Map([
              [STONK_MINT, { meta: { symbol: "STONK", decimals: 6 }, fetchedAt: Date.now() }],
            ]),
          ),
        );
        return yield* readPositionsWithPending(db);
      }),
      DbLive(":memory:"),
    );
    expect(positions[0]?.tokenXSymbol).toBe("STONK");
  });

  it("leaves the stored symbol unchanged when no real symbol is known", async () => {
    const positions = await runAsync(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            poolAddress: "pool-stonk",
            tokenXSymbol: "6GmA",
            tokenYSymbol: "USDC",
          }),
        );
        return yield* readPositionsWithPending(db);
      }),
      DbLive(":memory:"),
    );
    expect(positions[0]?.tokenXSymbol).toBe("6GmA");
  });
});

describe("reward reporting (Wave 8)", () => {
  it("(v) formatPosition shows a Rewards line only when rewards were claimed", () => {
    const withRewards = formatPosition(makePosition({ cumulativeRewardsClaimedUsd: 42.5 }), null);
    expect(withRewards).toContain("Rewards:");
    expect(withRewards).toContain("$42.50");

    const without = formatPosition(makePosition(), null);
    expect(without).not.toContain("Rewards:");
  });

  it("(v) toJsonOutput exposes rewardsClaimedUsd per position and in the summary", () => {
    const json = toJsonOutput([
      makePosition({ poolAddress: "pool1", cumulativeRewardsClaimedUsd: 40 }),
      makePosition({ poolAddress: "pool2" }),
    ]);
    expect(json.positions[0]?.rewardsClaimedUsd).toBe(40);
    expect(json.positions[1]?.rewardsClaimedUsd).toBe(0);
    expect(json.summary.totalRewardsClaimedUsd).toBe(40);
  });

  it("(v) toHistoryJsonOutput surfaces rewards for exited positions", () => {
    const json = toHistoryJsonOutput([
      makePosition({
        poolAddress: "pool1",
        cumulativeFeesClaimedUsd: 25,
        cumulativeRewardsClaimedUsd: 40,
        closedAt: 1700000000000,
        realizedPnlUsd: 165,
      }),
    ]);
    expect(json.positions[0]?.rewardsClaimedUsd).toBe(40);
    expect(json.positions[0]?.feesClaimedUsd).toBe(25);
  });

  it("(v) keeps unresolved realized PnL null in history output", () => {
    const json = toHistoryJsonOutput([
      makePosition({
        poolAddress: "pool1",
        depositedUsd: 1000,
        currentValueUsd: 1100,
        cumulativeFeesClaimedUsd: 25,
        cumulativeRewardsClaimedUsd: 40,
        paperExitedAt: 1700000000000,
      }),
    ]);
    expect(json.positions[0]?.realizedPnlUsd).toBeNull();
    expect(json.positions[0]?.realizedPnlPct).toBeNull();
    expect(json.stats.missingOutcomes).toBe(1);
  });
});

describe("closed-trade evidence", () => {
  const closed = (realizedPnlUsd: number | null, at: number) =>
    makePosition({
      poolAddress: "pool1",
      depositedUsd: 100,
      currentValueUsd: 100,
      realizedPnlUsd,
      closedAt: at,
    });

  it("computes expectancy, profit factor and drawdown (win rate alone misleads)", () => {
    // +10, +10, −15: 66.7% win rate but net +5, expectancy +1.67.
    const stats = computeClosedTradeStats([closed(10, 3), closed(10, 1), closed(-15, 2)]);
    expect(stats.totalRows).toBe(3);
    expect(stats.missingOutcomes).toBe(0);
    expect(stats.count).toBe(3);
    expect(stats.wins).toBe(2);
    expect(stats.losses).toBe(1);
    expect(stats.winRatePct).toBeCloseTo(66.6667, 3);
    expect(stats.netPnlUsd).toBe(5);
    expect(stats.expectancyUsd).toBeCloseTo(5 / 3, 10);
    expect(stats.avgWinUsd).toBe(10);
    expect(stats.avgLossUsd).toBe(-15);
    expect(stats.profitFactor).toBeCloseTo(20 / 15, 10);
    // Curve 10 → −5 → 5: peak 10, trough −5 → drawdown 15.
    expect(stats.maxDrawdownUsd).toBe(15);
  });

  it("skips NULL realized rows (unpriced exits are unknown, never breakeven)", () => {
    const stats = computeClosedTradeStats([closed(null, 1), closed(10, 2)]);
    expect(stats.totalRows).toBe(2);
    expect(stats.missingOutcomes).toBe(1);
    expect(stats.count).toBe(1);
    expect(stats.netPnlUsd).toBe(10);
    expect(stats.profitFactor).toBeNull();
  });

  it("returns nulls (not zeros) on an empty ledger", () => {
    const stats = computeClosedTradeStats([]);
    expect(stats.totalRows).toBe(0);
    expect(stats.missingOutcomes).toBe(0);
    expect(stats.count).toBe(0);
    expect(stats.winRatePct).toBeNull();
    expect(stats.netPnlUsd).toBeNull();
    expect(stats.netPnlSol).toBeNull();
    expect(stats.expectancyUsd).toBeNull();
    expect(stats.profitFactor).toBeNull();
    expect(stats.maxDrawdownUsd).toBeNull();
  });

  it("(AX-R) sums SOL realized independently and surfaces it per position + in JSON", () => {
    const withSol = {
      ...makePosition({
        poolAddress: "pool1",
        depositedUsd: 100,
        currentValueUsd: 100,
        realizedPnlUsd: 5,
        closedAt: 2,
      }),
      realizedPnlSol: 0,
    };
    const legacy = {
      ...makePosition({
        poolAddress: "pool1",
        depositedUsd: 100,
        currentValueUsd: 100,
        realizedPnlUsd: -3,
        closedAt: 1,
      }),
      realizedPnlSol: null,
    };
    const stats = computeClosedTradeStats([withSol, legacy]);
    // SOL-known rows only: the legacy (null-SOL) leg is filtered, never 0.
    expect(stats.netPnlUsd).toBe(2);
    expect(stats.netPnlSol).toBe(0);
    const json = toHistoryJsonOutput([withSol, legacy]);
    expect(json.positions[0]!.realizedPnlSol).toBe(0);
    expect(json.positions[1]!.realizedPnlSol).toBeNull();
    expect(json.summary.totalRealizedPnlSol).toBe(0);
  });

  it("tags exit reasons and entry cohorts from event metadata", () => {
    expect(exitReasonTag("[trailing-stop] peak breached")).toBe("trailing-stop");
    expect(exitReasonTag("no bracket here")).toBe("unknown");
    expect(exitReasonTag(null)).toBe("unknown");
    expect(exitReasonTag("[position-loss-cap] lost 40%")).toBe("position-loss-cap");
    expect(exitReasonTag("[w15] depeg")).toBe("w15");
    expect(exitReasonTag("[dust-cleanup] below floor")).toBe("dust-cleanup");
    expect(exitReasonTag("High volatility (σ=3.10) + 5% drift — exit")).toBe("volatility");
    expect(exitReasonTag("Trailing stop: value dropped 12% from peak")).toBe("trailing-stop");
    expect(exitReasonTag("IL dominance: $9.10 IL exceeds 2× cumulative fees")).toBe("il-dominance");
    expect(exitReasonTag("TVL dropped 40.0% — capital protection exit")).toBe("tvl-drop");
    expect(exitReasonTag("Volume authenticity 0.10 below threshold")).toBe("volume-authenticity");
    expect(exitReasonTag("Fee/IL ratio 0.20 below 0.5")).toBe("fee-il");
    expect(exitReasonTag("Rotation: runner net 5000% APR >= 5x held net")).toBe("rotation");
    expect(exitReasonTag("[oor] High volatility aftershock")).toBe("oor");
    expect(enterEvidenceFromMetadata(JSON.stringify({ ladder: "tight" })).cohort).toBe("tight");
    expect(enterEvidenceFromMetadata(JSON.stringify({ ladder: "wide" })).cohort).toBe("wide");
    expect(enterEvidenceFromMetadata(JSON.stringify({ strategySpec: "spot" })).cohort).toBe(
      "single",
    );
    expect(enterEvidenceFromMetadata(null).cohort).toBe("unknown");
    expect(enterEvidenceFromMetadata("not-json").cohort).toBe("unknown");
    expect(exitReasonFromMetadata(JSON.stringify({ exitReason: "[oor] out" }))).toBe("oor");
    expect(exitReasonFromMetadata(JSON.stringify({}))).toBe("unknown");
    expect(exitReasonFromMetadata(null)).toBe("unknown");
  });

  it("pairs ladder legs into split units with capital-normalized expectancy", () => {
    // A $10+$10 tight pair vs a $20 single: dollar averages would call the
    // pair worse-or-better on size alone; expectancyPct compares like capital.
    const positions = [
      { ...closed(10, 1), positionId: "tight-1", depositedUsd: 10 },
      { ...closed(-4, 2), positionId: "tight-2", depositedUsd: 10 },
      { ...closed(2, 3), positionId: "single-1", depositedUsd: 20 },
    ];
    const enter = new Map([
      ["tight-1", { cohort: "tight", pairId: "pair-A" }],
      ["tight-2", { cohort: "wide", pairId: "pair-A" }],
      ["single-1", { cohort: "single", pairId: "single-1" }],
    ]);
    const units = groupClosedTradeUnits(positions, enter);
    expect(units).toHaveLength(2);
    const split = units.find((u) => u.kind === "split")!;
    expect(split.legs).toBe(2);
    expect(split.deployedUsd).toBe(20);
    expect(split.complete).toBe(true);
    expect(split.missingOutcomes).toBe(0);
    expect(split.netPnlUsd).toBe(6);
    expect(split.expectancyPct).toBeCloseTo(30, 10);
    const single = units.find((u) => u.kind === "single")!;
    expect(single.expectancyPct).toBeCloseTo(10, 10);
  });

  it("keeps partial pairs unpriced and reports completed-unit exposure", () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const partial = {
      ...closed(10, dayMs),
      positionId: "partial-tight",
      timestamp: 0,
    };
    const partialUnit = groupClosedTradeUnits(
      [partial],
      new Map([["partial-tight", { cohort: "tight", pairId: "partial-pair" }]]),
    )[0]!;
    expect(partialUnit.complete).toBe(false);
    expect(partialUnit.missingOutcomes).toBe(1);
    expect(partialUnit.netPnlUsd).toBeNull();
    expect(partialUnit.expectancyPct).toBeNull();
    expect(partialUnit.exposureTimeDays).toBeNull();

    const completeUnits = groupClosedTradeUnits(
      [
        { ...closed(10, dayMs), positionId: "complete-tight", timestamp: 0 },
        { ...closed(-4, 2 * dayMs), positionId: "complete-wide", timestamp: 0 },
      ],
      new Map([
        ["complete-tight", { cohort: "tight", pairId: "complete-pair" }],
        ["complete-wide", { cohort: "wide", pairId: "complete-pair" }],
      ]),
    );
    expect(completeUnits[0]?.complete).toBe(true);
    expect(completeUnits[0]?.exposureTimeDays).toBe(2);
  });

  it("leaves legacy legs without a pair id as lone unknown units", () => {
    const positions = [{ ...closed(5, 1), positionId: "old-1" }];
    const units = groupClosedTradeUnits(positions, new Map());
    expect(units).toHaveLength(1);
    expect(units[0]!.kind).toBe("unknown");
    expect(units[0]!.expectancyPct).toBeCloseTo(5, 10);
  });

  it("toHistoryJsonOutput carries stats and units", () => {
    const positions = [{ ...closed(10, 1), positionId: "tight-1" }];
    const json = toHistoryJsonOutput(positions, {
      enterByPositionId: new Map([["tight-1", { cohort: "tight", pairId: "tight-1" }]]),
    });
    expect(json.stats.count).toBe(1);
    expect(json.stats.expectancyUsd).toBe(10);
    expect(json.units).toHaveLength(1);
    expect(json.units?.[0]?.kind).toBe("tight");
    expect(json.units?.[0]?.expectancyPct).toBeCloseTo(10, 10);
    expect(json.positions[0]?.cohort).toBe("tight");
  });
});

describe("pool reconciliation (engine vs principal-only)", () => {
  const POOL = "PoolReconcile11111111111111111111111111111111";

  function pricedTrade(
    positionId: string,
    depositedUsd: number,
    realizedPnlUsd: number,
    cumulativeFeesClaimedUsd: number,
    entryOverheadUsd: number,
  ): PositionRecord {
    return {
      ...makePosition({
        poolAddress: POOL,
        positionId,
        tokenXSymbol: "WEIGHTS",
        tokenYSymbol: "SOL",
        depositedUsd,
        cumulativeFeesClaimedUsd,
        cumulativeRewardsClaimedUsd: 0,
        closedAt: 1_700_000_000_000,
        realizedPnlUsd,
      }),
      entryOverheadUsd,
    };
  }

  it("WEIGHTS-shaped pair: principal-only − (overhead+modeled) == engine exactly", () => {
    const a = pricedTrade("w-a", 31.820584, -4.901156, 1.911724, 1.275144);
    const b = pricedTrade("w-b", 29.787219, -0.130247, 0, 1.225999);
    const evidence = {
      exitEconomicsByPositionId: new Map([
        [
          "w-a",
          { grossWithdrawnUsd: 32.866268, modeledCostsUsd: 4.671696, sweepFeesUsd: 1.911724 },
        ],
        ["w-b", { grossWithdrawnUsd: 31.03397, modeledCostsUsd: 0.150999, sweepFeesUsd: 0 }],
      ]),
    };
    const pools = computePoolReconciliation([a, b], evidence);
    expect(pools).toHaveLength(1);
    const pool = pools[0]!;
    expect(pool.trades).toBe(2);
    expect(pool.pricedCount).toBe(2);
    expect(pool.depositsUsd).toBeCloseTo(61.607803, 6);
    expect(pool.engineRealizedUsd).toBeCloseTo(-5.031403, 6);
    expect(pool.principalOnlyPnlUsd).toBeCloseTo(2.292435, 6);
    expect(pool.overheadPlusModeledUsd).toBeCloseTo(7.323838, 6);
    expect((pool.principalOnlyPnlUsd ?? 0) - (pool.overheadPlusModeledUsd ?? 0)).toBeCloseTo(
      pool.engineRealizedUsd ?? 0,
      6,
    );
    expect(pool.feesClaimedUsd).toBeCloseTo(1.911724, 6);
  });

  it("flags $0-basis unpriced rows as reapedZero in pools and history rows", () => {
    const reaped = pricedTrade("w-reaped", 0, 0, 0, 0);
    const reapedRow: PositionRecord = {
      ...reaped,
      entryOverheadUsd: null,
      realizedPnlUsd: null,
    };
    const priced = pricedTrade("w-a", 31.820584, -4.901156, 1.911724, 1.275144);
    const pools = computePoolReconciliation([priced, reapedRow], {});
    expect(pools[0]?.reapedZeroCount).toBe(1);
    expect(pools[0]?.unpricedCount).toBe(1);
    const json = toHistoryJsonOutput([priced, reapedRow], {});
    expect(json.pools).toHaveLength(1);
    expect(json.positions.find((p) => p.positionId === "w-reaped")?.reapedZero).toBe(true);
    expect(json.positions.find((p) => p.positionId === "w-a")?.reapedZero).toBeUndefined();
  });

  const sweepClaim = {
    positionId: "w-a",
    event: "CLAIM",
    metadata: '{"kind":"exit_sweep"}',
    feesUsd: 1.911724,
  };
  const sweepExit = {
    positionId: "w-a",
    event: "EXIT",
    metadata: '{"grossWithdrawnUsd":32.866268,"modeledCostsUsd":4.671696}',
    feesUsd: null,
  };

  function expectSweepPreserved(events: ReadonlyArray<HistoryEventView>): void {
    const evidence = foldHistoryEvents(events);
    expect(evidence.exitEconomicsByPositionId?.get("w-a")).toEqual({
      grossWithdrawnUsd: 32.866268,
      modeledCostsUsd: 4.671696,
      sweepFeesUsd: 1.911724,
    });
  }

  it("retains sweep fees when CLAIM arrives before EXIT", () => {
    expectSweepPreserved([sweepClaim, sweepExit]);
  });

  it("retains sweep fees when EXIT arrives before CLAIM", () => {
    expectSweepPreserved([sweepExit, sweepClaim]);
  });

  function mixedCoveragePool() {
    const complete = pricedTrade("w-a", 31.820584, -4.901156, 1.911724, 1.275144);
    const legacy = pricedTrade("w-legacy", 20, -1.5, 0.25, 1.2);
    const pools = computePoolReconciliation([complete, legacy], {
      exitEconomicsByPositionId: new Map([
        [
          "w-a",
          { grossWithdrawnUsd: 32.866268, modeledCostsUsd: 4.671696, sweepFeesUsd: 1.911724 },
        ],
      ]),
    });
    return pools[0]!;
  }

  it("mixed coverage: engine subtotal matches principal population, excluded disclosed", () => {
    const pool = mixedCoveragePool();
    expect(pool.principalRows).toBe(1);
    expect(pool.principalExcludedPriced).toBe(1);
    expect(pool.engineRealizedUsd).toBeCloseTo(-6.401156, 6);
    expect(pool.engineRealizedOnPrincipalRowsUsd).toBeCloseTo(-4.901156, 6);
    // Matched-population identity still exact over principal rows.
    const principal = pool.principalOnlyPnlUsd ?? 0;
    const drag = pool.overheadPlusModeledUsd ?? 0;
    const subtotal = pool.engineRealizedOnPrincipalRowsUsd ?? 0;
    expect(principal - drag).toBeCloseTo(subtotal, 6);
  });

  it("legacy priced rows without exit economics count as principal-excluded", () => {
    const legacy = pricedTrade("w-legacy", 20, -1.5, 0.25, 1.2);
    const pools = computePoolReconciliation([legacy], {});
    expect(pools[0]?.engineRealizedUsd).toBeCloseTo(-1.5, 6);
    expect(pools[0]?.principalRows).toBe(0);
    expect(pools[0]?.principalExcludedPriced).toBe(1);
    expect(pools[0]?.principalOnlyPnlUsd).toBeNull();
  });

  it("exitEconomicsFromMetadata validates shapes fail-closed", () => {
    expect(
      exitEconomicsFromMetadata('{"grossWithdrawnUsd":32.866268,"modeledCostsUsd":4.671696}'),
    ).toEqual({ grossWithdrawnUsd: 32.866268, modeledCostsUsd: 4.671696 });
    expect(exitEconomicsFromMetadata('{"grossWithdrawnUsd":"32.8"}')).toEqual({
      grossWithdrawnUsd: null,
      modeledCostsUsd: null,
    });
    expect(exitEconomicsFromMetadata("not json")).toEqual({
      grossWithdrawnUsd: null,
      modeledCostsUsd: null,
    });
    expect(exitEconomicsFromMetadata(null)).toEqual({
      grossWithdrawnUsd: null,
      modeledCostsUsd: null,
    });
  });
});
