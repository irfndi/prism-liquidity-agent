import { afterEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { Effect } from "effect";
import {
  MS_PER_YEAR,
  accrueHedgeFunding,
  closeShadowHedge,
  computeHedgeUnrealizedPnlUsd,
  computeHedgedNetPnl,
  computeTargetShortTokenQty,
  createHedgeShadowState,
  evaluateHedgeRebalance,
  hedgeShadowActive,
  hedgeShadowMetaKey,
  isHedgeableMint,
  parseHedgeShadowState,
  resolveHedgeMarkPriceUsd,
  serializeHedgeShadowState,
  type HedgeShadowConfig,
  type HedgeShadowState,
  type HedgedNetPnlInput,
} from "../engine/hedge-model.js";
import {
  ConfigLive,
  ConfigService,
  clearConfigWarnings,
  type AppConfig,
} from "../engine/config-service.js";
import { SOL_MINT } from "../engine/constants.js";
import { paperClmmMarkDetailsUsd } from "../engine/pnl.js";
import { program } from "../engine/program.js";
import { DbService } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  foldHistoryEvents,
  readShadowHedgeStates,
  shadowHedgeExitFromMetadata,
  toHistoryJsonOutput,
  toJsonOutput,
} from "../cli/portfolio.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type RecordedMemory,
} from "./helpers.js";

const CONFIG: HedgeShadowConfig = {
  hedgeRatio: 1,
  rebalanceBandPct: 0.1,
  fundingAprPct: -10,
  feeBps: 4,
  slippageBps: 5,
  minNotionalUsd: 5,
};

function stateWith(overrides: Partial<HedgeShadowState> = {}): HedgeShadowState {
  return {
    ...createHedgeShadowState({ positionId: "paper-test-1", mint: SOL_MINT, nowMs: 1_000 }),
    ...overrides,
  };
}

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

// ─── Pure unit tests: target sizing + allowlist ─────────────────────────────

describe("hedge-model: token-quantity short sizing", () => {
  it("shorts tokenXQty × hedgeRatio, never a USD notional", () => {
    expect(computeTargetShortTokenQty(12, 1)).toBe(12);
    expect(computeTargetShortTokenQty(12, 0.5)).toBe(6);
    expect(computeTargetShortTokenQty(2.5, 0.4)).toBeCloseTo(1.0, 12);
  });

  it("produces zero short for an unfilled single-sided Y quote bid (0 token X)", () => {
    expect(computeTargetShortTokenQty(0, 1)).toBe(0);
    expect(computeTargetShortTokenQty(0, 0.5)).toBe(0);
    const state = stateWith();
    const next = evaluateHedgeRebalance(state, 0, 150, CONFIG);
    expect(next.currentShortQty).toBe(0);
    expect(next.orderCount).toBe(0);
    expect(next.tradedNotionalUsd).toBe(0);
  });

  it("fails closed on invalid quantities/ratios (never over-hedges)", () => {
    expect(computeTargetShortTokenQty(-5, 1)).toBe(0);
    expect(computeTargetShortTokenQty(Number.NaN, 1)).toBe(0);
    expect(computeTargetShortTokenQty(Number.POSITIVE_INFINITY, 1)).toBe(0);
    expect(computeTargetShortTokenQty(10, 0)).toBe(0);
    expect(computeTargetShortTokenQty(10, 1.5)).toBe(0);
    expect(computeTargetShortTokenQty(10, Number.NaN)).toBe(0);
  });

  it("only hedges explicitly allowlisted mints (empty = nothing hedgeable)", () => {
    expect(isHedgeableMint(SOL_MINT, new Set([SOL_MINT]))).toBe(true);
    expect(isHedgeableMint(SOL_MINT, new Set([SOL_MINT]))).toBe(true);
    expect(isHedgeableMint(SOL_MINT, new Set<string>())).toBe(false);
    expect(isHedgeableMint(SOL_MINT, null)).toBe(false);
    expect(isHedgeableMint(SOL_MINT, [SOL_MINT])).toBe(true);
    expect(isHedgeableMint("MemeMint1111111111111111111111111111111111", [SOL_MINT])).toBe(false);
    expect(isHedgeableMint("", new Set([SOL_MINT]))).toBe(false);
    expect(isHedgeableMint(undefined, new Set([SOL_MINT]))).toBe(false);
    expect(isHedgeableMint(` ${SOL_MINT} `, new Set([SOL_MINT]))).toBe(true);
  });

  it("resolves token-X mark price directly or via pool price × quote price, else null", () => {
    expect(resolveHedgeMarkPriceUsd({ tokenXPriceUsd: 150, currentPrice: 1 })).toBe(150);
    expect(
      resolveHedgeMarkPriceUsd({ tokenXPriceUsd: null, currentPrice: 150, tokenYPriceUsd: 2 }),
    ).toBe(300);
    expect(resolveHedgeMarkPriceUsd({ tokenXPriceUsd: null, currentPrice: 150 })).toBeNull();
    expect(
      resolveHedgeMarkPriceUsd({ tokenXPriceUsd: Number.NaN, currentPrice: 0, tokenYPriceUsd: 1 }),
    ).toBeNull();
    expect(
      resolveHedgeMarkPriceUsd({
        tokenXPriceUsd: null,
        currentPrice: Number.POSITIVE_INFINITY,
        tokenYPriceUsd: 1,
      }),
    ).toBeNull();
  });
});

// ─── Pure unit tests: rebalance behavior ────────────────────────────────────

