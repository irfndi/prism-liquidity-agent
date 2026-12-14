/**
 * Passive benchmarks for replay (HawkFi-Laboratory-style baselines):
 * `computePassiveBenchmarks` marks two passive lanes per pool over a tick
 * strip — a static 69-bin manual LP (never rebalanced/exited, value-only:
 * feesUsd is always 0, no fee accrual is modeled) and a 50/50 pair HODL —
 * both entered at the first tick and held to the last.
 *
 * Failure modes enumerated BEFORE implementation (each maps to a test):
 * 1. Flat price: both lanes must return pnl ≈ 0 and endValue ≈ deposit.
 *    A broken CLMM anchor normalization (liquidity derived from one leg
 *    alone) reprices money at an unchanged price and fails this.
 * 2. Strong uptrend: price exits the 69-bin range above its upper edge and
 *    stays out — manualLp is stuck fully in the quote token (single-token
 *    inventory, quote value flat) while pairHodl keeps appreciating its X
 *    leg, so pairHodl pnl > manualLp pnl (IL drag is visible). If the
 *    fixture price never exits the range this assertion is vacuous, so the
 *    exit is checked against the range edge derived from binStep.
 * 3. Downtrend symmetry: manualLp is stuck fully in the depreciating X leg
 *    and loses MORE than pairHodl (half X + half numeraire).
 * 4. Empty / single-tick strips: computePassiveBenchmarks returns {} (or a
 *    flat deposit mark for one tick) without throwing, while
 *    runBacktestFromTicks keeps its existing requireNonEmptyTicks throw.
 * 5. Deposit scaling is linear: 2× deposit ⇒ ~2× endValue on the flat case;
 *    deposit resolution honors depositUsd / benchmarkDepositUsd /
 *    maxEntrySizeUsd and falls back (never NaN) on a non-finite deposit.
 * 6. Integration: runBacktestFromTicks populates passiveBenchmarks keyed by
 *    pool address, with manualLp.feesUsd pinned to 0.
 * 7. Grouping inputs: a flat tick array (grouped by pool), a Map, and a
 *    Record all produce per-pool benchmarks.
 */
import { describe, expect, it } from "vitest";
import {
  computePassiveBenchmarks,
  runBacktestFromTicks,
  snapshotsToTicks,
  type BacktestConfig,
  type HistoryTick,
} from "../ops/backtest.js";
import { makeBinArray, makePool } from "./helpers.js";
import type { PoolSnapshot } from "../engine/types.js";

const POOL = "PassiveBenchPool111111111111111111111111111111";
const POOL_2 = "PassiveBenchPool222222222222222222222222222222";
const ENTRY_PRICE = 150;
const ENTRY_BIN = 5000;
const BIN_STEP = 10;
const T0 = 1_800_000_000_000;

/** Bin whose edge price matches `price` on the entry binStep grid. */
function binForPrice(price: number): number {
  return ENTRY_BIN + Math.round(Math.log(price / ENTRY_PRICE) / Math.log(1 + BIN_STEP / 10_000));
}

function makeTick(price: number, timestamp: number, address: string = POOL): HistoryTick {
  const activeBinId = binForPrice(price);
  return {
    pool: makePool({
      address,
      currentPrice: price,
      activeBinId,
      binStep: BIN_STEP,
      timestamp,
      statsSource: "datapi",
    }),
    binArray: makeBinArray(activeBinId),
  };
}

/** Tick strip over `prices` at 10-minute cadence, entered at prices[0]. */
function pricePath(prices: ReadonlyArray<number>, address: string = POOL): HistoryTick[] {
  return prices.map((price, i) => makeTick(price, T0 + i * 600_000, address));
}

/** Upper price edge of the static 69-bin range (entry bin ±34) at ENTRY_PRICE. */
function rangeUpperPrice(): number {
  return ENTRY_PRICE * Math.pow(1 + BIN_STEP / 10_000, 34);
}

