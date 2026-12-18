/**
 * Seeded fuzz/property invariants for money math (AX-X).
 *
 * Deterministic mulberry32 PRNG (fixed seeds, no Math.random): the same
 * sequence runs on every invocation, so a failure reproduces exactly.
 * Generators stay inside bounded finite domains where the documented
 * contracts promise finite (or null) outputs; extreme-but-finite values are
 * covered by directed cases. Unbounded magnitudes can overflow IEEE-754
 * (e.g. 1e308 + 1e308), which no arithmetic kernel can prevent — those
 * shapes are deliberately excluded from the randomized domains and noted
 * per suite.
 */
import { describe, expect, it } from "vitest";
import {
  computeNetRealizedPnlUsd,
  computeRealizedPnlSol,
  computeRealizedPnlUsd,
  hasMeasuredEntryOverhead,
  type NetRealizedPnlInput,
} from "../engine/pnl.js";
import { expectedEnterProfitUsd } from "../engine/fee-capture.js";

// ─── Seeded PRNG (mulberry32) ────────────────────────────────────────────────

type Rng = () => number;

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: Rng, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: Rng, values: readonly T[]): T {
  return values[randInt(rng, 0, values.length - 1)]!;
}

function chance(rng: Rng, p: number): boolean {
  return rng() < p;
}

/** Signed amount: (uniform in [-1, 1)) × 10^exp. */
function signedAmount(rng: Rng, maxExp: number, minExp: number): number {
  return (rng() * 2 - 1) * 10 ** randInt(rng, minExp, maxExp);
}

/** Positive amount: [0.5, 1.5) × 10^exp. */
function positiveAmount(rng: Rng, maxExp: number, minExp: number): number {
  return (0.5 + rng()) * 10 ** randInt(rng, minExp, maxExp);
}

/** Relative-closeness assertion for money magnitudes where ulps differ by path. */
function expectCloseRel(actual: number, expected: number, ctx: string): void {
  const tol = 1e-9 * Math.max(1, Math.abs(actual), Math.abs(expected));
  expect(Math.abs(actual - expected), ctx).toBeLessThanOrEqual(tol);
}

// ─── computeRealizedPnlSol ───────────────────────────────────────────────────

interface SolCase {
  readonly proceedsUsd: number | null;
  readonly basisUsd: number;
  readonly entrySolPriceUsd: number | null | undefined;
  readonly exitSolPriceUsd: number | null | undefined;
  readonly usable: boolean;
}

const BAD_PRICES: readonly (number | null | undefined)[] = [
  null,
  undefined,
  Number.NaN,
  Infinity,
  -Infinity,
  0,
  -0,
  -1,
  -150.25,
];

function genSolPrice(rng: Rng): number | null | undefined {
  return chance(rng, 0.35) ? pick(rng, BAD_PRICES) : positiveAmount(rng, 6, -3);
}

function genProceeds(rng: Rng): number | null {
  const kind = randInt(rng, 0, 3);
  if (kind === 0) return null;
  if (kind === 1) return pick(rng, [Number.NaN, Infinity, -Infinity]);
  return signedAmount(rng, 12, 0);
}

function genBasis(rng: Rng): number {
  if (chance(rng, 0.15)) return pick(rng, [Number.NaN, Infinity, -Infinity]);
  return signedAmount(rng, 12, 0);
}

function priceUsable(value: number | null | undefined): boolean {
  return value != null && Number.isFinite(value) && value > 0;
}

function genSolCase(rng: Rng): SolCase {
  const proceedsUsd = genProceeds(rng);
  const basisUsd = genBasis(rng);
  const entrySolPriceUsd = genSolPrice(rng);
  const exitSolPriceUsd = genSolPrice(rng);
  const usable =
    proceedsUsd !== null &&
    Number.isFinite(proceedsUsd) &&
    Number.isFinite(basisUsd) &&
    priceUsable(entrySolPriceUsd) &&
    priceUsable(exitSolPriceUsd);
  return { proceedsUsd, basisUsd, entrySolPriceUsd, exitSolPriceUsd, usable };
}

