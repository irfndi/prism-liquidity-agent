/**
 * Pure EVM micro-canary paper-shadow evaluator (`engine/venues/evm-paper-shadow.ts`).
 *
 * Scenarios pinned:
 *  - range geometry quoteIsToken0 BOTH ways: quote=token1 band strictly below
 *    spot, quote=token0 band strictly above the active tick (mirrored), and the
 *    position value marks from the exact BigInt CLMM math;
 *  - exit triggers: max-hold timebox, loss-cap drawdown, two-tick adverse-range
 *    break on the correct side for both quote orientations;
 *  - caps and cooldown: daily entry cap, daily gas cap, per-pool cooldown, and
 *    UTC-day cap reset;
 *  - candidate selection recorded: ranked pools, selected flag and idle codes;
 *  - honesty: an in-range interval without measured fee inputs leaves fees and
 *    net PnL `null`; measured inputs produce a fee-inclusive net PnL;
 *  - parity: `decideEvmCanaryPaperAction` matches `decideEvmCanaryAction`
 *    (enabled, non-paper, priced) for the shared caps/exit states;
 *  - price ↔ sqrt/tick conversion helpers round-trip.
 */
import { describe, expect, it } from "vitest";
import type { EvmCanaryTradeRecord } from "../engine/evm-canary-ledger.js";
import {
  decideEvmCanaryAction,
  decideEvmCanaryPaperAction,
  type EvmCanaryDecisionState,
  type EvmCanaryPolicy,
  type EvmCanaryPositionObservation,
} from "../engine/venues/evm-canary-decision.js";
import {
  evmSqrtPriceX96FromBasePrice,
  evmTickFromBasePrice,
} from "../engine/venues/evm-clmm-math.js";
import { evmBasePriceSettlement } from "../engine/venues/evm-clmm-position-value.js";
import { computeBelowSpotSingleSidedTicks } from "../engine/venues/evm-clmm-range.js";
import {
  evaluateEvmPaperShadow,
  type EvmPaperShadowObservation,
  type EvmPaperShadowPool,
  type EvmPaperShadowReport,
} from "../engine/venues/evm-paper-shadow.js";

const POOL_QUOTE_TOKEN1 = "0x1111111111111111111111111111111111111111";
const POOL_QUOTE_TOKEN0 = "0x2222222222222222222222222222222222222222";

const GAS = { openUsd: 0.02, closeUsd: 0.02 };

function poolQuoteToken1(): EvmPaperShadowPool {
  return {
    poolAddress: POOL_QUOTE_TOKEN1,
    chain: "base",
    protocol: "uniswap-v3",
    quoteIsToken0: false,
    baseDecimals: 18,
    settlementDecimals: 6,
    tickSpacing: 60,
    baseSymbol: "WETH",
    quoteSymbol: "USDC",
    liquidityUsd: 70_000_000,
    volume24hUsd: 27_000_000,
    feeTierPct: 0.05,
  };
}

function poolQuoteToken0(): EvmPaperShadowPool {
  return {
    poolAddress: POOL_QUOTE_TOKEN0,
    chain: "base",
    protocol: "uniswap-v3",
    quoteIsToken0: true,
    baseDecimals: 18,
    settlementDecimals: 6,
    tickSpacing: 60,
    baseSymbol: "LOW",
    quoteSymbol: "USDC",
    liquidityUsd: 500_000,
    volume24hUsd: 120_000,
    feeTierPct: 0.3,
  };
}

function policy(overrides: Partial<EvmCanaryPolicy> = {}): EvmCanaryPolicy {
  return {
    // Live readiness gates are irrelevant to the paper-shadow table: the lane
    // is explicitly disabled + paper here to prove paper entries still simulate.
    enabled: false,
    paperTrading: true,
    chain: "base",
    pools: [POOL_QUOTE_TOKEN1],
    maxSizeUsd: 20,
    maxGasUsd: 0.5,
    maxHoldMs: 3_600_000,
    entryCooldownMs: 0,
    maxDailyEntries: 12,
    maxDailyLossUsd: 5,
    maxDailyGasUsd: 5,
    exitLossPct: 0.1,
    lowerDropPct: 0.25,
    upperDropPct: 0.01,
    nativePriceUsd: 0,
    ...overrides,
  };
}

