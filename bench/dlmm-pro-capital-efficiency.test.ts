import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { asOwner, defaultAppConfig } from "./helpers.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  candidateOrder,
  computeStableDailyFeesUsd,
  estimateDlmmProRoundTripCostUsd,
  evaluateOverheadPaybackGate,
  nextAboveRangeSinceMs,
  resolveLiveMaxHoldMs,
  resolveLiveRangeHalfWidthPct,
  takeProfitBelowRoundTripCost,
} from "../engine/dlmm-pro-capital-efficiency.js";
import {
  runDlmmProLiveCycle,
  type DlmmProLiveCycleConfig,
  type DlmmProLiveCycleDeps,
  type DlmmProLiveEntryCandidate,
  type DlmmProLiveEntryIntentStore,
  type DlmmProLivePositionRecord,
  type DlmmProLivePositionStore,
} from "../engine/dlmm-pro-live-cycle.js";
import type { DlmmProLiveAdapter } from "../engine/dlmm-pro-live.js";
import type {
  VenuePositionRead,
  VenuePositionRef,
  VenuePoolSnapshot,
} from "../engine/venue-model.js";
import type { VenueExitResult } from "../engine/venue-execution.js";
import {
  alignedTickRangeForPriceBand,
  priceBandAround,
} from "../engine/venues/clmm-paper-kernel.js";
import { fetchDlmmProPoolReadOnly } from "../engine/venues/dlmm-pro-readonly.js";
import type { FetchLike } from "../engine/venues/readonly-http.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";
import { HOT_RELOADABLE_CONFIG_FIELD_NAMES, KNOWN_CONFIG_KEYS } from "../engine/config/fields.js";
import { applyDbConfigOverrides, dbConfigKey, findDbConfigSpec } from "../engine/db-config.js";

const NOW = 1_800_000_000_000;
const HOUR_MS = 3_600_000;
const POOL_A = "CapitalEfficiencyPoolA111111111111111111111";
const POOL_B = "CapitalEfficiencyPoolB111111111111111111111";
const TOKEN_X = "CapitalEfficiencyMintX1111111111111111111111";
const TOKEN_Y = "CapitalEfficiencyMintY1111111111111111111111";
const HOLDER = "CapitalEfficiencyOwner111111111111111111111";

const REF = {
  kind: "position-nft",
  venue: "meteora-dlmm-pro",
  poolAddress: POOL_A,
  positionPubKey: "CapitalEfficiencyPosition1111111111111111",
  nftMint: "CapitalEfficiencyNft1111111111111111111111",
  nftTokenAccount: "CapitalEfficiencyNftAccount1111111111111",
} as const satisfies VenuePositionRef;

const LIVE_GATE = {
  enabled: true,
  paperTrading: false,
  hasWallet: true,
  executionPortAvailable: true,
} as const;

const NEW_ENV_KEYS = [
  "DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS",
  "DLMM_PRO_LIVE_MAX_HOLD_HOURS",
  "DLMM_PRO_LIVE_MAX_TVL_USD",
  "DLMM_PRO_LIVE_MIN_BASE_FEE_PCT",
  "DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT",
  "DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT",
] as const;

const NEW_FIELD_NAMES = [
  "dlmmProLiveAboveRangeGraceMs",
  "dlmmProLiveMaxHoldHours",
  "dlmmProLiveMaxTvlUsd",
  "dlmmProLiveMinBaseFeePct",
  "dlmmProLiveOverheadPaybackMult",
  "dlmmProLiveRangeHalfWidthPct",
] as const;

const SORTED_LIVE_KEYS = [
  "DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS",
  "DLMM_PRO_LIVE_ENABLED",
  "DLMM_PRO_LIVE_MAX_HOLD_HOURS",
  "DLMM_PRO_LIVE_MAX_OPEN_POSITIONS",
  "DLMM_PRO_LIVE_MAX_SIZE_USD",
  "DLMM_PRO_LIVE_MAX_TVL_USD",
  "DLMM_PRO_LIVE_MIN_BASE_FEE_PCT",
  "DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT",
  "DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT",
] as const;

function widthForHalfWidth(halfWidthPct: number): number {
  const band = priceBandAround(100, halfWidthPct);
  if (band === null) throw new Error("invalid price band");
  const range = alignedTickRangeForPriceBand({
    lowerPrice: band.lowerPrice,
    upperPrice: band.upperPrice,
    tickSpacing: 128,
    // TAPP-style base token (6dp) quoted in SOL (9dp).
    decimalsX: 6,
    decimalsY: 9,
  });
  if (range === null) throw new Error("invalid tick range");
  return range.upperTick - range.lowerTick;
}

interface MemoryStore extends DlmmProLivePositionStore {
  readonly rows: DlmmProLivePositionRecord[];
}

function memoryStore(initial: ReadonlyArray<DlmmProLivePositionRecord> = []): MemoryStore {
  const rows = [...initial];
  return {
    rows,
    list: () => Effect.succeed([...rows]),
    put: (record) =>
      Effect.sync(() => {
        const index = rows.findIndex((row) => row.positionId === record.positionId);
        if (index >= 0) rows[index] = record;
        else rows.push(record);
      }),
  };
}