describe("hedge-model: evaluateHedgeRebalance", () => {
  it("opens a short at mark with fee + slippage cost and tracked notional", () => {
    const opened = evaluateHedgeRebalance(stateWith(), 2.5, 100, CONFIG);
    expect(opened.currentShortQty).toBe(2.5);
    expect(opened.avgEntryPriceUsd).toBe(100);
    expect(opened.orderCount).toBe(1);
    expect(opened.tradedNotionalUsd).toBeCloseTo(250, 12);
    expect(opened.hedgeCostsUsd).toBeCloseTo(250 * ((4 + 5) / 10_000), 12);
    expect(opened.realizedPnlUsd).toBe(0);
    expect(opened.maxShortNotionalUsd).toBeCloseTo(250, 12);
  });

  it("does not trade inside the relative drift band", () => {
    const state = stateWith({
      currentShortQty: 10,
      avgEntryPriceUsd: 100,
      maxShortNotionalUsd: 1_000,
    });
    // 5% drift <= 10% band.
    const next = evaluateHedgeRebalance(state, 10.5, 110, CONFIG);
    expect(next).toBe(state);
  });

  it("does not trade when notional is below minNotionalUsd", () => {
    // $4 notional < $5 default floor.
    const next = evaluateHedgeRebalance(stateWith(), 0.04, 100, CONFIG);
    expect(next.currentShortQty).toBe(0);
    expect(next.orderCount).toBe(0);
  });

  it("closes to 0 even when the closing notional is below the min-notional floor", () => {
    const state = stateWith({
      currentShortQty: 0.04,
      avgEntryPriceUsd: 100,
      maxShortNotionalUsd: 4,
      lastUpdatedAtMs: 1_000,
    });
    const closed = evaluateHedgeRebalance(state, 0, 80, CONFIG);
    expect(closed.currentShortQty).toBe(0);
    expect(closed.avgEntryPriceUsd).toBeNull();
    expect(closed.realizedPnlUsd).toBeCloseTo((100 - 80) * 0.04, 12);
    expect(closed.hedgeCostsUsd).toBeCloseTo(0.04 * 80 * ((4 + 5) / 10_000), 12);
    expect(closed.orderCount).toBe(1);
  });

  it("realizes partial PnL on reductions and keeps the weighted-average entry", () => {
    const state = stateWith({
      currentShortQty: 10,
      avgEntryPriceUsd: 100,
      maxShortNotionalUsd: 1_000,
    });
    const reduced = evaluateHedgeRebalance(state, 5, 80, CONFIG);
    expect(reduced.currentShortQty).toBe(5);
    expect(reduced.avgEntryPriceUsd).toBe(100);
    expect(reduced.realizedPnlUsd).toBeCloseTo(100, 12);
    expect(reduced.hedgeCostsUsd).toBeCloseTo(5 * 80 * ((4 + 5) / 10_000), 12);
    expect(reduced.orderCount).toBe(1);
    expect(reduced.tradedNotionalUsd).toBeCloseTo(400, 12);
    expect(reduced.maxShortNotionalUsd).toBeCloseTo(1_000, 12);
  });

  it("updates weighted-average entry price on increases", () => {
    const state = stateWith({
      currentShortQty: 10,
      avgEntryPriceUsd: 100,
      maxShortNotionalUsd: 1_000,
    });
    const increased = evaluateHedgeRebalance(state, 20, 120, CONFIG);
    expect(increased.currentShortQty).toBe(20);
    expect(increased.avgEntryPriceUsd).toBeCloseTo(110, 12);
    expect(increased.realizedPnlUsd).toBe(0);
    expect(increased.hedgeCostsUsd).toBeCloseTo(10 * 120 * ((4 + 5) / 10_000), 12);
    expect(increased.orderCount).toBe(1);
  });

  it("fails closed on missing/non-finite price (state unchanged, no fabricated trade)", () => {
    const state = stateWith();
    for (const price of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
      expect(evaluateHedgeRebalance(state, 10, price, CONFIG)).toBe(state);
    }
    expect(evaluateHedgeRebalance(state, Number.NaN, 100, CONFIG)).toBe(state);
    expect(evaluateHedgeRebalance(state, 10, 100, { ...CONFIG, feeBps: Number.NaN })).toBe(state);
  });
});

// ─── Pure unit tests: funding ───────────────────────────────────────────────

describe("hedge-model: accrueHedgeFunding", () => {
  it("computes shortNotional × APR × time and defaults to a funding drag", () => {
    const state = stateWith({
      currentShortQty: 10,
      avgEntryPriceUsd: 100,
      maxShortNotionalUsd: 1_000,
    });
    const year = accrueHedgeFunding(state, 100, MS_PER_YEAR, -10);
    expect(year.fundingNetUsd).toBeCloseTo(-100, 10);
    const half = accrueHedgeFunding(state, 100, MS_PER_YEAR / 2, -10);
    expect(half.fundingNetUsd).toBeCloseTo(-50, 10);
    const carry = accrueHedgeFunding(state, 100, MS_PER_YEAR, 10);
    expect(carry.fundingNetUsd).toBeCloseTo(100, 10);
  });

  it("uses the mark notional and updates maxShortNotionalUsd", () => {
    const state = stateWith({ currentShortQty: 10, avgEntryPriceUsd: 100 });
    const next = accrueHedgeFunding(state, 120, MS_PER_YEAR, -10);
    expect(next.fundingNetUsd).toBeCloseTo(-120, 10);
    expect(next.maxShortNotionalUsd).toBeCloseTo(1_200, 10);
  });

  it("is a no-op for flat shorts, zero dt, or invalid inputs", () => {
    const flat = stateWith();
    expect(accrueHedgeFunding(flat, 100, MS_PER_YEAR, -10)).toBe(flat);
    const open = stateWith({ currentShortQty: 10, avgEntryPriceUsd: 100 });
    expect(accrueHedgeFunding(open, 100, 0, -10)).toBe(open);
    expect(accrueHedgeFunding(open, 100, MS_PER_YEAR, -10).fundingNetUsd).toBeCloseTo(-100, 10);
    expect(accrueHedgeFunding(open, Number.NaN, MS_PER_YEAR, -10)).toBe(open);
    expect(accrueHedgeFunding(open, 100, -1, -10)).toBe(open);
    expect(accrueHedgeFunding(open, 100, MS_PER_YEAR, Number.NaN)).toBe(open);
  });
});