function assertSolCase(testCase: SolCase, ctx: string): void {
  const result = computeRealizedPnlSol(testCase);
  // Both-legs-or-NULL: null exactly when any component is unusable.
  expect(result === null, ctx).toBe(!testCase.usable);
  if (
    result === null ||
    testCase.proceedsUsd === null ||
    testCase.entrySolPriceUsd == null ||
    testCase.exitSolPriceUsd == null
  ) {
    return;
  }
  expect(Number.isFinite(result), ctx).toBe(true);
  expect(result, ctx).toBe(
    testCase.proceedsUsd / testCase.exitSolPriceUsd - testCase.basisUsd / testCase.entrySolPriceUsd,
  );
}

describe("fuzz: computeRealizedPnlSol", () => {
  it("is null iff a leg is unusable, else the exact price-converted identity (2000 iters, seed 20260809)", () => {
    const rng = mulberry32(20260809);
    for (let i = 0; i < 2000; i++) {
      const testCase = genSolCase(rng);
      assertSolCase(
        testCase,
        `iter ${i}: proceeds=${String(testCase.proceedsUsd)} basis=${testCase.basisUsd} ` +
          `entry=${String(testCase.entrySolPriceUsd)} exit=${String(testCase.exitSolPriceUsd)}`,
      );
    }
  });

  it("both-legs-or-NULL: every single bad component nulls an otherwise-good close", () => {
    const good: SolCase = {
      proceedsUsd: 1100,
      basisUsd: 1000,
      entrySolPriceUsd: 100,
      exitSolPriceUsd: 100,
      usable: true,
    };
    expect(computeRealizedPnlSol(good)).toBe(1);
    const badPrices: readonly (number | null | undefined)[] = [
      null,
      undefined,
      Number.NaN,
      Infinity,
      -Infinity,
      0,
      -0,
      -5,
    ];
    for (const bad of badPrices) {
      expect(computeRealizedPnlSol({ ...good, entrySolPriceUsd: bad })).toBeNull();
      expect(computeRealizedPnlSol({ ...good, exitSolPriceUsd: bad })).toBeNull();
    }
    for (const badProceeds of [null, Number.NaN, Infinity, -Infinity] as const) {
      expect(computeRealizedPnlSol({ ...good, proceedsUsd: badProceeds })).toBeNull();
    }
    for (const badBasis of [Number.NaN, Infinity, -Infinity]) {
      expect(computeRealizedPnlSol({ ...good, basisUsd: badBasis })).toBeNull();
    }
    // Cross-price conversion strips SOL beta: proceeds/basis flat in USD at a
    // doubled exit price is a SOL loss of exactly basis/entry.
    expect(
      computeRealizedPnlSol({
        proceedsUsd: 1100,
        basisUsd: 1000,
        entrySolPriceUsd: 100,
        exitSolPriceUsd: 200,
      }),
    ).toBe(-4.5);
  });

  it("equal entry/exit prices: realized_sol == realized_usd / entryPrice (800 iters, seed 424242)", () => {
    const rng = mulberry32(424242);
    for (let i = 0; i < 800; i++) {
      const price = positiveAmount(rng, 4, -2);
      const proceedsUsd = signedAmount(rng, 9, 0);
      const basisUsd = signedAmount(rng, 9, 0);
      const sol = computeRealizedPnlSol({
        proceedsUsd,
        basisUsd,
        entrySolPriceUsd: price,
        exitSolPriceUsd: price,
      });
      const ctx = `iter ${i}: proceeds=${proceedsUsd} basis=${basisUsd} price=${price}`;
      expect(sol, ctx).not.toBeNull();
      if (sol === null) continue;
      expectCloseRel(sol, (proceedsUsd - basisUsd) / price, ctx);
      if (proceedsUsd === basisUsd) expect(sol, ctx).toBe(0);
    }
  });
});

// ─── hasMeasuredEntryOverhead ────────────────────────────────────────────────