function emptyIntents(): DlmmProLiveEntryIntentStore {
  return {
    list: () => Effect.succeed([]),
    put: () => Effect.void,
    remove: () => Effect.void,
  };
}

function poolSnapshot(currentTick: number): VenuePoolSnapshot {
  return {
    venue: "meteora-dlmm-pro",
    poolAddress: POOL_A,
    programId: "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n",
    tokenX: { mint: TOKEN_X, symbol: "TAPP", decimals: 6, priceUsd: 100 },
    tokenY: { mint: TOKEN_Y, symbol: "SOL", decimals: 9, priceUsd: 1 },
    tvlUsd: 6_878,
    volume24hUsd: null,
    fees24hUsd: null,
    aprPct: null,
    feeRatePpm: null,
    statsSource: "dlmm-pro-api",
    safety: {
      blacklisted: false,
      verifiedX: null,
      verifiedY: null,
      freezeDisabledX: null,
      freezeDisabledY: null,
      hasWarning: null,
    },
    liquidity: {
      kind: "ticks",
      currentTick,
      tickSpacing: 128,
      sqrtPriceX64: null,
      activeLiquidity: null,
      feeTierPpm: null,
      adaptiveFee: null,
    },
    warnings: [],
    observedAt: NOW,
    source: "test",
  };
}

const POSITION_READ: VenuePositionRead = {
  venue: "meteora-dlmm-pro",
  poolAddress: POOL_A,
  reference: REF,
  range: { kind: "ticks", lowerTick: -1000, upperTick: 1000 },
  inRange: false,
  amountXAtomic: null,
  amountYAtomic: null,
  pendingFeeXAtomic: null,
  pendingFeeYAtomic: null,
  pendingRewardsUsd: null,
  exitBlocked: false,
  exitBlockReason: null,
};

const NULL_EXIT: VenueExitResult = {
  txSignatures: ["test-close"],
  tokenXMint: TOKEN_X,
  tokenYMint: TOKEN_Y,
  withdrawnXAtomic: null,
  withdrawnYAtomic: null,
  pendingFeeXAtomic: null,
  pendingFeeYAtomic: null,
  pendingFeeUsd: null,
  sweptRewards: [],
  grossWithdrawnUsd: null,
  withdrawnUsd: null,
  directLegProceedsUsd: null,
  realizedPnlUsd: null,
};

interface FakeAdapter {
  readonly adapter: DlmmProLiveAdapter;
  readonly state: { currentTick: number; poolReads: number };
}

function fakeAdapter(initialTick: number): FakeAdapter {
  const state = { currentTick: initialTick, poolReads: 0 };
  const adapter = asOwner<DlmmProLiveAdapter>({
    venue: "meteora-dlmm-pro",
    getPool: async () => {
      state.poolReads += 1;
      return poolSnapshot(state.currentTick);
    },
    listWalletPositions: async () => [REF],
    readPosition: async () => POSITION_READ,
    getPositionValueUsd: async () => 25,
    getClaimableFeesUsd: async () => 0,
    openPosition: async () => {
      throw new Error("fake adapter: openPosition is not used");
    },
    increasePosition: async () => {
      throw new Error("fake adapter: increasePosition is not used");
    },
    decreasePosition: async () => {
      throw new Error("fake adapter: decreasePosition is not used");
    },
    claimFees: async () => {
      throw new Error("fake adapter: claimFees is not used");
    },
    closePosition: async () => NULL_EXIT,
    reconcilePosition: async () => ({ status: "present", position: POSITION_READ }),
    openMultiRangePosition: async () => {
      throw new Error("fake adapter: openMultiRangePosition is not used");
    },
    addMultiRangeLiquidity: async () => ({ txSignatures: [] }),
    removeMultiRangeLiquidity: async () => ({ txSignatures: [] }),
  });
  return { adapter, state };
}

function liveRecord(overrides: Partial<DlmmProLivePositionRecord> = {}): DlmmProLivePositionRecord {
  return {
    positionId: REF.positionPubKey,
    reference: REF,
    poolAddress: POOL_A,
    tokenXMint: TOKEN_X,
    tokenYMint: TOKEN_Y,
    tokenXDecimals: 6,
    tokenYDecimals: 9,
    entryPriceNative: 100,
    entrySolPriceUsd: 100,
    tickSpacing: 128,
    lowerTick: -1000,
    upperTick: 1000,
    amountXAtomic: "0",
    amountYAtomic: "1250000000",
    depositedUsd: 25,
    currentValueUsd: null,
    unclaimedFeesUsd: null,
    entryOverheadUsd: 0.01,
    openedAtMs: NOW - 60_000,
    peakEquityUsd: null,
    priorFeesUsd: 0,
    priorRewardsUsd: 0,
    limitUnwind: null,
    pendingLimitOrderCleanup: null,
    priorClaimUnpriced: false,
    lastReadFailedAtMs: null,
    consecutiveReadFailures: 0,
    outOfRangeAboveSinceMs: null,
    closedAtMs: null,
    closeReason: null,
    realizedPnlUsd: null,
    realizedPnlSol: null,
    ...overrides,
  };
}

