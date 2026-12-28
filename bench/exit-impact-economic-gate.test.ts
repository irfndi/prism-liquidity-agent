// oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters -- test-side synthetic gate stubs: constructing the full LiveProgramRuntime/LivePoolFrame graphs for two pure gate calls is unnecessary; every field read by the gates is explicitly enumerated in the fixtures.
/**
 * Measured exit-impact shortfall wired into the ENTER economic gates.
 *
 * Failure modes enumerated before the code:
 *  - the probe measures a 3.2% Jupiter exit shortfall (within the 5% hard
 *    skip cap) but the economic gate still prices the static 0.5% swap cost,
 *    admitting a negative-EV illiquid entry;
 *  - a successful measured shortfall does not override a LOWER static cost, or
 *    an unknown/premium quote raises the static cost;
 *  - the normal-lane opt-in probe (`EXIT_IMPACT_NORMAL_LANE_ENABLED=true`)
 *    fails to flow its measurement into `[expected-profit]`;
 *  - the launch/runner `[entry-net-gate]` ignores the measured slippage.
 */
import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, type SwapQuote, type SwapRequest } from "../engine/services.js";
import { effectiveEntrySwapCostPct } from "../engine/exit-impact.js";
import { expectedEnterProfitUsd } from "../engine/fee-capture.js";
import {
  evaluateLaunchEntryNetGate,
  evaluateExpectedProfitGate,
} from "../engine/cycle/entry-economic-gates.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import { stringifySafe } from "../engine/bigint-json.js";

const NORMAL_POOL = "PoolExitImpactEconomic11111111111111111111111";
const LAUNCH_POOL = "PoolExitImpactLaunch1111111111111111111111111";

function quoteFor(request: SwapRequest, outAmountAtomic: bigint): SwapQuote {
  return {
    request,
    outAmountAtomic,
    minimumOutAmountAtomic: outAmountAtomic,
    priceImpactBps: 0,
    quotedAt: Date.now(),
    route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
    rawQuote: {},
  };
}

/** Sell the non-major MEME leg ($2) into SOL ($150) at `fraction` of spot. */
function quoteAtFraction(fraction: number) {
  return (request: SwapRequest): Effect.Effect<SwapQuote, Error> => {
    const spotLamports = (Number(request.amountAtomic) * 2) / 150;
    return Effect.succeed(quoteFor(request, BigInt(Math.round(spotLamports * fraction))));
  };
}

function normalLayer(quote: (request: SwapRequest) => Effect.Effect<SwapQuote, Error>) {
  const layer = makeTestLayer({
    adapter: makeAdapter(
      {
        [NORMAL_POOL]: makePool({
          address: NORMAL_POOL,
          tokenXPriceUsd: 150,
          tokenYPriceUsd: 2,
          tvlUsd: 100_000,
          fees24hUsd: 300,
          volume24hUsd: 30_000,
        }),
      },
      {
        quoteSwap: quote,
        getTokenDecimals: () => Effect.succeed(9),
      },
    ),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: NORMAL_POOL,
            tvlUsd: 200_000,
            volume24hUsd: 200_000,
            fees24hUsd: 2_000,
            tokenXPriceUsd: 150,
            tokenYPriceUsd: 2,
          }),
        ),
    },
    configOverrides: {
      watchlistPools: [NORMAL_POOL],
      paperTrading: true,
      paperPortfolioUsd: 10_000,
      minPoolTvlUsd: 10_000,
      exitImpactEnabled: true,
      exitImpactNormalLaneEnabled: true,
      exitImpactMaxPct: 0.05,
    },
  });
  return layer;
}

async function runOnce(
  layer: ReturnType<typeof makeTestLayer>,
): Promise<ReadonlyArray<DecisionRow>> {
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 4_000 });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(100);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  );
}

