/** Held-pool survival: a pool dropped from every ranked set must still be
 * scanned while a position is open on it (field bug 2026-09: 228h/183h
 * survivors left the market top-K, rebuildPoolsToScan wiped them, and no exit
 * — timebox, max-age, fee-il, starvation — could ever fire). */
import { describe, expect, it } from "vitest";
import type { DiscoveredPool } from "../engine/contracts/adapter-types.js";
import {
  buildActiveScanSet,
  computeScanSetPoolScores,
  expectedPoolsAfterBudgetSkips,
  isKnownFallingKnife,
  mergePoolSet,
  nextPendingTail,
  shouldSkipNewPoolForCycleBudget,
  shouldSkipNewPoolForRpcReserve,
  snapshotPriceDrift,
  windowPriceChangePct,
  KNOWN_24H_MIN_SPAN_MS,
  MIN_FEE_WINDOW_SPAN_MS,
} from "../engine/scan-set.js";

describe("buildActiveScanSet held-pool survival", () => {
  const baseApproved: Array<string> = [];
  const base = {
    approvedPoolAddresses: baseApproved,
    marketScanPools: new Set<string>(),
    autonomousCandidatePools: new Set<string>(),
    fallenAngelCandidatePools: new Set<string>(),
    launchScanPools: new Set<string>(),
  };
  it("keeps a held pool dropped from every ranked set", () => {
    const active = buildActiveScanSet({ ...base, heldPoolAddresses: new Set(["HeldPool111"]) });
    expect(active).toContain("HeldPool111");
  });
  it("dedupes a held pool already in the market set", () => {
    const active = buildActiveScanSet({
      ...base,
      marketScanPools: new Set(["SharedPool111"]),
      heldPoolAddresses: new Set(["SharedPool111"]),
    });
    expect(active.filter((p) => p === "SharedPool111")).toHaveLength(1);
  });
  it("merges every ranked set plus held pools", () => {
    const active = buildActiveScanSet({
      approvedPoolAddresses: ["WatchPool111"],
      marketScanPools: new Set(["MarketPool111"]),
      autonomousCandidatePools: new Set(["CandidatePool111"]),
      fallenAngelCandidatePools: new Set(["AngelPool111"]),
      launchScanPools: new Set(["LaunchPool111"]),
      heldPoolAddresses: new Set(["HeldPool111"]),
    });
    for (const pool of [
      "WatchPool111",
      "MarketPool111",
      "CandidatePool111",
      "AngelPool111",
      "LaunchPool111",
      "HeldPool111",
    ]) {
      expect(active).toContain(pool);
    }
  });
  it("finishes a pending sweep before applying the fresh APR order, held pools first", () => {
    const args = {
      approvedPoolAddresses: ["WatchA", "WatchB"],
      marketScanPools: new Set(["MarketA", "MarketB"]),
      autonomousCandidatePools: new Set<string>(),
      fallenAngelCandidatePools: new Set<string>(),
      launchScanPools: new Set<string>(),
      heldPoolAddresses: new Set(["HeldPool111"]),
    };
    expect(buildActiveScanSet({ ...args, pendingTail: [] })).toEqual([
      "HeldPool111",
      "WatchA",
      "WatchB",
      "MarketA",
      "MarketB",
    ]);
    expect(buildActiveScanSet({ ...args, pendingTail: ["MarketA", "MarketB"] })).toEqual([
      "HeldPool111",
      "MarketA",
      "MarketB",
      "WatchA",
      "WatchB",
    ]);
    // A pending pool that left the scan set (or is now held) drops out.
    expect(
      buildActiveScanSet({
        ...args,
        heldPoolAddresses: new Set(["HeldPool111", "MarketB"]),
        pendingTail: ["MarketA", "MarketB", "Vanished"],
      }),
    ).toEqual(["HeldPool111", "MarketB", "MarketA", "WatchA", "WatchB"]);
  });
  it("mergePoolSet never duplicates", () => {
    const target = ["A"];
    mergePoolSet(target, new Set(["A", "B"]));
    expect(target).toEqual(["A", "B"]);
  });
  it("orders held pools before every new-candidate group (AX-X cycle budget)", () => {
    const active = buildActiveScanSet({
      approvedPoolAddresses: ["WatchPool111", "HeldWatch111"],
      marketScanPools: new Set(["MarketPool111", "HeldMarket111"]),
      autonomousCandidatePools: new Set(["CandidatePool111"]),
      fallenAngelCandidatePools: new Set(["AngelPool111"]),
      launchScanPools: new Set(["LaunchPool111"]),
      heldPoolAddresses: new Set(["HeldPool111", "HeldMarket111", "HeldWatch111"]),
    });
    // Held first (insertion order), then watchlist, market, candidates,
    // fallen angels, launch — deduped across groups.
    expect(active).toEqual([
      "HeldPool111",
      "HeldMarket111",
      "HeldWatch111",
      "WatchPool111",
      "MarketPool111",
      "CandidatePool111",
      "AngelPool111",
      "LaunchPool111",
    ]);
  });
});