function observation(
  atMs: number,
  poolAddress: string,
  basePriceSettlement: number,
  overrides: Partial<EvmPaperShadowObservation> = {},
): EvmPaperShadowObservation {
  return { atMs, poolAddress, basePriceSettlement, ...overrides };
}

function expectReport(result: ReturnType<typeof evaluateEvmPaperShadow>): EvmPaperShadowReport {
  if (!result.ok) {
    throw new Error(
      `expected ok paper-shadow report, got ${result.rejection}: ${result.reasons.join("; ")}`,
    );
  }
  return result;
}

function firstEntry(report: EvmPaperShadowReport) {
  const entry = report.entries[0];
  if (entry === undefined) throw new Error("expected at least one paper entry");
  return entry;
}

describe("paper-shadow range geometry (quoteIsToken0 both ways)", () => {
  it("plans a below-spot band when the settlement quote is token1 and marks the open at its deposit", () => {
    const pool = poolQuoteToken1();
    const entryTick = evmTickFromBasePrice({
      basePriceSettlement: 2000,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: false,
    });
    if (entryTick === null) throw new Error("tick conversion failed");
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress] }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 2000),
          observation(1_000_100, pool.poolAddress, 2000),
        ],
        gasUsd: GAS,
      }),
    );
    expect(report.entries).toHaveLength(1);
    const entry = firstEntry(report);
    expect(entry.quoteIsToken0).toBe(false);
    expect(entry.tickLower).toBeLessThan(entry.tickUpper);
    expect(entry.tickUpper).toBeLessThan(entryTick);
    expect(entry.depositedUsd).toBeCloseTo(20, 6);
    expect(entry.entryPriceSettlement).toBe(2000);
    expect(entry.exitReason).toBe("series-end");
    expect(entry.principalMarkUsd).not.toBeNull();
    expect(entry.principalPnlUsd).toBeCloseTo(0, 4);
    // Entry + close gas are both charged; resting (not in range) fees are a measured zero.
    expect(entry.gasUsd).toBeCloseTo(0.04, 9);
    expect(entry.feesUsd).toBe(0);
    expect(entry.netPnlUsd).toBeCloseTo(-0.04, 4);
    expect(report.totals.entries).toBe(1);
  });

  it("mirrors the band ABOVE the active tick when the settlement quote is token0", () => {
    const pool = poolQuoteToken0();
    const entryTick = evmTickFromBasePrice({
      basePriceSettlement: 0.5,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: true,
    });
    if (entryTick === null) throw new Error("tick conversion failed");
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress] }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 0.5),
          observation(1_000_100, pool.poolAddress, 0.5),
        ],
        gasUsd: GAS,
      }),
    );
    const entry = firstEntry(report);
    expect(entry.quoteIsToken0).toBe(true);
    expect(entryTick).toBeLessThan(entry.tickLower);
    expect(entry.tickLower).toBeLessThan(entry.tickUpper);
    expect(entry.principalPnlUsd).toBeCloseTo(0, 4);
    expect(entry.netPnlUsd).toBeCloseTo(-0.04, 4);
  });

  it("quoteIsToken0 mirrors the adverse side (tick > tickUpper for quote token0, tick < tickLower for quote token1)", () => {
    const entryTickQuote1 = evmTickFromBasePrice({
      basePriceSettlement: 2000,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: false,
    });
    const entryTickQuote0 = evmTickFromBasePrice({
      basePriceSettlement: 0.5,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: true,
    });
    if (entryTickQuote1 === null || entryTickQuote0 === null) throw new Error("tick failure");
    const bandQuote1 = computeBelowSpotSingleSidedTicks({
      currentTick: entryTickQuote1,
      tickSpacing: 60,
      lowerDropPct: 0.25,
      upperDropPct: 0.01,
      quoteIsToken0: false,
    });
    const bandQuote0 = computeBelowSpotSingleSidedTicks({
      currentTick: entryTickQuote0,
      tickSpacing: 60,
      lowerDropPct: 0.25,
      upperDropPct: 0.01,
      quoteIsToken0: true,
    });
    if (bandQuote1 === null || bandQuote0 === null) throw new Error("band failure");
    expect(bandQuote1.tickLower).toBeLessThan(bandQuote1.tickUpper);
    expect(bandQuote1.tickUpper).toBeLessThan(entryTickQuote1);
    expect(entryTickQuote0).toBeLessThan(bandQuote0.tickLower);
    expect(bandQuote0.tickLower).toBeLessThan(bandQuote0.tickUpper);
  });
});