function candidate(overrides: Partial<DlmmProLiveEntryCandidate> = {}): DlmmProLiveEntryCandidate {
  return {
    poolAddress: POOL_A,
    tokenXMint: TOKEN_X,
    tokenYMint: TOKEN_Y,
    tokenXDecimals: 6,
    tokenYDecimals: 9,
    tokenXPriceUsd: 100,
    tokenYPriceUsd: 1,
    priceNative: 100,
    tickSpacing: 128,
    currentTick: 0,
    expectedFeeAprPct: 900,
    tvlUsd: 50_000,
    poolAgeHours: 48,
    isActivated: true,
    actionsDisabled: false,
    actionFlags: { addLiquidity: true, removeLiquidity: true, swap: true },
    safety: {
      blacklisted: false,
      verifiedX: true,
      verifiedY: true,
      freezeDisabledX: true,
      freezeDisabledY: true,
      hasWarning: null,
    },
    supportsNativeLimitOrders: true,
    ...overrides,
  };
}

function cycleConfig(overrides: Partial<DlmmProLiveCycleConfig> = {}): DlmmProLiveCycleConfig {
  return {
    gate: LIVE_GATE,
    maxSizeUsd: 25,
    maxOpenPositions: 1,
    maxPositionsPerToken: 0,
    stablecoinMints: new Set(),
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    trailingStopPct: 0,
    maxHoldMs: 12 * HOUR_MS,
    rangeHalfWidthPct: 0.15,
    minBaseFeePct: 0,
    maxTvlUsd: 0,
    overheadPaybackMult: 0,
    estimatedRoundTripCostUsd: 0.35,
    aboveRangeGraceMs: 0,
    slippageBps: 100,
    limitUnwind: null,
    enterPauseReason: null,
    ...overrides,
  };
}

function deps(input: {
  readonly store: MemoryStore;
  readonly adapter: DlmmProLiveAdapter;
  readonly candidates?: ReadonlyArray<DlmmProLiveEntryCandidate>;
  readonly config?: Partial<DlmmProLiveCycleConfig>;
  readonly nowMs?: number;
}): DlmmProLiveCycleDeps {
  return {
    nowMs: input.nowMs ?? NOW,
    config: cycleConfig(input.config),
    adapter: input.adapter,
    store: input.store,
    entryIntents: emptyIntents(),
    candidates: input.candidates ?? [],
    requestedSizeUsd: 25,
    existingOpenPositions: [],
    pricesUsd: new Map([
      [TOKEN_X, 100],
      [TOKEN_Y, 1],
      [SOL_MINT, 100],
    ]),
    solPriceUsd: 100,
    estimateCloseCostsUsd: () => 0,
    limitUnwindPort: null,
    limitUnwindSigner: null,
    ownerAddress: HOLDER,
    onWarning: () => {},
  };
}

