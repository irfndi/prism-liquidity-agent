/**
 * Deliberate normal-lane below-spot one-sided BidAsk entry mode:
 * resolver math + guard compatibility + paper/live execution wiring.
 */
import { describe, expect, it } from "vitest";
import { pendingEnterMetadataKey } from "../engine/pending-enter-context.js";
import * as Effect from "effect/Effect";
import { resolveEntryGatePlan } from "../engine/cycle/entry-geometry.js";
import { executePaper } from "../engine/cycle/paper-execution.js";
import { MIN_ENTRY_EMPTY_BIN_MARGIN, resolveFundedBinBounds } from "../engine/entry-range-guard.js";
import { resolveEntryRangeSupport } from "../engine/entry-range-guard-replay.js";
import {
  normalBelowSpotBidAskEnabled,
  normalBelowSpotBidAskReasonSuffix,
} from "../engine/normal-bidask-entry.js";
import { replayResolveNormalBelowSpotBidAskPlan as resolveNormalBelowSpotBidAskPlan } from "../scripts/blood/oracle-replay-normal-bidask.js";
import { executeLive } from "../engine/program.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { RevenueConfigApi, StrategyApi } from "../engine/services.js";
import type { AgentDecision, BelowSpotBidAskPlan } from "../engine/types.js";
import { TEST_HARVEST_GATE, makeAdapter } from "./helpers.js";

const ACTIVE = 5_000;
const POOL = "NormalBidAskPool11111111111111111111111111111";

// oxlint-disable-next-line complexity -- full fixture default matrix.
function plan(
  overrides: {
    readonly activeBinId?: number;
    readonly binStep?: number;
    readonly halfWidthBins?: number;
    readonly dipOffsetPct?: number;
    readonly maxBins?: number;
    readonly minBandBins?: number;
    readonly isMajor?: boolean;
    readonly enabled?: boolean;
  } = {},
): BelowSpotBidAskPlan {
  const resolved = resolveNormalBelowSpotBidAskPlan({
    activeBinId: overrides.activeBinId ?? ACTIVE,
    binStep: overrides.binStep ?? 100,
    halfWidthBins: overrides.halfWidthBins ?? 20,
    dipOffsetPct: overrides.dipOffsetPct ?? 0.03,
    maxBins: overrides.maxBins ?? 70,
    minBandBins: overrides.minBandBins ?? 60,
    isMajor: overrides.isMajor ?? false,
    enabled: overrides.enabled ?? true,
  });
  if (resolved === null) throw new Error("expected a resolved plan");
  return resolved;
}

describe("normalBelowSpotBidAskEnabled", () => {
  it("is opt-in only: disabled by default and for any value other than true", async () => {
    expect(normalBelowSpotBidAskEnabled({})).toBe(false);
    expect(normalBelowSpotBidAskEnabled({ NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED: "1" })).toBe(
      false,
    );
    expect(normalBelowSpotBidAskEnabled({ NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED: "TRUE" })).toBe(
      false,
    );
    expect(normalBelowSpotBidAskEnabled({ NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED: "true" })).toBe(
      true,
    );
  });
});

