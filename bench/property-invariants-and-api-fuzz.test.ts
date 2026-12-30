import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import {
  evaluateRiskReplay as evaluateRisk,
  type RiskConfig,
} from "../scripts/blood/oracle-replay-risk.js";
import { replayEvaluatePerPoolAllocation as evaluatePerPoolAllocation } from "../scripts/blood/oracle-replay-wallet-reserve.js";
import { liveCloseCostsUsd } from "../engine/fee-capture.js";
import { parseMeteoraPoolStats } from "../engine/meteora-datapi-service.js";
import {
  parseDexscreenerPoolStats,
  parseDexscreenerTokenPrices,
} from "../engine/dexscreener-service.js";
import { parseGeckoPoolStats } from "../engine/gecko-terminal-service.js";
import {
  clearTokenRiskCache,
  consultTokenRisks,
  parseTokenRiskEntry,
} from "../engine/token-risk-service.js";
import { parsePythPriceUpdate } from "../engine/pyth-price-service.js";
import { fetchEnhancedTransactions } from "../engine/helius-transactions.js";
import {
  parseDexscreenerPairsMetadata,
  parseRaydiumPool,
  parseRaydiumPoolIdsResponse,
  parseRaydiumPoolListResponse,
} from "../engine/raydium-market-service.js";
import { parseOrcaPool, parseOrcaPoolListResponse } from "../engine/venues/orca-readonly.js";
import { parseDexPairsForOrca } from "../engine/orca-market-service.js";
import { parseOpenPortfolioPage, parseOpenPosition } from "../engine/datapi-position-service.js";
import type { AgentDecision, Position } from "../engine/types.js";
import type { AdapterApi, DbApi } from "../engine/services.js";
import { USDC_MINT } from "../engine/constants.js";
import { asOwner, makeDb as makeHelperDb, makePosition } from "./helpers.js";

const POOL = "TestPool111111111111111111111111111111111111";
const SIGNATURE =
  "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";

// ─── Settlement proceeds composition property ────────────────────────────────

interface SettlementScenario {
  readonly depositedUsd: number;
  readonly directLegUsd: number | null;
  readonly closeSolUsd: number | null;
  readonly overheadUsd: number | null;
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
  readonly closeTxCostUsd: number;
  readonly claimTxCostUsd: number;
  readonly jobs: ReadonlyArray<{ readonly outputUsd: number; readonly executionCostUsd: number }>;
}

const nonNegativeUsd = (max = 10_000) => fc.double({ min: 0, max, noNaN: true });

function settlementProceeds(scenario: SettlementScenario): number {
  const direct = scenario.directLegUsd !== null ? scenario.directLegUsd : scenario.closeSolUsd;
  const jobOutputs = scenario.jobs.reduce((sum, job) => sum + job.outputUsd, 0);
  return (direct ?? 0) + jobOutputs;
}

function settlementIsFullyPriced(scenario: SettlementScenario): boolean {
  const direct = scenario.directLegUsd !== null ? scenario.directLegUsd : scenario.closeSolUsd;
  const overhead = scenario.overheadUsd ?? 0;
  const measuredOverhead = overhead > 0;
  const allJobsPriced = scenario.jobs.every((job) => job.outputUsd > 0);
  const jobExecCosts = scenario.jobs.reduce((sum, job) => sum + job.executionCostUsd, 0);
  const overheadCovered = overhead === 0 || settlementProceeds(scenario) + jobExecCosts >= overhead;
  return direct !== null && allJobsPriced && overheadCovered && measuredOverhead;
}

function expectedSettlementPnl(scenario: SettlementScenario): number | null {
  if (!settlementIsFullyPriced(scenario)) return null;
  const closeCosts = liveCloseCostsUsd({
    positionSizeUsd: scenario.depositedUsd,
    ageDays: 1,
    swapCostPct: 0,
    harvestCostUsd: scenario.claimTxCostUsd,
    txCostUsd: scenario.closeTxCostUsd,
  });
  return (
    settlementProceeds(scenario) +
    scenario.priorFeesUsd +
    scenario.priorRewardsUsd -
    scenario.depositedUsd -
    closeCosts -
    (scenario.overheadUsd ?? 0)
  );
}

