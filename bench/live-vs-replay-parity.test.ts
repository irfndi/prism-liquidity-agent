/**
 * Live-vs-replay parity harness (Phase 3 god-file modularization).
 *
 * Drives the extracted live scan kernel (`program` -> `engine/cycle/live-evaluate-pool.ts`)
 * and the shared replay kernel (`engine/cycle/evaluate-pool.ts`) over the SAME
 * synthetic pool/position scenarios and asserts they reach the same verdicts.
 *
 * Live-vs-replay divergences are classified, not ignored:
 *   - `rebalance-lane`: the replay kernel models ENTER/EXIT/HOLD only; live
 *     REBALANCE is a live-only action today (documented ADR divergence).
 *   - `safety-screen-prefilter`: live pre-ENTER safety screening (blacklist /
 *     freeze / token-risk) runs upstream of the replay kernel; replay drivers
 *     apply safety before calling `evaluateReplayPool`.
 * The divergence list is frozen below and asserted exactly, so a new silent
 * divergence fails the suite instead of slipping through.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { evaluateReplayPool, type ReplayEvaluationInput } from "../engine/cycle/evaluate-pool.js";
import { decidePool, evaluateEnterCandidateVerdict } from "../engine/cycle/decide-pool.js";
import {
  buildQuantizedAccountFacts,
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
  buildQuantizedPositionFacts,
  type QuantizedPoolContext,
} from "../engine/cycle/quantized-pool-context.js";
import { AuditService, DbService } from "../engine/services.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { PoolMetrics, PoolState } from "../engine/types.js";
import { DLMMStrategy } from "../engine/strategy-service.js";
import { enrichPoolWithDatapi } from "../engine/meteora-datapi-service.js";
import {
  asOwner,
  makeAdapter,
  makeBinArray,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "PoolParity111111111111111111111111111111111111";
const SOL_MINT = "So11111111111111111111111111111111111111112";

/**
 * Frozen, classified live-only divergences. Each key names a scenario that
 * intentionally differs between live and replay; adding a new key requires
 * an explicit review of the divergence taxonomy in the modularization ADR.
 */
const CLASSIFIED_LIVE_ONLY_DIVERGENCES = new Map<string, string>([
  [
    "rebalance-lane",
    "replay kernel models ENTER/EXIT/HOLD only; live REBALANCE is live-only (Phase 3 ADR divergence)",
  ],
  [
    "safety-screen-prefilter",
    "live safety screening (blacklist/freeze/token-risk) runs upstream of the replay kernel",
  ],
]);

type Verdict = "ENTER" | "EXIT" | "HOLD" | "REBALANCE" | "REJECT_ENTER";

interface LiveOutcome {
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly open: ReadonlyArray<PositionRecord>;
}

/** The single scenario pool both the live cycle and replay metrics derive from. */
function scenarioPool(overrides: Partial<PoolState> = {}): PoolState {
  return makePool({
    address: POOL,
    tvlUsd: 200_000,
    volume24hUsd: 120_000,
    fees24hUsd: 1_200,
    ...overrides,
  });
}

/**
 * Replay metrics scored through the production enrichment + strategy path from
 * the SAME pool/bins scenario the live cycle reads — no hand-written auth or
 * utilization values that could pass without same-input parity.
 */
function scenarioReplayMetrics(overrides: Partial<PoolState> = {}): PoolMetrics {
  const pool = scenarioPool(overrides);
  const enriched = enrichPoolWithDatapi(
    pool,
    makeDatapiStats({
      address: POOL,
      tvlUsd: pool.tvlUsd,
      volume24hUsd: pool.volume24hUsd,
      fees24hUsd: pool.fees24hUsd,
    }),
  );
  return DLMMStrategy.computeMetrics(enriched, makeBinArray(pool.activeBinId), 0);
}