describe("paper-shadow exit triggers", () => {
  it("loss-cap closes on the first drawdown breach even when the live lane is fully disabled", () => {
    const pool = poolQuoteToken1();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress], exitLossPct: 0.1 }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 2000),
          observation(1_000_100, pool.poolAddress, 1000),
          observation(1_000_200, pool.poolAddress, 9999),
        ],
        gasUsd: GAS,
      }),
    );
    const entry = firstEntry(report);
    expect(entry.exitReason).toBe("loss-cap");
    expect(entry.closedAtMs).toBe(1_000_100);
    expect(entry.exitPriceSettlement).toBe(1000);
    expect(entry.principalPnlUsd).toBeLessThan(-2);
    expect(entry.markCount).toBe(1);
  });

  it("max-hold timebox closes regardless of mark and closes before later observations", () => {
    const pool = poolQuoteToken1();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress], maxHoldMs: 500, exitLossPct: 0.99 }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 2000),
          observation(1_000_600, pool.poolAddress, 2000),
          observation(1_000_700, pool.poolAddress, 2000),
        ],
        gasUsd: GAS,
      }),
    );
    const entry = firstEntry(report);
    expect(entry.exitReason).toBe("max-hold");
    expect(entry.closedAtMs).toBe(1_000_600);
    expect(entry.markCount).toBe(1);
  });

  it("adverse-range exits after TWO consecutive adverse ticks when quote is token1", () => {
    const pool = poolQuoteToken1();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress], exitLossPct: 0.99 }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 2000),
          observation(1_000_100, pool.poolAddress, 1000),
          observation(1_000_200, pool.poolAddress, 1000),
        ],
        gasUsd: GAS,
      }),
    );
    const entry = firstEntry(report);
    expect(entry.exitReason).toBe("adverse-range");
    expect(entry.closedAtMs).toBe(1_000_200);
    expect(entry.markCount).toBe(2);
  });

  it("adverse-range exits after TWO consecutive adverse ticks when quote is token0 (mirrored side)", () => {
    const pool = poolQuoteToken0();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({
          pools: [pool.poolAddress],
          exitLossPct: 0.99,
          lowerDropPct: 0.25,
          upperDropPct: 0.01,
        }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 0.5),
          observation(1_000_100, pool.poolAddress, 0.25),
          observation(1_000_200, pool.poolAddress, 0.25),
        ],
        gasUsd: GAS,
      }),
    );
    const entry = firstEntry(report);
    expect(entry.exitReason).toBe("adverse-range");
    expect(entry.closedAtMs).toBe(1_000_200);
    expect(entry.markCount).toBe(2);
  });

  it("a price RALLY (resting side for quote=token1) does NOT trigger the adverse exit", () => {
    const pool = poolQuoteToken1();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress], exitLossPct: 0.99 }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 2000),
          observation(1_000_100, pool.poolAddress, 3000),
          observation(1_000_200, pool.poolAddress, 3500),
        ],
        gasUsd: GAS,
      }),
    );
    const entry = firstEntry(report);
    expect(entry.exitReason).toBe("series-end");
    expect(entry.markCount).toBe(2);
    expect(entry.principalPnlUsd).toBeCloseTo(0, 4);
  });
});