// ─── Pure unit tests: net identity ──────────────────────────────────────────

describe("hedge-model: computeHedgedNetPnl", () => {
  it("is the exact attribution identity", () => {
    const net = computeHedgedNetPnl({
      lpPnlUsd: 120.5,
      hedgeRealizedPnlUsd: -30.25,
      hedgeUnrealizedPnlUsd: 12.75,
      fundingNetUsd: -4.5,
      hedgeCostsUsd: 3.25,
    });
    expect(net).toBe(120.5 - 30.25 + 12.75 - 4.5 - 3.25);
    expect(net).toBeCloseTo(95.25, 12);
  });

  it("fails closed (null) when any required input is missing or non-finite", () => {
    const valid: HedgedNetPnlInput = {
      lpPnlUsd: 1,
      hedgeRealizedPnlUsd: 2,
      hedgeUnrealizedPnlUsd: 3,
      fundingNetUsd: 4,
      hedgeCostsUsd: 5,
    };
    const keys = [
      "lpPnlUsd",
      "hedgeRealizedPnlUsd",
      "hedgeUnrealizedPnlUsd",
      "fundingNetUsd",
      "hedgeCostsUsd",
    ] as const;
    const badValues: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
    ];
    for (const key of keys) {
      for (const bad of badValues) {
        // SAFETY: the spread preserves the validated shape; only one field is corrupted for the fail-closed check.
        const input = { ...valid, [key]: bad } as HedgedNetPnlInput;
        expect(computeHedgedNetPnl(input), `${key}=${String(bad)}`).toBeNull();
      }
    }
    expect(computeHedgedNetPnl({})).toBeNull();
  });
});

// ─── Pure unit tests: close + serialization ─────────────────────────────────

describe("hedge-model: closeShadowHedge + persistence", () => {
  it("closes remaining short to 0 at exit and charges closing fee/slippage", () => {
    const opened = evaluateHedgeRebalance(stateWith(), 10, 100, CONFIG);
    const summary = closeShadowHedge(opened, 80, CONFIG);
    expect(summary).not.toBeNull();
    if (summary === null) return;
    expect(summary.hedgePnlUsd).toBeCloseTo((100 - 80) * 10, 12);
    expect(summary.fundingNetUsd).toBe(0);
    expect(summary.hedgeCostsUsd).toBeCloseTo(
      10 * 100 * ((4 + 5) / 10_000) + 10 * 80 * ((4 + 5) / 10_000),
      12,
    );
    expect(summary.orderCount).toBe(2);
    expect(summary.tradedNotionalUsd).toBeCloseTo(1_000 + 800, 12);
    expect(summary.maxShortNotionalUsd).toBeCloseTo(1_000, 12);
  });

  it("includes prior partial reductions plus final close PnL", () => {
    const opened = evaluateHedgeRebalance(stateWith(), 10, 100, CONFIG);
    const reduced = evaluateHedgeRebalance(opened, 4, 90, CONFIG);
    const summary = closeShadowHedge(reduced, 80, CONFIG);
    expect(summary).not.toBeNull();
    if (summary === null) return;
    // 6 closed at 90 -> +60; 4 closed at 80 -> +80; total gross +140.
    expect(summary.hedgePnlUsd).toBeCloseTo(140, 12);
    expect(summary.orderCount).toBe(3);
  });

  it("closes a flat state as a no-op summary and returns null for an unpriced open short", () => {
    const flat = stateWith({
      realizedPnlUsd: 12,
      fundingNetUsd: -1.5,
      hedgeCostsUsd: 0.4,
      orderCount: 3,
      tradedNotionalUsd: 500,
      maxShortNotionalUsd: 250,
    });
    const summary = closeShadowHedge(flat, 100, CONFIG);
    expect(summary).toEqual({
      hedgePnlUsd: 12,
      fundingNetUsd: -1.5,
      hedgeCostsUsd: 0.4,
      orderCount: 3,
      tradedNotionalUsd: 500,
      maxShortNotionalUsd: 250,
    });
    const open = evaluateHedgeRebalance(stateWith(), 5, 100, CONFIG);
    for (const price of [Number.NaN, Number.POSITIVE_INFINITY, 0, -10]) {
      expect(closeShadowHedge(open, price, CONFIG)).toBeNull();
    }
    expect(closeShadowHedge(open, 100, { ...CONFIG, feeBps: Number.NaN })).toBeNull();
  });

  it("computes gross unrealized short PnL and respects fail-closed prices", () => {
    const open = evaluateHedgeRebalance(stateWith(), 10, 100, CONFIG);
    expect(computeHedgeUnrealizedPnlUsd(open, 80)).toBeCloseTo(200, 12);
    expect(computeHedgeUnrealizedPnlUsd(open, 120)).toBeCloseTo(-200, 12);
    expect(computeHedgeUnrealizedPnlUsd(open, Number.NaN)).toBeNull();
    expect(computeHedgeUnrealizedPnlUsd(stateWith(), 100)).toBe(0);
  });

  it("round-trips state through metadata JSON and rejects malformed/partial payloads", () => {
    const opened = evaluateHedgeRebalance(stateWith(), 2.5, 100, CONFIG);
    const raw = serializeHedgeShadowState(opened);
    expect(parseHedgeShadowState(raw)).toEqual(opened);
    expect(parseHedgeShadowState("")).toBeNull();
    expect(parseHedgeShadowState(null)).toBeNull();
    expect(parseHedgeShadowState("not json")).toBeNull();
    expect(parseHedgeShadowState(JSON.stringify({ positionId: "p" }))).toBeNull();
    expect(parseHedgeShadowState(JSON.stringify({ ...opened, orderCount: -1 }))).toBeNull();
    expect(
      parseHedgeShadowState(JSON.stringify({ ...opened, currentShortQty: Number.NaN })),
    ).toBeNull();
    expect(hedgeShadowMetaKey("paper-1")).toBe("hedge_shadow:paper-1");
  });

  it("activates only when enabled AND paper trading (defense in depth)", () => {
    expect(hedgeShadowActive(true, true)).toBe(true);
    expect(hedgeShadowActive(true, false)).toBe(false);
    expect(hedgeShadowActive(false, true)).toBe(false);
    expect(hedgeShadowActive(undefined, true)).toBe(false);
  });
});