function makeSnapshot(overrides: Partial<PoolSnapshot> = {}): PoolSnapshot {
  return {
    poolAddress: POOL,
    timestamp: T0,
    activeBinId: ENTRY_BIN,
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    currentPrice: ENTRY_PRICE,
    binStep: BIN_STEP,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: makeBinArray(ENTRY_BIN),
    statsSource: "datapi",
    ...overrides,
  };
}

const BASE_CONFIG: BacktestConfig = {
  halfWidth: 10,
  driftThreshold: 0.1,
  minHoldTicks: 2,
  minNetBenefitUsd: 0,
  maxRebalances: 5,
  maxPositionsPerPool: 2,
  minPoolTvlUsd: 25_000,
  benchmarkDepositUsd: 1000,
};

describe("computePassiveBenchmarks", () => {
  it("flat sideways ticks: both lanes are value-neutral at the deposit", () => {
    const benchmarks = computePassiveBenchmarks(pricePath([150, 150, 150]), {
      depositUsd: 1000,
    });
    const bench = benchmarks[POOL]!;
    expect(bench.poolAddress).toBe(POOL);
    expect(bench.depositUsd).toBe(1000);
    expect(bench.manualLp.endValueUsd).toBeCloseTo(1000, 4);
    expect(bench.manualLp.pnlUsd).toBeCloseTo(0, 4);
    expect(bench.manualLp.feesUsd).toBe(0);
    expect(bench.pairHodl.endValueUsd).toBeCloseTo(1000, 4);
    expect(bench.pairHodl.pnlUsd).toBeCloseTo(0, 4);
  });

  it("strong uptrend out of range: pairHodl beats the stuck manual LP (IL drag)", () => {
    // 180 is far above the 69-bin upper edge (~155.2): the manual LP ends
    // fully in the quote token, so its quote value stops growing with price.
    expect(180).toBeGreaterThan(rangeUpperPrice());
    const bench = computePassiveBenchmarks(pricePath([150, 165, 180]), {
      depositUsd: 1000,
    })[POOL]!;
    // 50/50 HODL: 500 × (180/150) + 500 = 1100 exactly.
    expect(bench.pairHodl.endValueUsd).toBeCloseTo(1100, 6);
    expect(bench.pairHodl.pnlUsd).toBeCloseTo(100, 6);
    // Stuck-in-quote manual LP: modest conversion gain inside the range, then
    // flat — strictly between the deposit and the HODL mark.
    expect(bench.manualLp.endValueUsd).toBeGreaterThan(1000);
    expect(bench.manualLp.endValueUsd).toBeLessThan(bench.pairHodl.endValueUsd);
    expect(bench.manualLp.pnlUsd).toBeLessThan(bench.pairHodl.pnlUsd);
    expect(bench.manualLp.feesUsd).toBe(0);
  });

  it("downtrend symmetry: the stuck manual LP loses more than pairHodl", () => {
    const bench = computePassiveBenchmarks(pricePath([150, 135, 120]), {
      depositUsd: 1000,
    })[POOL]!;
    // 50/50 HODL: 500 × (120/150) + 500 = 900 exactly.
    expect(bench.pairHodl.endValueUsd).toBeCloseTo(900, 6);
    expect(bench.pairHodl.pnlUsd).toBeCloseTo(-100, 6);
    // Fully in depreciating X below the range: worse than HODL on both ends.
    expect(bench.manualLp.endValueUsd).toBeGreaterThan(0);
    expect(bench.manualLp.endValueUsd).toBeLessThan(bench.pairHodl.endValueUsd);
    expect(bench.manualLp.pnlUsd).toBeLessThan(bench.pairHodl.pnlUsd);
  });

  it("empty and single-tick strips do not throw", () => {
    expect(computePassiveBenchmarks([], { depositUsd: 1000 })).toEqual({});
    expect(computePassiveBenchmarks(new Map([[POOL, []]]), { depositUsd: 1000 })).toEqual({});
    expect(computePassiveBenchmarks({ [POOL]: [] }, { depositUsd: 1000 })).toEqual({});
    const single = computePassiveBenchmarks(pricePath([150]), { depositUsd: 1000 })[POOL]!;
    expect(single.manualLp.endValueUsd).toBeCloseTo(1000, 4);
    expect(single.pairHodl.endValueUsd).toBeCloseTo(1000, 4);
  });

  it("deposit respected: endValue scales linearly with the deposit", () => {
    const flat = pricePath([150, 150, 150]);
    const one = computePassiveBenchmarks(flat, { depositUsd: 1000 })[POOL]!;
    const two = computePassiveBenchmarks(flat, { depositUsd: 2000 })[POOL]!;
    expect(two.depositUsd).toBe(2000);
    expect(two.manualLp.endValueUsd).toBeCloseTo(2 * one.manualLp.endValueUsd, 4);
    expect(two.pairHodl.endValueUsd).toBeCloseTo(2 * one.pairHodl.endValueUsd, 4);
    // Alternate config spellings resolve the same way.
    expect(computePassiveBenchmarks(flat, { benchmarkDepositUsd: 250 })[POOL]!.depositUsd).toBe(
      250,
    );
    expect(
      computePassiveBenchmarks(flat, { maxEntrySizeUsd: 500 })[POOL]!.manualLp.endValueUsd,
    ).toBeCloseTo(500, 4);
    // A non-finite deposit falls back instead of NaN-ing the benchmarks.
    const fallback = computePassiveBenchmarks(flat, {
      depositUsd: Number.NaN,
      maxEntrySizeUsd: 500,
    })[POOL]!;
    expect(fallback.depositUsd).toBe(500);
    expect(fallback.manualLp.endValueUsd).toBeCloseTo(500, 4);
  });

  it("groups Map and Record inputs per pool", () => {
    const byMap = computePassiveBenchmarks(
      new Map([
        [POOL, pricePath([150, 150])],
        [POOL_2, pricePath([150, 180], POOL_2)],
      ]),
      { depositUsd: 1000 },
    );
    expect(Object.keys(byMap).sort()).toEqual([POOL, POOL_2].sort());
    expect(byMap[POOL]!.pairHodl.pnlUsd).toBeCloseTo(0, 4);
    expect(byMap[POOL_2]!.pairHodl.pnlUsd).toBeCloseTo(100, 6);

    const byRecord = computePassiveBenchmarks(
      { [POOL_2]: pricePath([150, 120], POOL_2) },
      { depositUsd: 1000 },
    );
    expect(byRecord[POOL_2]!.pairHodl.pnlUsd).toBeCloseTo(-100, 6);
  });
});

describe("runBacktestFromTicks passiveBenchmarks integration", () => {
  it("populates passiveBenchmarks keyed by pool with feesUsd pinned to 0", () => {
    const ticks = snapshotsToTicks([
      makeSnapshot({ timestamp: T0 }),
      makeSnapshot({ timestamp: T0 + 600_000 }),
      makeSnapshot({ timestamp: T0 + 1_200_000 }),
    ]);
    const result = runBacktestFromTicks(ticks, BASE_CONFIG);
    const bench = result.passiveBenchmarks[POOL]!;
    expect(bench.depositUsd).toBe(1000);
    expect(bench.manualLp.feesUsd).toBe(0);
    expect(bench.manualLp.endValueUsd).toBeCloseTo(1000, 4);
    expect(bench.pairHodl.endValueUsd).toBeCloseTo(1000, 4);
    expect(bench.manualLp.pnlUsd).toBeCloseTo(0, 4);
    expect(bench.pairHodl.pnlUsd).toBeCloseTo(0, 4);
  });

  it("keeps the existing empty-history throw", () => {
    expect(() => runBacktestFromTicks([], BASE_CONFIG)).toThrow("Empty history");
  });
});