describe("paper-shadow caps, cooldown and candidate selection", () => {
  it("enforces the UTC-day entry cap (second ENTER idles daily-entry-cap)", () => {
    const pool = poolQuoteToken1();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress], maxHoldMs: 500, maxDailyEntries: 1 }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 2000),
          observation(1_000_600, pool.poolAddress, 2000),
          observation(1_000_700, pool.poolAddress, 2000),
        ],
        gasUsd: GAS,
      }),
    );
    expect(report.entries).toHaveLength(1);
    expect(report.idleCodes).toContainEqual({ code: "daily-entry-cap", count: 1 });
  });

  it("blocks the ENTER when the modeled gas projection exceeds the daily gas cap", () => {
    const pool = poolQuoteToken1();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress], maxDailyGasUsd: 0.03 }),
        pools: [pool],
        observations: [observation(1_000_000, pool.poolAddress, 2000)],
        gasUsd: GAS,
      }),
    );
    expect(report.entries).toHaveLength(0);
    expect(report.idleCodes).toContainEqual({ code: "daily-gas-cap", count: 1 });
  });

  it("honors the per-pool cooldown after a close", () => {
    const pool = poolQuoteToken1();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({
          pools: [pool.poolAddress],
          maxHoldMs: 500,
          entryCooldownMs: 1_000_000,
        }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 2000),
          observation(1_000_600, pool.poolAddress, 2000),
          observation(1_000_700, pool.poolAddress, 2000),
        ],
        gasUsd: GAS,
      }),
    );
    expect(report.entries).toHaveLength(1);
    expect(report.idleCodes).toContainEqual({ code: "cooldown", count: 1 });
  });

  it("records candidate selection by rank order and leaves the other pool unselected", () => {
    const first = poolQuoteToken1();
    const second = poolQuoteToken0();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [first.poolAddress, second.poolAddress] }),
        pools: [first, second],
        observations: [
          observation(1_000_000, first.poolAddress, 2000),
          observation(1_000_000, second.poolAddress, 0.5),
          observation(1_000_100, first.poolAddress, 2000),
          observation(1_000_100, second.poolAddress, 0.5),
        ],
        gasUsd: GAS,
      }),
    );
    expect(report.pools).toEqual([
      {
        poolAddress: first.poolAddress,
        rank: 1,
        selected: true,
        entries: 1,
        reason: null,
      },
      {
        poolAddress: second.poolAddress,
        rank: 2,
        selected: false,
        entries: 0,
        reason: "no-entry-selected",
      },
    ]);
    expect(firstEntry(report).poolAddress).toBe(first.poolAddress);
  });

  it("resets daily caps across a UTC day boundary", () => {
    const pool = poolQuoteToken1();
    const dayOne = Date.UTC(2027, 0, 1, 12, 0, 0);
    const dayTwo = Date.UTC(2027, 0, 2, 12, 0, 0);
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress], maxHoldMs: 500, maxDailyEntries: 1 }),
        pools: [pool],
        observations: [
          observation(dayOne, pool.poolAddress, 2000),
          observation(dayOne + 600, pool.poolAddress, 2000),
          observation(dayOne + 700, pool.poolAddress, 2000),
          observation(dayTwo, pool.poolAddress, 2000),
          observation(dayTwo + 100, pool.poolAddress, 2000),
        ],
        gasUsd: GAS,
      }),
    );
    expect(report.entries).toHaveLength(2);
    expect(report.entries[0]?.openedAtMs).toBe(dayOne);
    expect(report.entries[1]?.openedAtMs).toBe(dayTwo);
  });
});