// ─── Property tests (fast-check) ────────────────────────────────────────────

describe("hedge-model properties", () => {
  const finiteUsd = fc.double({
    min: -1e9,
    max: 1e9,
    noNaN: true,
    noDefaultInfinity: true,
  });
  const positivePrice = fc.double({
    min: 0.01,
    max: 10_000,
    noNaN: true,
    noDefaultInfinity: true,
  });
  const configArb = fc.record({
    hedgeRatio: fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
    rebalanceBandPct: fc.double({ min: 0.01, max: 0.5, noNaN: true, noDefaultInfinity: true }),
    fundingAprPct: fc.double({ min: -100, max: 100, noNaN: true, noDefaultInfinity: true }),
    feeBps: fc.double({ min: 0, max: 50, noNaN: true, noDefaultInfinity: true }),
    slippageBps: fc.double({ min: 0, max: 50, noNaN: true, noDefaultInfinity: true }),
    minNotionalUsd: fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
  });
  const stepArb = fc.record({
    tokenXQty: fc.double({ min: 0, max: 1_000, noNaN: true, noDefaultInfinity: true }),
    price: positivePrice,
    dtMs: fc.integer({ min: 0, max: 86_400_000 }),
  });

  it("preserves the exact hedgedNet identity across random price paths, funding rates, and rebalance sequences", async () => {
    await fc.assert(
      fc.property(
        configArb,
        fc.array(stepArb, { minLength: 1, maxLength: 12 }),
        finiteUsd,
        (config, steps, lpPnlUsd) => {
          let state = createHedgeShadowState({
            positionId: "paper-prop",
            mint: SOL_MINT,
            nowMs: 0,
          });
          let previousOrders = 0;
          let previousPeak = 0;
          for (const step of steps) {
            const target = computeTargetShortTokenQty(step.tokenXQty, config.hedgeRatio);
            state = accrueHedgeFunding(state, step.price, step.dtMs, config.fundingAprPct);
            state = evaluateHedgeRebalance(state, target, step.price, config);
            expect(state.currentShortQty).toBeGreaterThanOrEqual(0);
            expect(state.hedgeCostsUsd).toBeGreaterThanOrEqual(0);
            expect(state.orderCount).toBeGreaterThanOrEqual(previousOrders);
            expect(state.maxShortNotionalUsd).toBeGreaterThanOrEqual(previousPeak - 1e-9);
            expect(Number.isFinite(state.realizedPnlUsd)).toBe(true);
            expect(Number.isFinite(state.fundingNetUsd)).toBe(true);
            previousOrders = state.orderCount;
            previousPeak = state.maxShortNotionalUsd;
          }
          const lastPrice = steps[steps.length - 1]?.price ?? 1;
          const summary = closeShadowHedge(state, lastPrice, config);
          expect(summary).not.toBeNull();
          if (summary === null) return;
          const net = computeHedgedNetPnl({
            lpPnlUsd,
            hedgeRealizedPnlUsd: summary.hedgePnlUsd,
            hedgeUnrealizedPnlUsd: 0,
            fundingNetUsd: summary.fundingNetUsd,
            hedgeCostsUsd: summary.hedgeCostsUsd,
          });
          expect(net).toBe(
            lpPnlUsd + summary.hedgePnlUsd + summary.fundingNetUsd - summary.hedgeCostsUsd,
          );
          if (config.fundingAprPct <= 0) expect(summary.fundingNetUsd).toBeLessThanOrEqual(0);
          expect(summary.orderCount).toBeGreaterThanOrEqual(state.orderCount);
          expect(summary.hedgeCostsUsd).toBeGreaterThanOrEqual(state.hedgeCostsUsd - 1e-12);
          if (state.currentShortQty > 0) {
            expect(summary.orderCount).toBe(state.orderCount + 1);
          }
        },
      ),
      { numRuns: 240, seed: 20261218 },
    );
  });

  it("always satisfies the attribution identity for arbitrary finite inputs", async () => {
    await fc.assert(
      fc.property(
        finiteUsd,
        finiteUsd,
        finiteUsd,
        finiteUsd,
        finiteUsd,
        (lp, realized, unrealized, funding, costs) => {
          const net = computeHedgedNetPnl({
            lpPnlUsd: lp,
            hedgeRealizedPnlUsd: realized,
            hedgeUnrealizedPnlUsd: unrealized,
            fundingNetUsd: funding,
            hedgeCostsUsd: costs,
          });
          expect(net).toBe(lp + realized + unrealized + funding - costs);
        },
      ),
      { numRuns: 200, seed: 20261219 },
    );
  });

  it("never exceeds tokenXQty for any valid ratio and never creates exposure from garbage", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e6, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        (qty, ratio) => {
          const target = computeTargetShortTokenQty(qty, ratio);
          expect(target).toBeGreaterThanOrEqual(0);
          expect(target).toBeLessThanOrEqual(qty + 1e-9);
        },
      ),
      { numRuns: 200, seed: 20261220 },
    );
  });

  it("fails closed (null) whenever any identity input is non-finite or missing", async () => {
    const badValues = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      null,
      undefined,
    ];
    await fc.assert(
      fc.property(fc.constantFrom(...badValues), fc.integer({ min: 0, max: 4 }), (bad, idx) => {
        const base: HedgedNetPnlInput = {
          lpPnlUsd: 10,
          hedgeRealizedPnlUsd: -2,
          hedgeUnrealizedPnlUsd: 3,
          fundingNetUsd: -1,
          hedgeCostsUsd: 0.5,
        };
        const keys = [
          "lpPnlUsd",
          "hedgeRealizedPnlUsd",
          "hedgeUnrealizedPnlUsd",
          "fundingNetUsd",
          "hedgeCostsUsd",
        ] as const;
        const key = keys[idx] ?? "lpPnlUsd";
        expect(computeHedgedNetPnl({ ...base, [key]: bad })).toBeNull();
      }),
      { numRuns: 100, seed: 20261221 },
    );
  });
});