describe("effectiveEntrySwapCostPct", () => {
  it("raises the static swap cost to a higher measured exit shortfall", () => {
    expect(effectiveEntrySwapCostPct(0.005, 0.032)).toBeCloseTo(0.032, 12);
    expect(effectiveEntrySwapCostPct(0.005, 0.025)).toBeCloseTo(0.025, 12);
  });

  it("never lowers the static cost on a lower, unknown, or negative quote", () => {
    expect(effectiveEntrySwapCostPct(0.005, 0.001)).toBe(0.005);
    expect(effectiveEntrySwapCostPct(0.005, null)).toBe(0.005);
    expect(effectiveEntrySwapCostPct(0.005, undefined)).toBe(0.005);
    expect(effectiveEntrySwapCostPct(0.005, Number.NaN)).toBe(0.005);
    expect(effectiveEntrySwapCostPct(0.005, -0.02)).toBe(0.005);
  });
});

describe("expected profit under measured 3.2% exit impact", () => {
  const base = {
    dailyFeesUsd: 10,
    positionSizeUsd: 50,
    poolTvlUsd: 100_000,
    rangeHalfWidthBins: 15,
    binStep: 10,
    volatilityStddev: 0,
    holdingDays: 1,
    harvestCostUsd: 0.01,
    conversionCostPct: 0.05,
    txCostUsd: 0.001,
    timeInRangePct: 1,
    activeBinShare: 0.1,
  };

  it("passes under the static 0.5% swap cost and turns negative under the measured 3.2%", () => {
    const staticProfit = expectedEnterProfitUsd({
      ...base,
      swapCostPct: effectiveEntrySwapCostPct(0.005, undefined),
    });
    const measuredProfit = expectedEnterProfitUsd({
      ...base,
      swapCostPct: effectiveEntrySwapCostPct(0.005, 0.032),
    });
    expect(staticProfit).not.toBeNull();
    expect(measuredProfit).not.toBeNull();
    expect(staticProfit!).toBeGreaterThan(0);
    expect(measuredProfit!).toBeLessThan(0);
  });
});

describe("measured exit-impact wired into [expected-profit] (normal lane opt-in)", () => {
  it("admits the entry under a liquid 1% quote that still clears the round trip", async () => {
    const quoteSpy = vi.fn(quoteAtFraction(0.99));
    const layer = normalLayer(quoteSpy);
    const decisions = await runOnce(layer);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    expect(
      decisions.some(
        (d) =>
          d.reasoning.includes("[expected-profit]") && d.reasoning.includes("measured exit impact"),
      ),
    ).toBe(false);
  }, 20_000);

  it("rejects an entry that passed under static 0.5% when Jupiter measures a 3.2% exit shortfall", async () => {
    // 3.2% is inside EXIT_IMPACT_MAX_PCT (5%), so the hard skip does NOT fire —
    // only the measured shortfall fed into [expected-profit] can reject it.
    const quoteSpy = vi.fn(quoteAtFraction(0.968));
    const layer = normalLayer(quoteSpy);
    const decisions = await runOnce(layer);
    expect(quoteSpy).toHaveBeenCalledTimes(1);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(decisions.some((d) => d.reasoning.includes("[exit-impact]"))).toBe(false);
    const blocked = decisions.find(
      (d) =>
        d.reasoning.includes("[expected-profit]") &&
        !d.executed &&
        d.reasoning.includes("measured exit impact 3.20%"),
    );
    expect(blocked, stringifySafe(decisions)).toBeDefined();
    expect(blocked!.reasoning).toContain("used as swap cost vs static 0.50%");
    expect(blocked!.reasoning).toContain("expected net $");
    expect(blocked!.riskResult.approved).toBe(false);
  }, 20_000);
});