describe("shouldSkipNewPoolForRpcReserve (AX-X)", () => {
  const base = {
    reservePct: 10,
    remainingFraction: 0.05,
    isHeldPool: false,
    hasHeldPositions: true,
  };
  it("skips a new pool once the remaining allowance reaches the reserve share", () => {
    expect(shouldSkipNewPoolForRpcReserve(base)).toBe(true);
    expect(shouldSkipNewPoolForRpcReserve({ ...base, remainingFraction: 0.1 })).toBe(true);
    expect(shouldSkipNewPoolForRpcReserve({ ...base, remainingFraction: 0.11 })).toBe(false);
  });
  it("never skips a held pool, and sheds nothing when no position is held", () => {
    expect(shouldSkipNewPoolForRpcReserve({ ...base, isHeldPool: true })).toBe(false);
    expect(shouldSkipNewPoolForRpcReserve({ ...base, hasHeldPositions: false })).toBe(false);
  });
  it("is off at 0 (default) and never engages without a bounded allowance", () => {
    expect(shouldSkipNewPoolForRpcReserve({ ...base, reservePct: 0 })).toBe(false);
    expect(shouldSkipNewPoolForRpcReserve({ ...base, remainingFraction: null })).toBe(false);
    expect(shouldSkipNewPoolForRpcReserve({ ...base, remainingFraction: Number.NaN })).toBe(false);
  });
});

describe("shouldSkipNewPoolForCycleBudget (AX-X)", () => {
  const base = { cycleStartedAtMs: 1_000, nowMs: 61_000, isHeldPool: false };
  it("skips a new pool once the budget is consumed", () => {
    expect(shouldSkipNewPoolForCycleBudget({ ...base, budgetMs: 60_000 })).toBe(true);
    expect(shouldSkipNewPoolForCycleBudget({ ...base, budgetMs: 120_000 })).toBe(false);
  });
  it("never skips a held pool, however far past the budget", () => {
    expect(shouldSkipNewPoolForCycleBudget({ ...base, budgetMs: 1_000, isHeldPool: true })).toBe(
      false,
    );
  });
  it("a disabled budget (0, negative, non-finite) never skips", () => {
    for (const budgetMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(shouldSkipNewPoolForCycleBudget({ ...base, budgetMs })).toBe(false);
    }
  });
  it("budget skips leave the core-data expected-pool denominator", () => {
    expect(expectedPoolsAfterBudgetSkips(10, undefined)).toBe(10);
    expect(expectedPoolsAfterBudgetSkips(10, 0)).toBe(10);
    expect(expectedPoolsAfterBudgetSkips(10, 4)).toBe(6);
    expect(expectedPoolsAfterBudgetSkips(3, 9)).toBe(0);
  });
});