// ─── Config guard tests ─────────────────────────────────────────────────────

const HEDGE_ENV_KEYS = [
  "HEDGE_SHADOW_ENABLED",
  "HEDGE_SHADOW_RATIO",
  "HEDGE_SHADOW_REBALANCE_BAND_PCT",
  "HEDGE_SHADOW_FUNDING_APR_PCT",
  "HEDGE_SHADOW_FEE_BPS",
  "HEDGE_SHADOW_SLIPPAGE_BPS",
  "HEDGE_SHADOW_MIN_NOTIONAL_USD",
  "HEDGE_SHADOW_ALLOWLIST_MINTS",
] as const;

describe("ConfigService HEDGE_SHADOW (paper-only overlay)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    clearConfigWarnings();
  });

  it("defaults OFF with safe conservative knobs and empty allowlist", async () => {
    for (const key of HEDGE_ENV_KEYS) vi.stubEnv(key, undefined);
    vi.stubEnv("PAPER_TRADING", "true");
    const cfg = await loadConfig();
    expect(cfg.hedgeShadowEnabled).toBe(false);
    expect(cfg.hedgeShadowRatio).toBe(1);
    expect(cfg.hedgeShadowRebalanceBandPct).toBe(0.1);
    expect(cfg.hedgeShadowFundingAprPct).toBe(-10);
    expect(cfg.hedgeShadowFeeBps).toBe(4);
    expect(cfg.hedgeShadowSlippageBps).toBe(5);
    expect(cfg.hedgeShadowMinNotionalUsd).toBe(5);
    expect(cfg.hedgeShadowAllowlistMints?.size).toBe(0);
  });

  it("reads configured values and clamps bounds", async () => {
    vi.stubEnv("PAPER_TRADING", "true");
    vi.stubEnv("HEDGE_SHADOW_ENABLED", "true");
    vi.stubEnv("HEDGE_SHADOW_RATIO", "0.75");
    vi.stubEnv("HEDGE_SHADOW_REBALANCE_BAND_PCT", "0.25");
    vi.stubEnv("HEDGE_SHADOW_FUNDING_APR_PCT", "12.5");
    vi.stubEnv("HEDGE_SHADOW_FEE_BPS", "7");
    vi.stubEnv("HEDGE_SHADOW_SLIPPAGE_BPS", "9");
    vi.stubEnv("HEDGE_SHADOW_MIN_NOTIONAL_USD", "12");
    vi.stubEnv("HEDGE_SHADOW_ALLOWLIST_MINTS", SOL_MINT);
    const cfg = await loadConfig();
    expect(cfg.hedgeShadowEnabled).toBe(true);
    expect(cfg.hedgeShadowRatio).toBe(0.75);
    expect(cfg.hedgeShadowRebalanceBandPct).toBe(0.25);
    expect(cfg.hedgeShadowFundingAprPct).toBe(12.5);
    expect(cfg.hedgeShadowFeeBps).toBe(7);
    expect(cfg.hedgeShadowSlippageBps).toBe(9);
    expect(cfg.hedgeShadowMinNotionalUsd).toBe(12);
    expect(cfg.hedgeShadowAllowlistMints?.has(SOL_MINT)).toBe(true);
  });

  it("refuses HEDGE_SHADOW_ENABLED=true when PAPER_TRADING=false", async () => {
    for (const key of HEDGE_ENV_KEYS) vi.stubEnv(key, undefined);
    vi.stubEnv("PAPER_TRADING", "false");
    vi.stubEnv("HEDGE_SHADOW_ENABLED", "true");
    await expect(loadConfig()).rejects.toThrow("HEDGE_SHADOW_ENABLED is paper-only");
  });

  it("allows disabled shadow hedge config in live mode", async () => {
    for (const key of HEDGE_ENV_KEYS) vi.stubEnv(key, undefined);
    vi.stubEnv("PAPER_TRADING", "false");
    vi.stubEnv("HEDGE_SHADOW_ENABLED", "false");
    const cfg = await loadConfig();
    expect(cfg.paperTrading).toBe(false);
    expect(cfg.hedgeShadowEnabled).toBe(false);
  });
});

// ─── CLI JSON surfacing ─────────────────────────────────────────────────────