async function runCycle(input: Parameters<typeof deps>[0]) {
  return Effect.runPromise(runDlmmProLiveCycle(deps(input)));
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

describe("live DLMM Pro range width (Eurce6Gk TAPP/SOL)", () => {
  it("shrinks the 3,200-tick band to 640 ticks at 0.03 on tick spacing 128", () => {
    expect(widthForHalfWidth(0.15)).toBe(3_200);
    expect(widthForHalfWidth(0.03)).toBe(640);
    expect(widthForHalfWidth(0.15) / widthForHalfWidth(0.03)).toBe(5);
  });

  it("resolves the live override only when it is positive", () => {
    expect(resolveLiveRangeHalfWidthPct(0, 0.15)).toBe(0.15);
    expect(resolveLiveRangeHalfWidthPct(0.03, 0.15)).toBe(0.03);
    expect(resolveLiveRangeHalfWidthPct(Number.NaN, 0.15)).toBe(0.15);
    expect(resolveLiveMaxHoldMs(0, 12)).toBe(12 * HOUR_MS);
    expect(resolveLiveMaxHoldMs(2, 12)).toBe(2 * HOUR_MS);
  });
});

describe("stable measured-yield admission", () => {
  it("takes the MIN annualized window rate so a decayed 24h burst cannot admit", () => {
    // 15× decay: 24h=$1691.51, 1h=$4.51 → stable daily = 4.51 × 24 = $108.24.
    const stable = computeStableDailyFeesUsd({
      fees1hUsd: 4.51,
      fees24hUsd: 1_691.51,
    });
    expect(stable).toBeCloseTo(108.24, 8);
    expect(stable).toBeLessThan(1_691.51 / 15);
    expect(
      computeStableDailyFeesUsd({
        fees4hUsd: 100,
        fees12hUsd: 90,
      }),
    ).toBe(180);
    expect(computeStableDailyFeesUsd({})).toBeNull();
    expect(computeStableDailyFeesUsd({ fees1hUsd: -1, fees24hUsd: Number.NaN })).toBeNull();
    // The stable APR formula is module-private (ordering is its only public
    // consumer); the armed gate verdict surfaces the same number.
    const stableAprOf = (stableDailyFeesUsd: number | null, tvlUsd: number | null) =>
      evaluateOverheadPaybackGate({
        stableDailyFeesUsd,
        tvlUsd,
        ticketUsd: 25,
        maxHoldMs: 12 * HOUR_MS,
        estimatedRoundTripCostUsd: 0.432,
        minPaybackMultiple: 2,
      }).stableFeeAprPct;
    expect(stableAprOf(108.24, 6_878)).toBeCloseTo(574.4, 1);
    expect(stableAprOf(108.24, 0)).toBeNull();
    expect(stableAprOf(computeStableDailyFeesUsd({ fees1hUsd: 4.51 }), 6_878)).toBeCloseTo(
      574.4,
      1,
    );
    expect(stableAprOf(computeStableDailyFeesUsd({ fees1hUsd: 4.51 }), null)).toBeNull();
  });

  it("rejects the $25 TAPP/SOL ticket on overhead payback and names the numbers", () => {
    const verdict = evaluateOverheadPaybackGate({
      stableDailyFeesUsd: 108.24,
      tvlUsd: 6_878,
      ticketUsd: 25,
      maxHoldMs: 12 * HOUR_MS,
      estimatedRoundTripCostUsd: 0.432,
      minPaybackMultiple: 2,
    });
    expect(verdict.pass).toBe(false);
    expect(verdict.reason).toContain("[overhead-payback]");
    expect(verdict.projectedWindowFeesUsd).toBeCloseTo(0.1968, 3);
    expect(verdict.requiredFeesUsd).toBeCloseTo(0.864, 8);
    expect(verdict.stableFeeAprPct).toBeCloseTo(574.4, 1);
    expect(verdict.reason).toContain("payback");
    expect(verdict.reason).toContain("0.197");
  });

  it("is inert when disabled and fails closed when the gate is armed but windows are unmeasured", () => {
    expect(
      evaluateOverheadPaybackGate({
        stableDailyFeesUsd: null,
        tvlUsd: null,
        ticketUsd: 25,
        maxHoldMs: HOUR_MS,
        estimatedRoundTripCostUsd: 0.432,
        minPaybackMultiple: 0,
      }).pass,
    ).toBe(true);
    const unmeasured = evaluateOverheadPaybackGate({
      stableDailyFeesUsd: null,
      tvlUsd: 6_878,
      ticketUsd: 25,
      maxHoldMs: HOUR_MS,
      estimatedRoundTripCostUsd: 0.432,
      minPaybackMultiple: 2,
    });
    expect(unmeasured.pass).toBe(false);
    expect(unmeasured.reason).toContain("measured window fees unavailable");
    const payback = evaluateOverheadPaybackGate({
      stableDailyFeesUsd: 500,
      tvlUsd: 6_878,
      ticketUsd: 25,
      maxHoldMs: 12 * HOUR_MS,
      estimatedRoundTripCostUsd: 0.432,
      minPaybackMultiple: 2,
    });
    expect(payback.pass).toBe(true);
    expect(payback.paybackHours).toBeCloseTo(11.41, 1);
  });

  it("prints an infinite payback, never 0.0h, when measured fees are exactly zero", () => {
    const verdict = evaluateOverheadPaybackGate({
      stableDailyFeesUsd: 0,
      tvlUsd: 6_878,
      ticketUsd: 25,
      maxHoldMs: 12 * HOUR_MS,
      estimatedRoundTripCostUsd: 0.432,
      minPaybackMultiple: 2,
    });
    expect(verdict.pass).toBe(false);
    expect(verdict.paybackHours).toBeNull();
    expect(verdict.requiredFeesUsd).toBeCloseTo(0.864, 8);
    expect(verdict.reason).toContain("∞");
    expect(verdict.reason).not.toContain("0.0h");
  });

  it("estimates a finite round trip with a $0.35 floor when SOL is unknown", () => {
    expect(
      estimateDlmmProRoundTripCostUsd({
        solPriceUsd: null,
        ticketUsd: 25,
        swapCostPct: 0.005,
        txCostUsd: 0.001,
      }),
    ).toBe(0.35);
    const priced = estimateDlmmProRoundTripCostUsd({
      solPriceUsd: 100,
      ticketUsd: 25,
      swapCostPct: 0.005,
      txCostUsd: 0.001,
    });
    expect(priced).toBeCloseTo(0.5 + 0.125 + 0.002, 8);
  });

  it("preserves known swap + tx costs above the floor when SOL is unknown", () => {
    // A missing SOL price drops only the unknown SOL leg: the $0.50 swap on a
    // $25 ticket plus both tx legs must not collapse to the $0.35 floor.
    expect(
      estimateDlmmProRoundTripCostUsd({
        solPriceUsd: null,
        ticketUsd: 25,
        swapCostPct: 0.02,
        txCostUsd: 0.001,
      }),
    ).toBeCloseTo(0.502, 12);
    expect(
      estimateDlmmProRoundTripCostUsd({
        solPriceUsd: null,
        ticketUsd: 25,
        swapCostPct: 0,
        txCostUsd: 0,
      }),
    ).toBe(0.35);
    expect(
      estimateDlmmProRoundTripCostUsd({
        solPriceUsd: null,
        ticketUsd: 25,
        swapCostPct: Number.NaN,
        txCostUsd: 0.001,
      }),
    ).toBe(0.35);
  });

  it("flags a take-profit target that cannot pay for the round trip", () => {
    // Field 2026-12-27: 1% TP on a $25 canary vs a $0.43 round trip = 1.72%.
    const short = takeProfitBelowRoundTripCost({
      takeProfitPct: 0.01,
      estimatedRoundTripCostUsd: 0.43,
      ticketUsd: 25,
    });
    expect(short.belowCost).toBe(true);
    expect(short.roundTripCostPct).toBeCloseTo(0.0172, 8);

    const healthy = takeProfitBelowRoundTripCost({
      takeProfitPct: 0.05,
      estimatedRoundTripCostUsd: 0.43,
      ticketUsd: 25,
    });
    expect(healthy.belowCost).toBe(false);
    expect(healthy.roundTripCostPct).toBeCloseTo(0.0172, 8);

    // An exact tie still fails: the exit would only break even gross.
    expect(
      takeProfitBelowRoundTripCost({
        takeProfitPct: 0.43 / 25,
        estimatedRoundTripCostUsd: 0.43,
        ticketUsd: 25,
      }).belowCost,
    ).toBe(true);
    // Disabled or unmeasurable inputs never fabricate a hurdle.
    expect(
      takeProfitBelowRoundTripCost({
        takeProfitPct: 0,
        estimatedRoundTripCostUsd: 0.43,
        ticketUsd: 25,
      }),
    ).toEqual({ belowCost: false, roundTripCostPct: null });
    expect(
      takeProfitBelowRoundTripCost({
        takeProfitPct: 0.01,
        estimatedRoundTripCostUsd: null,
        ticketUsd: 25,
      }),
    ).toEqual({ belowCost: false, roundTripCostPct: null });
    expect(
      takeProfitBelowRoundTripCost({
        takeProfitPct: 0.01,
        estimatedRoundTripCostUsd: 0.43,
        ticketUsd: 0,
      }),
    ).toEqual({ belowCost: false, roundTripCostPct: null });
  });

  it("orders candidates by measured stable APR, then falls back to expected APR", async () => {
    const fake = fakeAdapter(0);
    const store = memoryStore();
    // Pool A: huge 24h burst, decayed 1h. Pool B: current 1h print.
    const a = candidate({
      poolAddress: POOL_A,
      expectedFeeAprPct: 900,
      tvlUsd: 6_878,
      fees24hUsd: 1_691.51,
      fees1hUsd: 4.51,
    });
    const b = candidate({
      poolAddress: POOL_B,
      expectedFeeAprPct: 100,
      tvlUsd: 5_000,
      fees1hUsd: 10,
      tokenXMint: TOKEN_X,
      tokenYMint: TOKEN_Y,
    });
    const outcome = await runCycle({
      store,
      adapter: fake.adapter,
      candidates: [a, b],
      // Reject both on the pre-existing fee-APR floor so nothing executes.
      config: { minFeeAprPct: 1_000 },
    });
    expect(outcome.refusedEnters.map((row) => row.poolAddress)).toEqual([POOL_B, POOL_A]);
    expect(outcome.refusedEnters[0]?.reason).toContain("[admission]");

    const withoutWindows = await runCycle({
      store,
      adapter: fake.adapter,
      candidates: [
        candidate({ poolAddress: POOL_A, expectedFeeAprPct: 100 }),
        candidate({ poolAddress: POOL_B, expectedFeeAprPct: 200 }),
      ],
      config: { minFeeAprPct: 1_000 },
    });
    expect(withoutWindows.refusedEnters.map((row) => row.poolAddress)).toEqual([POOL_B, POOL_A]);
  });
});

describe("live DLMM Pro entry ordering (strict weak order)", () => {
  type OrderInput = Parameters<typeof candidateOrder>[0];
  // At a $876,000 TVL the $876,000 / 24 × 36,500 identity makes `fees1hUsd: N`
  // annualize to exactly N% stable fee APR, so the fixtures use plain numbers.
  const MEDIUM_TVL = 876_000;

  function orderCandidate(overrides: Partial<OrderInput> = {}): OrderInput {
    return {
      poolAddress: "OrderCandidateA",
      tvlUsd: MEDIUM_TVL,
      expectedFeeAprPct: 900,
      ...overrides,
    };
  }

  function permutations<T>(items: ReadonlyArray<T>): Array<ReadonlyArray<T>> {
    if (items.length <= 1) return [items];
    return items.flatMap((item, index) =>
      permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
        item,
        ...rest,
      ]),
    );
  }

  function sortedAddresses(items: ReadonlyArray<OrderInput>): ReadonlyArray<string> {
    return [...items].sort(candidateOrder).map((candidate) => candidate.poolAddress);
  }

  it("sorts the mixed measured/unmeasured [A, B, C] cycle identically from all six permutations", () => {
    // A={stable 500, expected 1000}, B={stable 1000, expected 500},
    // C={stable null, expected 750}. The old pair-wise fallback cycled
    // B < A < C < B; one scalar key per candidate orders B, C, A.
    const cycleA = orderCandidate({
      poolAddress: "OrderCycleA",
      fees1hUsd: 500,
      expectedFeeAprPct: 1000,
    });
    const cycleB = orderCandidate({
      poolAddress: "OrderCycleB",
      fees1hUsd: 1000,
      expectedFeeAprPct: 500,
    });
    const cycleC = orderCandidate({ poolAddress: "OrderCycleC", expectedFeeAprPct: 750 });
    const permutationsOfCycle = permutations([cycleA, cycleB, cycleC]);
    expect(permutationsOfCycle).toHaveLength(6);
    for (const permutation of permutationsOfCycle) {
      expect(sortedAddresses(permutation)).toEqual(["OrderCycleB", "OrderCycleC", "OrderCycleA"]);
    }
  });

  it("is transitive across mixed measured + unmeasured candidates and every permutation", () => {
    const candidates = [
      orderCandidate({ poolAddress: "OrderMeasuredTop", fees1hUsd: 1000, expectedFeeAprPct: 500 }),
      orderCandidate({ poolAddress: "OrderFallbackHighTvl", expectedFeeAprPct: 750 }),
      orderCandidate({
        poolAddress: "OrderFallbackLowTvl",
        tvlUsd: 50_000,
        expectedFeeAprPct: 750,
      }),
      orderCandidate({
        poolAddress: "OrderMeasuredDecayed",
        fees1hUsd: 500,
        expectedFeeAprPct: 1000,
      }),
      orderCandidate({ poolAddress: "OrderUnmeasuredA", tvlUsd: 12_000, expectedFeeAprPct: null }),
      orderCandidate({ poolAddress: "OrderUnmeasuredB", tvlUsd: 12_000, expectedFeeAprPct: null }),
    ];
    const expected = [
      "OrderMeasuredTop",
      "OrderFallbackHighTvl",
      "OrderFallbackLowTvl",
      "OrderMeasuredDecayed",
      "OrderUnmeasuredA",
      "OrderUnmeasuredB",
    ];
    for (const permutation of permutations(candidates)) {
      expect(sortedAddresses(permutation)).toEqual(expected);
    }
    // Every ordered triple upholds strict transitivity, including mixed sides.
    for (const first of candidates) {
      for (const second of candidates) {
        for (const third of candidates) {
          if (candidateOrder(first, second) < 0 && candidateOrder(second, third) < 0) {
            expect(candidateOrder(first, third)).toBeLessThan(0);
          }
        }
      }
    }
  });
});