const settlementScenarioArb: fc.Arbitrary<SettlementScenario> = fc.record({
  depositedUsd: fc.double({ min: 1, max: 10_000, noNaN: true }),
  directLegUsd: fc.option(nonNegativeUsd(), { nil: null }),
  closeSolUsd: fc.option(nonNegativeUsd(), { nil: null }),
  overheadUsd: fc.option(fc.double({ min: 0, max: 100, noNaN: true }), { nil: null }),
  priorFeesUsd: nonNegativeUsd(1_000),
  priorRewardsUsd: nonNegativeUsd(1_000),
  closeTxCostUsd: fc.double({ min: 0, max: 5, noNaN: true }),
  claimTxCostUsd: fc.double({ min: 0, max: 5, noNaN: true }),
  jobs: fc.array(
    fc.record({
      outputUsd: nonNegativeUsd(),
      executionCostUsd: fc.double({ min: 0, max: 100, noNaN: true }),
    }),
    { minLength: 1, maxLength: 3 },
  ),
});

describe("property: settlement proceeds composition (both-legs-or-NULL, no double count)", () => {
  it("realized === directLeg + jobOutputs + priorFees + rewards − deposit − overhead − closeCosts, or NULL", async () => {
    await fc.assert(
      fc.property(settlementScenarioArb, (scenario) => {
        const now = 86_400_000;
        const position = makePosition({
          positionId: "pos-property",
          poolAddress: POOL,
          positionPubKey: "pubkey-property",
          depositedUsd: scenario.depositedUsd,
          cumulativeFeesClaimedUsd: scenario.priorFeesUsd,
          cumulativeRewardsClaimedUsd: scenario.priorRewardsUsd,
          realizedPnlUsd: null,
          realizedPnlSol: null,
          entryOverheadUsd: scenario.overheadUsd,
          entrySolPriceUsd: 100,
          settlementDirectLegProceedsUsd: scenario.directLegUsd,
          settlementCloseSolProceedsUsd: scenario.closeSolUsd,
          timestamp: 0,
          entrySignalSnapshotId: null,
        });
        const jobs = scenario.jobs.map((job, index) => ({
          id: `job-${index}`,
          walletAddress: "wallet-property",
          agentInstanceId: "primary",
          positionId: position.positionId,
          poolAddress: POOL,
          tokenMint: `MintProperty${index}`,
          amountAtomic: "1000000",
          destinationAsset: "SOL" as const,
          status: "confirmed" as const,
          attempts: 1,
          nextRetryAt: null,
          txSignature: `sig-${index}`,
          confirmedOutputAtomic: "1",
          outputUsd: job.outputUsd,
          executionCostUsd: job.executionCostUsd,
          finalizedAt: null,
          realizedPnlUsd: null,
          expiresAt: now + 1_000,
          error: null,
          createdAt: 0,
          updatedAt: 0,
        }));
        let finalizedPnl: number | null = null;
        let finalizeCalls = 0;
        const db = makeHelperDb({
          saveSettlementJob: () => Effect.void,
          listSettlementJobs: () => Effect.succeed(jobs),
          getPosition: () => Effect.succeed(position),
          getPositionEventsByPosition: () => Effect.succeed([]),
          finalizeSettlementGroup: (input) =>
            Effect.sync(() => {
              finalizeCalls += 1;
              finalizedPnl = input.realizedPnlUsd;
            }),
        });
        Effect.runSync(
          processSettlementJobs({
            adapter: asOwner<AdapterApi>({}),
            db: asOwner<DbApi>(db),
            jobs,
            mode: "live",
            now,
            maxSwapSlippageBps: 50,
            liveCloseTxCostUsd: scenario.closeTxCostUsd,
            liveClaimTxCostUsd: scenario.claimTxCostUsd,
            solPriceUsd: 100,
          }),
        );
        expect(finalizeCalls).toBe(1);

        const expected = expectedSettlementPnl(scenario);
        if (expected === null) {
          expect(finalizedPnl).toBeNull();
        } else {
          expect(finalizedPnl).not.toBeNull();
          expect(finalizedPnl!).toBeCloseTo(expected, 5);
        }
      }),
      { numRuns: 120 },
    );
  });

  it("nulls a zero-output leg and an unpriced direct leg even when the other legs are priced", () => {
    const run = (directLegUsd: number | null, outputUsd: number): number | null => {
      const position = makePosition({
        positionId: "p",
        poolAddress: POOL,
        positionPubKey: "pub",
        depositedUsd: 100,
        entryOverheadUsd: 2,
        realizedPnlUsd: null,
        settlementDirectLegProceedsUsd: directLegUsd,
        settlementCloseSolProceedsUsd: null,
      });
      const job = {
        id: "j",
        walletAddress: "w",
        agentInstanceId: "primary",
        positionId: "p",
        poolAddress: POOL,
        tokenMint: "mint",
        amountAtomic: "1000000",
        destinationAsset: "SOL" as const,
        status: "confirmed" as const,
        attempts: 1,
        nextRetryAt: null,
        txSignature: "sig",
        confirmedOutputAtomic: "1",
        outputUsd,
        executionCostUsd: 0,
        finalizedAt: null,
        realizedPnlUsd: null,
        expiresAt: 2_000,
        error: null,
        createdAt: 0,
        updatedAt: 1,
      };
      let captured: number | null | undefined;
      Effect.runSync(
        processSettlementJobs({
          adapter: asOwner<AdapterApi>({}),
          db: asOwner<DbApi>(
            makeHelperDb({
              saveSettlementJob: () => Effect.void,
              listSettlementJobs: () => Effect.succeed([job]),
              getPosition: () => Effect.succeed(position),
              getPositionEventsByPosition: () => Effect.succeed([]),
              finalizeSettlementGroup: (input) =>
                Effect.sync(() => {
                  captured = input.realizedPnlUsd;
                }),
            }),
          ),
          jobs: [job],
          mode: "live",
          now: 1_000,
          maxSwapSlippageBps: 50,
        }),
      );
      return captured ?? null;
    };
    expect(run(50, 0)).toBeNull();
    expect(run(null, 50)).toBeNull();
    expect(run(50, 50)).toBeCloseTo(-2, 6);
  });
});