describe("CLI shadowHedge JSON surfacing", () => {
  it("includes optional per-position shadowHedge summary only when present", () => {
    const pos = makePosition({
      positionId: "paper-cli-1",
      poolAddress: "PoolCli1111111111111111111111111111111111",
      depositedUsd: 100,
      currentValueUsd: 105,
    });
    const summary = {
      currentShortQty: 2.5,
      avgEntryPriceUsd: 100,
      realizedPnlUsd: 0,
      fundingNetUsd: -0.1,
      hedgeCostsUsd: 0.02,
      orderCount: 1,
      tradedNotionalUsd: 250,
      maxShortNotionalUsd: 250,
      lastUpdatedAtMs: 1_000,
    };
    const withHedge = toJsonOutput(
      [pos],
      new Map(),
      null,
      null,
      new Map([["paper-cli-1", summary]]),
    );
    expect(withHedge.positions[0]?.shadowHedge).toEqual(summary);
    const withoutHedge = toJsonOutput([pos]);
    expect(withoutHedge.positions[0]?.shadowHedge).toBeUndefined();
  });

  it("parses EXIT shadow-hedge attribution and surfaces it on history rows", () => {
    const metadata = JSON.stringify({
      realizedPnlUsd: 12,
      lpPnlUsd: 12,
      hedgePnlUsd: -3.5,
      fundingNetUsd: -0.25,
      hedgeCostsUsd: 0.4,
      hedgedNetPnlUsd: 7.85,
      hedgeOrderCount: 4,
    });
    const parsed = shadowHedgeExitFromMetadata(metadata);
    expect(parsed).toEqual({
      lpPnlUsd: 12,
      hedgePnlUsd: -3.5,
      fundingNetUsd: -0.25,
      hedgeCostsUsd: 0.4,
      hedgedNetPnlUsd: 7.85,
      hedgeOrderCount: 4,
    });
    expect(shadowHedgeExitFromMetadata('{"realizedPnlUsd":1}')).toBeNull();
    expect(shadowHedgeExitFromMetadata("not json")).toBeNull();
    const evidence = foldHistoryEvents([
      { positionId: "paper-cli-1", event: "EXIT", metadata, feesUsd: null },
    ]);
    expect(evidence.shadowHedgeByPositionId?.get("paper-cli-1")).toEqual(parsed);
    const closed = makePosition({
      positionId: "paper-cli-1",
      poolAddress: "PoolCli1111111111111111111111111111111111",
      depositedUsd: 100,
      currentValueUsd: 112,
      paperExitedAt: 2_000,
      closedAt: 2_000,
      realizedPnlUsd: 12,
    });
    const history = toHistoryJsonOutput([closed], evidence);
    expect(history.positions[0]?.shadowHedge).toEqual(parsed);
  });

  it("reads persisted shadow-hedge metadata via readShadowHedgeStates", async () => {
    const pos = makePosition({ positionId: "paper-cli-meta" });
    const state = evaluateHedgeRebalance(
      createHedgeShadowState({ positionId: "paper-cli-meta", mint: SOL_MINT, nowMs: 5 }),
      2,
      100,
      CONFIG,
    );
    const db = asOwner<Parameters<typeof readShadowHedgeStates>[0]>({
      getMetadata: (key: string) =>
        Effect.succeed(
          key === hedgeShadowMetaKey("paper-cli-meta") ? serializeHedgeShadowState(state) : null,
        ),
    });
    const map = await Effect.runPromise(readShadowHedgeStates(db, [pos]));
    expect(map.get("paper-cli-meta")?.currentShortQty).toBe(2);
    expect(map.get("paper-cli-meta")?.orderCount).toBe(1);
    expect(map.get("missing")).toBeUndefined();
  });
});

// ─── E2E: multi-step volatile-pool simulation ───────────────────────────────

