/** Held-pool survival: a pool dropped from every ranked set must still be
 * scanned while a position is open on it (field bug 2026-09: 228h/183h
 * survivors left the market top-K, rebuildPoolsToScan wiped them, and no exit
 * — timebox, max-age, fee-il, starvation — could ever fire). */
import { describe, expect, it } from "vitest";
import {
  buildActiveScanSet,
  expectedPoolsAfterBudgetSkips,
  isKnownFallingKnife,
  mergePoolSet,
  rotateScanCandidates,
  shouldSkipNewPoolForCycleBudget,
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
  it("rotates only the positionless candidate tail while held pools stay first", () => {
    const args = {
      approvedPoolAddresses: ["WatchA", "WatchB"],
      marketScanPools: new Set(["MarketA", "MarketB"]),
      autonomousCandidatePools: new Set<string>(),
      fallenAngelCandidatePools: new Set<string>(),
      launchScanPools: new Set<string>(),
      heldPoolAddresses: new Set(["HeldPool111"]),
    };
    expect(rotateScanCandidates(["A", "B", "C"], 1)).toEqual(["B", "C", "A"]);
    expect(rotateScanCandidates(["A", "B", "C"], 4)).toEqual(["B", "C", "A"]);
    expect(rotateScanCandidates(["A", "B", "C"], -1)).toEqual(["C", "A", "B"]);
    expect(rotateScanCandidates([], 3)).toEqual([]);
    expect(buildActiveScanSet({ ...args, candidateRotationOffset: 0 })).toEqual([
      "HeldPool111",
      "WatchA",
      "WatchB",
      "MarketA",
      "MarketB",
    ]);
    expect(buildActiveScanSet({ ...args, candidateRotationOffset: 2 })).toEqual([
      "HeldPool111",
      "MarketA",
      "MarketB",
      "WatchA",
      "WatchB",
    ]);
    expect(
      buildActiveScanSet({
        ...args,
        heldPoolAddresses: new Set(["HeldPool111", "MarketB"]),
        candidateRotationOffset: 1,
      }),
    ).toEqual(["HeldPool111", "MarketB", "WatchB", "MarketA", "WatchA"]);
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
  const aprs = new Map<string, number>([
    ["Hot", 746.7],
    ["Warm", 196.4],
    ["Cold", 88.1],
    ["Weird", Number.NaN],
  ]);
  const lookup = (pool: string): number | null => aprs.get(pool) ?? null;
  const scanSet = (
    approved: ReadonlyArray<string>,
    market: ReadonlyArray<string>,
    held: ReadonlyArray<string> = [],
    resolveApr: ((pool: string) => number | null) | undefined = lookup,
  ): Array<string> =>
    buildActiveScanSet({
      approvedPoolAddresses: approved,
      marketScanPools: new Set(market),
      autonomousCandidatePools: new Set<string>(),
      fallenAngelCandidatePools: new Set<string>(),
      launchScanPools: new Set<string>(),
      heldPoolAddresses: new Set(held),
      measuredAprPct: resolveApr,
    });

  it("orders the tail by measured APR and leaves unknown prints last", () => {
    expect(scanSet(["Unknown", "Cold", "Hot", "Warm", "Weird"], [])).toEqual([
      "Hot",
      "Warm",
      "Cold",
      "Unknown",
      "Weird",
    ]);
  });

  it("keeps discovery order without a resolver and inside equal/unknown groups", () => {
    expect(scanSet(["A", "B", "C"], [], [], undefined)).toEqual(["A", "B", "C"]);
    expect(scanSet(["A", "B"], [], [], () => 100)).toEqual(["A", "B"]);
    expect(scanSet(["X", "Y", "Z"], [], [], (pool) => (pool === "Z" ? 500 : null))).toEqual([
      "Z",
      "X",
      "Y",
    ]);
  });

  it("keeps held pools first and puts the measured hot pool at the head of the tail", () => {
    // One group holds the hottest measured pool (launch pool Hot) and the
    // coldest (watchlist Cold); ordering decides which ENTER sees a slot first.
    expect(scanSet(["Cold"], ["Unknown"], ["Held"])).toEqual(["Held", "Cold", "Unknown"]);
    expect(scanSet(["Hot"], ["Cold", "Unknown"])).toEqual(["Hot", "Cold", "Unknown"]);
    expect(scanSet(["Unknown"], ["Cold"], ["Hot"])).toEqual(["Hot", "Cold", "Unknown"]);
  });
});