describe("paper-shadow honesty", () => {
  it("leaves fees and net PnL null for an in-range interval with no measured fee inputs", () => {
    const pool = poolQuoteToken1();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress], exitLossPct: 0.99 }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 2000),
          observation(1_000_100, pool.poolAddress, 1800),
        ],
        gasUsd: GAS,
      }),
    );
    const entry = firstEntry(report);
    expect(entry.principalMarkUsd).not.toBeNull();
    expect(entry.feesUsd).toBeNull();
    expect(entry.netPnlUsd).toBeNull();
    expect(report.totals.feesUsd).toBeNull();
    expect(report.totals.netPnlUsd).toBeNull();
  });

  it("accrues measured in-range fees and reports a fee-inclusive net PnL", () => {
    const pool = poolQuoteToken1();
    const report = expectReport(
      evaluateEvmPaperShadow({
        policy: policy({ pools: [pool.poolAddress], exitLossPct: 0.99 }),
        pools: [pool],
        observations: [
          observation(1_000_000, pool.poolAddress, 2000),
          observation(1_000_100, pool.poolAddress, 1800, {
            volumeUsd: 1_000_000,
            feeRatePct: 0.3,
            poolTvlUsd: 100_000,
          }),
        ],
        gasUsd: GAS,
      }),
    );
    const entry = firstEntry(report);
    expect(entry.feesUsd).not.toBeNull();
    expect((entry.feesUsd ?? 0) > 0).toBe(true);
    expect(entry.netPnlUsd).not.toBeNull();
    expect(entry.netPnlUsd).toBeCloseTo(
      (entry.principalPnlUsd ?? 0) + (entry.feesUsd ?? 0) - entry.gasUsd,
      6,
    );
  });

  it("rejects invalid pool metadata and unordered observations instead of guessing", () => {
    const pool = poolQuoteToken1();
    const badPool = { ...pool, protocol: "pancakeswap-v3" as const };
    const badPoolResult = evaluateEvmPaperShadow({
      policy: policy({ pools: [badPool.poolAddress] }),
      pools: [badPool],
      observations: [observation(1_000, pool.poolAddress, 2000)],
      gasUsd: GAS,
    });
    expect(badPoolResult.ok).toBe(false);

    const unordered = evaluateEvmPaperShadow({
      policy: policy({ pools: [pool.poolAddress] }),
      pools: [pool],
      observations: [
        observation(2_000, pool.poolAddress, 2000),
        observation(1_000, pool.poolAddress, 2000),
      ],
      gasUsd: GAS,
    });
    expect(unordered.ok).toBe(false);

    const badGas = evaluateEvmPaperShadow({
      policy: policy({ pools: [pool.poolAddress] }),
      pools: [pool],
      observations: [observation(1_000, pool.poolAddress, 2000)],
      gasUsd: { openUsd: Number.NaN, closeUsd: 0.02 },
    });
    expect(badGas.ok).toBe(false);
  });
});