describe("snapshotPriceDrift fee-window anchor", () => {
  const anchor = (price: number, timestamp: number) => ({ currentPrice: price, timestamp });
  it("uses the oldest in-window snapshot so 24h fees compare against 24h drift", () => {
    const drift = snapshotPriceDrift(
      [anchor(100, 1_000), anchor(101, 2_000), anchor(102, 3_000 + MIN_FEE_WINDOW_SPAN_MS)],
      anchor(102, 3_000 + MIN_FEE_WINDOW_SPAN_MS),
    );
    expect(drift?.previousPrice).toBe(100);
    expect(drift?.previousTimestamp).toBe(1_000);
  });
  it("returns undefined on cold start (no history → binStep proxy)", () => {
    expect(snapshotPriceDrift([], undefined)).toBeUndefined();
  });
  it("returns undefined when the window is younger than the span floor (jitter guard)", () => {
    const drift = snapshotPriceDrift([anchor(100, 1_000)], anchor(101, 2_000));
    expect(drift).toBeUndefined();
  });
});

describe("windowPriceChangePct (AX-X falling-knife input)", () => {
  const anchor = (price: number, timestamp: number) => ({ currentPrice: price, timestamp });
  const T0 = 1_700_000_000_000;

  it("measures anchor-to-current change over a ≥20h span", () => {
    const change = windowPriceChangePct(
      [anchor(100, T0), anchor(90, T0 + 3_600_000)],
      anchor(90, T0 + 3_600_000),
      70,
      T0 + KNOWN_24H_MIN_SPAN_MS,
    );
    expect(change).toBeCloseTo(-0.3);
  });

  it("is null on cold start, short span, and unusable prices (fail-open)", () => {
    expect(windowPriceChangePct([], undefined, 70, T0 + KNOWN_24H_MIN_SPAN_MS)).toBeNull();
    expect(windowPriceChangePct([anchor(100, T0)], anchor(100, T0), 70, T0 + 3_600_000)).toBeNull();
    expect(
      windowPriceChangePct([anchor(0, T0)], anchor(1, T0), 70, T0 + KNOWN_24H_MIN_SPAN_MS),
    ).toBeNull();
    expect(
      windowPriceChangePct(
        [anchor(100, T0)],
        anchor(1, T0),
        Number.NaN,
        T0 + KNOWN_24H_MIN_SPAN_MS,
      ),
    ).toBeNull();
  });
});

describe("isKnownFallingKnife (AX-X)", () => {
  it("fires only for unknown drift + non-major leg + known drop beyond the floor", () => {
    expect(isKnownFallingKnife({ driftKnown: false, changePct: -0.3, hasNonMajorLeg: true })).toBe(
      true,
    );
    expect(isKnownFallingKnife({ driftKnown: true, changePct: -0.9, hasNonMajorLeg: true })).toBe(
      false,
    );
    expect(isKnownFallingKnife({ driftKnown: false, changePct: -0.9, hasNonMajorLeg: false })).toBe(
      false,
    );
    expect(isKnownFallingKnife({ driftKnown: false, changePct: null, hasNonMajorLeg: true })).toBe(
      false,
    );
    expect(isKnownFallingKnife({ driftKnown: false, changePct: -0.25, hasNonMajorLeg: true })).toBe(
      false,
    );
    expect(isKnownFallingKnife({ driftKnown: false, changePct: -0.05, hasNonMajorLeg: true })).toBe(
      false,
    );
    expect(isKnownFallingKnife({ driftKnown: false, changePct: 0.4, hasNonMajorLeg: true })).toBe(
      false,
    );
  });
});