describe("live DLMM Pro admission floors and zero-knob inertness", () => {
  it("still rejects only on the pre-existing gates when every new knob is 0", async () => {
    const fake = fakeAdapter(0);
    const outcome = await runCycle({
      store: memoryStore(),
      adapter: fake.adapter,
      candidates: [candidate({ expectedFeeAprPct: 10, tvlUsd: 10_000_000, baseFeePct: null })],
      config: { minFeeAprPct: 50 },
    });
    expect(outcome.refusedEnters[0]?.reason).toContain("[admission] fee APR 10 is below 50%");
    expect(fake.state.poolReads).toBe(0);
  });

  it("rejects an unmeasured or below-floor base fee with [base-fee-floor]", async () => {
    const fake = fakeAdapter(0);
    const below = await runCycle({
      store: memoryStore(),
      adapter: fake.adapter,
      candidates: [candidate({ baseFeePct: 0.5 })],
      config: { minBaseFeePct: 1 },
    });
    expect(belowReason(below.refusedEnters)).toContain("[base-fee-floor]");
    const unmeasured = await runCycle({
      store: memoryStore(),
      adapter: fake.adapter,
      candidates: [candidate({ baseFeePct: null })],
      config: { minBaseFeePct: 1 },
    });
    expect(belowReason(unmeasured.refusedEnters)).toContain("base fee unknown is below 1%");
  });

  it("rejects a pool above the TVL cap with [max-tvl]", async () => {
    const fake = fakeAdapter(0);
    const outcome = await runCycle({
      store: memoryStore(),
      adapter: fake.adapter,
      candidates: [candidate({ tvlUsd: 50_000 })],
      config: { maxTvlUsd: 20_000 },
    });
    expect(outcome.refusedEnters[0]?.reason).toBe("[max-tvl] TVL 50000 is above 20000 USD");
  });

  it("rejects the decayed TAPP/SOL candidate with [overhead-payback]", async () => {
    const fake = fakeAdapter(0);
    const outcome = await runCycle({
      store: memoryStore(),
      adapter: fake.adapter,
      candidates: [
        candidate({
          tvlUsd: 6_878,
          fees1hUsd: 4.51,
          fees24hUsd: 1_691.51,
        }),
      ],
      config: {
        minTvlUsd: 5_000,
        overheadPaybackMult: 2,
        estimatedRoundTripCostUsd: 0.432,
      },
    });
    expect(outcome.refusedEnters[0]?.reason).toContain("[overhead-payback]");
    expect(outcome.refusedEnters[0]?.reason).toContain("0.197");
    expect(outcome.enters).toHaveLength(0);
  });
});