describe("hedge-model E2E: multi-step volatile pool simulation", () => {
  const SIM_POSITION = {
    depositedUsd: 1_000,
    entryPriceUsd: 100,
    anchorBinId: 5000,
    lowerBinId: 4950,
    upperBinId: 5050,
    binStep: 50,
    entryAmountXUsd: 500,
    entryAmountYUsd: 500,
    valuationAnchorPriceUsd: 100,
    valuationAnchorBinId: 5000,
    valuationAnchorValueUsd: 1_000,
    valuationAnchorQuotePriceUsd: 1,
    currentQuotePriceUsd: 1,
  };

  function markDetailsAt(priceUsd: number) {
    return paperClmmMarkDetailsUsd({ ...SIM_POSITION, currentPrice: priceUsd });
  }

  function simulate(path: ReadonlyArray<{ price: number; dtMs: number }>, config = CONFIG) {
    let state = createHedgeShadowState({ positionId: "paper-sim", mint: SOL_MINT, nowMs: 0 });
    let lastPrice = 100;
    let lpPnlUsd = 0;
    let tokenXQtyAtStart = 0;
    for (let i = 0; i < path.length; i++) {
      const step = path[i]!;
      const details = markDetailsAt(step.price);
      expect(details).not.toBeNull();
      if (details === null) throw new Error("mark details unexpectedly null");
      const tokenXQty = details.xLegUsd / step.price;
      if (i === 0) tokenXQtyAtStart = tokenXQty;
      state = accrueHedgeFunding(state, step.price, step.dtMs, config.fundingAprPct);
      const target = computeTargetShortTokenQty(tokenXQty, config.hedgeRatio);
      state = evaluateHedgeRebalance(state, target, step.price, config);
      lastPrice = step.price;
      lpPnlUsd = details.totalUsd - SIM_POSITION.depositedUsd;
    }
    const summary = closeShadowHedge(state, lastPrice, config);
    expect(summary).not.toBeNull();
    if (summary === null) throw new Error("close failed");
    const hedgedNetPnlUsd = computeHedgedNetPnl({
      lpPnlUsd,
      hedgeRealizedPnlUsd: summary.hedgePnlUsd,
      hedgeUnrealizedPnlUsd: 0,
      fundingNetUsd: summary.fundingNetUsd,
      hedgeCostsUsd: summary.hedgeCostsUsd,
    });
    return { stateBeforeClose: state, summary, lpPnlUsd, hedgedNetPnlUsd, tokenXQtyAtStart };
  }

  it("offsets a −20% move with a short sized from actual LP token-X quantity", () => {
    const out = simulate([
      { price: 100, dtMs: 3_600_000 },
      { price: 80, dtMs: 3_600_000 },
    ]);
    expect(out.tokenXQtyAtStart).toBeGreaterThan(0);
    expect(out.summary.hedgePnlUsd).toBeGreaterThan(0);
    expect(out.hedgedNetPnlUsd).not.toBeNull();
    if (out.hedgedNetPnlUsd === null) return;
    expect(out.hedgedNetPnlUsd).toBeGreaterThan(out.lpPnlUsd);
    expect(out.hedgedNetPnlUsd).toBe(
      out.lpPnlUsd +
        out.summary.hedgePnlUsd +
        out.summary.fundingNetUsd -
        out.summary.hedgeCostsUsd,
    );
  });

  it("gives back some upside on a +20% move (delta offset, not free alpha)", () => {
    const out = simulate([
      { price: 100, dtMs: 3_600_000 },
      { price: 120, dtMs: 3_600_000 },
    ]);
    expect(out.summary.hedgePnlUsd).toBeLessThan(0);
    if (out.hedgedNetPnlUsd === null) throw new Error("expected priced hedge");
    expect(out.hedgedNetPnlUsd).toBeLessThan(out.lpPnlUsd);
  });

  it("whipsaw ±20% path accrues funding + rebalance cost drag and closes cleanly with no dangling short", () => {
    const path = [
      { price: 100, dtMs: 3_600_000 },
      { price: 120, dtMs: 3_600_000 },
      { price: 84, dtMs: 3_600_000 },
      { price: 105, dtMs: 3_600_000 },
      { price: 80, dtMs: 3_600_000 },
      { price: 110, dtMs: 3_600_000 },
      { price: 100, dtMs: 3_600_000 },
    ];
    const out = simulate(path);
    expect(out.summary.fundingNetUsd).toBeLessThan(0);
    expect(out.summary.hedgeCostsUsd).toBeGreaterThan(0);
    expect(out.summary.orderCount).toBeGreaterThanOrEqual(2);
    expect(out.summary.maxShortNotionalUsd).toBeGreaterThan(0);
    expect(out.summary.tradedNotionalUsd).toBeGreaterThan(0);
    // Closing realizes the remaining short: one extra order + notional.
    expect(out.summary.orderCount).toBe(out.stateBeforeClose.orderCount + 1);
    expect(out.summary.tradedNotionalUsd).toBeGreaterThan(out.stateBeforeClose.tradedNotionalUsd);
    const expectedFinalRealized =
      out.stateBeforeClose.realizedPnlUsd +
      ((out.stateBeforeClose.avgEntryPriceUsd ?? 0) - 100) * out.stateBeforeClose.currentShortQty;
    expect(out.summary.hedgePnlUsd).toBeCloseTo(expectedFinalRealized, 9);
    if (out.hedgedNetPnlUsd === null) throw new Error("expected priced hedge");
    expect(out.hedgedNetPnlUsd).toBe(
      out.lpPnlUsd +
        out.summary.hedgePnlUsd +
        out.summary.fundingNetUsd -
        out.summary.hedgeCostsUsd,
    );
    expect(Number.isFinite(out.hedgedNetPnlUsd)).toBe(true);
  });

  it("skips unhedgeable mints (never fabricates a hedge)", () => {
    const allowlist = new Set([SOL_MINT]);
    const memeMint = "MemeMint1111111111111111111111111111111111";
    expect(isHedgeableMint(memeMint, allowlist)).toBe(false);
    const state = createHedgeShadowState({ positionId: "paper-skip", mint: memeMint, nowMs: 0 });
    // No caller path should open a short for an unhedgeable mint; target stays 0.
    expect(evaluateHedgeRebalance(state, 0, 100, CONFIG).orderCount).toBe(0);
  });
});

// ─── E2E: program paper lifecycle integration ───────────────────────────────

interface LifecycleOutcome {
  readonly closed: ReadonlyArray<PositionRecord>;
  readonly events: ReadonlyArray<{
    readonly event: string;
    readonly positionId: string | null;
    readonly metadata: string | null;
  }>;
  readonly metaRaw: string | null;
}

function findClosedPosition(
  positions: ReadonlyArray<PositionRecord>,
  positionId: string,
): PositionRecord | undefined {
  return positions.find((p) => p.positionId === positionId);
}

function findExitEvent(
  events: LifecycleOutcome["events"],
  positionId: string,
): LifecycleOutcome["events"][number] | undefined {
  return events.find((e) => e.positionId === positionId && e.event === "EXIT");
}

interface ExitBaselineMetadata {
  readonly realizedPnlUsd?: number | null;
}

function parseExitRealizedBaseline(rawMetadata: string): ExitBaselineMetadata {
  const parsed: unknown = JSON.parse(rawMetadata);
  if (Object.prototype.toString.call(parsed) !== "[object Object]") {
    throw new Error("expected EXIT metadata JSON object");
  }
  // SAFETY: the [object Object] tag guard above establishes a plain JSON object shape.
  return parsed as ExitBaselineMetadata;
}

function expectShadowHedgeExitAttribution(
  rawMetadata: string,
  closedRealizedPnlUsd: number | null | undefined,
): void {
  const hedged = shadowHedgeExitFromMetadata(rawMetadata);
  expect(hedged).not.toBeNull();
  if (hedged === null) return;
  const metadata = parseExitRealizedBaseline(rawMetadata);
  expect(metadata.realizedPnlUsd).toBe(closedRealizedPnlUsd);
  expect(hedged.lpPnlUsd).toBe(metadata.realizedPnlUsd);
  expect(hedged.lpPnlUsd).toBe(closedRealizedPnlUsd);
  expect(hedged.hedgePnlUsd).not.toBeNull();
  expect(hedged.fundingNetUsd).not.toBeNull();
  expect(hedged.hedgeCostsUsd).not.toBeNull();
  expect(hedged.hedgedNetPnlUsd).not.toBeNull();
  expect(hedged.hedgeOrderCount).not.toBeNull();
  expect(hedged.hedgeCostsUsd ?? 0).toBeGreaterThan(0);
  expect(hedged.hedgeOrderCount ?? 0).toBeGreaterThanOrEqual(1);
  expect(hedged.hedgedNetPnlUsd ?? 0).toBeCloseTo(
    (hedged.lpPnlUsd ?? 0) +
      (hedged.hedgePnlUsd ?? 0) +
      (hedged.fundingNetUsd ?? 0) -
      (hedged.hedgeCostsUsd ?? 0),
    10,
  );
}

