/**
 * P0-1: effective funded bounds for single-sided entries, OOR-side
 * classification, legacy single-sided position valuation, and paper/live
 * single-sided leg parity.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  classifyOorSide,
  resolveEntryRangeSupport,
  resolveFundedBinBounds,
  resolveLegacyPositionFundedBounds,
} from "../engine/entry-range-guard.js";
import { installPoolValuationHelpers } from "../engine/cycle/live-pool-valuation.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import { executePaper } from "../engine/cycle/paper-execution.js";
import { executeLive } from "../engine/program.js";
import {
  buildPaperPositionRecord,
  resolvePaperEntryFundingGeometry,
} from "../engine/paper-ledger.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AdapterApi, EngineAlert, RevenueConfigApi, StrategyApi } from "../engine/services.js";
import type { AgentDecision } from "../engine/types.js";
import { TEST_HARVEST_GATE, asOwner, makeAdapter, makePool, makePosition } from "./helpers.js";

describe("resolveFundedBinBounds", () => {
  it("clamps a symmetric single-sided-Y band to the active bin (Pilly case)", () => {
    // Active -450, planned symmetric [-484, -416]: bins above -450 cannot
    // accept Y, so the funded upper bound is -450.
    expect(resolveFundedBinBounds(-484, -416, -450, "single-sided-y")).toEqual({
      ok: true,
      lowerBinId: -484,
      upperBinId: -450,
    });
  });

  it("leaves a forced below-market single-sided-Y band unchanged", () => {
    expect(resolveFundedBinBounds(4970, 4978, 5000, "single-sided-y")).toEqual({
      ok: true,
      lowerBinId: 4970,
      upperBinId: 4978,
    });
  });

  it("clamps a symmetric single-sided-X band to the active bin", () => {
    expect(resolveFundedBinBounds(4966, 5034, 5000, "single-sided-x")).toEqual({
      ok: true,
      lowerBinId: 5000,
      upperBinId: 5034,
    });
  });

  it("clamps a forced single-sided-Y band strictly below active with the guard margin", () => {
    const bounds = resolveFundedBinBounds(4980, 5020, 5000, "single-sided-y", "y");
    expect(bounds).toEqual({ ok: true, lowerBinId: 4980, upperBinId: 4998 });
    if (!bounds.ok) return;
    // The clamped band must pass the REAL forced-Y range guard (strictly
    // below active with at least one empty bin of margin).
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5000,
        lowerBinId: bounds.lowerBinId,
        upperBinId: bounds.upperBinId,
        depositXAtomic: 0n,
        depositYAtomic: 1_000n,
        forcedSide: "y",
      }),
    ).toEqual({ ok: true, maxActiveBinSlippageBins: 1 });
  });

  it("clamps a forced single-sided-X band strictly above active with the guard margin", () => {
    const bounds = resolveFundedBinBounds(4980, 5020, 5000, "single-sided-x", "x");
    expect(bounds).toEqual({ ok: true, lowerBinId: 5002, upperBinId: 5020 });
    if (!bounds.ok) return;
    expect(
      resolveEntryRangeSupport({
        activeBinId: 5000,
        lowerBinId: bounds.lowerBinId,
        upperBinId: bounds.upperBinId,
        depositXAtomic: 1_000n,
        depositYAtomic: 0n,
        forcedSide: "x",
      }),
    ).toEqual({ ok: true, maxActiveBinSlippageBins: 1 });
  });

  it("fails closed when a forced band has no room for the empty-bin margin", () => {
    const yNoRoom = resolveFundedBinBounds(4999, 5020, 5000, "single-sided-y", "y");
    expect(yNoRoom.ok).toBe(false);
    if (!yNoRoom.ok) expect(yNoRoom.reason).toContain("no funded bins");
    const xNoRoom = resolveFundedBinBounds(4980, 5001, 5000, "single-sided-x", "x");
    expect(xNoRoom.ok).toBe(false);
    if (!xNoRoom.ok) expect(xNoRoom.reason).toContain("no funded bins");
  });

  it("leaves two-sided bounds unchanged", () => {
    expect(resolveFundedBinBounds(4966, 5034, 5000, "two-sided")).toEqual({
      ok: true,
      lowerBinId: 4966,
      upperBinId: 5034,
    });
  });

  it("fails closed when a single-sided band has no fundable bin", () => {
    const yAbove = resolveFundedBinBounds(5006, 5016, 5000, "single-sided-y");
    expect(yAbove.ok).toBe(false);
    if (!yAbove.ok) expect(yAbove.reason).toContain("no funded bins");
    const xBelow = resolveFundedBinBounds(4980, 4994, 5000, "single-sided-x");
    expect(xBelow.ok).toBe(false);
    if (!xBelow.ok) expect(xBelow.reason).toContain("no funded bins");
  });

  it("rejects inverted and non-integer ranges", () => {
    expect(resolveFundedBinBounds(5020, 4980, 5000, "two-sided").ok).toBe(false);
    expect(resolveFundedBinBounds(4980.5, 5020, 5000, "two-sided").ok).toBe(false);
  });
});

describe("classifyOorSide", () => {
  it("classifies the Pilly case as above once the active bin clears the funded upper bound", () => {
    const bounds = resolveFundedBinBounds(-484, -416, -450, "single-sided-y");
    expect(bounds.ok).toBe(true);
    if (!bounds.ok) return;
    expect(classifyOorSide(bounds.lowerBinId, bounds.upperBinId, -427)).toBe("above");
    expect(classifyOorSide(bounds.lowerBinId, bounds.upperBinId, -450)).toBeNull();
    expect(classifyOorSide(bounds.lowerBinId, bounds.upperBinId, -460)).toBeNull();
    expect(classifyOorSide(bounds.lowerBinId, bounds.upperBinId, -485)).toBe("below");
  });

  it("distinguishes above-range and below-range OOR", () => {
    expect(classifyOorSide(4980, 5020, 5021)).toBe("above");
    expect(classifyOorSide(4980, 5020, 4979)).toBe("below");
    expect(classifyOorSide(4980, 5020, 5000)).toBeNull();
  });
});

describe("legacy single-sided position effective bounds", () => {
  it("clamps a legacy single-sided-Y row to its entry active bin", () => {
    const bounds = resolveLegacyPositionFundedBounds({
      lowerBinId: -484,
      upperBinId: -416,
      entryActiveBinId: -450,
      entryAmountXUsd: 0,
      entryAmountYUsd: 1000,
      lastRebalanceAt: 0,
    });
    expect(bounds).toEqual({ ok: true, lowerBinId: -484, upperBinId: -450 });
  });

  it("keeps rebalanced or unknown-leg rows unchanged", () => {
    expect(
      resolveLegacyPositionFundedBounds({
        lowerBinId: -484,
        upperBinId: -416,
        entryActiveBinId: -450,
        entryAmountXUsd: 0,
        entryAmountYUsd: 1000,
        lastRebalanceAt: 123,
      }),
    ).toEqual({ ok: true, lowerBinId: -484, upperBinId: -416 });
    expect(
      resolveLegacyPositionFundedBounds({
        lowerBinId: -484,
        upperBinId: -416,
        entryActiveBinId: -450,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        lastRebalanceAt: 0,
      }),
    ).toEqual({ ok: true, lowerBinId: -484, upperBinId: -416 });
  });

  it("tracks a legacy single-sided-Y position as OOR-above with oorSide exposed", async () => {
    const alerts: EngineAlert[] = [];
    const metadata = new Map<string, string>();
    const rt = asOwner<LiveProgramRuntime>({
      positionRangeStatsCache: new Map(),
      db: {
        getMetadata: (key: string) => Effect.succeed(metadata.get(key) ?? null),
        setMetadata: (key: string, value: string) =>
          Effect.sync(() => {
            metadata.set(key, value);
          }),
      },
      alertSvc: {
        sendAlert: (alert: EngineAlert) =>
          Effect.sync(() => {
            alerts.push(alert);
          }),
      },
    });
    const frame = asOwner<LivePoolFrame>({ poolAddress: "PillyPool" });
    installPoolValuationHelpers(rt, frame);

    const pos = makePosition({
      positionId: "pilly-legacy",
      poolAddress: "PillyPool",
      entryAmountXUsd: 0,
      entryAmountYUsd: 1000,
      lastRebalanceAt: 0,
    });
    pos.activeBinId = -450;
    pos.lowerBinId = -484;
    pos.upperBinId = -416;
    const pool = makePool({ address: "PillyPool", activeBinId: -427 });

    const result = await Effect.runPromise(frame.trackPositionRange(pos, pool));
    expect(result).toEqual({
      inRange: false,
      oorSide: "above",
      lowerBinId: -484,
      upperBinId: -450,
    });
    expect(pos.oorSide).toBe("above");
    expect(pos.outOfRangeSince).not.toBeNull();
    expect(pos.oorCycleCount).toBe(1);
    const ooo = alerts.find((a) => a.type === "position_out_of_range");
    expect(ooo).toBeDefined();
    expect(ooo?.data).toMatchObject({
      activeBinId: -427,
      lowerBinId: -484,
      upperBinId: -450,
      oorSide: "above",
    });
  });
});

const POOL = "FundedBoundsPool111111111111111111111111111111";
const ACTIVE = 5000;

function symmetricStrategy(): StrategyApi {
  return {
    computeMetrics: () => {
      throw new Error("not used");
    },
    checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
    computeBinUtilization: () => 1,
    computeFeeIlRatio: () => 1,
    recommendBinRange: (activeBinId) => ({
      lowerBinId: activeBinId - 20,
      upperBinId: activeBinId + 20,
    }),
    passesPreFilter: () => true,
  };
}

function revenueConfigSvc(): RevenueConfigApi {
  const config = {
    tier: "free",
    platformFeeRate: 0,
    revenueShareEnabled: false,
    revenueShareOperatorPct: 0,
    feeWalletAddress: "",
  };
  return {
    getConfig: () => Effect.succeed(config),
    refreshConfig: () => Effect.succeed(config),
  };
}

function paperPool() {
  return {
    activeBinId: ACTIVE,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    currentPrice: 150,
  };
}

function paperDecision(): AgentDecision {
  return {
    action: "ENTER",
    poolAddress: POOL,
    confidence: 0.8,
    reasoning: "funded bounds parity test",
    positionSizeUsd: 1000,
  };
}

function runPaperEnter(
  entrySingleSidedSide: "x" | "y" | undefined,
  strategy: StrategyApi = symmetricStrategy(),
) {
  const trackedPositions = new Map<string, PositionRecord>();
  const db = {
    savePosition: () => Effect.void,
    savePositionEvent: () => Effect.void,
  };
  const result = Effect.runSync(
    executePaper(
      {
        rugExitLossPct: 0.5,
        rugTokenBlockMs: 604_800_000,
        stablecoinMints: new Set<string>(),
        runnerSwapCostPct: 0.005,
        feeCaptureHarvestCostUsd: 0.01,
        feeCaptureConversionCostPct: 0.05,
        harvestTxCostUsdEst: 0.001,
        // SAFETY: the fixture stubs every DbApi member the paper ENTER touches.
        db: db as never,
        trackedPositions,
        strategy,
        entryStrategySpec: "spot",
        entrySingleSidedSide,
      },
      paperDecision(),
      paperPool(),
    ),
  );
  return { result, positions: [...trackedPositions.values()] };
}

describe("paper entry funded-bounds and leg parity", () => {
  it("clamps single-sided-Y paper bounds and books 0/100% legs", () => {
    const { result, positions } = runPaperEnter("y");
    expect(result.executed).toBe(true);
    expect(positions).toHaveLength(1);
    const pos = positions[0]!;
    expect(pos.lowerBinId).toBe(ACTIVE - 20);
    expect(pos.upperBinId).toBe(ACTIVE - 2);
    expect(pos.entryAmountXUsd).toBe(0);
    expect(pos.entryAmountYUsd).toBe(1000);
  });

  it("clamps single-sided-X paper bounds and books 100%/0 legs", () => {
    const { result, positions } = runPaperEnter("x");
    expect(result.executed).toBe(true);
    const pos = positions[0]!;
    expect(pos.lowerBinId).toBe(ACTIVE + 2);
    expect(pos.upperBinId).toBe(ACTIVE + 20);
    expect(pos.entryAmountXUsd).toBe(1000);
    expect(pos.entryAmountYUsd).toBe(0);
  });

  it("fails closed when a paper single-sided-Y band has no funded bins", () => {
    const aboveStrategy: StrategyApi = {
      ...symmetricStrategy(),
      recommendBinRange: () => ({ lowerBinId: 5006, upperBinId: 5016 }),
    };
    const { result, positions } = runPaperEnter("y", aboveStrategy);
    expect(result.executed).toBe(false);
    expect(result.error).toContain("[entry-range-guard]");
    expect(positions).toHaveLength(0);
  });

  it("buildPaperPositionRecord falls back to decision.entrySingleSidedSide and clamps", () => {
    const pos = buildPaperPositionRecord({
      decision: { ...paperDecision(), entrySingleSidedSide: "y" },
      pool: paperPool(),
      positionId: "paper-direct",
      positionPubKey: null,
      depositedUsd: 1000,
      fullSizeUsd: 1000,
      activeBinId: ACTIVE,
      lowerBinId: ACTIVE - 20,
      upperBinId: ACTIVE + 20,
      entryStrategySpec: "spot",
    });
    expect(pos.lowerBinId).toBe(ACTIVE - 20);
    expect(pos.upperBinId).toBe(ACTIVE - 2);
    expect(pos.entryAmountXUsd).toBe(0);
    expect(pos.entryAmountYUsd).toBe(1000);
  });

  it("resolvePaperEntryFundingGeometry matches live deposit modes", () => {
    expect(
      resolvePaperEntryFundingGeometry({
        lowerBinId: ACTIVE - 20,
        upperBinId: ACTIVE + 20,
        activeBinId: ACTIVE,
        fullSizeUsd: 1000,
        entrySingleSidedSide: "y",
      }),
    ).toEqual({
      ok: true,
      geometry: {
        depositMode: "single-sided-y",
        lowerBinId: ACTIVE - 20,
        upperBinId: ACTIVE - 2,
        xUsd: 0,
        yUsd: 1000,
      },
    });
  });
});

async function trackPositionRangeAt(pos: PositionRecord, activeBinId: number) {
  const metadata = new Map<string, string>();
  const rt = asOwner<LiveProgramRuntime>({
    positionRangeStatsCache: new Map(),
    db: {
      getMetadata: (key: string) => Effect.succeed(metadata.get(key) ?? null),
      setMetadata: (key: string, value: string) =>
        Effect.sync(() => {
          metadata.set(key, value);
        }),
    },
    alertSvc: {
      sendAlert: () => Effect.void,
    },
  });
  const frame = asOwner<LivePoolFrame>({ poolAddress: pos.poolAddress });
  installPoolValuationHelpers(rt, frame);
  const pool = makePool({ address: pos.poolAddress, activeBinId });
  return Effect.runPromise(frame.trackPositionRange(pos, pool));
}

describe("live entry clamps planned and persisted funded bounds", () => {
  function makeLiveDeps(overrides: {
    adapter?: Partial<AdapterApi>;
    entrySingleSidedSide?: "x" | "y" | undefined;
    strategy?: StrategyApi;
  }) {
    const trackedPositions = new Map<string, PositionRecord>();
    const adapter = makeAdapter(
      {},
      {
        hasWallet: () => true,
        getWalletAddress: () => "mock-wallet",
        getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
        ...overrides.adapter,
      },
    );
    const db = {
      savePosition: () => Effect.void,
      savePositionEvent: () => Effect.void,
    };
    return {
      trackedPositions,
      adapter,
      deps: {
        runnerSwapCostPct: 0,
        feeCaptureHarvestCostUsd: 0,
        rugExitLossPct: 0.5,
        rugTokenBlockMs: 604_800_000,
        stablecoinMints: new Set<string>(),
        harvestGate: TEST_HARVEST_GATE,
        adapter,
        strategy: overrides.strategy ?? symmetricStrategy(),
        // SAFETY: the fixture stubs every DbApi member the live ENTER touches.
        db: db as never,
        revenueConfigSvc: revenueConfigSvc(),
        trackedPositions,
        entryPrep: { prepareEntryTokens: () => Effect.succeed(undefined) },
        solPriceUsd: 150,
        entryStrategySpec: "spot" as const,
        ...(overrides.entrySingleSidedSide !== undefined
          ? { entrySingleSidedSide: overrides.entrySingleSidedSide }
          : undefined),
      },
    };
  }

  it("clamps a forced single-sided-Y entry strictly below active with margin before calling the adapter and persisting", () => {
    let calledBounds: { lower: number; upper: number } | null = null;
    const { deps, trackedPositions } = makeLiveDeps({
      entrySingleSidedSide: "y",
      adapter: {
        enterPosition: (_pool, lower, upper, size) => {
          calledBounds = { lower, upper };
          return Effect.succeed({
            positionPubKey: "live-pos-y",
            txSignature: "tx-y",
            depositMode: "single-sided-y" as const,
            amountXUsd: 0,
            amountYUsd: size,
            entryOverheadUsd: 0,
          });
        },
      },
    });
    const result = Effect.runSync(
      executeLive(deps, paperDecision(), {
        activeBinId: ACTIVE,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        currentPrice: 150,
      }),
    );
    expect(result.executed).toBe(true);
    // Forced single-sided-Y must keep the range guard's one-empty-bin margin
    // strictly below the active bin (not just upper <= active).
    expect(calledBounds).toEqual({ lower: ACTIVE - 20, upper: ACTIVE - 2 });
    const pos = trackedPositions.get("live-pos-y")!;
    expect(pos.lowerBinId).toBe(ACTIVE - 20);
    expect(pos.upperBinId).toBe(ACTIVE - 2);
    expect(pos.entryAmountXUsd).toBe(0);
    expect(pos.entryAmountYUsd).toBe(1000);
  });

  it("clamps an adapter-reported single-sided-Y result even when bounds are omitted", () => {
    const { deps, trackedPositions } = makeLiveDeps({
      adapter: {
        enterPosition: (_pool, _lower, _upper, size) =>
          Effect.succeed({
            positionPubKey: "live-pos-y-auto",
            txSignature: "tx-y-auto",
            depositMode: "single-sided-y" as const,
            amountXUsd: 0,
            amountYUsd: size,
            entryOverheadUsd: 0,
          }),
      },
    });
    const result = Effect.runSync(
      executeLive(deps, paperDecision(), {
        activeBinId: ACTIVE,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        currentPrice: 150,
      }),
    );
    expect(result.executed).toBe(true);
    const pos = trackedPositions.get("live-pos-y-auto")!;
    expect(pos.lowerBinId).toBe(ACTIVE - 20);
    expect(pos.upperBinId).toBe(ACTIVE);
  });

  it("refuses to call the adapter for a forced single-sided-Y band with no funded bins", () => {
    let adapterCalled = false;
    const aboveStrategy: StrategyApi = {
      ...symmetricStrategy(),
      recommendBinRange: () => ({ lowerBinId: 5006, upperBinId: 5016 }),
    };
    const { deps } = makeLiveDeps({
      entrySingleSidedSide: "y",
      strategy: aboveStrategy,
      adapter: {
        enterPosition: () => {
          adapterCalled = true;
          return Effect.fail(new Error("should not be called"));
        },
      },
    });
    const result = Effect.runSync(
      executeLive(deps, paperDecision(), {
        activeBinId: ACTIVE,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        currentPrice: 150,
      }),
    );
    expect(result.executed).toBe(false);
    expect(result.error).toContain("[entry-range-guard]");
    expect(adapterCalled).toBe(false);
  });

  it("persists the adapter execution active bin for a held-leg single-sided-Y entry so legacy re-clamp keeps [4980, 5010]", async () => {
    const { deps, trackedPositions } = makeLiveDeps({
      adapter: {
        enterPosition: (_pool, _lower, _upper, size) =>
          Effect.succeed({
            positionPubKey: "live-pos-y-fresh",
            txSignature: "tx-y-fresh",
            depositMode: "single-sided-y" as const,
            amountXUsd: 0,
            amountYUsd: size,
            activeBinId: 5010,
            lowerBinId: 4980,
            upperBinId: 5010,
            entryOverheadUsd: 0,
          }),
      },
    });
    const result = Effect.runSync(
      executeLive(deps, paperDecision(), {
        activeBinId: ACTIVE,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        currentPrice: 150,
      }),
    );
    expect(result.executed).toBe(true);
    const pos = trackedPositions.get("live-pos-y-fresh")!;
    expect(pos.activeBinId).toBe(5010);
    expect(pos.lowerBinId).toBe(4980);
    expect(pos.upperBinId).toBe(5010);
    expect(pos.entryAmountXUsd).toBe(0);
    expect(pos.entryAmountYUsd).toBe(1000);
    // The cycle observed bin 5000 but the adapter executed at 5010: tracking
    // at 5005 must stay in range instead of legacy-re-clamping to 5000.
    expect(await trackPositionRangeAt(pos, 5005)).toEqual({
      inRange: true,
      oorSide: null,
      lowerBinId: 4980,
      upperBinId: 5010,
    });
    expect(pos.oorSide).toBeNull();
  });

  it("persists the adapter execution active bin for a held-leg single-sided-X entry so legacy re-clamp keeps [4990, 5020]", async () => {
    const { deps, trackedPositions } = makeLiveDeps({
      adapter: {
        enterPosition: (_pool, _lower, _upper, size) =>
          Effect.succeed({
            positionPubKey: "live-pos-x-fresh",
            txSignature: "tx-x-fresh",
            depositMode: "single-sided-x" as const,
            amountXUsd: size,
            amountYUsd: 0,
            activeBinId: 4990,
            lowerBinId: 4990,
            upperBinId: 5020,
            entryOverheadUsd: 0,
          }),
      },
    });
    const result = Effect.runSync(
      executeLive(deps, paperDecision(), {
        activeBinId: ACTIVE,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        currentPrice: 150,
      }),
    );
    expect(result.executed).toBe(true);
    const pos = trackedPositions.get("live-pos-x-fresh")!;
    expect(pos.activeBinId).toBe(4990);
    expect(pos.lowerBinId).toBe(4990);
    expect(pos.upperBinId).toBe(5020);
    expect(pos.entryAmountXUsd).toBe(1000);
    expect(pos.entryAmountYUsd).toBe(0);
    // The cycle observed bin 5000 but the adapter executed at 4990: tracking
    // at 4995 must stay in range instead of legacy-re-clamping to 5000.
    expect(await trackPositionRangeAt(pos, 4995)).toEqual({
      inRange: true,
      oorSide: null,
      lowerBinId: 4990,
      upperBinId: 5020,
    });
    expect(pos.oorSide).toBeNull();
  });
});
