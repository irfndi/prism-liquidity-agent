import { frozenSolBidWidthFeasible } from "../scripts/blood/oracle-sol-bid.js";
import { frozenClassifyOorSide } from "../scripts/blood/oracle-entry-band.js";
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { AuditService, DbService, type MeteoraDatapiApi } from "../engine/services.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  evaluateHotWindowSolBidExit,
  HOT_WINDOW_SOL_BID_DEFAULT_DEPTH_PCT,
  isHotWindowSolBidPosition,
  resolveHotWindowSolBidBand,
} from "../engine/hot-window-sol-bid.js";
import { evaluateHotWindowExit, type HotWindowConfig } from "../engine/hot-window.js";
import { planHotWindowSolBid, resolveEntryGatePlan } from "../engine/cycle/entry-geometry.js";
import { resolveEntryDeposit, resolveEntryMaxBalances } from "../engine/adapter/entry-planning.js";
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "../engine/entry-range-guard.js";
import { resolveEntryRangeSupport } from "../engine/entry-range-guard-replay.js";
import { resolvePaperEntryReality } from "../engine/paper-ledger.js";
import { prepareLiveEntryTokens } from "../engine/cycle/live-entry.js";
import type { LiveExecDeps } from "../engine/cycle/execution-context.js";
import { resolveSolBidBand } from "../engine/sol-bid-research.js";
import type { StrategyApi } from "../engine/services.js";
import type { AgentDecision, PoolState } from "../engine/types.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MEME = "HotWindowSolBidMeme1111111111111111111111111";
const POOL = "HotWindowSolBidPool111111111111111111111111";

const hotCfg: HotWindowConfig = {
  enabled: true,
  entrySizeUsd: 30,
  maxPoolTvlUsd: 25_000,
  minPoolTvlUsd: 500,
  printingRatio1h: 1,
  minSharePct: 0.005,
  maxSharePct: 0.05,
  holdMaxMs: 1_800_000,
  maxTripsPerDay: 30,
  dailyLossHaltUsd: 3,
  maxOpen: 2,
};

/** Expected band for the E2E pool: binStep 100, -35%, active 5000. */
function expectedBidBand(activeBinId = 5_000, binStep = 100, depthPct = 0.35) {
  const resolved = resolveHotWindowSolBidBand({ binStep, activeBinId, depthPct });
  if (!resolved.ok) throw new Error(`seeded band unexpectedly infeasible: ${resolved.reason}`);
  return resolved.band;
}

// ─── Pure band geometry ──────────────────────────────────────────────────────

function evalBid(facts: Parameters<typeof evaluateHotWindowSolBidExit>[0]) {
  return evaluateHotWindowSolBidExit({
    ...facts,
    oorSide: frozenClassifyOorSide(facts.lowerBinId, facts.upperBinId, facts.activeBinId),
  });
}