describe("fuzz: hasMeasuredEntryOverhead", () => {
  it("only finite positive overhead counts as measured (directed table)", () => {
    const cases: readonly (readonly [number | null | undefined, boolean])[] = [
      [null, false],
      [undefined, false],
      [0, false],
      [-0, false],
      [-1, false],
      [-1e308, false],
      [Number.NaN, false],
      [Infinity, false],
      [-Infinity, false],
      [Number.MIN_VALUE, true],
      [1e-320, true],
      [0.001, true],
      [1e308, true],
      [Number.MAX_VALUE, true],
    ];
    for (const [value, expected] of cases) {
      expect(hasMeasuredEntryOverhead(value), `overhead=${String(value)}`).toBe(expected);
    }
  });

  it("agrees with the finite-positive predicate on randomized magnitudes (800 iters, seed 777)", () => {
    const rng = mulberry32(777);
    for (let i = 0; i < 800; i++) {
      const value = chance(rng, 0.2)
        ? pick(rng, [0, -0, -1, Number.NaN, Infinity, -Infinity, Number.MIN_VALUE])
        : signedAmount(rng, 308, -300);
      const expected = Number.isFinite(value) && value > 0;
      expect(hasMeasuredEntryOverhead(value), `iter ${i}: overhead=${value}`).toBe(expected);
    }
  });
});

// ─── computeNetRealizedPnlUsd ────────────────────────────────────────────────

function genNetInput(rng: Rng): NetRealizedPnlInput {
  return {
    finalValueUsd: signedAmount(rng, 9, -6),
    cumulativeFeesClaimedUsd: signedAmount(rng, 9, -6),
    cumulativeRewardsClaimedUsd: signedAmount(rng, 9, -6),
    costBasisUsd: signedAmount(rng, 9, -6),
    settlementCostUsd: signedAmount(rng, 9, -6),
    executionCostUsd: signedAmount(rng, 9, -6),
  };
}

function assertNetCase(input: NetRealizedPnlInput, delta: number, ctx: string): void {
  const result = computeNetRealizedPnlUsd(input);
  expect(Number.isFinite(result), ctx).toBe(true);
  expect(result, ctx).toBe(
    input.finalValueUsd +
      input.cumulativeFeesClaimedUsd +
      input.cumulativeRewardsClaimedUsd -
      input.costBasisUsd -
      input.settlementCostUsd -
      input.executionCostUsd,
  );
  const zeroCost = computeNetRealizedPnlUsd({
    ...input,
    settlementCostUsd: 0,
    executionCostUsd: 0,
  });
  expect(zeroCost, ctx).toBe(
    computeRealizedPnlUsd(
      input.finalValueUsd,
      input.cumulativeFeesClaimedUsd,
      input.costBasisUsd,
      input.cumulativeRewardsClaimedUsd,
    ),
  );
  const pricier = computeNetRealizedPnlUsd({
    ...input,
    settlementCostUsd: input.settlementCostUsd + delta,
  });
  expectCloseRel(pricier, result - delta, ctx);
}

describe("fuzz: computeNetRealizedPnlUsd", () => {
  it("matches the additive identity exactly and stays finite on bounded finite inputs (1500 iters, seed 13579)", () => {
    const rng = mulberry32(13579);
    for (let i = 0; i < 1500; i++) {
      const input = genNetInput(rng);
      const delta = positiveAmount(rng, 6, 0);
      assertNetCase(input, delta, `iter ${i}: ${JSON.stringify(input)}`);
    }
  });

  it("handles single-term extremes and cancellation without overflow artifacts", () => {
    const zero = {
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      costBasisUsd: 0,
      settlementCostUsd: 0,
      executionCostUsd: 0,
    };
    expect(computeNetRealizedPnlUsd({ ...zero, finalValueUsd: 1e308 })).toBe(1e308);
    expect(computeNetRealizedPnlUsd({ ...zero, finalValueUsd: Number.MAX_VALUE })).toBe(
      Number.MAX_VALUE,
    );
    expect(
      computeNetRealizedPnlUsd({
        ...zero,
        finalValueUsd: -1e308,
        cumulativeFeesClaimedUsd: 1e308,
      }),
    ).toBe(0);
    expect(
      computeNetRealizedPnlUsd({
        finalValueUsd: 100,
        cumulativeFeesClaimedUsd: 10,
        cumulativeRewardsClaimedUsd: 5,
        costBasisUsd: 1000,
        settlementCostUsd: 2,
        executionCostUsd: 3,
      }),
    ).toBe(-890);
  });

  it("propagates non-finite inputs arithmetically (null-booking is the caller's layer)", () => {
    // This kernel always returns a number: sanitizing to null happens in the
    // pricing layer before booking (mirrored by computeRealizedPnlSol above).
    // Pin the propagation so NaN can never be silently treated as 0 here.
    const base: NetRealizedPnlInput = {
      finalValueUsd: 100,
      cumulativeFeesClaimedUsd: 10,
      cumulativeRewardsClaimedUsd: 0,
      costBasisUsd: 100,
      settlementCostUsd: 0,
      executionCostUsd: 0,
    };
    expect(Number.isNaN(computeNetRealizedPnlUsd({ ...base, cumulativeFeesClaimedUsd: NaN }))).toBe(
      true,
    );
    expect(computeNetRealizedPnlUsd({ ...base, finalValueUsd: Infinity })).toBe(Infinity);
  });
});