describe("candidate-tail ordering by measured APR", () => {
  // Observed APRs (`poolFeeAprByAddress` rows). "Modeled" is a gecko/heuristic
  // print with a huge APR but `measured: false` — it must never rank.
  const observations = new Map<string, { feeAprPct: number; measured: boolean }>([
    ["Hot", { feeAprPct: 746.7, measured: true }],
    ["Warm", { feeAprPct: 196.4, measured: true }],
    ["Cold", { feeAprPct: 88.1, measured: true }],
    ["Modeled", { feeAprPct: 5000, measured: false }],
    ["Weird", { feeAprPct: Number.NaN, measured: true }],
  ]);
  const scanSet = (
    approved: ReadonlyArray<string>,
    market: ReadonlyArray<string>,
    held: ReadonlyArray<string> = [],
  ): Array<string> =>
    buildActiveScanSet({
      approvedPoolAddresses: approved,
      marketScanPools: new Set(market),
      autonomousCandidatePools: new Set<string>(),
      fallenAngelCandidatePools: new Set<string>(),
      launchScanPools: new Set<string>(),
      heldPoolAddresses: new Set(held),
      feeAprByPool: observations,
    });

  it("orders discovered candidates by measured APR and leaves unmeasured prints last", () => {
    // Unmeasured and non-finite both rank last, in discovery order.
    expect(scanSet([], ["Unknown", "Cold", "Hot", "Warm", "Weird", "Modeled"])).toEqual([
      "Hot",
      "Warm",
      "Cold",
      "Unknown",
      "Weird",
      "Modeled",
    ]);
  });

  it("never ranks a modeled APR above a measured one, however large", () => {
    // A gecko/heuristic 5000 % print is a model, not an observation: it sorts
    // into the unmeasured group, below a measured 88 % and above nothing.
    expect(scanSet([], ["Modeled", "Cold"])).toEqual(["Cold", "Modeled"]);
  });

  it("keeps discovery order without observations and inside equal/unknown groups", () => {
    // No `feeAprByPool` key at all: explicit configured pools stay pinned in
    // their configured order, and discovered pools keep their input order
    // when no score/APR data exists.
    const active = buildActiveScanSet({
      approvedPoolAddresses: ["A", "B", "C"],
      marketScanPools: new Set<string>(),
      autonomousCandidatePools: new Set<string>(),
      fallenAngelCandidatePools: new Set<string>(),
      launchScanPools: new Set<string>(),
      heldPoolAddresses: new Set<string>(),
    });
    expect(active).toEqual(["A", "B", "C"]);
    const noData = buildActiveScanSet({
      approvedPoolAddresses: [],
      marketScanPools: new Set(["B", "A", "C"]),
      autonomousCandidatePools: new Set<string>(),
      fallenAngelCandidatePools: new Set<string>(),
      launchScanPools: new Set<string>(),
      heldPoolAddresses: new Set<string>(),
    });
    expect(noData).toEqual(["B", "A", "C"]);
    const ties = new Map<string, { feeAprPct: number; measured: boolean }>([
      ["X", { feeAprPct: 100, measured: true }],
      ["Y", { feeAprPct: 100, measured: true }],
    ]);
    expect(
      buildActiveScanSet({
        approvedPoolAddresses: [],
        marketScanPools: new Set(["Y", "X"]),
        autonomousCandidatePools: new Set<string>(),
        fallenAngelCandidatePools: new Set<string>(),
        launchScanPools: new Set<string>(),
        heldPoolAddresses: new Set<string>(),
        feeAprByPool: ties,
      }),
    ).toEqual(["X", "Y"]);
    // Explicit configured/pinned pools keep their configured order ahead of
    // discovered candidates.
    expect(
      buildActiveScanSet({
        approvedPoolAddresses: ["Y", "X"],
        marketScanPools: new Set<string>(),
        autonomousCandidatePools: new Set<string>(),
        fallenAngelCandidatePools: new Set<string>(),
        launchScanPools: new Set<string>(),
        heldPoolAddresses: new Set<string>(),
        feeAprByPool: ties,
      }),
    ).toEqual(["Y", "X"]);
  });

  it("keeps configured pools pinned ahead of discovered candidates while ranking discovered globally", () => {
    expect(scanSet(["Cold"], ["Hot"])).toEqual(["Cold", "Hot"]);
    expect(scanSet([], ["Warm", "Cold"], ["Hot"])).toEqual(["Hot", "Warm", "Cold"]);
  });

  it("records the sweep remainder by visited pool, so a sweep actually completes", () => {
    // Bug: the writer took the suffix of the scan order behind the last
    // evaluated pool. Because the pending prefix is re-served at the head, that
    // suffix re-added already-visited pools and the sweep never finished
    // (`[B,C]` pending → order `[B,C,A]` → after C the writer saved `[A]`…).
    const order = ["B", "C", "A"];
    expect(
      nextPendingTail({
        scanOrder: order,
        heldPoolAddresses: new Set<string>(),
        evaluatedPoolAddresses: new Set(["B", "C"]),
        budgetSkipped: 1,
      }),
    ).toEqual(["A"]);
    // Last pool evaluated: the sweep is complete, so the next rebuild is free
    // to apply the fresh APR order.
    expect(
      nextPendingTail({
        scanOrder: order,
        heldPoolAddresses: new Set<string>(),
        evaluatedPoolAddresses: new Set(["A", "B", "C"]),
        budgetSkipped: 0,
      }),
    ).toEqual([]);
    // Held pools are never part of the remainder, even when unevaluated here.
    expect(
      nextPendingTail({
        scanOrder: ["Held", "B", "C"],
        heldPoolAddresses: new Set(["Held"]),
        evaluatedPoolAddresses: new Set<string>(),
        budgetSkipped: 2,
      }),
    ).toEqual(["B", "C"]);
    // A cycle whose whole budget went to held-position work keeps the entire
    // remainder instead of clearing the resume priority.
    expect(
      nextPendingTail({
        scanOrder: ["Held", "B", "C"],
        heldPoolAddresses: new Set(["Held"]),
        evaluatedPoolAddresses: new Set<string>(),
        budgetSkipped: 2,
      }),
    ).toEqual(["B", "C"]);
  });

  it("keeps every candidate in rotation when the APR order shifts mid-sweep", () => {
    // The starvation CodeRabbit flagged: with a one-evaluation budget the old
    // index cursor re-evaluated A,B,C,C,A,C,C… and never revisited B once the
    // tail re-sorted. Asserting the SEQUENCE (not the set) is the point: with
    // hot pools A, C, B a fresh-ranking-only implementation also evaluates all
    // three, just in the order A, C, B. Pending priority must give A, B, C.
    const aprByPool = new Map<string, { feeAprPct: number; measured: boolean }>();
    const order = (pendingTail: ReadonlyArray<string>): Array<string> =>
      buildActiveScanSet({
        approvedPoolAddresses: [],
        marketScanPools: new Set(["A", "B", "C"]),
        autonomousCandidatePools: new Set<string>(),
        fallenAngelCandidatePools: new Set<string>(),
        launchScanPools: new Set<string>(),
        heldPoolAddresses: new Set<string>(),
        feeAprByPool: aprByPool,
        pendingTail,
      });
    const evaluated: string[] = [];
    let pendingTail: string[] = [];
    // The measured print moves each cycle (A, then C, then B hottest), so a
    // fresh ranking alone would evaluate A, C, B.
    for (const hotPool of ["A", "C", "B"] as const) {
      for (const pool of ["A", "B", "C"]) {
        aprByPool.set(pool, { feeAprPct: pool === hotPool ? 900 : 10, measured: true });
      }
      const tail = order(pendingTail);
      const next = tail[0]!;
      evaluated.push(next);
      // A budget of ONE evaluation: the writer keeps every unvisited pool.
      pendingTail = nextPendingTail({
        scanOrder: tail,
        heldPoolAddresses: new Set<string>(),
        evaluatedPoolAddresses: new Set([next]),
        budgetSkipped: tail.length - 1,
      });
    }
    expect(evaluated).toEqual(["A", "B", "C"]);
  });

  it("returns to fresh APR ranking once a sweep completes", () => {
    // The other half of the contract: when a cycle evaluates every candidate
    // the writer clears the remainder, so the next rebuild is free to rank by
    // the current measured APR instead of the stale sweep order.
    const aprByPool = new Map<string, { feeAprPct: number; measured: boolean }>([
      ["A", { feeAprPct: 10, measured: true }],
      ["B", { feeAprPct: 10, measured: true }],
      ["C", { feeAprPct: 900, measured: true }],
    ]);
    const order = (pendingTail: ReadonlyArray<string>): Array<string> =>
      buildActiveScanSet({
        approvedPoolAddresses: [],
        marketScanPools: new Set(["A", "B", "C"]),
        autonomousCandidatePools: new Set<string>(),
        fallenAngelCandidatePools: new Set<string>(),
        launchScanPools: new Set<string>(),
        heldPoolAddresses: new Set<string>(),
        feeAprByPool: aprByPool,
        pendingTail,
      });
    const completed = order(["A", "B", "C"]);
    expect(completed).toEqual(["A", "B", "C"]);
    const cleared = nextPendingTail({
      scanOrder: completed,
      heldPoolAddresses: new Set<string>(),
      evaluatedPoolAddresses: new Set(["A", "B", "C"]),
      budgetSkipped: 0,
    });
    expect(cleared).toEqual([]);
    // Fresh ranking now leads with the hottest measured pool, not the sweep.
    expect(order(cleared)).toEqual(["C", "A", "B"]);
  });
});