describe("hedge-model E2E: paper lifecycle integration", () => {
  const POOL = "HedgePool1111111111111111111111111111111111";
  const QUOTE_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const OTHER_MINT = "MemeMint1111111111111111111111111111111111";

  function hedgeConfig(
    allowlist: ReadonlySet<string>,
    extra: Partial<AppConfig> = {},
  ): Partial<AppConfig> {
    return {
      watchlistPools: [POOL],
      paperTrading: true,
      paperPortfolioUsd: 1_000,
      maxOpenPositions: 3,
      maxPositionsPerPool: 1,
      maxPerPoolAllocationPct: 0.4,
      maxEntrySizeUsd: 500,
      maxEntrySizePct: 0.4,
      entrySizeFloorUsd: 10,
      minEntrySizeUsd: 0,
      maxPositionAgeMs: 60 * 60 * 1000,
      ilProtectionEnabled: false,
      jupiterTokenRiskEnabled: false,
      exitImpactEnabled: false,
      hedgeShadowEnabled: true,
      hedgeShadowRatio: 1,
      hedgeShadowRebalanceBandPct: 0.1,
      hedgeShadowFundingAprPct: -10,
      hedgeShadowFeeBps: 4,
      hedgeShadowSlippageBps: 5,
      hedgeShadowMinNotionalUsd: 5,
      hedgeShadowAllowlistMints: allowlist,
      ...extra,
    };
  }

  function poolFor(tokenX: string) {
    return makePool({
      address: POOL,
      tokenX,
      tokenY: QUOTE_MINT,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      activeBinId: 5000,
      binStep: 100,
      currentPrice: 150,
      tvlUsd: 200_000,
      volume24hUsd: 800_000,
      fees24hUsd: 15_000,
      statsSource: "datapi",
      tokenXPriceUsd: 150,
      tokenYPriceUsd: 1,
    });
  }

  function datapiFor() {
    return {
      getPoolData: (address: string) =>
        Effect.succeed(
          address === POOL
            ? makeDatapiStats({
                address: POOL,
                tvlUsd: 200_000,
                volume24hUsd: 800_000,
                fees24hUsd: 15_000,
                tokenXPriceUsd: 150,
                tokenYPriceUsd: 1,
              })
            : null,
        ),
    };
  }

  it("marks, rebalances and stamps EXIT metadata with net-after-hedge attribution while leaving realized baseline intact", async () => {
    const tokenX = SOL_MINT;
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: poolFor(tokenX) }),
      datapi: datapiFor(),
      configOverrides: hedgeConfig(new Set([tokenX]), { maxPositionAgeMs: 1 }),
    });
    const pos = makePosition({
      positionId: "paper-hedge-life",
      poolAddress: POOL,
      positionPubKey: null,
      depositedUsd: 100,
      currentValueUsd: 100,
      entryPriceUsd: 150,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      activeBinId: 5000,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: Date.now() - 60_000,
      paperExitedAt: null,
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(pos);
      yield* runProgramCycle(program, { fallbackMs: 5_000, cycles: 1 });
      const closed = yield* db.getClosedPositions();
      const events = yield* db.getPositionEvents(POOL, 50);
      const metaRaw = yield* db
        .getMetadata(hedgeShadowMetaKey(pos.positionId))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { closed, events, metaRaw };
    });
    const result = await Effect.runPromise(
      asOwner<Effect.Effect<LifecycleOutcome, Error, never>>(Effect.provide(test, layer)),
    );
    const closed = findClosedPosition(result.closed, pos.positionId);
    expect(closed).toBeDefined();
    const exitEvent = findExitEvent(result.events, pos.positionId);
    expect(exitEvent).toBeDefined();
    if (exitEvent === undefined) return;
    expect(exitEvent.metadata).toBeTruthy();
    expectShadowHedgeExitAttribution(exitEvent.metadata ?? "{}", closed?.realizedPnlUsd);
    // Shadow state is cleared at exit (no dangling short / stale metadata).
    expect(result.metaRaw === null || result.metaRaw === "").toBe(true);
  }, 20_000);

  it("skips unhedgeable mints with a one-time audit note and persists no shadow state", async () => {
    const tokenX = OTHER_MINT;
    const memoryRecorded: RecordedMemory[] = [];
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: poolFor(tokenX) }),
      datapi: datapiFor(),
      memoryRecorded,
      configOverrides: hedgeConfig(new Set([SOL_MINT])),
    });
    const pos = makePosition({
      positionId: "paper-hedge-unhedgeable",
      poolAddress: POOL,
      positionPubKey: null,
      depositedUsd: 100,
      currentValueUsd: 100,
      entryPriceUsd: 150,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      activeBinId: 5000,
      lowerBinId: 4980,
      upperBinId: 5020,
      timestamp: Date.now(),
      paperExitedAt: null,
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(pos);
      yield* runProgramCycle(program, { fallbackMs: 5_000, cycles: 1 });
      const metaRaw = yield* db
        .getMetadata(hedgeShadowMetaKey(pos.positionId))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const active = yield* db.getAllPositions();
      return { metaRaw, active };
    });
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          { metaRaw: string | null; active: ReadonlyArray<PositionRecord> },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(result.active.some((p) => p.positionId === pos.positionId)).toBe(true);
    expect(result.metaRaw === null || result.metaRaw === "").toBe(true);
    expect(
      memoryRecorded.some(
        (entry) => entry.category === "warning" && entry.content.includes("[hedge-shadow] skipped"),
      ),
    ).toBe(true);
  }, 20_000);
});
