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