describe("resolveNormalBelowSpotBidAskPlan", () => {
  it("returns a below-spot quote-only BidAsk plan that satisfies forcedYSupport", async () => {
    const resolved = plan();
    expect(resolved.strategySpec).toBe("bidask");
    expect(resolved.forceSingleSided).toBe("y");
    expect(resolved.upperBinId).toBe(ACTIVE - MIN_ENTRY_EMPTY_BIN_MARGIN - resolved.dipOffsetBins);
    expect(resolved.upperBinId).toBeLessThanOrEqual(ACTIVE - 2);
    expect(resolved.lowerBinId).toBe(resolved.upperBinId - resolved.bandBins + 1);
    expect(resolved.lowerBinId).toBeLessThanOrEqual(resolved.upperBinId);
    // The REAL entry-range guard accepts the forced-Y shape with margin.
    expect(
      resolveEntryRangeSupport({
        activeBinId: ACTIVE,
        lowerBinId: resolved.lowerBinId,
        upperBinId: resolved.upperBinId,
        depositXAtomic: 0n,
        depositYAtomic: 1_000n,
        forcedSide: "y",
      }),
    ).toEqual({ ok: true, maxActiveBinSlippageBins: resolved.dipOffsetBins });
    // PR #887 funded-bounds accounting leaves the strictly-below band untouched.
    expect(
      await resolveFundedBinBounds(
        resolved.lowerBinId,
        resolved.upperBinId,
        ACTIVE,
        "single-sided-y",
        "y",
      ),
    ).toEqual({
      ok: true,
      lowerBinId: resolved.lowerBinId,
      upperBinId: resolved.upperBinId,
    });
    expect(normalBelowSpotBidAskReasonSuffix(resolved)).toContain("below-spot-bidask:y");
  });

  it("keeps the full-span width, floored at 60 bins, and clamps to maxBins - 1", async () => {
    // The live losing cohort was <60 bins: half=34 + 8% dip must keep 60.
    const live = plan({ halfWidthBins: 34, dipOffsetPct: 0.08, maxBins: 70 });
    expect(live.dipOffsetBins).toBe(8);
    expect(live.upperBinId).toBe(ACTIVE - 1 - 8);
    expect(live.bandBins).toBe(60);
    expect(live.lowerBinId).toBe(ACTIVE - 68);
    expect(live.upperBinId - live.lowerBinId + 1).toBe(60);
    expect(
      resolveEntryRangeSupport({
        activeBinId: ACTIVE,
        lowerBinId: live.lowerBinId,
        upperBinId: live.upperBinId,
        depositXAtomic: 0n,
        depositYAtomic: 1_000n,
        forcedSide: "y",
      }).ok,
    ).toBe(true);
    // Adaptive shrink cannot collapse depth: half=15 still floors at 60.
    const shrunk = plan({ halfWidthBins: 15, dipOffsetPct: 0.08, maxBins: 70 });
    expect(shrunk.bandBins).toBe(60);
    expect(shrunk.upperBinId).toBe(live.upperBinId);
    // A lower floor still preserves the full span rather than the old half width.
    const narrowFloor = plan({ halfWidthBins: 10, dipOffsetPct: 0.03, minBandBins: 10 });
    expect(narrowFloor.dipOffsetBins).toBe(3);
    expect(narrowFloor.bandBins).toBe(2 * 10 + 1 - 1 - 3);
    // Dip depth moves the whole band down; the floored width stays 60.
    const deep = plan({ dipOffsetPct: 0.1, halfWidthBins: 20, maxBins: 70 });
    const shallow = plan({ dipOffsetPct: 0.03, halfWidthBins: 20, maxBins: 70 });
    expect(deep.dipOffsetBins).toBeGreaterThan(shallow.dipOffsetBins);
    expect(deep.bandBins).toBe(60);
    expect(shallow.bandBins).toBe(60);
    expect(deep.lowerBinId).toBeLessThan(shallow.lowerBinId);
    expect(deep.upperBinId).toBeLessThan(shallow.upperBinId);
    // Width never exceeds maxBins - 1 (one Meteora position).
    const capped = plan({ halfWidthBins: 99, maxBins: 70 });
    expect(capped.bandBins).toBe(69);
    expect(capped.upperBinId - capped.lowerBinId + 1).toBe(69);
    // A caller max below the floor clips the floor to its own cap.
    const smallCap = plan({ maxBins: 20, minBandBins: 60 });
    expect(smallCap.bandBins).toBe(19);
    expect(smallCap.upperBinId - smallCap.lowerBinId + 1).toBe(19);
  });

  it("keeps the upper edge strictly below market for a zero dip and tiny bin steps", async () => {
    const flush = plan({ dipOffsetPct: 0, halfWidthBins: 20, maxBins: 70 });
    expect(flush.dipOffsetBins).toBe(1);
    expect(flush.upperBinId).toBe(ACTIVE - 2);
    expect(flush.bandBins).toBe(60);
    expect(flush.lowerBinId).toBe(flush.upperBinId - 60 + 1);
    for (const binStep of [1, 4, 100, 250]) {
      const p = plan({ binStep, dipOffsetPct: 0, halfWidthBins: 20 });
      expect(p.upperBinId).toBeLessThan(ACTIVE);
      expect(p.bandBins).toBeLessThanOrEqual(69);
      expect(p.lowerBinId).toBeLessThanOrEqual(p.upperBinId);
    }
  });

  it("keeps the forced-Y margin contract across a sweep of valid geometries", async () => {
    for (const binStep of [1, 4, 10, 25, 100, 200, 250]) {
      for (const dipOffsetPct of [0.001, 0.01, 0.03, 0.05, 0.12, 0.25]) {
        for (const halfWidthBins of [1, 5, 15, 25, 60, 120]) {
          for (const activeBinId of [-450, 0, 5_000]) {
            const resolved = resolveNormalBelowSpotBidAskPlan({
              activeBinId,
              binStep,
              halfWidthBins,
              dipOffsetPct,
              maxBins: 70,
              minBandBins: 60,
              isMajor: false,
              enabled: true,
            });
            if (resolved === null) continue;
            expect(resolved.upperBinId).toBeLessThanOrEqual(activeBinId - 2);
            expect(resolved.lowerBinId).toBeLessThanOrEqual(resolved.upperBinId);
            expect(resolved.bandBins).toBeLessThanOrEqual(69);
            expect(
              resolveEntryRangeSupport({
                activeBinId,
                lowerBinId: resolved.lowerBinId,
                upperBinId: resolved.upperBinId,
                depositXAtomic: 0n,
                depositYAtomic: 1_000n,
                forcedSide: "y",
              }).ok,
            ).toBe(true);
          }
        }
      }
    }
  });

  it("falls back to null for disabled, major, and invalid inputs", async () => {
    const base = {
      activeBinId: ACTIVE,
      binStep: 100,
      halfWidthBins: 20,
      dipOffsetPct: 0.03,
      maxBins: 70,
      minBandBins: 60,
      isMajor: false,
      enabled: true,
    };
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, enabled: false })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, isMajor: true })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, activeBinId: 5_000.5 })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, binStep: 0 })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, binStep: Number.NaN })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, halfWidthBins: 0 })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, dipOffsetPct: -0.01 })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, dipOffsetPct: 1 })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, maxBins: 1 })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, maxBins: 70.5 })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, minBandBins: 0 })).toBeNull();
    expect(resolveNormalBelowSpotBidAskPlan({ ...base, minBandBins: Number.NaN })).toBeNull();
  });
});