async function runLiveCycle(opts: {
  readonly config?: Partial<AppConfig>;
  readonly poolOverrides?: Partial<PoolState>;
  readonly datapiOverrides?: Parameters<typeof makeDatapiStats>[0];
  readonly position?: Partial<PositionRecord> | null;
  readonly adapterOverrides?: Parameters<typeof makeAdapter>[1];
}): Promise<LiveOutcome> {
  const pool = scenarioPool(opts.poolOverrides);
  const adapter = makeAdapter({ [POOL]: pool }, opts.adapterOverrides);
  const layer = makeTestLayer({
    adapter,
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tvlUsd: pool.tvlUsd,
            volume24hUsd: pool.volume24hUsd,
            fees24hUsd: pool.fees24hUsd,
            ...opts.datapiOverrides,
          }),
        ),
    },
    configOverrides: {
      watchlistPools: [POOL],
      paperTrading: true,
      paperPortfolioUsd: 10_000,
      minPoolTvlUsd: 50_000,
      autoUpdate: false,
      agentHttpPort: 0,
      scanIntervalMs: 3_600_000,
      ...opts.config,
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (opts.position !== null && opts.position !== undefined) {
      yield* db.savePosition(makePosition({ poolAddress: POOL, ...opts.position }));
    }
    yield* runProgramCycle(program, { fallbackMs: 2_500, requireCycleComplete: true });
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(200);
    const open = yield* db.getAllPositions();
    return { decisions, open };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<LiveOutcome, Error, never>>(Effect.provide(test, layer)),
  );
}

const replayRisk = {
  confidenceThreshold: 0.65,
  maxRebalanceRangeBins: 50,
  stopLossPct: 0.15,
  maxPerPoolAllocationPct: 0.4,
  maxPositionsPerPool: 2,
};

const replayBase = (overrides: Partial<ReplayEvaluationInput> = {}): ReplayEvaluationInput => ({
  poolAddress: POOL,
  activeBinId: 5000,
  metrics: scenarioReplayMetrics(),
  position: undefined,
  openPositions: [],
  portfolioValueUsd: 10_000,
  recentPnlUsd: 0,
  trailingStopPct: 0.1,
  risk: replayRisk,
  proposedSizeUsd: 500,
  walletBalanceUsd: 10_000,
  ilProtectionEnabled: true,
  ...overrides,
});

const POSITION_AGE_MS = 2 * 86_400_000;
const ACCRUED_FEES_USD = 100;
/** The parser's own close-cost defaults — what a production profile prices. */
const PRODUCTION_CLOSE_COSTS = {
  swapCostPct: 0.005,
  harvestCostUsd: 0.01,
  txCostUsd: 0.001,
} as const;

const replayPosition = (
  overrides: Partial<NonNullable<ReplayEvaluationInput["position"]>> = {},
) => ({
  poolAddress: POOL,
  positionPubKey: "paper-parity",
  lowerBinId: 4980,
  upperBinId: 5020,
  depositedUsd: 1_000,
  currentValueUsd: 1_000,
  highestValueUsd: 1_000,
  entryAmountXUsd: 500,
  entryAmountYUsd: 500,
  ...overrides,
});

interface VerdictResult {
  readonly verdict: Verdict;
  readonly reasoning: string;
  readonly tag?: string;
}

function isExecutableAction(action: string): action is "ENTER" | "EXIT" | "REBALANCE" {
  return action === "ENTER" || action === "EXIT" || action === "REBALANCE";
}

function liveExecutedVerdict(rows: ReadonlyArray<DecisionRow>): VerdictResult | null {
  for (const row of rows) {
    const action = row.action;
    if (row.executed && isExecutableAction(action)) {
      return { verdict: action, reasoning: row.reasoning };
    }
  }
  return null;
}

function liveVerdict(outcome: LiveOutcome, hasPosition: boolean): VerdictResult {
  const rows = outcome.decisions.filter((row) => row.poolAddress === POOL);
  const executed = liveExecutedVerdict(rows);
  if (executed !== null) return executed;
  const rejected = rows.find((row) => row.reasoning.includes("[min-ticket]"));
  if (rejected !== undefined) return { verdict: "REJECT_ENTER", reasoning: rejected.reasoning };
  if (hasPosition) {
    // A held-position scenario must produce a real HOLD audit row; a missing
    // evaluation or an un-executed non-HOLD decision can never pass as HOLD.
    const failedAction = rows.find((row) => row.action !== "HOLD");
    if (failedAction !== undefined) {
      throw new Error(
        `held-position scenario recorded un-executed ${failedAction.action} decision: ${failedAction.reasoning}`,
      );
    }
    const hold = rows.find((row) => row.action === "HOLD" && !row.executed);
    if (hold === undefined) {
      throw new Error("held-position scenario recorded no HOLD audit row");
    }
    return { verdict: "HOLD", reasoning: hold.reasoning };
  }
  const row = rows[0];
  if (row === undefined) {
    // Legitimate no-row pre-filter skips stay distinguishable from a HOLD.
    return { verdict: "REJECT_ENTER", reasoning: "pre-filter skip (no audit row)" };
  }
  return { verdict: "REJECT_ENTER", reasoning: row.reasoning };
}