describe("candidate-tail ordering by composite pool score (Blood-ported pool-score)", () => {
  const NOW_MS = Date.UTC(2026, 11, 21, 12, 0, 0);
  const DAY_MS = 24 * 60 * 60 * 1000;

  function discoveredPool(
    address: string,
    overrides: Partial<DiscoveredPool> = {},
  ): DiscoveredPool {
    return {
      address,
      tvlUsd: 1_000_000,
      volume24hUsd: 1_000_000,
      fees24hUsd: 5_000,
      apr: 182,
      binStep: 100,
      volumeWindows: { "24h": 1_000_000, "1h": 50_000 },
      feeYieldWindows: { "24h": 0.5, "12h": 0.25 },
      feeWindowsUsd: { "24h": 5_000, "12h": 2_500 },
      protocolFeeWindowsUsd: { "24h": 500, "12h": 250 },
      baseFeePct: 0.2,
      dynamicFeePct: 0,
      tokenX: "So11111111111111111111111111111111111111112",
      tokenY: "TokenY1111111111111111111111111111111111111",
      createdAtMs: NOW_MS - 7 * DAY_MS,
      ...overrides,
    };
  }

  async function scanSetWithDiscovered(args: {
    readonly approved?: ReadonlyArray<string>;
    readonly market: ReadonlyArray<string>;
    readonly held?: ReadonlyArray<string>;
    readonly discovered: ReadonlyMap<string, DiscoveredPool>;
    readonly feeAprByPool?: ReadonlyMap<string, { feeAprPct: number; measured: boolean }>;
  }): Promise<Array<string>> {
    const { poolScoresByAddress } = await computeScanSetPoolScores(
      [[...args.discovered.values()].map((pool) => ({ pool }))],
      NOW_MS,
    );
    return buildActiveScanSet({
      approvedPoolAddresses: args.approved ?? [],
      marketScanPools: new Set(args.market),
      autonomousCandidatePools: new Set<string>(),
      fallenAngelCandidatePools: new Set<string>(),
      launchScanPools: new Set<string>(),
      heldPoolAddresses: new Set(args.held ?? []),
      feeAprByPool: args.feeAprByPool,
      discoveredPoolsByAddress: args.discovered,
      poolScoresByAddress,
    });
  }

  const healthy = discoveredPool("Healthy1111111111111111111111111111111111");
  // Draining-TVL / wash trap: raw 24h fee APR is ~3.4M% (fees 4000 × 365 × 100 / 43)
  // yet the composite pool score penalizes thin TVL + turnover + wash tiers.
  const trap = discoveredPool("Trap1111111111111111111111111111111111111", {
    tvlUsd: 43,
    volume24hUsd: 200_000,
    fees24hUsd: 4_000,
    apr: 3_395_348,
    volumeWindows: { "24h": 200_000, "1h": 10_000 },
    feeYieldWindows: { "24h": 9302.3, "12h": 4651.2 },
    feeWindowsUsd: { "24h": 4_000, "12h": 2_000 },
    protocolFeeWindowsUsd: { "24h": 400, "12h": 200 },
    createdAtMs: NOW_MS - 30 * DAY_MS,
  });

  it("outranks a draining-TVL high-APR trap pool with a healthier composite-scored pool", async () => {
    const rawTrapApr = (trap.fees24hUsd * 365 * 100) / trap.tvlUsd;
    const rawHealthyApr = (healthy.fees24hUsd * 365 * 100) / healthy.tvlUsd;
    expect(rawTrapApr).toBeGreaterThan(rawHealthyApr * 10_000);
    const order = await scanSetWithDiscovered({
      market: [
        "Trap1111111111111111111111111111111111111",
        "Healthy1111111111111111111111111111111111",
      ],
      discovered: new Map([
        [healthy.address, healthy],
        [trap.address, trap],
      ]),
      // Even when the raw measured APR observation favors the trap, the
      // composite score governs the discovered-candidate order.
      feeAprByPool: new Map([
        [healthy.address, { feeAprPct: rawHealthyApr, measured: true }],
        [trap.address, { feeAprPct: rawTrapApr, measured: true }],
      ]),
    });
    expect(order).toEqual([healthy.address, trap.address]);
  });

  it("keeps explicit configured/pinned pools ahead of scored discovered candidates", async () => {
    const order = await scanSetWithDiscovered({
      approved: ["PinnedPool1111111111111111111111111111111"],
      market: [
        "Trap1111111111111111111111111111111111111",
        "Healthy1111111111111111111111111111111111",
      ],
      discovered: new Map([
        [healthy.address, healthy],
        [trap.address, trap],
      ]),
    });
    expect(order).toEqual([
      "PinnedPool1111111111111111111111111111111",
      healthy.address,
      trap.address,
    ]);
  });

  it("breaks equal composite scores by feeAprPct then poolAddress deterministically", async () => {
    const poolA = discoveredPool("PoolA1111111111111111111111111111111111111");
    const poolB = discoveredPool("PoolB1111111111111111111111111111111111111");
    const discovered = new Map([
      [poolA.address, poolA],
      [poolB.address, poolB],
    ]);
    // Same score and same discovered fee APR: address ascending, independent of
    // the input discovery order.
    expect(
      await scanSetWithDiscovered({
        market: [poolB.address, poolA.address],
        discovered,
      }),
    ).toEqual([poolA.address, poolB.address]);
    // Equal score, different measured fee APR: higher APR first.
    expect(
      await scanSetWithDiscovered({
        market: [poolA.address, poolB.address],
        discovered,
        feeAprByPool: new Map([
          [poolA.address, { feeAprPct: 100, measured: true }],
          [poolB.address, { feeAprPct: 200, measured: true }],
        ]),
      }),
    ).toEqual([poolB.address, poolA.address]);
  });

  it("ranks an unscored discovered row after every scored pool even with a huge measured APR", async () => {
    const unscored: DiscoveredPool = {
      address: "Unscored1111111111111111111111111111111111",
      tvlUsd: 0,
      volume24hUsd: 0,
      fees24hUsd: 0,
      apr: 0,
      binStep: 100,
      tokenX: "So11111111111111111111111111111111111111112",
      tokenY: "TokenY1111111111111111111111111111111111111",
    };
    const order = await scanSetWithDiscovered({
      market: [unscored.address, healthy.address],
      discovered: new Map([
        [healthy.address, healthy],
        [unscored.address, unscored],
      ]),
      feeAprByPool: new Map([[unscored.address, { feeAprPct: 999_999, measured: true }]]),
    });
    expect(order).toEqual([healthy.address, unscored.address]);
  });
});