describe("measured exit-impact wired into [entry-net-gate] (launch/runner)", () => {
  function gateStub(recorded: Array<unknown>) {
    const config = {
      marketScanRunnerEnabled: true,
      runnerSwapCostPct: 0.005,
      feeCaptureHarvestCostUsd: 0.01,
      feeCaptureConversionCostPct: 0.05,
      scanIntervalMs: 600_000,
      runnerNetFloorPct: 13,
      paperTrading: true,
    };
    const rt = {
      config,
      resolveEmpiricalTimeInRangePct: () => 0.65,
      audit: {
        recordDecision: (row: unknown) =>
          Effect.sync(() => {
            recorded.push(row);
          }),
      },
    } as unknown as LiveProgramRuntime;
    const frame = {
      metrics: { provenance: "datapi" },
      datapiStats: makeDatapiStats({ address: LAUNCH_POOL, fees24hUsd: 5_000 }),
      pool: makePool({
        address: LAUNCH_POOL,
        tvlUsd: 100_000,
        fees24hUsd: 5_000,
        binStep: 10,
        activeBinId: 5_000,
        statsSource: "datapi",
      }),
      rangeHalfWidth: 25,
      volatilityStddev: 3,
      recentBins: [],
      cycleId: "cycle-launch-economic",
      poolAddress: LAUNCH_POOL,
      cycleBinArray: undefined,
    } as unknown as LivePoolFrame;
    return { rt, frame };
  }

  it("passes at static 0.5% and blocks when the measured 3.2% shortfall is applied", async () => {
    const recorded: Array<unknown> = [];
    const { rt, frame } = gateStub(recorded);
    const staticVerdict = await Effect.runPromise(
      evaluateLaunchEntryNetGate(rt, frame, 1_000, undefined),
    );
    expect(staticVerdict.blocked).toBe(false);
    const measuredVerdict = await Effect.runPromise(
      evaluateLaunchEntryNetGate(rt, frame, 1_000, 0.032),
    );
    expect(measuredVerdict.blocked).toBe(true);
    if (measuredVerdict.blocked) {
      expect(measuredVerdict.reason).toContain("[entry-net-gate]");
      expect(measuredVerdict.reason).toContain("measured exit impact 3.20%");
      expect(measuredVerdict.reason).toContain("vs static 0.50%");
    }
    expect(recorded).toHaveLength(1);
  });

  it("evaluateExpectedProfitGate accepts the same measured override and blocks", async () => {
    const recorded: Array<unknown> = [];
    const rt = {
      config: {
        runnerSwapCostPct: 0.005,
        feeCaptureHarvestCostUsd: 0.01,
        feeCaptureConversionCostPct: 0.05,
        harvestTxCostUsdEst: 0.001,
        scanIntervalMs: 600_000,
        expectedProfitMinNetUsd: 0,
        paperTrading: true,
      },
      resolveEmpiricalTimeInRangePct: () => 1,
      expectedProfitMinNetUsdFor: () => ({ value: 0 }),
      audit: {
        recordDecision: (row: unknown) =>
          Effect.sync(() => {
            recorded.push(row);
          }),
      },
    } as unknown as LiveProgramRuntime;
    const frame = {
      metrics: { provenance: "datapi" },
      datapiStats: makeDatapiStats({ address: LAUNCH_POOL, fees24hUsd: 1_000 }),
      pool: makePool({
        address: LAUNCH_POOL,
        tvlUsd: 100_000,
        fees24hUsd: 1_000,
        binStep: 10,
        activeBinId: 5_000,
        statsSource: "datapi",
      }),
      rangeHalfWidth: 15,
      volatilityStddev: 0,
      recentBins: [],
      cycleId: "cycle-expected-profit",
      poolAddress: LAUNCH_POOL,
      cycleBinArray: undefined,
      resolveSupportRangePlanForPool: () => Effect.succeed(null),
    } as unknown as LivePoolFrame;

    const staticVerdict = await Effect.runPromise(
      evaluateExpectedProfitGate(rt, frame, 50, undefined, false),
    );
    expect(staticVerdict.blocked).toBe(false);
    const measuredVerdict = await Effect.runPromise(
      evaluateExpectedProfitGate(rt, frame, 50, 0.032, false),
    );
    expect(measuredVerdict.blocked).toBe(true);
    if (measuredVerdict.blocked) {
      expect(measuredVerdict.reason).toContain("[expected-profit]");
      expect(measuredVerdict.reason).toContain("measured exit impact 3.20%");
    }
    expect(recorded).toHaveLength(1);
  });
});