function replayVerdict(input: ReplayEvaluationInput): VerdictResult {
  const result = evaluateReplayPool(input);
  if (result.decision.action === "EXIT" || result.decision.action === "HOLD") {
    return { verdict: result.decision.action, reasoning: result.decision.reasoning };
  }
  if (!result.riskApproved) {
    if (result.rejectTag === undefined) {
      return { verdict: "REJECT_ENTER", reasoning: result.decision.reasoning };
    }
    return {
      verdict: "REJECT_ENTER",
      reasoning: result.decision.reasoning,
      tag: result.rejectTag,
    };
  }
  return { verdict: "ENTER", reasoning: result.decision.reasoning };
}

function reasonTag(reasoning: string): string | null {
  const match = /^\[([a-z0-9-]+)\]/.exec(reasoning);
  return match?.[1] ?? null;
}

describe("live-vs-replay parity harness (Phase 3)", () => {
  it("clean hold: live HOLD matches replay HOLD", async () => {
    const position = {
      positionId: "paper-clean",
      positionPubKey: null,
      timestamp: Date.now() - 86_400_000,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      highestValueUsd: 1_000,
      entryPriceUsd: 150,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
    };
    const live = await runLiveCycle({ config: { maxPositionsPerPool: 1 }, position });
    const liveResult = liveVerdict(live, true);
    const replayResult = replayVerdict(
      replayBase({ position: replayPosition(), openPositions: [] }),
    );
    expect(liveResult.verdict).toBe("HOLD");
    expect(replayResult.verdict).toBe(liveResult.verdict);
  }, 30_000);

  it("normal ENTER: live executed ENTER matches replay ENTER", async () => {
    const live = await runLiveCycle({});
    const liveResult = liveVerdict(live, false);
    const replayResult = replayVerdict(replayBase());
    expect(liveResult.verdict).toBe("ENTER");
    expect(replayResult.verdict).toBe("ENTER");
  }, 30_000);

  it("low-TVL pre-filter reject: live skips ENTER and replay rejects the candidate gate", async () => {
    const poolOverrides: Partial<PoolState> = { tvlUsd: 10_000 };
    const live = await runLiveCycle({ poolOverrides });
    const liveResult = liveVerdict(live, false);
    const replayResult = replayVerdict(
      replayBase({ metrics: scenarioReplayMetrics(poolOverrides) }),
    );
    expect(liveResult.verdict).toBe("REJECT_ENTER");
    expect(replayResult.verdict).toBe("REJECT_ENTER");
    expect(replayResult.tag).toBe("[candidate-gate]");
  }, 30_000);

  it("low-auth pre-filter reject: live skips ENTER and replay rejects the candidate gate", async () => {
    const poolOverrides: Partial<PoolState> = { volume24hUsd: 100 };
    const live = await runLiveCycle({ poolOverrides });
    const liveResult = liveVerdict(live, false);
    const replayResult = replayVerdict(
      replayBase({ metrics: scenarioReplayMetrics(poolOverrides) }),
    );
    expect(liveResult.verdict).toBe("REJECT_ENTER");
    expect(replayResult.verdict).toBe("REJECT_ENTER");
    expect(replayResult.tag).toBe("[candidate-gate]");
  }, 30_000);

  it("fee-death exit: live [fee-il] EXIT matches replay [fee-il] EXIT", async () => {
    const poolOverrides: Partial<PoolState> = { fees24hUsd: 1 };
    const live = await runLiveCycle({
      poolOverrides,
      config: {
        ilProtectionEnabled: true,
        minYieldExitAgeMs: 0,
        trailingStopPct: 0.9,
        oorCooldownMs: 0,
        maxPositionsPerPool: 1,
      },
      position: {
        positionId: "paper-fee",
        positionPubKey: null,
        timestamp: Date.now() - POSITION_AGE_MS,
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        highestValueUsd: 1_000,
        entryPriceUsd: 150,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        // Fees that cover the modeled round trip well inside the position's
        // age, so the cost-aware maturity floor admits the EXIT on BOTH sides
        // (a fee-free position would sit on the static fallback instead).
        cumulativeFeesClaimedUsd: ACCRUED_FEES_USD,
      },
    });
    const liveResult = liveVerdict(live, true);
    const replayResult = replayVerdict(
      replayBase({
        metrics: scenarioReplayMetrics(poolOverrides),
        position: replayPosition({ cumulativeFeesClaimedUsd: ACCRUED_FEES_USD }),
        // The kernel computes economic maturity from the SAME close-cost knobs
        // live prices a close with (it reuses hold-policy
        // `economicExitMatureAt`), so this pairs a cost-aware maturity on both
        // sides rather than a caller-supplied verdict.
        closeCosts: PRODUCTION_CLOSE_COSTS,
        positionAgeMs: POSITION_AGE_MS,
        minYieldExitAgeMs: 0,
        trailingStopPct: 0.9,
        ilProtectionEnabled: true,
      }),
    );
    expect(liveResult.verdict).toBe("EXIT");
    expect(reasonTag(liveResult.reasoning)).toBe("fee-il");
    expect(replayResult.verdict).toBe("EXIT");
    expect(reasonTag(replayResult.reasoning)).toBe("fee-il");
  }, 30_000);

  it("min-ticket skip: live [min-ticket] reject matches replay [min-ticket] reject", async () => {
    const live = await runLiveCycle({ config: { minEntrySizeUsd: 100_000 } });
    const liveResult = liveVerdict(live, false);
    const replayResult = replayVerdict(replayBase({ minEntrySizeUsd: 100_000 }));
    expect(liveResult.verdict).toBe("REJECT_ENTER");
    expect(liveResult.reasoning).toContain("[min-ticket]");
    expect(replayResult.verdict).toBe("REJECT_ENTER");
    expect(replayResult.tag).toBe("[min-ticket]");
  }, 30_000);

  it("rebalance is a classified live-only divergence (replay kernel has no REBALANCE action)", async () => {
    const poolOverrides: Partial<PoolState> = { fees24hUsd: 2_000 };
    const live = await runLiveCycle({
      poolOverrides,
      config: {
        paperTrading: false,
        maxPositionsPerPool: 1,
        minRebalanceIntervalMs: 0,
        oorRecoveryHoldThreshold: 1.1,
        oorRecoveryForceRebalanceThreshold: -1,
        rebalanceGasCostSol: 0.000001,
        minRebalanceNetBenefitUsd: 10,
        trailingStopPct: 0.6,
      },
      adapterOverrides: {
        hasWallet: () => true,
        getWalletAddress: () => "WalletParity11111111111111111111111111111",
        getWalletBalanceUsd: () => Effect.succeed(10_000),
        getWalletHoldings: () => Effect.succeed(new Map()),
        getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150 }),
        simulateRebalance: () =>
          Effect.succeed({
            estimatedFeesUsd: 50,
            estimatedCostUsd: 5,
            netBenefitUsd: 45,
            source: "sdk-simulation" as const,
          }),
        rebalancePosition: () =>
          Effect.succeed({ positionPubKey: "pos-rebalance", txSignatures: ["tx-atomic"] }),
        getPositions: () => Effect.succeed([{ id: "pos-rebalance" }]),
        getAllWalletPositions: () =>
          Effect.succeed([
            {
              positionPubKey: "pos-rebalance",
              poolAddress: POOL,
              lowerBinId: 4900,
              upperBinId: 4920,
            },
          ]),
        claimFees: () =>
          Effect.succeed({
            txSignature: "tx-claim",
            feeX: 0,
            feeY: 0,
            platformFeeX: 0,
            platformFeeY: 0,
            netFeeX: 0,
            netFeeY: 0,
          }),
      },
      position: {
        positionPubKey: "pos-rebalance",
        positionId: "pos-rebalance",
        lowerBinId: 4900,
        upperBinId: 4920,
        timestamp: Date.now() - 10 * 60_000,
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        highestValueUsd: 1_000,
        entryPriceUsd: 150,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
      },
    });
    const liveResult = liveVerdict(live, true);
    const replayResult = replayVerdict(
      replayBase({
        metrics: scenarioReplayMetrics(poolOverrides),
        position: replayPosition({ lowerBinId: 4900, upperBinId: 4920, outOfRange: true }),
        trailingStopPct: 0.6,
        risk: { ...replayRisk, stopLossPct: 0.6 },
      }),
    );
    expect(liveResult.verdict).toBe("REBALANCE");
    expect(CLASSIFIED_LIVE_ONLY_DIVERGENCES.has("rebalance-lane")).toBe(true);
    // Replay has no rebalance action: it falls through to HOLD for the same
    // pool state until the driver/replay lane models rebalance.
    expect(replayResult.verdict).toBe("HOLD");
  }, 30_000);

  it("safety-screen reject is a classified live-only divergence (upstream of replay kernel)", async () => {
    const live = await runLiveCycle({
      datapiOverrides: { isBlacklisted: true },
    });
    const liveResult = liveVerdict(live, false);
    const replayResult = replayVerdict(replayBase());
    expect(liveResult.verdict).toBe("REJECT_ENTER");
    expect(liveResult.reasoning).toContain("[safety]");
    expect(replayResult.verdict).toBe("ENTER");
    expect(CLASSIFIED_LIVE_ONLY_DIVERGENCES.has("safety-screen-prefilter")).toBe(true);
  }, 30_000);

  it("keeps the classified divergence list frozen (must not grow silently)", () => {
    expect([...CLASSIFIED_LIVE_ONLY_DIVERGENCES.keys()].sort()).toEqual([
      "rebalance-lane",
      "safety-screen-prefilter",
    ]);
  });
});