describe("resolveHotWindowSolBidBand", () => {
  it("places a -49% bid at binStep 100 wholly below market and inside the 70-bin cap", () => {
    const r = resolveHotWindowSolBidBand({ binStep: 100, activeBinId: 5_000, depthPct: 0.49 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // `0.49` IS -49%: the fraction convention matches SOL_BID_RESEARCH_DEPTH_PCT.
    expect(r.band.requestedDepthPct).toBe(0.49);
    // Strictly below market with the guard's one empty bin of margin.
    expect(r.band.upperBinId).toBe(5_000 - 1 - MIN_ENTRY_EMPTY_BIN_MARGIN);
    expect(r.band.upperBinId).toBeLessThan(5_000);
    expect(r.band.bins).toBeLessThanOrEqual(70);
    expect(r.band.lowerBinId).toBe(r.band.upperBinId - (r.band.bins - 1));
    // The covered drop from the ACTIVE bin to the lower edge clears the request.
    expect(r.band.coveredDepthPct).toBeGreaterThanOrEqual(0.49);
    const geometricDrop = 1 - Math.pow(1 + 100 / 10_000, -(5_000 - r.band.lowerBinId));
    expect(r.band.coveredDepthPct).toBeCloseTo(geometricDrop, 12);
  });

  it("refuses a -49% bid at binStep 50 instead of silently shrinking it (> 70 bins)", () => {
    const r = resolveHotWindowSolBidBand({ binStep: 50, activeBinId: 5_000, depthPct: 0.49 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("[hot-window-sol-bid]");
    expect(r.reason).toContain("> 71");
    expect(r.reason).toContain("refusing to shrink");
    // The audited reason names the max achievable depth at this bin step.
    expect(r.reason).toContain("max achievable depth at this binStep is");
    expect(r.reason).toContain("binStep=50");
  });

  it("refuses a -49% bid at binStep 80 (needs ~85 bin offsets)", () => {
    const r = resolveHotWindowSolBidBand({ binStep: 80, activeBinId: 5_000, depthPct: 0.49 });
    expect(r.ok).toBe(false);
  });

  it("never emits a band wider than one Meteora position across the binStep/depth grid", () => {
    for (const binStep of [1, 5, 10, 25, 40, 50, 60, 80, 100, 125, 200, 400]) {
      for (const depthPct of [0.05, 0.1, 0.25, 0.35, 0.49, 0.6, 0.8]) {
        const r = resolveHotWindowSolBidBand({ binStep, activeBinId: 10_000, depthPct });
        if (!r.ok) continue;
        expect(r.band.bins).toBeLessThanOrEqual(70);
        expect(r.band.bins).toBeGreaterThanOrEqual(2);
        expect(r.band.upperBinId).toBe(10_000 - 1 - MIN_ENTRY_EMPTY_BIN_MARGIN);
        expect(r.band.lowerBinId).toBeLessThan(r.band.upperBinId);
        // Every feasible band must clear a forced single-sided-Y live entry
        // (the entry-range guard needs one empty bin under the active bin).
        const support = resolveEntryRangeSupport({
          activeBinId: 10_000,
          lowerBinId: r.band.lowerBinId,
          upperBinId: r.band.upperBinId,
          depositXAtomic: 0n,
          depositYAtomic: 1_000_000n,
          forcedSide: "y",
        });
        expect(support.ok).toBe(true);
      }
    }
  });

  it("clamps a shallow request up to the minimum two-bin band (deeper is never unsafe)", () => {
    const r = resolveHotWindowSolBidBand({ binStep: 400, activeBinId: 5_000, depthPct: 0.05 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.band.bins).toBe(2);
    expect(r.band.coveredDepthPct).toBeGreaterThan(0.05);
  });

  it("fails closed on invalid inputs", () => {
    expect(resolveHotWindowSolBidBand({ binStep: 0, activeBinId: 5, depthPct: 0.3 }).ok).toBe(
      false,
    );
    expect(
      resolveHotWindowSolBidBand({ binStep: Number.NaN, activeBinId: 5, depthPct: 0.3 }).ok,
    ).toBe(false);
    expect(resolveHotWindowSolBidBand({ binStep: 100, activeBinId: 5.5, depthPct: 0.3 }).ok).toBe(
      false,
    );
    expect(resolveHotWindowSolBidBand({ binStep: 100, activeBinId: 5, depthPct: 0 }).ok).toBe(
      false,
    );
    expect(resolveHotWindowSolBidBand({ binStep: 100, activeBinId: 5, depthPct: 1 }).ok).toBe(
      false,
    );
  });

  it("defaults to a -35% depth that fits a binStep-100 pool", () => {
    const band = expectedBidBand();
    expect(band.requestedDepthPct).toBe(HOT_WINDOW_SOL_BID_DEFAULT_DEPTH_PCT);
    expect(band.bins).toBe(43);
    expect(band.lowerBinId).toBe(4_956);
    expect(band.upperBinId).toBe(4_998);
  });
});

// ─── Held-bid classification + exit verdict ──────────────────────────────────

describe("isHotWindowSolBidPosition", () => {
  it("recognises a persisted single-sided-Y hot-window row (restart-safe columns)", () => {
    expect(
      isHotWindowSolBidPosition({
        positionMode: "hot-window",
        entryAmountXUsd: 0,
        entryAmountYUsd: 30,
      }),
    ).toBe(true);
  });

  it("rejects symmetric, opposite-sided, legacy and non-hot rows", () => {
    expect(
      isHotWindowSolBidPosition({
        positionMode: "hot-window",
        entryAmountXUsd: 15,
        entryAmountYUsd: 15,
      }),
    ).toBe(false);
    expect(
      isHotWindowSolBidPosition({
        positionMode: "hot-window",
        entryAmountXUsd: 30,
        entryAmountYUsd: 0,
      }),
    ).toBe(false);
    expect(
      isHotWindowSolBidPosition({
        positionMode: "hot-window",
        entryAmountXUsd: null,
        entryAmountYUsd: null,
      }),
    ).toBe(false);
    expect(
      isHotWindowSolBidPosition({
        positionMode: "launch",
        entryAmountXUsd: 0,
        entryAmountYUsd: 30,
      }),
    ).toBe(false);
  });
});

describe("evaluateHotWindowSolBidExit", () => {
  const band = { lowerBinId: 4_956, upperBinId: 4_998 };

  it("holds an unfilled bid that sits above its band (the insta-exit regression)", () => {
    expect(evalBid({ activeBinId: 5_000, ...band, filled: false })).toBeNull();
  });

  it("exits a filled bag that recovered above the band", () => {
    expect(evalBid({ activeBinId: 5_010, ...band, filled: true })).toBe("oor");
  });

  it("exits on a lower-edge breach in either fill state", () => {
    expect(evalBid({ activeBinId: 4_955, ...band, filled: true })).toBe("oor");
    expect(evalBid({ activeBinId: 4_900, ...band, filled: false })).toBe("oor");
  });

  it("holds while price is inside the band (fees accrue)", () => {
    expect(evalBid({ activeBinId: 4_960, ...band, filled: true })).toBeNull();
    expect(evalBid({ activeBinId: 4_998, ...band, filled: true })).toBeNull();
  });

  it("never fabricates an exit from an unknown active bin", () => {
    expect(evalBid({ activeBinId: Number.NaN, ...band, filled: false })).toBeNull();
  });
});

describe("evaluateHotWindowExit", () => {
  const band = { lowerBinId: 4_956, upperBinId: 4_998 };

  it("keeps symmetric two-sided OOR behaviour byte-identical", () => {
    expect(
      evaluateHotWindowExit({
        config: hotCfg,
        ageMs: 5_000,
        outOfRangeSince: Date.now() - 1,
        halted: false,
      }),
    ).toEqual({ exit: true, reason: "oor" });
    expect(
      evaluateHotWindowExit({ config: hotCfg, ageMs: 5_000, outOfRangeSince: null, halted: false }),
    ).toEqual({ exit: false });
  });

  it("does NOT insta-OOR-exit an unfilled bid above its band", () => {
    expect(
      evaluateHotWindowExit({
        config: hotCfg,
        ageMs: 5_000,
        outOfRangeSince: Date.now() - 1,
        halted: false,
        belowMarketBid: {
          activeBinId: 5_000,
          ...band,
          filled: false,
          oorSide: frozenClassifyOorSide(band.lowerBinId, band.upperBinId, 5_000),
        },
      }),
    ).toEqual({ exit: false });
  });

  it("OOR-exits a lower-edge breach and a filled-and-recovered bag", () => {
    expect(
      evaluateHotWindowExit({
        config: hotCfg,
        ageMs: 5_000,
        outOfRangeSince: Date.now() - 1,
        halted: false,
        belowMarketBid: {
          activeBinId: 4_955,
          ...band,
          filled: true,
          oorSide: frozenClassifyOorSide(band.lowerBinId, band.upperBinId, 4_955),
        },
      }),
    ).toEqual({ exit: true, reason: "oor" });
    expect(
      evaluateHotWindowExit({
        config: hotCfg,
        ageMs: 5_000,
        outOfRangeSince: Date.now() - 1,
        halted: false,
        belowMarketBid: {
          activeBinId: 5_010,
          ...band,
          filled: true,
          oorSide: frozenClassifyOorSide(band.lowerBinId, band.upperBinId, 5_010),
        },
      }),
    ).toEqual({ exit: true, reason: "oor" });
  });

  it("keeps the daily-loss halt and the timebox sovereign for a bid", () => {
    expect(
      evaluateHotWindowExit({
        config: hotCfg,
        ageMs: 5_000,
        outOfRangeSince: Date.now() - 1,
        halted: true,
        belowMarketBid: {
          activeBinId: 5_000,
          ...band,
          filled: false,
          oorSide: frozenClassifyOorSide(band.lowerBinId, band.upperBinId, 5_000),
        },
      }),
    ).toEqual({ exit: true, reason: "halt" });
    expect(
      evaluateHotWindowExit({
        config: hotCfg,
        ageMs: hotCfg.holdMaxMs,
        outOfRangeSince: Date.now() - 1,
        halted: false,
        belowMarketBid: {
          activeBinId: 5_000,
          ...band,
          filled: false,
          oorSide: frozenClassifyOorSide(band.lowerBinId, band.upperBinId, 5_000),
        },
      }),
    ).toEqual({ exit: true, reason: "timebox" });
    expect(
      evaluateHotWindowExit({
        config: hotCfg,
        ageMs: Number.NaN,
        outOfRangeSince: null,
        halted: false,
        belowMarketBid: {
          activeBinId: 5_000,
          ...band,
          filled: false,
          oorSide: frozenClassifyOorSide(band.lowerBinId, band.upperBinId, 5_000),
        },
      }),
    ).toEqual({ exit: true, reason: "timebox" });
  });
});

// ─── Entry geometry: pool gating, gate plan, live adapter shape ──────────────

const BID_CONFIG = {
  hotWindowSingleSidedSolEnabled: true,
  hotWindowSolBidDepthPct: 0.35,
} as const;

/** Everything `resolveEntryGatePlan` needs except decision/pool/config. */
const GATE_BASE = {
  rangeHalfWidth: 20,
  runnerEntry: false,
  config: {
    ...BID_CONFIG,
    solBidResearchEnabled: false,
    paperTrading: true,
    launchRunnerDipPct: 0.12,
    launchRunnerHalfWidthBins: 5,
    maxRebalanceRangeBins: 50,
    runnerSellLadderEnabled: false,
    runnerSellLadderGapBins: 1,
    runnerSellLadderHalfWidthBins: 5,
  },
  strategy: {
    recommendBinRange: (
      activeBinId: number,
      _binStep: number,
      halfWidth?: number,
      dip?: number,
    ) => ({
      lowerBinId: activeBinId - (halfWidth ?? 20) + (dip ?? 0),
      upperBinId: activeBinId + (halfWidth ?? 20) + (dip ?? 0),
    }),
  } satisfies Pick<StrategyApi, "recommendBinRange">,
} as const;

/** A strategy whose every call proves the normal range was never consulted. */
const NO_FALLBACK_STRATEGY: Pick<StrategyApi, "recommendBinRange"> = {
  recommendBinRange: () => {
    throw new Error("explicit bounds must not be re-derived from a normal range");
  },
};

describe("hot-window SOL bid entry geometry", () => {
  const solPool = makePool({
    address: POOL,
    tokenX: MEME,
    tokenY: SOL,
    tokenXSymbol: "MEME",
    tokenYSymbol: "SOL",
    binStep: 100,
    activeBinId: 5_000,
    currentPrice: 1,
  });

  it("rejects a non-SOL quote pool with a tagged reason", () => {
    const r = planHotWindowSolBid({
      pool: { ...solPool, tokenY: USDC },
      config: BID_CONFIG,
      strategySpec: "spot",
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("[hot-window-sol-bid]");
    expect(r.reason).toContain("requires token Y = SOL");
  });

  it("builds the shared below-spot plan with exact bounds and the lane shape", () => {
    const r = planHotWindowSolBid({ pool: solPool, config: BID_CONFIG, strategySpec: "bidask" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const band = expectedBidBand();
    expect(r.plan.strategySpec).toBe("bidask");
    expect(r.plan.forceSingleSided).toBe("y");
    expect(r.plan.lowerBinId).toBe(band.lowerBinId);
    expect(r.plan.upperBinId).toBe(band.upperBinId);
    expect(r.plan.bandBins).toBe(band.bins);
    // dip depth measured from the active bin to the lower edge (positive bins).
    expect(r.plan.dipOffsetBins).toBe(5_000 - band.lowerBinId);
    expect(r.plan.dipOffsetPct).toBe(0.35);
  });

  it("only applies to hot-window ENTERs carrying the plan", () => {
    const built = planHotWindowSolBid({ pool: solPool, config: BID_CONFIG, strategySpec: "spot" });
    if (!built.ok) throw new Error(built.reason);
    type GateConfig = NonNullable<Parameters<typeof resolveEntryGatePlan>[0]["config"]>;
    const gate = (
      decision: {
        positionMode?: "hot-window" | "launch";
        entryBelowSpotBidAsk?: typeof built.plan;
      },
      pool: typeof solPool = solPool,
      config: GateConfig = GATE_BASE.config,
    ) => resolveEntryGatePlan({ ...GATE_BASE, decision, pool, config });
    // The carried plan wins and is screened verbatim.
    const ok = gate({ positionMode: "hot-window", entryBelowSpotBidAsk: built.plan });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.plan.lowerBinId).toBe(built.plan.lowerBinId);
    expect(ok.plan.upperBinId).toBe(built.plan.upperBinId);
    // A symmetric hot-window decision or another lane falls through.
    expect(gate({ positionMode: "hot-window" }).ok).toBe(true);
    expect(gate({ positionMode: "launch", entryBelowSpotBidAsk: built.plan }).ok).toBe(true);
    // Knob off: the plan no longer earns the bid guard (generic plan branch).
    expect(
      gate({ positionMode: "hot-window", entryBelowSpotBidAsk: built.plan }, solPool, {
        ...GATE_BASE.config,
        hotWindowSingleSidedSolEnabled: false,
      }).ok,
    ).toBe(true);
    // Defense-in-depth: a non-SOL quote, an over-wide plan and a band that is
    // not strictly below market are un-fundable.
    const wrongQuote = gate(
      { positionMode: "hot-window", entryBelowSpotBidAsk: built.plan },
      {
        ...solPool,
        tokenY: USDC,
      },
    );
    expect(wrongQuote.ok).toBe(false);
    const tooWide = gate({
      positionMode: "hot-window",
      entryBelowSpotBidAsk: { ...built.plan, lowerBinId: built.plan.upperBinId - 100 },
    });
    expect(tooWide.ok).toBe(false);
    if (tooWide.ok) return;
    expect(tooWide.reason).toContain("one position cannot hold");
    const notBelowMarket = gate({
      positionMode: "hot-window",
      entryBelowSpotBidAsk: { ...built.plan, upperBinId: 5_000 },
    });
    expect(notBelowMarket.ok).toBe(false);
  });

  it("screens the exact bid band in the ENTER gate plan", () => {
    const built = planHotWindowSolBid({ pool: solPool, config: BID_CONFIG, strategySpec: "spot" });
    if (!built.ok) throw new Error(built.reason);
    const plan = resolveEntryGatePlan({
      ...GATE_BASE,
      strategy: NO_FALLBACK_STRATEGY,
      decision: { positionMode: "hot-window", entryBelowSpotBidAsk: built.plan },
      pool: solPool,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const band = expectedBidBand();
    expect(plan.plan.lowerBinId).toBe(band.lowerBinId);
    expect(plan.plan.upperBinId).toBe(band.upperBinId);
    expect(plan.plan.explicitBounds).toBe(true);
  });

  it("refuses a requested depth wider than one position instead of shrinking it", () => {
    // The lane planner itself refuses a -49% bid at binStep 50 (needs 135 bins).
    const built = planHotWindowSolBid({
      pool: { ...solPool, binStep: 50 },
      config: { ...BID_CONFIG, hotWindowSolBidDepthPct: 0.49 },
      strategySpec: "spot",
    });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.reason).toContain("refusing to shrink");
  });

  it("produces an on-chain-fundable forced single-sided-Y deposit", () => {
    const band = expectedBidBand();
    // The entry-range guard accepts the band for a forced quote-Y deposit...
    const support = resolveEntryRangeSupport({
      activeBinId: 5_000,
      lowerBinId: band.lowerBinId,
      upperBinId: band.upperBinId,
      depositXAtomic: 0n,
      depositYAtomic: 1_000_000n,
      forcedSide: "y",
    });
    expect(support.ok).toBe(true);
    // ...and the adapter resolves it to a 100% quote deposit.
    const balances = resolveEntryMaxBalances(0n, 10n ** 12n, 10n ** 12n, MEME, SOL, "y");
    expect(balances.maxX).toBe(0n);
    const deposit = Effect.runSync(
      resolveEntryDeposit({
        poolAddress: POOL,
        tokenX: MEME,
        tokenY: SOL,
        positionSizeUsd: 30,
        priceX: 1,
        priceY: 150,
        tokenXDecimals: 6,
        tokenYDecimals: 9,
        requestedXAmount: 0n,
        requestedYAmount: 0n,
        maxX: balances.maxX,
        maxY: balances.maxY,
        xShort: false,
        yShort: false,
        shortageX: "",
        shortageY: "",
        forceSingleSided: "y",
        stablecoinMints: new Set<string>(),
      }),
    );
    expect(deposit.depositMode).toBe("single-sided-y");
    expect(deposit.depositXAtomic).toBe(0n);
    expect(deposit.singleSidedX).toBe(false);
    expect(deposit.amountXUsd).toBe(0);
    expect(deposit.amountYUsd).toBe(30);
  });
});

describe("live dispatch passes the forced quote leg to entry-prep", () => {
  it("forwards onlySide: 'y' so prep funds the SOL leg alone", async () => {
    const calls: Array<readonly [string, number, { readonly onlySide?: string } | undefined]> = [];
    const deps = asOwner<LiveExecDeps>({
      autonomous: null,
      entryPrep: {
        prepareEntryTokens: (
          poolAddress: string,
          positionSizeUsd: number,
          options?: { readonly onlySide?: "x" | "y" },
        ) => {
          calls.push([poolAddress, positionSizeUsd, options]);
          return Effect.succeed(undefined);
        },
      },
    });
    const decision: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.7,
      reasoning: "hot-window sol bid",
      positionSizeUsd: 30,
      positionMode: "hot-window",
      entrySingleSidedSide: "y",
    };
    const result = await Effect.runPromise(prepareLiveEntryTokens(deps, decision, "y", null));
    expect(result.fatalError).toBeNull();
    expect(calls).toEqual([[POOL, 30, { onlySide: "y" }]]);
  });
});

// ─── Paper swap-cost alignment ───────────────────────────────────────────────

describe("paper entry reality for a 100% SOL deposit", () => {
  const deps = {
    runnerSwapCostPct: 0.005,
    harvestTxCostUsdEst: 0.001,
    paperPriorityFeeUsd: 0.0005,
    paperRentLockLamports: 20_000_000,
    solPriceUsd: 150,
  };

  it("charges no phantom entry swap when the deposit is forced single-sided", () => {
    const twoSided = resolvePaperEntryReality(deps, 30);
    const singleSided = resolvePaperEntryReality(deps, 30, true);
    // Symmetric entries keep the modeled swap leg...
    expect(twoSided.swapCostUsd).toBeCloseTo(30 * 0.005, 12);
    // ...a single-sided SOL bid is funded from the wallet: no swap at all.
    expect(singleSided.swapCostUsd).toBe(0);
    // Gas, priority fee and the refundable rent lock still apply.
    expect(singleSided.txGasUsd).toBe(deps.harvestTxCostUsdEst);
    expect(singleSided.priorityFeeUsd).toBe(deps.paperPriorityFeeUsd);
    expect(singleSided.rentLockUsd).toBeGreaterThan(0);
    expect(singleSided.nonRefundableUsd).toBeLessThan(twoSided.nonRefundableUsd);
  });

  it("leaves the isolated SOL-bid research lane's cost model untouched", () => {
    const research = resolvePaperEntryReality(
      { ...deps, solBidResearch: true, solBidResearchExitSwapCostPct: 0.03 },
      30,
    );
    expect(research.swapCostUsd).toBe(0);
    const researchTwoSidedFlag = resolvePaperEntryReality(
      { ...deps, solBidResearchExitSwapCostPct: 0.03 },
      30,
    );
    expect(researchTwoSidedFlag.swapCostUsd).toBe(0);
  });
});

// ─── End-to-end paper lane ───────────────────────────────────────────────────

interface BidCycleResult {
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly positions: ReadonlyArray<PositionRecord>;
}

function seedHotPool(activeBinId = 5_000, overrides: Partial<PoolState> = {}) {
  return makePool({
    address: POOL,
    tokenX: MEME,
    tokenY: SOL,
    tokenXSymbol: "MEME",
    tokenYSymbol: "SOL",
    binStep: 100,
    activeBinId,
    currentPrice: 1,
    tvlUsd: 3_000,
    volume24hUsd: 40_000,
    fees24hUsd: 400,
    ...overrides,
  });
}

function hotDatapi(quoteSymbol = "SOL", quoteMint = SOL): MeteoraDatapiApi {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === POOL
          ? makeDatapiStats({
              address: POOL,
              tvlUsd: 3_000,
              volume24hUsd: 40_000,
              fees24hUsd: 400,
              feeTvlRatio1h: 2,
              currentPrice: 1,
              tokenXSymbol: "MEME",
              tokenYSymbol: quoteSymbol,
              tokenXPriceUsd: 1,
              tokenYPriceUsd: quoteMint === SOL ? 150 : 1,
            })
          : null,
      ),
  };
}

const BID_LANE_CONFIG: Partial<AppConfig> = {
  watchlistPools: [POOL],
  paperTrading: true,
  paperPortfolioUsd: 10_000,
  hotWindowEnabled: true,
  hotWindowEntrySizeUsd: 30,
  hotWindowHoldMaxMs: 1_800_000,
  hotWindowSingleSidedSolEnabled: true,
  hotWindowSolBidDepthPct: 0.35,
  // Keep the normal lane out of the pool so every ENTER must come from the
  // hot lane (the hot lane is the only owner of this pool's entry).
  minPoolTvlUsd: 50_000,
  scanIntervalMs: 3_600_000,
};

async function runBidCycle(layer: ReturnType<typeof makeTestLayer>): Promise<BidCycleResult> {
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    const db = yield* DbService;
    return {
      decisions: yield* audit.getRecentDecisions(100),
      positions: yield* db.getAllPositions(),
    };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<BidCycleResult, Error, never>>(Effect.provide(test, layer)),
  );
}

/**
 * Run several cycles inside ONE provided layer: `DbLive(":memory:")` builds a
 * fresh database per `Effect.provide`, so consecutive cycles that must see the
 * previous cycle's persisted row (and re-hydrate it) share one scope.
 */
async function runBidCycles(
  layer: ReturnType<typeof makeTestLayer>,
  beforeEachCycle: ReadonlyArray<() => void>,
): Promise<ReadonlyArray<BidCycleResult>> {
  const test = Effect.gen(function* () {
    const audit = yield* AuditService;
    const db = yield* DbService;
    const cycles: BidCycleResult[] = [];
    for (const before of beforeEachCycle) {
      before();
      yield* runProgramCycle(program);
      cycles.push({
        decisions: yield* audit.getRecentDecisions(100),
        positions: yield* db.getAllPositions(),
      });
    }
    return cycles;
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<BidCycleResult>, Error, never>>(
      Effect.provide(test, layer),
    ),
  );
}

describe("hot-window single-sided SOL bid (paper program)", () => {
  it("enters the exact below-market band single-sided, survives the next cycle, and exits on a lower breach", async () => {
    const pool = seedHotPool();
    const layer = makeTestLayer({
      // A live map reference: cycle 3 moves the active bin below the bid.
      adapter: makeAdapter({ [POOL]: pool }),
      datapi: hotDatapi(),
      configOverrides: BID_LANE_CONFIG,
    });

    const band = expectedBidBand();
    const cycles = await runBidCycles(layer, [
      () => {},
      () => {},
      // Cycle 3: price gaps BELOW the bid's lower edge → blown-through stop.
      () => {
        pool.activeBinId = band.lowerBinId - 25;
        pool.currentPrice = 0.4;
      },
    ]);

    // ── Cycle 1: the exact below-market band, 100% quote (SOL).
    const entered = cycles[0]!;
    const bids = entered.positions.filter((p) => p.positionMode === "hot-window");
    expect(bids).toHaveLength(1);
    const bid = bids[0]!;
    // The dispatched band IS the resolved bid band.
    expect(bid.lowerBinId).toBe(band.lowerBinId);
    expect(bid.upperBinId).toBe(band.upperBinId);
    // 100% quote (SOL): no volatile leg at entry.
    expect(bid.entryAmountXUsd).toBe(0);
    expect(bid.entryAmountYUsd).toBe(30);
    expect(bid.entryPriceUsd).toBe(1);
    expect(entered.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    // Restart-safety: the persisted row alone classifies as a below-market bid.
    expect(isHotWindowSolBidPosition(bid)).toBe(true);

    // ── Cycle 2: price still above the band. The OOR tracker arms the
    // out-of-range stamp (the bid opens above its own range), and the old
    // "any OOR ⇒ exit" rule would close the bid here; the geometric verdict
    // must hold it.
    const held = cycles[1]!;
    const heldBid = held.positions.find((p) => p.positionId === bid.positionId);
    expect(heldBid).toBeDefined();
    expect(heldBid!.outOfRangeSince).not.toBeNull();
    expect(
      held.decisions.some(
        (d) => d.action === "EXIT" && d.executed && d.reasoning.includes("[hot-window:"),
      ),
    ).toBe(false);

    // ── Cycle 3: the blown-through bid stops out.
    const breached = cycles[2]!;
    expect(breached.positions.some((p) => p.positionId === bid.positionId)).toBe(false);
    const exit = breached.decisions.find(
      (d) => d.action === "EXIT" && d.executed && d.reasoning.includes("[hot-window:oor]"),
    );
    expect(exit).toBeDefined();
  }, 30_000);

  it("keeps the symmetric two-sided entry byte-identical when the knob is off", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: seedHotPool() }),
      datapi: hotDatapi(),
      configOverrides: { ...BID_LANE_CONFIG, hotWindowSingleSidedSolEnabled: false },
    });
    const entered = await runBidCycle(layer);
    const bid = entered.positions.find((p) => p.positionMode === "hot-window");
    expect(bid).toBeDefined();
    // Default lane: 50/50 legs, a range that contains the active bin, and no
    // single-sided classification.
    expect(bid!.entryAmountXUsd).toBe(15);
    expect(bid!.entryAmountYUsd).toBe(15);
    expect(bid!.lowerBinId).toBeLessThan(5_000);
    expect(bid!.upperBinId).toBeGreaterThan(5_000);
    expect(isHotWindowSolBidPosition(bid!)).toBe(false);
  }, 20_000);

  it("skips a non-SOL quote pool instead of deploying a single-sided wrong-token bid", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: seedHotPool(5_000, {
          tokenY: USDC,
          tokenYSymbol: "USDC",
        }),
      }),
      datapi: hotDatapi("USDC", USDC),
      configOverrides: BID_LANE_CONFIG,
    });
    const result = await runBidCycle(layer);
    expect(result.positions).toHaveLength(0);
    expect(result.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 20_000);

  it("refuses a depth wider than one position instead of shrinking it", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: seedHotPool(5_000, { binStep: 50 }) }),
      datapi: hotDatapi(),
      configOverrides: { ...BID_LANE_CONFIG, hotWindowSolBidDepthPct: 0.49 },
    });
    const result = await runBidCycle(layer);
    expect(result.positions).toHaveLength(0);
    expect(result.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 20_000);

  it("keeps SOL_BID_RESEARCH_ENABLED isolated (hot lane stays suppressed under research)", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: seedHotPool() }),
      datapi: hotDatapi(),
      configOverrides: {
        ...BID_LANE_CONFIG,
        solBidResearchEnabled: true,
        solBidResearchDepthPct: 0.71,
      },
    });
    const result = await runBidCycle(layer);
    expect(result.positions).toHaveLength(0);
    expect(result.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    // The research band math is untouched by the new lane's module (same call
    // shape the research runner band resolver makes).
    const researchBand = resolveSolBidBand(
      {
        binStep: 100,
        depthPct: 0.71,
        maxWidthBins: 201,
      },
      frozenSolBidWidthFeasible,
    );
    expect(researchBand.feasible).toBe(true);
    if (!researchBand.feasible) return;
    expect(researchBand.dipOffsetBins).toBe(-63);
    expect(researchBand.binCount).toBe(125);
  }, 20_000);
});