// ─── expectedEnterProfitUsd ──────────────────────────────────────────────────

type EnterInput = Parameters<typeof expectedEnterProfitUsd>[0];

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function dailyFeesInvalid(value: number): boolean {
  return !Number.isFinite(value) || value < 0;
}

function costInvalid(value: number | undefined): boolean {
  return value !== undefined && !Number.isFinite(value);
}

/**
 * Independent oracle for the documented null contract: invalid inputs are
 * unmeasurable (null), everything else prices to a finite number. TVL, range
 * width, bin step and volatility are intentionally NOT part of the null
 * contract — they degrade the estimate to the round-trip floor instead.
 */
function enterInputInvalid(input: EnterInput): boolean {
  if (dailyFeesInvalid(input.dailyFeesUsd)) return true;
  if (!isPositiveFinite(input.positionSizeUsd)) return true;
  if (!isPositiveFinite(input.holdingDays)) return true;
  const costs = [input.swapCostPct, input.txCostUsd, input.harvestCostUsd, input.conversionCostPct];
  return costs.some(costInvalid);
}

function genDailyFees(rng: Rng): number {
  const roll = rng();
  if (roll < 0.15) return 0;
  if (roll < 0.3) return pick(rng, [Number.NaN, Infinity, -Infinity, -1, -1e308]);
  return positiveAmount(rng, 9, 0);
}

function genEnterSize(rng: Rng): number {
  if (chance(rng, 0.2)) return pick(rng, [0, -0, -5, Number.NaN, Infinity]);
  return positiveAmount(rng, 6, -2);
}

function genHoldingDays(rng: Rng): number {
  if (chance(rng, 0.2)) return pick(rng, [0, -1, Number.NaN, Infinity]);
  return positiveAmount(rng, 3, -3);
}

function genPoolInput(rng: Rng, bads: readonly number[], valid: () => number): number {
  return chance(rng, 0.25) ? pick(rng, bads) : valid();
}

function genCost(rng: Rng, max: number): number | undefined {
  const roll = rng();
  if (roll < 0.4) return undefined;
  if (roll < 0.55) return pick(rng, [Number.NaN, Infinity, -Infinity]);
  return rng() * max;
}

function genEnterInput(rng: Rng): EnterInput {
  return {
    dailyFeesUsd: genDailyFees(rng),
    positionSizeUsd: genEnterSize(rng),
    poolTvlUsd: genPoolInput(rng, [Number.NaN, Infinity, -5, 0], () => positiveAmount(rng, 12, 0)),
    rangeHalfWidthBins: genPoolInput(rng, [0, -3, Number.NaN, Infinity], () =>
      randInt(rng, 1, 500),
    ),
    binStep: genPoolInput(rng, [0, -10, Number.NaN, Infinity], () =>
      pick(rng, [1, 10, 25, 80, 200, 1000]),
    ),
    volatilityStddev: genPoolInput(rng, [Number.NaN, Infinity, -2], () =>
      positiveAmount(rng, 4, -2),
    ),
    holdingDays: genHoldingDays(rng),
    swapCostPct: genCost(rng, 2),
    harvestCostUsd: genCost(rng, 5),
    conversionCostPct: genCost(rng, 2),
    txCostUsd: genCost(rng, 10),
    timeInRangePct: rng(),
  };
}