function belowReason(refused: ReadonlyArray<{ readonly reason: string }>): string {
  return refused[0]?.reason ?? "";
}

describe("above-range idle exit", () => {
  it("stamps above, keeps the first stamp, and emits above-range-idle once the grace elapses", async () => {
    const fake = fakeAdapter(1_001);
    const store = memoryStore([liveRecord()]);
    const first = await runCycle({
      store,
      adapter: fake.adapter,
      config: { aboveRangeGraceMs: HOUR_MS },
    });
    expect(first.exits).toHaveLength(0);
    expect(store.rows[0]?.outOfRangeAboveSinceMs).toBe(NOW);
    expect(fake.state.poolReads).toBe(1);

    const second = await runCycle({
      store,
      adapter: fake.adapter,
      nowMs: NOW + HOUR_MS,
      config: { aboveRangeGraceMs: HOUR_MS },
    });
    expect(second.exits).toHaveLength(1);
    expect(second.exits[0]?.reason).toBe("above-range-idle");
    // The close clears the idle stamp on the retained audit row.
    expect(store.rows[0]?.outOfRangeAboveSinceMs).toBeNull();
  });

  it("resets the stamp when price returns inside the band", async () => {
    const fake = fakeAdapter(1_000);
    const store = memoryStore([liveRecord({ outOfRangeAboveSinceMs: NOW - 10 * HOUR_MS })]);
    const outcome = await runCycle({
      store,
      adapter: fake.adapter,
      config: { aboveRangeGraceMs: HOUR_MS },
    });
    expect(store.rows[0]?.outOfRangeAboveSinceMs).toBeNull();
    expect(outcome.exits).toHaveLength(0);
  });

  it("is completely inert when the grace is 0: no pool read and no above-range exit", async () => {
    const fake = fakeAdapter(1_001);
    const store = memoryStore([
      liveRecord({ outOfRangeAboveSinceMs: NOW - 10 * HOUR_MS, openedAtMs: NOW - 10 * HOUR_MS }),
    ]);
    const outcome = await runCycle({
      store,
      adapter: fake.adapter,
      config: { aboveRangeGraceMs: 0 },
    });
    expect(fake.state.poolReads).toBe(0);
    expect(outcome.exits).toHaveLength(0);
    expect(store.rows[0]?.outOfRangeAboveSinceMs).toBe(NOW - 10 * HOUR_MS);
  });

  it("preserves the prior stamp when the pool tick read is unavailable", () => {
    expect(
      nextAboveRangeSinceMs({
        currentTick: null,
        upperTick: 1_000,
        priorSinceMs: NOW - HOUR_MS,
        nowMs: NOW,
      }),
    ).toBe(NOW - HOUR_MS);
    expect(
      nextAboveRangeSinceMs({
        currentTick: 1_001,
        upperTick: 1_000,
        priorSinceMs: null,
        nowMs: NOW,
      }),
    ).toBe(NOW);
    expect(
      nextAboveRangeSinceMs({
        currentTick: 999,
        upperTick: 1_000,
        priorSinceMs: NOW - HOUR_MS,
        nowMs: NOW,
      }),
    ).toBeNull();
  });
});