// ─── Risk gate ordering, monotonicity, and cap invariants ─────────────────────

function riskPosition(
  id: string,
  poolAddress: string,
  depositedUsd: number,
  currentValueUsd: number,
): Position {
  return {
    id,
    poolAddress,
    poolName: "Test",
    lowerBinId: 4990,
    upperBinId: 5010,
    liquidityShares: 1n,
    depositedUsd,
    currentValueUsd,
    unrealizedPnlUsd: currentValueUsd - depositedUsd,
    feesEarnedUsd: 0,
    openedAt: 0,
  };
}

const riskPositionArb = fc.record({
  samePool: fc.boolean(),
  depositedUsd: fc.double({ min: 1, max: 5_000, noNaN: true }),
  currentValueUsd: fc.double({ min: 0, max: 5_000, noNaN: true }),
  id: fc.constantFrom("pos-a", "pos-b", "pos-c"),
});

interface RiskScenarioInput {
  readonly threshold: number;
  readonly maxPerPoolAllocationPct: number;
  readonly maxPositionsPerPool: number;
  readonly entryFloorUsd: number;
  readonly action: AgentDecision["action"];
  readonly confidence: number;
  readonly sizeUsd: number;
  readonly portfolioValueUsd: number;
  readonly recentPnlUsd: number;
  readonly rollingRealizedPnlHalted: boolean;
  readonly positions: ReadonlyArray<{
    readonly samePool: boolean;
    readonly depositedUsd: number;
    readonly currentValueUsd: number;
    readonly id: string;
  }>;
}