/**
 * Build the same edge-quantized context the replay adapter constructs from a
 * `ReplayEvaluationInput`, so tests can assert the unified pure `decidePool`
 * core and the live/replay paths agree on every covered decision field.
 */
function replayContext(input: ReplayEvaluationInput): QuantizedPoolContext {
  const pool = buildQuantizedPoolFacts({
    poolAddress: input.poolAddress,
    pool: input.metrics.pool,
    metrics: input.metrics,
    netDriftBins: input.netDriftBins ?? 0,
    activeBinId: input.activeBinId,
  });
  const position =
    input.position === undefined
      ? null
      : buildQuantizedPositionFacts({
          positionId: input.position.positionPubKey,
          positionPubKey: input.position.positionPubKey,
          positionMode: input.position.positionMode ?? "normal",
          lowerBinId: input.position.lowerBinId,
          upperBinId: input.position.upperBinId,
          depositedUsd: input.position.depositedUsd,
          currentValueUsd: input.position.currentValueUsd,
          highestValueUsd: input.position.highestValueUsd,
          cumulativeFeesClaimedUsd: input.position.cumulativeFeesClaimedUsd,
          cumulativeRewardsClaimedUsd: input.position.cumulativeRewardsClaimedUsd,
          entryAmountXUsd: input.position.entryAmountXUsd,
          entryAmountYUsd: input.position.entryAmountYUsd,
          hodlValueUsd: input.position.hodlValueUsd,
          outOfRange: input.position.outOfRange === true,
          ageMs: input.positionAgeMs,
          trailingBreachCount: input.trailingBreachCount,
          entryAprPct: input.yieldEntryAprPct ?? undefined,
          feeDecayCurrentFees1hUsd: input.feeDecayCurrentFees1hUsd,
          feeDecayPeakFees1hUsd: input.feeDecayPeakFees1hUsd,
          taCloses: input.taCloses,
          poolStateFresh: true,
          valueMarkKnown: true,
        });
  const account = buildQuantizedAccountFacts(
    {
      portfolioValueUsd: input.portfolioValueUsd,
      walletBalanceUsd: input.walletBalanceUsd,
      recentPnlUsd: input.recentPnlUsd,
      proposedSizeUsd: input.proposedSizeUsd,
      openPositions: input.openPositions.map((open) => ({
        positionId: open.positionPubKey,
        poolAddress: open.poolAddress,
        lowerBinId: open.lowerBinId,
        upperBinId: open.upperBinId,
        depositedUsd: open.depositedUsd,
        currentValueUsd: open.currentValueUsd,
      })),
      activeBinId: input.activeBinId,
    },
    input.poolAddress,
  );
  const policy = buildQuantizedDecisionPolicy({
    ilProtectionEnabled: input.ilProtectionEnabled === true,
    minFeeIlRatio: input.minFeeIlRatio,
    entryVolumeAuthMin: input.entryVolumeAuthMin,
    volumeAuthThreshold: input.volumeAuthThreshold,
    maxNegativeDriftBins: input.maxNegativeDriftBins,
    weightedEntryScoreThreshold: input.weightedEntryScoreThreshold,
    momentumReferenceBins: input.momentumReferenceBins,
    momentumConfBoost: input.momentumConfBoost,
    momentumScoreWeight: 0.15,
    signalWeights: input.signalWeights,
    trailingStopPct: input.trailingStopPct,
    trailingStopConfirmCycles: input.trailingStopConfirmCycles,
    maxPositionLossPct: input.maxPositionLossPct,
    closeCosts: input.closeCosts,
    minYieldExitAgeMs: input.minYieldExitAgeMs,
    yieldMature: input.yieldMature === true,
    yieldRegressionPct: input.yieldRegressionPct,
    holdBiasEnabled: input.holdBiasEnabled === true,
    ilDominanceExitFactor: input.ilDominanceExitFactor,
    ilDominanceMinUsd: input.ilDominanceMinUsd,
    feeDecayExitEnabled: input.feeDecayExitEnabled === true,
    feeDecayExitPct: input.feeDecayExitPct,
    feeDecayExitMinAgeMs: input.feeDecayExitMinAgeMs,
    taPolicy: input.taPolicy,
    taRebalanceCostsUsd: input.taRebalanceCostsUsd,
    taProjectionCloseCostUsd: input.taProjectionCloseCostUsd,
    taCloseCosts: input.taCloseCosts,
    taEnterBlocked: input.taEnterBlocked === true,
    hotWindow: input.hotWindow,
    minPoolTvlUsd: input.minPoolTvlUsd,
    entrySizeFloorUsd: input.entrySizeFloorUsd,
    minEntrySizeUsd: input.minEntrySizeUsd,
    minEntrySizePct: input.minEntrySizePct,
    maxEntrySizeUsd: input.maxEntrySizeUsd,
    maxEntrySizePct: input.maxEntrySizePct,
    expectedProfit: input.expectedProfit,
    risk: input.risk,
  });
  return buildQuantizedPoolContext({ pool, position, account, policy });
}