describe("read-only windowed fee plumbing", () => {
  it("maps fees.{1h,4h,12h} and the measured base fee onto the observation snapshot", async () => {
    const payload = {
      address: POOL_A,
      program_id: "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n",
      token_x: { address: TOKEN_X, symbol: "TAPP", decimals: 6, price: 0.01 },
      token_y: { address: TOKEN_Y, symbol: "SOL", decimals: 9, price: 100 },
      current_price: 100,
      tick_current_id: 0,
      pool_config: {
        tick_spacing: 128,
        base_fee_pct: 2,
        has_fee_scheduler: false,
        is_activated: true,
      },
      tvl: 6_878,
      volume: { "24h": 100_000 },
      fees: { "1h": 4.51, "4h": 40, "12h": 900, "24h": 1_691.51 },
      created_at: NOW - 48 * HOUR_MS,
      add_liquidity_enabled: true,
      remove_liquidity_enabled: true,
      swap_enabled: true,
    };
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const snapshot = await fetchDlmmProPoolReadOnly(POOL_A, { fetchImpl, nowMs: NOW });
    expect(snapshot?.dlmmPro?.baseFeePct).toBe(2);
    expect(snapshot?.dlmmPro?.fees1hUsd).toBeCloseTo(4.51, 8);
    expect(snapshot?.dlmmPro?.fees4hUsd).toBeCloseTo(40, 8);
    expect(snapshot?.dlmmPro?.fees12hUsd).toBeCloseTo(900, 8);
  });
});