const riskScenarioArb: fc.Arbitrary<RiskScenarioInput> = fc.record({
  threshold: fc.double({ min: 0.05, max: 0.95, noNaN: true }),
  maxPerPoolAllocationPct: fc.double({ min: 0, max: 1, noNaN: true }),
  maxPositionsPerPool: fc.integer({ min: 1, max: 3 }),
  entryFloorUsd: fc.double({ min: 0, max: 50, noNaN: true }),
  action: fc.constantFrom<AgentDecision["action"]>("ENTER", "HOLD", "REBALANCE", "EXIT"),
  confidence: fc.double({ min: 0, max: 1, noNaN: true }),
  sizeUsd: fc.double({ min: 0, max: 1e5, noNaN: true }),
  portfolioValueUsd: fc.double({ min: 0, max: 1e6, noNaN: true }),
  recentPnlUsd: fc.double({ min: -1e6, max: 1e6, noNaN: true }),
  rollingRealizedPnlHalted: fc.boolean(),
  positions: fc.array(riskPositionArb, { maxLength: 3 }),
});

function buildRiskScenario(scenario: RiskScenarioInput) {
  const positions = scenario.positions.map((p, index) =>
    riskPosition(
      `p-${index}`,
      p.samePool ? POOL : `OtherPool${index}`,
      p.depositedUsd,
      p.currentValueUsd,
    ),
  );
  const config: RiskConfig = {
    confidenceThreshold: scenario.threshold,
    maxRebalanceRangeBins: 50,
    stopLossPct: 0.15,
    maxPerPoolAllocationPct: scenario.maxPerPoolAllocationPct,
    maxPositionsPerPool: scenario.maxPositionsPerPool,
    entrySizeFloorUsd: scenario.entryFloorUsd,
  };
  const decision: AgentDecision = {
    action: scenario.action,
    poolAddress: POOL,
    confidence: scenario.confidence,
    reasoning: "property",
    ...(scenario.action === "ENTER" && { positionSizeUsd: scenario.sizeUsd }),
    ...(scenario.action === "REBALANCE" && {
      rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5010, slippageBps: 50 },
    }),
  };
  const ctx = {
    openPositions: positions,
    portfolioValueUsd: scenario.portfolioValueUsd,
    recentPnlUsd: scenario.recentPnlUsd,
    poolAddress: POOL,
    rollingRealizedPnlHalted: scenario.rollingRealizedPnlHalted,
  };
  return { config, decision, ctx, positions };
}