describe("paper-shadow decision parity with the live lane table", () => {
  function syntheticTrade(openedAtMs: number): EvmCanaryTradeRecord {
    return {
      tradeId: "paper-parity",
      chain: "base",
      chainId: 8453,
      protocol: "uniswap-v3",
      poolAddress: POOL_QUOTE_TOKEN1,
      tokenId: null,
      settlementSymbol: "USDC",
      status: "open",
      openedAtMs,
      closedAtMs: null,
      depositedUsd: 20,
      liveFillPriceUsd: null,
      liveGasUsd: null,
      liveFeesUsd: null,
      liveNetPnlUsd: null,
      preMintGasUsd: null,
      entryGasUsd: 0,
      closeGasUsd: 0,
      lastCloseAttemptAtMs: null,
      paperFillPriceUsd: 2000,
      paperGasUsd: 0.02,
      paperFeesUsd: null,
      paperNetPnlUsd: null,
      openTxHash: null,
      closeTxHash: null,
      notes: "parity",
    };
  }

  const liveReady = policy({
    enabled: true,
    paperTrading: false,
    nativePriceUsd: 5,
    pools: [POOL_QUOTE_TOKEN1],
  });

  function liveState(
    open: {
      readonly observation: EvmCanaryPositionObservation;
      readonly adverseStreak: number;
      readonly openedAtMs: number;
    } | null,
  ): EvmCanaryDecisionState {
    return {
      openPositions:
        open === null
          ? []
          : [
              {
                trade: syntheticTrade(open.openedAtMs),
                observation: open.observation,
                adverseStreak: open.adverseStreak,
              },
            ],
      pendingTrades: [],
      caps: { entriesToday: 0, gasUsdToday: 0, realizedLossUsdToday: 0 },
      poolActivity: [],
    };
  }

  it("matches the live table for EXIT states (max-hold, loss-cap, adverse, hold)", () => {
    const now = 2_000_000;
    const cases: ReadonlyArray<EvmCanaryDecisionState> = [
      liveState({
        openedAtMs: 1_000_000,
        adverseStreak: 0,
        observation: {
          kind: "tracked",
          markUsd: 20,
          currentTick: 0,
          tickLower: -100,
          tickUpper: -10,
        },
      }),
      liveState({
        openedAtMs: 1_000_000,
        adverseStreak: 0,
        observation: {
          kind: "tracked",
          markUsd: 17,
          currentTick: 0,
          tickLower: -100,
          tickUpper: -10,
        },
      }),
      liveState({
        openedAtMs: 1_000_000,
        adverseStreak: 2,
        observation: {
          kind: "tracked",
          markUsd: 20,
          currentTick: -500,
          tickLower: -100,
          tickUpper: -10,
        },
      }),
      liveState({
        openedAtMs: now - 10_000_000,
        adverseStreak: 0,
        observation: {
          kind: "tracked",
          markUsd: 20,
          currentTick: 0,
          tickLower: -100,
          tickUpper: -10,
        },
      }),
    ];
    for (const state of cases) {
      const live = decideEvmCanaryAction(state, liveReady, now);
      const paper = decideEvmCanaryPaperAction(state, liveReady, now);
      expect(paper).toEqual(live);
    }
  });

  it("matches the live table for ENTER states and differs only on the live readiness gates", () => {
    const now = 2_000_000;
    const state: EvmCanaryDecisionState = {
      openPositions: [],
      pendingTrades: [],
      caps: { entriesToday: 0, gasUsdToday: 0, realizedLossUsdToday: 0 },
      poolActivity: [],
    };
    expect(decideEvmCanaryPaperAction(state, liveReady, now)).toEqual(
      decideEvmCanaryAction(state, liveReady, now),
    );
    // Daily entry cap blocks both tables identically.
    const cappedState: EvmCanaryDecisionState = {
      ...state,
      caps: { entriesToday: 12, gasUsdToday: 0, realizedLossUsdToday: 0 },
    };
    expect(decideEvmCanaryPaperAction(cappedState, liveReady, now)).toEqual(
      decideEvmCanaryAction(cappedState, liveReady, now),
    );
    // Disabled live lane idles live ENTERs, while the paper shadow still
    // simulates entries (it never signs or broadcasts).
    const disabled = policy({ pools: [POOL_QUOTE_TOKEN1] });
    expect(decideEvmCanaryAction(state, disabled, now).kind).toBe("idle");
    expect(decideEvmCanaryPaperAction(state, disabled, now).kind).toBe("open");
  });
});

describe("paper-shadow price ↔ tick/sqrt conversion", () => {
  it("round-trips the base price both quote orientations", () => {
    for (const quoteIsToken0 of [false, true]) {
      const price = quoteIsToken0 ? 0.5 : 2000;
      const input = {
        basePriceSettlement: price,
        settlementDecimals: 6,
        baseDecimals: 18,
        quoteIsToken0,
      };
      const sqrtPriceX96 = evmSqrtPriceX96FromBasePrice(input);
      if (sqrtPriceX96 === null) throw new Error("sqrt conversion failed");
      const roundTrip = evmBasePriceSettlement({
        sqrtPriceX96,
        settlementDecimals: 6,
        baseDecimals: 18,
        quoteIsToken0,
      });
      expect(roundTrip).not.toBeNull();
      expect(roundTrip ?? 0).toBeCloseTo(price, 6);
      const tick = evmTickFromBasePrice(input);
      expect(tick).not.toBeNull();
    }
  });

  it("returns null for unusable prices/decimals", () => {
    expect(
      evmSqrtPriceX96FromBasePrice({
        basePriceSettlement: 0,
        settlementDecimals: 6,
        baseDecimals: 18,
        quoteIsToken0: false,
      }),
    ).toBeNull();
    expect(
      evmTickFromBasePrice({
        basePriceSettlement: 2000,
        settlementDecimals: -1,
        baseDecimals: 18,
        quoteIsToken0: false,
      }),
    ).toBeNull();
  });
});