function assertDecidePoolMatchesReplay(input: ReplayEvaluationInput): void {
  const replay = evaluateReplayPool(input);
  const direct = decidePool(replayContext(input));
  expect(direct.action).toBe(replay.decision.action);
  expect(direct.reasoning).toBe(replay.decision.reasoning);
  expect((direct.confidencePpm ?? Number.NaN) / 1_000_000).toBe(replay.decision.confidence);
  expect(direct.riskApproved).toBe(replay.riskApproved);
  expect(direct.riskReason).toBe(replay.riskReason);
  expect(direct.trailingBreachCount).toBe(replay.trailingBreachCount);
  expect(direct.rejectTag ?? undefined).toBe(replay.rejectTag);
  const adjusted =
    direct.adjustedSizeMicro === null ? Number.NaN : Number(direct.adjustedSizeMicro) / 1_000_000;
  expect(adjusted).toBe(replay.adjustedSizeUsd);
}

describe("unified decidePool parity (Slice 1)", () => {
  it("decidePool and evaluateReplayPool are field-identical on ENTER, EXIT, HOLD and reject fixtures", () => {
    assertDecidePoolMatchesReplay(replayBase());
    assertDecidePoolMatchesReplay(
      replayBase({ metrics: scenarioReplayMetrics({ tvlUsd: 10_000 }) }),
    );
    assertDecidePoolMatchesReplay(replayBase({ position: replayPosition() }));
    assertDecidePoolMatchesReplay(
      replayBase({
        metrics: scenarioReplayMetrics({ fees24hUsd: 1 }),
        position: replayPosition({ cumulativeFeesClaimedUsd: ACCRUED_FEES_USD }),
        closeCosts: PRODUCTION_CLOSE_COSTS,
        positionAgeMs: POSITION_AGE_MS,
        minYieldExitAgeMs: 0,
        trailingStopPct: 0.9,
        ilProtectionEnabled: true,
      }),
    );
    assertDecidePoolMatchesReplay(
      replayBase({
        position: {
          ...replayPosition(),
          currentValueUsd: 800,
          highestValueUsd: 1_000,
          positionMode: "normal",
        },
        trailingStopPct: 0.1,
        trailingStopConfirmCycles: 2,
        trailingBreachCount: 1,
      }),
    );
    assertDecidePoolMatchesReplay(replayBase({ minEntrySizeUsd: 100_000 }));
  });

  it("live candidate-gate boundary matches the quantized core and replay kernel", async () => {
    // 75k TVL passes the live pre-filter (50k floor) but fails the candidate
    // gate's 2× floor (100k): all three paths must name the same tvlUsd leg.
    const poolOverrides: Partial<PoolState> = { tvlUsd: 75_000 };
    const live = await runLiveCycle({ poolOverrides });
    const liveResult = liveVerdict(live, false);
    expect(liveResult.verdict).toBe("REJECT_ENTER");
    expect(liveResult.reasoning).toContain("[candidate-gate]");
    expect(liveResult.reasoning).toContain("tvlUsd");

    const input = replayBase({ metrics: scenarioReplayMetrics(poolOverrides) });
    const replayResult = replayVerdict(input);
    expect(replayResult.verdict).toBe("REJECT_ENTER");
    expect(replayResult.tag).toBe("[candidate-gate]");
    expect(replayResult.reasoning).toContain("tvlUsd");

    const direct = decidePool(replayContext(input));
    expect(direct.action).toBe("ENTER");
    expect(direct.riskApproved).toBe(false);
    expect(direct.rejectTag).toBe("[candidate-gate]");
    expect(direct.reasoning).toContain("tvlUsd");
    expect(direct.enter.failures.map((failure) => failure.leg)).toEqual(["tvlUsd"]);
    expect(direct.reasoning).toBe(replayResult.reasoning);

    // The same context-level candidate verdict drives the live gate.
    const liveContext = buildQuantizedPoolContext({
      pool: buildQuantizedPoolFacts({
        poolAddress: POOL,
        pool: scenarioPool(poolOverrides),
        metrics: scenarioReplayMetrics(poolOverrides),
        netDriftBins: 0,
        activeBinId: 5000,
      }),
      account: buildQuantizedAccountFacts(
        { portfolioValueUsd: 10_000, walletBalanceUsd: 10_000, proposedSizeUsd: 500 },
        POOL,
      ),
      policy: buildQuantizedDecisionPolicy({
        ilProtectionEnabled: true,
        minFeeIlRatio: 1.2,
        entryVolumeAuthMin: 0.85,
        volumeAuthThreshold: 0.7,
        weightedEntryScoreThreshold: 1.8,
        minPoolTvlUsd: 50_000,
        risk: replayRisk,
      }),
    });
    const liveCandidate = evaluateEnterCandidateVerdict(liveContext);
    expect(liveCandidate.passed).toBe(false);
    expect(liveCandidate.tag).toBe("[candidate-gate]");
    expect(liveCandidate.reasoning).toBe(replayResult.reasoning);
  });

  it("live fee/IL EXIT, replay kernel and decidePool agree on the covered exit", async () => {
    const poolOverrides: Partial<PoolState> = { fees24hUsd: 1 };
    const live = await runLiveCycle({
      poolOverrides,
      config: {
        ilProtectionEnabled: true,
        minYieldExitAgeMs: 0,
        trailingStopPct: 0.9,
        oorCooldownMs: 0,
        maxPositionsPerPool: 1,
      },
      position: {
        positionId: "paper-fee",
        positionPubKey: null,
        timestamp: Date.now() - POSITION_AGE_MS,
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        highestValueUsd: 1_000,
        entryPriceUsd: 150,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        cumulativeFeesClaimedUsd: ACCRUED_FEES_USD,
      },
    });
    const liveResult = liveVerdict(live, true);
    expect(liveResult.verdict).toBe("EXIT");
    expect(reasonTag(liveResult.reasoning)).toBe("fee-il");

    const input = replayBase({
      metrics: scenarioReplayMetrics(poolOverrides),
      position: replayPosition({ cumulativeFeesClaimedUsd: ACCRUED_FEES_USD }),
      closeCosts: PRODUCTION_CLOSE_COSTS,
      positionAgeMs: POSITION_AGE_MS,
      minYieldExitAgeMs: 0,
      trailingStopPct: 0.9,
      ilProtectionEnabled: true,
    });
    assertDecidePoolMatchesReplay(input);
    const direct = decidePool(replayContext(input));
    expect(direct.action).toBe("EXIT");
    expect(direct.exit.feeIlReason).toContain("[fee-il]");
    expect(direct.riskApproved).toBe(true);
  });
});