describe("property: risk gates — ordering, monotonicity, and sizing caps", () => {
  it("EXIT is always approved; confidence is ordered before every other gate and monotonic", async () => {
    await fc.assert(
      fc.property(riskScenarioArb, (scenario) => {
        const { config, decision, ctx } = buildRiskScenario(scenario);
        const result = evaluateRisk(config, decision, ctx);
        if (decision.action === "EXIT") {
          expect(result.approved).toBe(true);
          expect(result.reason).toContain("capital protection");
          return;
        }
        if (decision.confidence < config.confidenceThreshold) {
          expect(result.approved).toBe(false);
          expect(result.reason).toContain("Confidence");
          return;
        }
        if (decision.action === "ENTER" && ctx.rollingRealizedPnlHalted) {
          expect(result.approved).toBe(false);
          expect(result.reason).toContain("[rolling-pnl-halt]");
        }
        if (result.approved) {
          expect(decision.confidence).toBeGreaterThanOrEqual(config.confidenceThreshold);
          if (decision.action === "ENTER") {
            expect(decision.positionSizeUsd).toBeGreaterThanOrEqual(scenario.entryFloorUsd);
            const poolCount = ctx.openPositions.filter((p) => p.poolAddress === POOL).length;
            expect(poolCount).toBeLessThan(config.maxPositionsPerPool);
            const exposure = ctx.openPositions
              .filter((p) => p.poolAddress === POOL)
              .reduce((sum, p) => sum + p.currentValueUsd, 0);
            const headroom = Math.max(
              ctx.portfolioValueUsd * config.maxPerPoolAllocationPct - exposure,
              0,
            );
            const effectiveSize = result.adjustedSizeUsd ?? decision.positionSizeUsd ?? 0;
            expect(effectiveSize).toBeLessThanOrEqual(headroom + 1e-6);
            expect(effectiveSize).toBeGreaterThanOrEqual(config.entrySizeFloorUsd ?? 10);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it("raising confidence never flips approved to rejected (all else equal)", async () => {
    await fc.assert(
      fc.property(riskScenarioArb, (scenario) => {
        const { config, decision, ctx } = buildRiskScenario(scenario);
        const lo = Math.min(scenario.confidence, Math.max(scenario.confidence - 0.3, 0));
        const hi = Math.min(1, Math.max(scenario.confidence, lo));
        const decisionLo = { ...decision, confidence: lo };
        const decisionHi = { ...decision, confidence: hi };
        const rLo = evaluateRisk(config, decisionLo, ctx);
        const rHi = evaluateRisk(config, decisionHi, ctx);
        if (rLo.approved) expect(rHi.approved).toBe(true);
      }),
      { numRuns: 150 },
    );
  });

  it("evaluatePerPoolAllocation never approves beyond per-pool exposure, position, or deposit caps", async () => {
    const allocScenarioArb = fc.record({
      portfolioValueUsd: fc.double({ min: 0, max: 1e6, noNaN: true }),
      maxPerPoolAllocationPct: fc.double({ min: 0, max: 1, noNaN: true }),
      maxOpenPositions: fc.integer({ min: 1, max: 5 }),
      maxPositionsPerPool: fc.integer({ min: 1, max: 3 }),
      proposedDepositUsd: fc.double({ min: 0, max: 1e5, noNaN: true }),
      positions: fc.array(
        fc.record({
          samePool: fc.boolean(),
          currentValueUsd: nonNegativeUsd(1e5),
        }),
        { maxLength: 4 },
      ),
    });
    await fc.assert(
      fc.property(allocScenarioArb, (scenario) => {
        const openPositions = scenario.positions.map((p, index) =>
          riskPosition(
            `alloc-${index}`,
            p.samePool ? POOL : `Other${index}`,
            p.currentValueUsd,
            p.currentValueUsd,
          ),
        );
        const result = evaluatePerPoolAllocation({
          portfolioValueUsd: scenario.portfolioValueUsd,
          maxPerPoolAllocationPct: scenario.maxPerPoolAllocationPct,
          maxOpenPositions: scenario.maxOpenPositions,
          maxPositionsPerPool: scenario.maxPositionsPerPool,
          poolAddress: POOL,
          proposedDepositUsd: scenario.proposedDepositUsd,
          openPositions,
        });
        if (!result.approved) return;
        const poolPositions = openPositions.filter((p) => p.poolAddress === POOL);
        const exposure = poolPositions.reduce((sum, p) => sum + p.currentValueUsd, 0);
        const headroom = Math.max(
          scenario.portfolioValueUsd * scenario.maxPerPoolAllocationPct - exposure,
          0,
        );
        expect(result.adjustedDepositUsd).toBeLessThanOrEqual(scenario.proposedDepositUsd + 1e-6);
        expect(result.adjustedDepositUsd).toBeLessThanOrEqual(headroom + 1e-6);
        expect(poolPositions.length).toBeLessThan(scenario.maxPositionsPerPool);
        expect(openPositions.length).toBeLessThan(scenario.maxOpenPositions);
      }),
      { numRuns: 150 },
    );
  });
});

// ─── External API parser fuzzing ──────────────────────────────────────────────

const weirdScalar = fc.oneof(
  fc.constantFrom(
    undefined,
    null,
    true,
    false,
    -1,
    0,
    1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "",
    "NaN",
    "0",
    "-5",
    "<html>502 Bad Gateway</html>",
  ),
  fc.string({ maxLength: 40 }),
  fc.double({ noNaN: false }),
  fc.constantFrom([], {}),
);

const weirdPayload = fc.oneof(
  fc.jsonValue({ maxDepth: 4 }),
  fc.string({ maxLength: 120 }),
  fc.constantFrom(
    null,
    undefined,
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "<html><body>502 Bad Gateway</body></html>",
    "{}",
    "[]",
  ),
  fc.record({
    address: weirdScalar,
    token_x: weirdScalar,
    token_y: weirdScalar,
    tvl: weirdScalar,
    volume: weirdScalar,
    fees: weirdScalar,
    day: weirdScalar,
    mintA: weirdScalar,
    mintB: weirdScalar,
    data: weirdScalar,
    pairs: weirdScalar,
    parsed: weirdScalar,
    attributes: weirdScalar,
    stats: weirdScalar,
    pools: weirdScalar,
  }),
);

const weirdBody = fc.oneof(
  fc.string({ maxLength: 120 }),
  weirdPayload.map((payload) => JSON.stringify(payload) ?? ""),
);

function assertFiniteOrNull(value: number | null | undefined): void {
  if (value === null || value === undefined) return;
  expect(Number.isFinite(value)).toBe(true);
}

function assertPositiveFiniteOrNull(value: number | null | undefined): void {
  if (value === null || value === undefined) return;
  expect(Number.isFinite(value) && value > 0).toBe(true);
}

function assertMeteoraContract<T>(payload: T): void {
  const meteora = parseMeteoraPoolStats(payload);
  if (meteora === null) return;
  expect(meteora.address).toBeTypeOf("string");
  for (const value of [
    meteora.tvlUsd,
    meteora.volume24hUsd,
    meteora.fees24hUsd,
    meteora.apr,
    meteora.apy,
    meteora.currentPrice,
  ]) {
    expect(Number.isFinite(value)).toBe(true);
  }
  for (const value of [
    meteora.feeTvlRatio1h,
    meteora.feeTvlRatio12h,
    meteora.feeTvlRatio24h,
    meteora.dynamicFeePct,
    meteora.baseFeePct,
    meteora.tokenXPriceUsd,
    meteora.tokenYPriceUsd,
  ]) {
    assertFiniteOrNull(value);
  }
  expect([true, false, null]).toContain(meteora.isBlacklisted);
}

function assertDexContract<T>(payload: T): void {
  const dex = parseDexscreenerPoolStats(payload, 0.003);
  if (dex !== null) {
    expect(Number.isFinite(dex.volume24hUsd) && dex.volume24hUsd > 0).toBe(true);
    expect(Number.isFinite(dex.fees24hUsd) && dex.fees24hUsd >= 0).toBe(true);
    assertPositiveFiniteOrNull(dex.tvlUsd);
    assertPositiveFiniteOrNull(dex.basePriceUsd);
    assertPositiveFiniteOrNull(dex.quotePriceUsd);
  }
  for (const [mint, price] of parseDexscreenerTokenPrices(payload, [USDC_MINT])) {
    expect(mint).toBe(USDC_MINT);
    expect(Number.isFinite(price) && price > 0).toBe(true);
  }
}

function assertGeckoContract<T>(payload: T): void {
  const gecko = parseGeckoPoolStats(payload, 0.003);
  if (gecko === null) return;
  expect(Number.isFinite(gecko.volume24hUsd) && gecko.volume24hUsd > 0).toBe(true);
  expect(Number.isFinite(gecko.fees24hUsd) && gecko.fees24hUsd >= 0).toBe(true);
  assertPositiveFiniteOrNull(gecko.tvlUsd);
  assertPositiveFiniteOrNull(gecko.basePriceUsd);
  assertPositiveFiniteOrNull(gecko.quotePriceUsd);
}

function assertTokenRiskContract<T>(payload: T): void {
  const risk = parseTokenRiskEntry(payload);
  if (risk === null) return;
  expect(risk.mint.length).toBeGreaterThan(0);
  expect([true, false, null]).toContain(risk.signal.isVerified);
  expect(risk.signal.isSus).toBeTypeOf("boolean");
  expect(risk.signal.freezeAuthorityPresent).toBeTypeOf("boolean");
  expect(risk.signal.mintAuthorityPresent).toBeTypeOf("boolean");
  assertFiniteOrNull(risk.signal.organicScore);
  expect([null, "high", "medium", "low"]).toContain(risk.signal.organicScoreLabel);
}

function assertPythContract<T>(payload: T): void {
  const pyth = parsePythPriceUpdate(payload, 60_000, 1_787_000_000_000);
  expect(["ok", "stale", "malformed"]).toContain(pyth.kind);
  if (pyth.kind === "ok") {
    expect(Number.isFinite(pyth.point.priceUsd) && pyth.point.priceUsd > 0).toBe(true);
    expect(Number.isFinite(pyth.point.publishTimeMs)).toBe(true);
    expect(pyth.point.feedId).toBeTypeOf("string");
  } else if (pyth.kind === "stale") {
    expect(Number.isFinite(pyth.publishTimeMs)).toBe(true);
  }
}

function assertRaydiumContract<T>(payload: T): void {
  const raydium = parseRaydiumPool(payload, 1_787_000_000_000);
  if (raydium !== null) {
    expect(Number.isFinite(raydium.tvlUsd) && raydium.tvlUsd >= 0).toBe(true);
    assertFiniteOrNull(raydium.volume24hUsd);
    assertFiniteOrNull(raydium.fees24hUsd);
    assertFiniteOrNull(raydium.feeAprPct);
    assertFiniteOrNull(raydium.aprPct);
    assertPositiveFiniteOrNull(raydium.priceNative);
    assertFiniteOrNull(raydium.poolAgeHours);
  }
  for (const parsedList of [
    parseRaydiumPoolIdsResponse(payload, 1_787_000_000_000),
    parseRaydiumPoolListResponse(payload, 1_787_000_000_000),
  ]) {
    if (parsedList !== null) expect(Array.isArray(parsedList)).toBe(true);
  }
  for (const meta of parseDexscreenerPairsMetadata(payload).values()) {
    expect(meta.poolAddress.length).toBeGreaterThan(0);
    assertPositiveFiniteOrNull(meta.pairCreatedAtMs);
    assertPositiveFiniteOrNull(meta.priceUsd);
    assertPositiveFiniteOrNull(meta.priceNative);
  }
}

function assertOrcaContract<T>(payload: T): void {
  const orca = parseOrcaPool(payload);
  if (orca !== null) {
    expect(orca.venue).toBe("orca-whirlpool");
    assertFiniteOrNull(orca.tvlUsd);
    assertFiniteOrNull(orca.volume24hUsd);
    assertFiniteOrNull(orca.fees24hUsd);
    assertFiniteOrNull(orca.aprPct);
    expect(["ticks", "constant-product", "unknown"]).toContain(orca.liquidity.kind);
    for (const token of [orca.tokenX, orca.tokenY]) {
      if (token.decimals !== null) {
        expect(Number.isInteger(token.decimals) && token.decimals >= 0).toBe(true);
      }
      assertPositiveFiniteOrNull(token.priceUsd);
    }
  }
  const orcaList = parseOrcaPoolListResponse(payload);
  if (orcaList !== null) expect(Array.isArray(orcaList)).toBe(true);
  for (const meta of parseDexPairsForOrca(payload).values()) {
    assertPositiveFiniteOrNull(meta.pairCreatedAtMs);
    assertPositiveFiniteOrNull(meta.priceUsd);
    assertPositiveFiniteOrNull(meta.priceNativeDex);
  }
}

function assertOpenPositionContract<T>(payload: T): void {
  const openPosition = parseOpenPosition(payload);
  if (openPosition !== null) {
    expect(openPosition.poolAddress.length).toBeGreaterThan(0);
    expect(openPosition.positionId.length).toBeGreaterThan(0);
    for (const value of [
      openPosition.lowerBin,
      openPosition.upperBin,
      openPosition.currentBin,
      openPosition.depositedUsd,
      openPosition.valueUsd,
      openPosition.pnlUsd,
      openPosition.createdAt,
    ]) {
      assertFiniteOrNull(value);
    }
  }
  const portfolioPage = parseOpenPortfolioPage(payload);
  expect(Array.isArray(portfolioPage.positions)).toBe(true);
  expect(portfolioPage.hasNext).toBeTypeOf("boolean");
  assertFiniteOrNull(portfolioPage.totalCount);
}

describe("property: external API parsers fail closed on arbitrary/malformed payloads", () => {
  it("never throws and never fabricates non-finite or out-of-contract values across all parsers", async () => {
    await fc.assert(
      fc.property(weirdPayload, (payload) => {
        assertMeteoraContract(payload);
        assertDexContract(payload);
        assertGeckoContract(payload);
        assertTokenRiskContract(payload);
        assertPythContract(payload);
        assertRaydiumContract(payload);
        assertOrcaContract(payload);
        assertOpenPositionContract(payload);
      }),
      { numRuns: 150 },
    );
  });

  it("async fetch/parse boundaries fail closed on malformed HTTP bodies without uncaught non-Error throws", async () => {
    await fc.assert(
      fc.asyncProperty(weirdBody, async (responseBody) => {
        const makeResponse = () => new Response(responseBody, { status: 200 });

        clearTokenRiskCache();
        const risks = await consultTokenRisks(
          [USDC_MINT],
          { jupiterTokenRiskEnabled: true, jupiterTokenRiskCacheTtlMin: 30 },
          { fetchImpl: async () => makeResponse() },
        );
        expect(risks).toBeInstanceOf(Map);
        for (const signal of risks.values()) {
          expect(signal.isSus).toBeTypeOf("boolean");
          expect([true, false, null]).toContain(signal.isVerified);
        }

        let rows: Awaited<ReturnType<typeof fetchEnhancedTransactions>> = [];
        let requestFailed = false;
        try {
          rows = await fetchEnhancedTransactions({
            enhancedHost: "api-mainnet.helius-rpc.com",
            apiKey: "fuzz-key",
            signatures: [SIGNATURE],
            fetchImpl: async () => makeResponse(),
          });
        } catch (error) {
          requestFailed = true;
          expect(error).toBeInstanceOf(Error);
        }
        if (requestFailed) return;
        expect(Array.isArray(rows)).toBe(true);
        for (const row of rows) {
          expect(row.signature).toBeTypeOf("string");
          expect(Number.isFinite(row.timestampMs)).toBe(true);
          expect(row.feeLamports).toBeTypeOf("bigint");
          for (const transfer of row.nativeTransfers) {
            expect(transfer.amountLamports).toBeTypeOf("bigint");
          }
          for (const transfer of row.tokenTransfers) {
            expect(transfer.amountAtomic).toBeTypeOf("bigint");
            expect(Number.isInteger(transfer.decimals)).toBe(true);
          }
        }
      }),
      { numRuns: 40 },
    );
  });
});