describe("normal below-spot BidAsk wiring", () => {
  it("resolveEntryGatePlan screens the explicit plan band, not the centered range", async () => {
    const resolved = plan();
    const decision: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.8,
      reasoning: "below-spot bidask",
      entryBelowSpotBidAsk: resolved,
      entryStrategySpec: "bidask",
      entrySingleSidedSide: "y",
    };
    const gatePlan = resolveEntryGatePlan({
      decision,
      pool: { activeBinId: ACTIVE, binStep: 100 },
      rangeHalfWidth: 20,
      runnerEntry: false,
      // SAFETY: resolveEntryGatePlan short-circuits on the explicit plan bounds
      // before consulting runner config or the strategy service.
      config: {} as never,
      // SAFETY: same explicit-plan short-circuit; the strategy stub is unused.
      strategy: {} as never,
    });
    expect(gatePlan.ok).toBe(true);
    if (!gatePlan.ok) return;
    expect(gatePlan.plan.explicitBounds).toBe(true);
    expect(gatePlan.plan.lowerBinId).toBe(resolved.lowerBinId);
    expect(gatePlan.plan.upperBinId).toBe(resolved.upperBinId);
    expect(gatePlan.plan.halfWidthBins).toBe((resolved.upperBinId - resolved.lowerBinId) / 2);
  });

  it("paper execution opens the explicit below-spot band as BidAsk single-sided-Y", async () => {
    const resolved = plan();
    const trackedPositions = new Map<string, PositionRecord>();
    const eventMetadata: Array<{
      readonly lowerBinId?: number;
      readonly upperBinId?: number;
      readonly depositMode?: string;
      readonly strategySpec?: string;
    }> = [];
    const db = {
      savePosition: () => Effect.void,
      savePositionEvent: (event: {
        metadata?: {
          readonly lowerBinId?: number;
          readonly upperBinId?: number;
          readonly depositMode?: string;
          readonly strategySpec?: string;
        };
      }) => {
        if (event.metadata !== undefined) eventMetadata.push(event.metadata);
        return Effect.void;
      },
    };
    // recommendBinRange must never be consulted when explicit plan bounds exist.
    const strategy: StrategyApi = {
      computeMetrics: () => {
        throw new Error("not used");
      },
      checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
      computeBinUtilization: () => 1,
      computeFeeIlRatio: () => 1,
      recommendBinRange: () => {
        throw new Error("centered range must not be used for a below-spot BidAsk plan");
      },
      passesPreFilter: () => true,
    };
    const decision: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.8,
      reasoning: "below-spot bidask paper",
      positionSizeUsd: 1_000,
      entryBelowSpotBidAsk: resolved,
      entryStrategySpec: "bidask",
      entrySingleSidedSide: "y",
    };
    const result = await Effect.runPromise(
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
        },
        decision,
        {
          activeBinId: ACTIVE,
          binStep: 100,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
      ),
    );
    expect(result.executed).toBe(true);
    const positions = [...trackedPositions.values()];
    expect(positions).toHaveLength(1);
    const pos = positions[0]!;
    expect(pos.lowerBinId).toBe(resolved.lowerBinId);
    expect(pos.upperBinId).toBe(resolved.upperBinId);
    expect(pos.entryDistribution).toBe("bidask");
    expect(pos.entryAmountXUsd).toBe(0);
    expect(pos.entryAmountYUsd).toBe(1_000);
    expect(eventMetadata[0]).toMatchObject({
      lowerBinId: resolved.lowerBinId,
      upperBinId: resolved.upperBinId,
      depositMode: "single-sided-y",
      strategySpec: "bidask",
    });
  });

  it("writes the pending ENTER intent before broadcast and clears it after save", async () => {
    const resolved = plan();
    const trackedPositions = new Map<string, PositionRecord>();
    const metadata = new Map<string, string>();
    let intentSeenDuringBroadcast = false;
    const adapter = makeAdapter(
      {},
      {
        hasWallet: () => true,
        getWalletAddress: () => "mock-wallet",
        getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
        enterPosition: (
          _pool,
          _lower,
          _upper,
          size,
          options?: {
            onPositionIntent?: (pubkey: string) => Effect.Effect<void, Error>;
          },
        ) =>
          Effect.gen(function* () {
            yield* options?.onPositionIntent?.("intent-pos-pubkey") ?? Effect.void;
            intentSeenDuringBroadcast = metadata.has(pendingEnterMetadataKey("intent-pos-pubkey"));
            return {
              positionPubKey: "intent-pos-pubkey",
              txSignature: "tx-intent",
              depositMode: "single-sided-y" as const,
              amountXUsd: 0,
              amountYUsd: size,
              entryOverheadUsd: 0,
            };
          }),
      },
    );
    const db = {
      savePosition: () => Effect.void,
      savePositionEvent: () => Effect.void,
      setMetadata: (key: string, value: string) =>
        Effect.sync(() => {
          metadata.set(key, value);
        }),
      getMetadata: (key: string) => Effect.succeed(metadata.get(key) ?? null),
    };
    const revenueConfigSvc: RevenueConfigApi = {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
    };
    const decision: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.8,
      reasoning: "below-spot bidask live",
      positionSizeUsd: 1_000,
      entryBelowSpotBidAsk: resolved,
      entryStrategySpec: "bidask",
      entrySingleSidedSide: "y",
    };
    const deps = {
      runnerSwapCostPct: 0,
      feeCaptureHarvestCostUsd: 0,
      rugExitLossPct: 0.5,
      rugTokenBlockMs: 604_800_000,
      stablecoinMints: new Set<string>(),
      harvestGate: TEST_HARVEST_GATE,
      adapter,
      // SAFETY: the explicit plan bounds short-circuit resolveEntryRangeForExecution,
      // so the strategy service is never consulted.
      strategy: {} as StrategyApi,
      // SAFETY: the fixture stubs every DbApi member the live ENTER touches.
      db: db as never,
      revenueConfigSvc,
      trackedPositions,
      entryPrep: { prepareEntryTokens: () => Effect.succeed(undefined) },
      solPriceUsd: 150,
      entryStrategySpec: "spot" as const,
    };
    const result = await Effect.runPromise(
      executeLive(deps, decision, {
        activeBinId: ACTIVE,
        binStep: 100,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        currentPrice: 150,
      }),
    );
    expect(result.executed).toBe(true);
    expect(intentSeenDuringBroadcast).toBe(true);
    expect(metadata.get(pendingEnterMetadataKey("intent-pos-pubkey"))).toBe("");
  });

  it("live execution submits the explicit below-spot band with BidAsk + forced single-sided-Y", async () => {
    const resolved = plan();
    const trackedPositions = new Map<string, PositionRecord>();
    let called: {
      lower: number;
      upper: number;
      options: { strategySpec?: string; forceSingleSided?: string } | undefined;
    } | null = null;
    const adapter = makeAdapter(
      {},
      {
        hasWallet: () => true,
        getWalletAddress: () => "mock-wallet",
        getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
        enterPosition: (
          _pool,
          lower,
          upper,
          size,
          options?: { strategySpec?: string; forceSingleSided?: string },
        ) => {
          called = { lower, upper, options };
          return Effect.succeed({
            positionPubKey: "live-bidask-pos",
            txSignature: "tx-bidask",
            depositMode: "single-sided-y" as const,
            amountXUsd: 0,
            amountYUsd: size,
            entryOverheadUsd: 0,
          });
        },
      },
    );
    const db = {
      savePosition: () => Effect.void,
      savePositionEvent: () => Effect.void,
      setMetadata: () => Effect.void,
      getMetadata: () => Effect.succeed(null),
    };
    const revenueConfigSvc: RevenueConfigApi = {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
    };
    let prepOnlySide: string | undefined;
    const decision: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.8,
      reasoning: "below-spot bidask live",
      positionSizeUsd: 1_000,
      entryBelowSpotBidAsk: resolved,
      entryStrategySpec: "bidask",
      entrySingleSidedSide: "y",
    };
    const deps = {
      runnerSwapCostPct: 0,
      feeCaptureHarvestCostUsd: 0,
      rugExitLossPct: 0.5,
      rugTokenBlockMs: 604_800_000,
      stablecoinMints: new Set<string>(),
      harvestGate: TEST_HARVEST_GATE,
      adapter,
      // SAFETY: the explicit plan bounds short-circuit resolveEntryRangeForExecution,
      // so the strategy service is never consulted.
      strategy: {} as StrategyApi,
      // SAFETY: the fixture stubs every DbApi member the live ENTER touches.
      db: db as never,
      revenueConfigSvc,
      trackedPositions,
      entryPrep: {
        prepareEntryTokens: (_pool: string, _size: number, opts?: { onlySide?: string }) => {
          prepOnlySide = opts?.onlySide;
          return Effect.succeed(undefined);
        },
      },
      solPriceUsd: 150,
      entryStrategySpec: "spot" as const,
    };
    const result = await Effect.runPromise(
      executeLive(deps, decision, {
        activeBinId: ACTIVE,
        binStep: 100,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        currentPrice: 150,
      }),
    );
    expect(result.executed).toBe(true);
    expect(called).toEqual({
      lower: resolved.lowerBinId,
      upper: resolved.upperBinId,
      options: {
        strategySpec: "bidask",
        forceSingleSided: "y",
        onPositionIntent: expect.any(Function),
      },
    });
    expect(prepOnlySide).toBe("y");
    const pos = trackedPositions.get("live-bidask-pos")!;
    expect(pos.lowerBinId).toBe(resolved.lowerBinId);
    expect(pos.upperBinId).toBe(resolved.upperBinId);
    expect(pos.entryDistribution).toBe("bidask");
    expect(pos.entryAmountXUsd).toBe(0);
    expect(pos.entryAmountYUsd).toBe(1_000);
  });
});