describe("config registration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults all six knobs to 0 and hot-reloads / DB-settles each field", async () => {
    for (const key of NEW_ENV_KEYS) vi.stubEnv(key, undefined);
    const defaults = await loadConfig();
    expect(defaults.dlmmProLiveAboveRangeGraceMs).toBe(0);
    expect(defaults.dlmmProLiveMaxHoldHours).toBe(0);
    expect(defaults.dlmmProLiveMaxTvlUsd).toBe(0);
    expect(defaults.dlmmProLiveMinBaseFeePct).toBe(0);
    expect(defaults.dlmmProLiveOverheadPaybackMult).toBe(0);
    expect(defaults.dlmmProLiveRangeHalfWidthPct).toBe(0);

    for (const field of NEW_FIELD_NAMES) {
      expect(HOT_RELOADABLE_CONFIG_FIELD_NAMES.has(field), `${field} must hot-reload`).toBe(true);
      const spec = findDbConfigSpec(NEW_ENV_KEYS[NEW_FIELD_NAMES.indexOf(field)] ?? "");
      expect(spec?.field).toBe(field);
      expect(spec?.kind).toBe("number");
    }
    const liveKeys = KNOWN_CONFIG_KEYS.filter((key) => key.startsWith("DLMM_PRO_LIVE_"));
    expect(liveKeys).toEqual([...SORTED_LIVE_KEYS]);
  });

  it("honors explicit values and clamps them to the documented bounds", async () => {
    vi.stubEnv("DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT", "0.03");
    vi.stubEnv("DLMM_PRO_LIVE_MAX_HOLD_HOURS", "2");
    vi.stubEnv("DLMM_PRO_LIVE_MIN_BASE_FEE_PCT", "1.5");
    vi.stubEnv("DLMM_PRO_LIVE_MAX_TVL_USD", "250000");
    vi.stubEnv("DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT", "3");
    vi.stubEnv("DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS", "3600000");
    const explicit = await loadConfig();
    expect(explicit.dlmmProLiveRangeHalfWidthPct).toBe(0.03);
    expect(explicit.dlmmProLiveMaxHoldHours).toBe(2);
    expect(explicit.dlmmProLiveMinBaseFeePct).toBe(1.5);
    expect(explicit.dlmmProLiveMaxTvlUsd).toBe(250_000);
    expect(explicit.dlmmProLiveOverheadPaybackMult).toBe(3);
    expect(explicit.dlmmProLiveAboveRangeGraceMs).toBe(3_600_000);

    vi.stubEnv("DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT", "0.9");
    vi.stubEnv("DLMM_PRO_LIVE_MAX_HOLD_HOURS", "200");
    vi.stubEnv("DLMM_PRO_LIVE_MIN_BASE_FEE_PCT", "100");
    vi.stubEnv("DLMM_PRO_LIVE_MAX_TVL_USD", "1000000000");
    vi.stubEnv("DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT", "30");
    vi.stubEnv("DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS", "86400001");
    const clamped = await loadConfig();
    expect(clamped.dlmmProLiveRangeHalfWidthPct).toBe(0.5);
    expect(clamped.dlmmProLiveMaxHoldHours).toBe(168);
    expect(clamped.dlmmProLiveMinBaseFeePct).toBe(20);
    expect(clamped.dlmmProLiveMaxTvlUsd).toBe(100_000_000);
    expect(clamped.dlmmProLiveOverheadPaybackMult).toBe(20);
    expect(clamped.dlmmProLiveAboveRangeGraceMs).toBe(86_400_000);
  });

  it("applies DB overrides through the shared spec table", () => {
    const overrides = new Map([
      [dbConfigKey("DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT"), "0.04"],
      [dbConfigKey("DLMM_PRO_LIVE_MAX_HOLD_HOURS"), "3"],
      [dbConfigKey("DLMM_PRO_LIVE_MIN_BASE_FEE_PCT"), "2"],
      [dbConfigKey("DLMM_PRO_LIVE_MAX_TVL_USD"), "100000"],
      [dbConfigKey("DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT"), "4"],
      [dbConfigKey("DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS"), "900000"],
    ]);
    const applied = applyDbConfigOverrides(defaultAppConfig(), overrides, undefined, {});
    expect(applied.dlmmProLiveRangeHalfWidthPct).toBe(0.04);
    expect(applied.dlmmProLiveMaxHoldHours).toBe(3);
    expect(applied.dlmmProLiveMinBaseFeePct).toBe(2);
    expect(applied.dlmmProLiveMaxTvlUsd).toBe(100_000);
    expect(applied.dlmmProLiveOverheadPaybackMult).toBe(4);
    expect(applied.dlmmProLiveAboveRangeGraceMs).toBe(900_000);
  });
});