function assertZeroFeeExact(input: EnterInput, result: number, ctx: string): void {
  if (input.dailyFeesUsd !== 0) return;
  const swapEff = input.swapCostPct ?? 0.005;
  const txEff = input.txCostUsd ?? 0.001;
  const clamp01 = Math.min(Math.max(swapEff, 0), 1);
  const expected = -(2 * clamp01 * input.positionSizeUsd + 2 * Math.max(txEff, 0));
  expect(result, ctx).toBe(expected);
}

function assertEnterCase(input: EnterInput, ctx: string): void {
  const result = expectedEnterProfitUsd(input);
  expect(result === null, ctx).toBe(enterInputInvalid(input));
  if (result === null) return;
  expect(Number.isFinite(result), ctx).toBe(true);
  assertZeroFeeExact(input, result, ctx);
  const explicit: EnterInput = {
    ...input,
    swapCostPct: input.swapCostPct ?? 0.005,
    harvestCostUsd: input.harvestCostUsd ?? 0.01,
    conversionCostPct: input.conversionCostPct ?? 0.05,
    txCostUsd: input.txCostUsd ?? 0.001,
  };
  expect(expectedEnterProfitUsd(explicit), `${ctx} (explicit defaults)`).toBe(result);
  assertEnterMonotonic(input, result, ctx);
}

function assertEnterMonotonic(input: EnterInput, result: number, ctx: string): void {
  if (!Number.isFinite(input.dailyFeesUsd) || input.dailyFeesUsd < 0) return;
  const richer = expectedEnterProfitUsd({
    ...input,
    dailyFeesUsd: input.dailyFeesUsd * 2 + 1,
  });
  if (richer === null) return;
  const tol = 1e-9 * Math.max(1, Math.abs(result));
  expect(richer, ctx).toBeGreaterThanOrEqual(result - tol);
}

describe("fuzz: expectedEnterProfitUsd", () => {
  it("is null iff inputs are unmeasurable, else finite, default-stable and fee-monotonic (1500 iters, seed 24680)", () => {
    const rng = mulberry32(24680);
    for (let i = 0; i < 1500; i++) {
      const input = genEnterInput(rng);
      assertEnterCase(input, `iter ${i}: ${JSON.stringify(input)}`);
    }
  });

  it("zero measured fees price exactly the round-trip floor with default costs", () => {
    const result = expectedEnterProfitUsd({
      dailyFeesUsd: 0,
      positionSizeUsd: 100,
      poolTvlUsd: 10_000,
      rangeHalfWidthBins: 10,
      binStep: 10,
      volatilityStddev: 0,
      holdingDays: 7,
      swapCostPct: undefined,
      harvestCostUsd: undefined,
      conversionCostPct: undefined,
      txCostUsd: undefined,
      timeInRangePct: 1,
    });
    expect(result).not.toBeNull();
    expect(result ?? Number.NaN).toBeCloseTo(-1.002, 12);
  });

  it("nulls on each invalid leg individually and stays finite at large valid magnitudes", () => {
    const base: EnterInput = {
      dailyFeesUsd: 100,
      positionSizeUsd: 250,
      poolTvlUsd: 100_000,
      rangeHalfWidthBins: 20,
      binStep: 25,
      volatilityStddev: 1,
      holdingDays: 7,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      txCostUsd: 0.001,
      timeInRangePct: 0.7,
    };
    const invalids: readonly EnterInput[] = [
      { ...base, dailyFeesUsd: Number.NaN },
      { ...base, dailyFeesUsd: -1 },
      { ...base, positionSizeUsd: 0 },
      { ...base, holdingDays: Infinity },
      { ...base, swapCostPct: Number.NaN },
      { ...base, txCostUsd: Infinity },
      { ...base, harvestCostUsd: Number.NaN },
      { ...base, conversionCostPct: -Infinity },
      { ...base, timeInRangePct: Number.NaN },
    ];
    for (const input of invalids) {
      expect(expectedEnterProfitUsd(input), JSON.stringify(input)).toBeNull();
    }
    const large = expectedEnterProfitUsd({
      ...base,
      dailyFeesUsd: 1e12,
      positionSizeUsd: 1e6,
      poolTvlUsd: 1e12,
      holdingDays: 1,
    });
    expect(large).not.toBeNull();
    expect(Number.isFinite(large ?? Number.NaN)).toBe(true);
  });
});
