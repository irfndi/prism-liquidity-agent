/**
 * v0.8 wiring: pure-module + gate contracts.
 *
 * Failure modes enumerated before the code (per repo testing rule):
 * - bin-crowding: disabled must pass; unknown bins must fail OPEN; a dominated
 *   range must block; a healthy range must pass.
 * - dynamic fee: no history must not fabricate a burst; p95 must damp a spike
 *   only after `minHistory`; fee death needs consecutive sub-floor ticks and a
 *   non-finite sample must break the streak; the ring must stay bounded.
 * - sibling guard: unknown siblings pass; a twice-dominated candidate skips; a
 *   lower-volume but fee-efficient candidate must NOT be skipped.
 * - holder cluster: major pairs skip without a fetch; concentration blocks;
 *   LP-provider checks only bind for a material ticket; a failed fetch fails
 *   open, and a strict lane turns unknown into a block.
 * - runner sell ladder: every planned range sits strictly above the active bin
 *   and passes the adapter's forced single-sided-X range guard; the operator
 *   cap and disabled flag fail inert.
 * - execution toggles: dynamic priority enables outbound guards; the landing
 *   mapping keeps `unknown` distinct from `expired`.
 */
import {
  solBidBandCandidate,
  SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT,
} from "../engine/sol-bid-research.js";
import { frozenSolBidWidthFeasible } from "../scripts/blood/oracle-sol-bid.js";
import { describe, it, expect, beforeEach } from "vitest";
import * as Effect from "effect/Effect";
import {
  evaluateBinCrowdingGate,
  binCrowdingGateConfig,
} from "../engine/cycle/bin-crowding-gate.js";
import {
  dynamicFeeRegimeGateConfig,
  observeDynamicFeeRegime,
} from "../engine/cycle/dynamic-fee-regime.js";
import {
  evaluateSiblingGuard,
  rememberSiblingVampTick,
  siblingGuardGateConfig,
  siblingVampHistoryFor,
} from "../engine/cycle/sibling-guard.js";
import {
  evaluateHolderClusterGate,
  holderClusterGateConfig,
} from "../engine/cycle/holder-cluster-gate.js";
import { planRunnerSellLadder } from "../engine/cycle/runner-sell-ladder.js";
import { resolveEntryRangeSupport } from "../engine/entry-range-guard-replay.js";
import { clearRugCheckReportCache } from "../engine/rugcheck-service.js";
import { resolveTxGuardConfig } from "../engine/tx-priority.js";
import { landingOutcomeToConfirmation } from "../engine/tx-landing-ports.js";
import { resolvePaperLadderSplit } from "../engine/program.js";
import {
  clampRunnerHalfWidth,
  crowdingLegsForExecutionPlan,
  resolveEntryGatePlan,
  resolveRunnerDipOffset,
  resolveRunnerEntryGeometry,
} from "../engine/cycle/entry-geometry.js";
import { TxUnresolvedError } from "../engine/errors.js";
import type { ValuedBinUsd } from "../engine/fee-capture.js";
import { DLMMStrategy } from "../engine/strategy-service.js";
import { SOL_MINT } from "../engine/constants.js";
import { isMajorPair } from "../engine/market-gate.js";

const MEME_MINT = "MemeMint1111111111111111111111111111111111111";

function runnerKernelDecisions(
  config: {
    readonly solBidResearchEnabled?: boolean;
    readonly paperTrading?: boolean;
    readonly solBidResearchDepthPct?: number;
    readonly launchRunnerDipPct?: number;
    readonly launchRunnerHalfWidthBins?: number;
    readonly maxRebalanceRangeBins?: number;
  },
  binStep: number,
) {
  const dipOffset = resolveRunnerDipOffset(binStep, config.launchRunnerDipPct);
  const halfWidth = clampRunnerHalfWidth(
    dipOffset,
    config.launchRunnerHalfWidthBins,
    config.maxRebalanceRangeBins,
  );
  const candidate = solBidBandCandidate({
    binStep,
    depthPct: config.solBidResearchDepthPct ?? SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT,
    maxWidthBins: Math.max(3, Math.floor(config.maxRebalanceRangeBins ?? 200) + 1),
  });
  return {
    solBidResearchActive: config.solBidResearchEnabled === true && config.paperTrading === true,
    solBidEntryAdmitted: true,
    solBidWidth:
      candidate === null
        ? undefined
        : {
            binCount: candidate.binCount,
            maxWidthBins: candidate.maxWidthBins,
            ok: frozenSolBidWidthFeasible(candidate.binCount, candidate.maxWidthBins),
          },
    entryBand: { dipOffset, halfWidth, fits: true },
  };
}
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN2_MINT = "TokenTwoMint1111111111111111111111111111111";

function bins(activeBinId: number, existingUsd: number, halfWidth = 20): ValuedBinUsd[] {
  return Array.from({ length: halfWidth * 2 + 1 }, (_, index) => ({
    binId: activeBinId - halfWidth + index,
    usd: existingUsd,
  }));
}

describe("bin-crowding gate", () => {
  const config = binCrowdingGateConfig({
    binCrowdingEnabled: true,
    binCrowdingMinWeightedShare: 0.35,
    binCrowdingMinWorstBinShare: 0.65,
    binCrowdingMaxContestedBins: 4,
    binCrowdingHorizonBins: 10,
  });

  it("passes when disabled, even with a fully crowded range", () => {
    const gate = evaluateBinCrowdingGate({
      config: binCrowdingGateConfig({ binCrowdingEnabled: false }),
      valuedBins: bins(5000, 100_000),
      activeBinId: 5000,
      lowerBinId: 4990,
      upperBinId: 5010,
      positionSizeUsd: 50,
    });
    expect(gate.blocked).toBe(false);
    expect(gate.reason).toBe("disabled");
  });

  it("fails OPEN when bin reserves are unavailable", () => {
    const gate = evaluateBinCrowdingGate({
      config,
      valuedBins: null,
      activeBinId: 5000,
      lowerBinId: 4990,
      upperBinId: 5010,
      positionSizeUsd: 50,
    });
    expect(gate.blocked).toBe(false);
    expect(gate.reason).toContain("unavailable");
  });

  it("blocks a small ticket whose range is already dominated by incumbents", () => {
    const gate = evaluateBinCrowdingGate({
      config,
      valuedBins: bins(5000, 50_000),
      activeBinId: 5000,
      lowerBinId: 4985,
      upperBinId: 5015,
      positionSizeUsd: 50,
      coverageLowerBinId: 4980,
      coverageUpperBinId: 5020,
    });
    expect(gate.blocked).toBe(true);
    expect(gate.metrics).not.toBeNull();
    expect(gate.verdict?.blockers.length).toBeGreaterThan(0);
  });

  it("passes a ticket large enough to hold a meaningful share", () => {
    const gate = evaluateBinCrowdingGate({
      config,
      valuedBins: bins(5000, 100),
      activeBinId: 5000,
      lowerBinId: 4998,
      upperBinId: 5002,
      positionSizeUsd: 2_000,
      coverageLowerBinId: 4980,
      coverageUpperBinId: 5020,
    });
    expect(gate.blocked).toBe(false);
  });

  it("treats a MISSING coverage bound as UNKNOWN, never as full coverage", () => {
    // The input contract says null/absent coverage = unknown. Scoring anyway
    // let one incumbent-dominated fetched bin block an entry whose range was
    // never observed (a verdict on missing evidence).
    for (const bounds of [
      { coverageLowerBinId: null, coverageUpperBinId: 5020 },
      { coverageLowerBinId: 4980, coverageUpperBinId: null },
      { coverageLowerBinId: null, coverageUpperBinId: null },
    ]) {
      const gate = evaluateBinCrowdingGate({
        config,
        valuedBins: bins(5000, 50_000),
        activeBinId: 5000,
        lowerBinId: 4985,
        upperBinId: 5015,
        positionSizeUsd: 50,
        ...bounds,
      });
      expect(gate.blocked).toBe(false);
      expect(gate.metrics).toBeNull();
      expect(gate.reason).toContain("coverage");
    }
  });

  it("treats a range outside the fetched bin window as UNKNOWN, not empty", () => {
    // `getBinArray` reads ±20 bins. Scoring a wider range would count the
    // unfetched bins as zero incumbent liquidity and inflate the entrant's
    // share, admitting a genuinely crowded entry.
    const gate = evaluateBinCrowdingGate({
      config,
      valuedBins: bins(5000, 100_000),
      activeBinId: 5000,
      lowerBinId: 4975,
      upperBinId: 4995,
      positionSizeUsd: 50,
      coverageLowerBinId: 4980,
      coverageUpperBinId: 5020,
    });
    expect(gate.blocked).toBe(false);
    expect(gate.reason).toContain("coverage");
    expect(gate.metrics).toBeNull();
  });

  it("still blocks a crowded range that the fetched window fully covers", () => {
    const gate = evaluateBinCrowdingGate({
      config,
      valuedBins: bins(5000, 50_000),
      activeBinId: 5000,
      lowerBinId: 4990,
      upperBinId: 5010,
      positionSizeUsd: 50,
      coverageLowerBinId: 4980,
      coverageUpperBinId: 5020,
    });
    expect(gate.blocked).toBe(true);
  });
});

describe("dynamic-fee regime", () => {
  const enabled = dynamicFeeRegimeGateConfig({
    dynamicFeeRegimeEnabled: true,
    feeBurstPercentile: 95,
    feeBurstMinHistory: 8,
    feeDeathRatioFloor: 0.05,
    feeDeathConfirmTicks: 3,
  });

  function observe(pool: string, dynamicFeePct: number, baseFeePct = 0.01) {
    return observeDynamicFeeRegime({
      config: enabled,
      poolAddress: pool,
      dynamicFeePct,
      baseFeePct,
    });
  }

  function observeAt(
    pool: string,
    dynamicFeePct: number,
    observedAtMs: number | null,
    baseFeePct = 0.01,
  ) {
    return observeDynamicFeeRegime({
      config: enabled,
      poolAddress: pool,
      dynamicFeePct,
      baseFeePct,
      observedAtMs,
    });
  }

  it("is inert when disabled and records no history", () => {
    const verdict = observeDynamicFeeRegime({
      config: dynamicFeeRegimeGateConfig({ dynamicFeeRegimeEnabled: false }),
      poolAddress: "pool-off",
      dynamicFeePct: 0.02,
      baseFeePct: 0.01,
    });
    expect(verdict.blockEnter).toBe(false);
    // The disabled path records nothing: the same pool's first ENABLED print is
    // tick 1, never a continuation of the disabled read.
    expect(observe("pool-off", 0.0004).feeDeath.consecutiveTicks).toBe(1);
  });

  it("never fabricates a burst from a single print", () => {
    const verdict = observe("pool-burst", 0.05);
    expect(verdict.ratio).toBeCloseTo(5);
    expect(verdict.burst).toBe(false);
    expect(verdict.feeDeath.feeDeath).toBe(false);
  });

  it("damps a spike above its own p95 once history exists", () => {
    for (let index = 0; index < 9; index += 1) observe("pool-spike", 0.01);
    const verdict = observe("pool-spike", 0.09);
    expect(verdict.burst).toBe(true);
    expect(verdict.dampedRatio).not.toBeNull();
    expect(verdict.dampedRatio!).toBeLessThan(verdict.ratio!);
    expect(verdict.enterBlockReason).toContain("[fee-burst]");
  });

  it("confirms fee death only after the required consecutive sub-floor ticks", () => {
    expect(observe("pool-dead", 0.0004, 0.01).feeDeath.feeDeath).toBe(false);
    expect(observe("pool-dead", 0.0004, 0.01).feeDeath.feeDeath).toBe(false);
    const third = observe("pool-dead", 0.0004, 0.01);
    expect(third.feeDeath.feeDeath).toBe(true);
    expect(third.enterBlockReason).toContain("[fee-death]");
    expect(third.exitSignal).toBe(true);
  });

  it("lets an unknown sample break the death streak", () => {
    observe("pool-gap", 0.0004, 0.01);
    observe("pool-gap", 0.0004, 0.01);
    const broken = observeDynamicFeeRegime({
      config: enabled,
      poolAddress: "pool-gap",
      dynamicFeePct: null,
      baseFeePct: 0.01,
    });
    expect(broken.feeDeath.feeDeath).toBe(false);
    expect(observe("pool-gap", 0.0004, 0.01).feeDeath.feeDeath).toBe(false);
  });

  it("counts each cached Data API print ONCE (30s print, 10s cadence)", () => {
    // `poolStateFresh` only vouches for the pool read: three 10s scans can
    // reuse the SAME cached discovery print. Without print-identity dedupe a
    // 3-tick fee-death confirmation fires off one print.
    const printAt = 1_700_000_000_000;
    const first = observeAt("pool-cached", 0.0004, printAt);
    expect(first.feeDeath.consecutiveTicks).toBe(1);
    const repeatA = observeAt("pool-cached", 0.0004, printAt);
    const repeatB = observeAt("pool-cached", 0.0004, printAt);
    expect(repeatA.feeDeath.feeDeath).toBe(false);
    expect(repeatB.feeDeath.feeDeath).toBe(false);
    expect(repeatB.feeDeath.consecutiveTicks).toBe(1);
    // Distinct fresh prints advance the streak and eventually confirm it.
    expect(observeAt("pool-cached", 0.0004, printAt + 30_000).feeDeath.consecutiveTicks).toBe(2);
    const third = observeAt("pool-cached", 0.0004, printAt + 60_000);
    expect(third.feeDeath.feeDeath).toBe(true);
  });

  it("retires the prior print across an unknown observation (no resurrection)", () => {
    const printAt = 1_700_000_100_000;
    observeAt("pool-reset", 0.0004, printAt);
    observeAt("pool-reset", 0.0004, printAt + 30_000);
    observeDynamicFeeRegime({
      config: enabled,
      poolAddress: "pool-reset",
      dynamicFeePct: null,
      baseFeePct: 0.01,
      observedAtMs: null,
    });
    // The old print is re-read after the break: it counts as a NEW tick (1),
    // never as the pre-break streak (2).
    const reread = observeAt("pool-reset", 0.0004, printAt + 30_000);
    expect(reread.feeDeath.consecutiveTicks).toBe(1);
    expect(reread.feeDeath.feeDeath).toBe(false);
  });

  it("bounds the per-pool ring and the tracked-pool count", () => {
    for (let index = 0; index < 40; index += 1) observe("pool-long", 0.01);
    // The ring is capped: 40 prints evaluate without growing the streak state.
    expect(observe("pool-long", 0.0004, 0.01).feeDeath.consecutiveTicks).toBe(1);
    // Tracked pools are LRU-capped: 600 newer pools evict "pool-long", so its
    // next print starts a fresh streak instead of resuming the old one.
    for (let index = 0; index < 600; index += 1) observe(`pool-${index}`, 0.01);
    expect(observe("pool-long", 0.0004, 0.01).feeDeath.consecutiveTicks).toBe(1);
  });

  it("never re-serves a cached verdict when the fee inputs are unknown", () => {
    // Regression (discussion r4989862903): dedupe ran BEFORE ratio validation,
    // so the same observation identity with null fee inputs re-served the prior
    // blocking/exit verdict instead of resetting the streak and reporting
    // unknown.
    const confirmOnce = dynamicFeeRegimeGateConfig({
      dynamicFeeRegimeEnabled: true,
      feeDeathConfirmTicks: 1,
      feeDeathRatioFloor: 0.05,
    });
    const printAt = 1_700_000_200_000;
    const low = observeDynamicFeeRegime({
      config: confirmOnce,
      poolAddress: "pool-unknown-cache",
      dynamicFeePct: 0.0004,
      baseFeePct: 0.01,
      observedAtMs: printAt,
    });
    expect(low.exitSignal).toBe(true);
    expect(low.blockEnter).toBe(true);

    const unknown = observeDynamicFeeRegime({
      config: confirmOnce,
      poolAddress: "pool-unknown-cache",
      dynamicFeePct: null,
      baseFeePct: 0.01,
      observedAtMs: printAt,
    });
    expect(unknown.ratio).toBeNull();
    expect(unknown.blockEnter).toBe(false);
    expect(unknown.exitSignal).toBe(false);
    expect(unknown.reason).toContain("unknown");

    // The unknown observation breaks the streak: the same print is a NEW tick.
    const reread = observeDynamicFeeRegime({
      config: confirmOnce,
      poolAddress: "pool-unknown-cache",
      dynamicFeePct: 0.0004,
      baseFeePct: 0.01,
      observedAtMs: printAt + 30_000,
    });
    expect(reread.feeDeath.consecutiveTicks).toBe(1);
  });
});

describe("runner entry geometry (research lane precedence)", () => {
  const baseConfig = {
    runnerSellLadderEnabled: true,
    runnerSellLadderGapBins: 1,
    runnerSellLadderHalfWidthBins: 5,
    maxRebalanceRangeBins: 200,
    solBidResearchEnabled: false,
    paperTrading: true,
    solBidResearchDepthPct: 0.15,
    launchRunnerDipPct: 0.12,
    launchRunnerHalfWidthBins: 5,
  };
  const ACTIVE_BIN = 5_000;
  const BIN_STEP = 25;

  it("keeps the approved SOL deep bid when the research lane is active", () => {
    // Regression (discussion r4989862906): the sell ladder was consulted first,
    // so enabling both flags replaced an approved deep bid with an above-market
    // X ask — the paper experiment funded the opposite side of the book.
    const researchConfig = { ...baseConfig, solBidResearchEnabled: true };
    const result = resolveRunnerEntryGeometry(
      researchConfig,
      BIN_STEP,
      ACTIVE_BIN,
      true,
      runnerKernelDecisions(researchConfig, BIN_STEP),
    );
    expect(result).not.toBeNull();
    expect(result!.ok).toBe(true);
    if (!result!.ok) return;
    expect(result!.geometry.singleSidedSide).toBe("y");
    expect(result!.geometry.bounds).toBeNull();
    expect(result!.geometry.dipOffsetBins).toBeLessThan(0);
    // Wholly below market: upper edge sits one bin under the active bin.
    expect(result!.geometry.dipOffsetBins + result!.geometry.halfWidthBins!).toBe(-1);
  });

  it("still gives ordinary runners the above-market X ask", () => {
    const result = resolveRunnerEntryGeometry(
      baseConfig,
      BIN_STEP,
      ACTIVE_BIN,
      true,
      runnerKernelDecisions(baseConfig, BIN_STEP),
    );
    expect(result).not.toBeNull();
    expect(result!.ok).toBe(true);
    if (!result!.ok) return;
    expect(result!.geometry.singleSidedSide).toBe("x");
    expect(result!.geometry.bounds).not.toBeNull();
    expect(result!.geometry.bounds!.lowerBinId).toBeGreaterThan(ACTIVE_BIN);
  });

  it("returns null for a non-runner entry (no runner geometry at all)", () => {
    expect(
      resolveRunnerEntryGeometry(
        baseConfig,
        BIN_STEP,
        ACTIVE_BIN,
        false,
        runnerKernelDecisions(baseConfig, BIN_STEP),
      ),
    ).toBeNull();
  });

  it("fails closed when the Blood runner-lane decisions are unavailable (worker absent)", () => {
    const result = resolveRunnerEntryGeometry(baseConfig, BIN_STEP, ACTIVE_BIN, true);
    expect(result).not.toBeNull();
    expect(result!.ok).toBe(false);
    if (result!.ok) return;
    expect(result!.reason).toContain("[sol-bid-range]");
  });

  // Issue #618: an infeasible research band must be represented explicitly so
  // dispatchers skip the entry — never a neutral geometry a caller can fund
  // as the normal centered range.
  it.each([
    ["width-exceeded", { solBidResearchDepthPct: 0.71, maxRebalanceRangeBins: 200 }, 10],
    ["width-exceeded", { solBidResearchDepthPct: 0.71, maxRebalanceRangeBins: 10 }, BIN_STEP],
    ["invalid-input", { solBidResearchDepthPct: 0 }, BIN_STEP],
    ["invalid-input", { solBidResearchDepthPct: 1 }, BIN_STEP],
    ["invalid-input", { solBidResearchDepthPct: -0.5 }, BIN_STEP],
    ["invalid-input", { solBidResearchDepthPct: Number.NaN }, BIN_STEP],
    ["invalid-input", { solBidResearchDepthPct: 0.71 }, 0],
    ["invalid-input", { solBidResearchDepthPct: 0.71 }, Number.NaN],
  ])("fails closed (%s) instead of neutral geometry", (expectedReason, overrides, binStep) => {
    const researchConfig = { ...baseConfig, solBidResearchEnabled: true, ...overrides };
    const result = resolveRunnerEntryGeometry(
      researchConfig,
      binStep,
      ACTIVE_BIN,
      true,
      runnerKernelDecisions(researchConfig, binStep),
    );
    expect(result).not.toBeNull();
    expect(result!.ok).toBe(false);
    if (result!.ok) return;
    expect(result!.reason).toContain("[sol-bid-range]");
    expect(result!.reason).toContain(expectedReason === "invalid-input" ? "invalid" : "needs");
    // No fallback geometry fields leak alongside the refusal.
    expect(result).not.toHaveProperty("geometry");
    expect(result).not.toHaveProperty("dipOffsetBins");
  });

  it("does not consult the sell ladder to rescue an infeasible research band", () => {
    const researchConfig = {
      ...baseConfig,
      solBidResearchEnabled: true,
      solBidResearchDepthPct: 0.71,
      maxRebalanceRangeBins: 10,
    };
    const result = resolveRunnerEntryGeometry(
      researchConfig,
      BIN_STEP,
      ACTIVE_BIN,
      true,
      runnerKernelDecisions(researchConfig, BIN_STEP),
    );
    expect(result?.ok).toBe(false);
  });
});

describe("sibling-pool guard", () => {
  const candidate = {
    address: "Candidate1111111111111111111111111111111111",
    tvlUsd: 100_000,
    volume24hUsd: 800_000,
    fees24hUsd: 4_800,
  };
  const dominant = {
    address: "Dominant11111111111111111111111111111111111",
    tvlUsd: 100_000,
    volume24hUsd: 1_000_000,
    fees24hUsd: 5_000,
  };

  /** One cycle's worth of wiring: read prior ticks, evaluate, record this tick. */
  function guardCycle(input: {
    readonly candidate: typeof candidate;
    readonly siblings: ReadonlyArray<typeof candidate>;
    readonly observedAtMs: number;
  }) {
    const verdict = evaluateSiblingGuard({
      config: siblingGuardGateConfig({ siblingPoolGuardEnabled: true }),
      candidate: input.candidate,
      siblings: input.siblings,
      vampHistory: siblingVampHistoryFor(input.candidate.address),
      nowMs: input.observedAtMs,
    });
    rememberSiblingVampTick({
      poolAddress: input.candidate.address,
      candidate: input.candidate,
      siblings: input.siblings,
      observedAtMs: input.observedAtMs,
    });
    return verdict;
  }

  it("passes when disabled or when siblings are unknown", () => {
    expect(
      evaluateSiblingGuard({
        config: siblingGuardGateConfig({ siblingPoolGuardEnabled: false }),
        candidate,
        siblings: [dominant],
      }).skipEnter,
    ).toBe(false);
    expect(
      evaluateSiblingGuard({
        config: siblingGuardGateConfig({ siblingPoolGuardEnabled: true }),
        candidate,
        siblings: [],
      }).skipEnter,
    ).toBe(false);
  });

  it("skips a candidate dominated on BOTH routed volume and fee yield", () => {
    const verdict = evaluateSiblingGuard({
      config: siblingGuardGateConfig({ siblingPoolGuardEnabled: true }),
      candidate,
      siblings: [dominant],
    });
    expect(verdict.skipEnter).toBe(true);
    expect(verdict.reason).toContain("[sibling-route]");
    expect(verdict.selectedRoute).toBe(dominant.address);
  });

  it("never skips a lower-volume pool that earns MORE per dollar", () => {
    const verdict = evaluateSiblingGuard({
      config: siblingGuardGateConfig({ siblingPoolGuardEnabled: true }),
      candidate: { ...candidate, volume24hUsd: 400_000, fees24hUsd: 6_000 },
      siblings: [dominant],
    });
    expect(verdict.skipEnter).toBe(false);
  });

  it("does not block a HIGHER-volume candidate the sibling wins on fee-yield score", () => {
    // The blended fee-yield × volume-share score can prefer a smaller sibling.
    // Dominance requires BOTH routed volume and fee yield, so the candidate
    // carrying twice the volume must not be skipped.
    const bigCandidate = {
      address: "BigCandidate111111111111111111111111111111",
      tvlUsd: 2_000_000,
      volume24hUsd: 1_000_000,
      fees24hUsd: 10_000,
    };
    const smallSibling = {
      address: "SmallSibling1111111111111111111111111111111",
      tvlUsd: 250_000,
      volume24hUsd: 500_000,
      fees24hUsd: 4_000,
    };
    const verdict = evaluateSiblingGuard({
      config: siblingGuardGateConfig({ siblingPoolGuardEnabled: true }),
      candidate: bigCandidate,
      siblings: [smallSibling],
    });
    expect(verdict.selectedRoute).toBe(smallSibling.address);
    expect(verdict.skipEnter).toBe(false);
  });

  it("fails OPEN when a side's fee yield is unknown", () => {
    const unknownYield = {
      address: "UnknownYield1111111111111111111111111111111",
      tvlUsd: 0,
      volume24hUsd: 1_000_000,
      fees24hUsd: 5_000,
    };
    const verdict = evaluateSiblingGuard({
      config: siblingGuardGateConfig({ siblingPoolGuardEnabled: true }),
      candidate,
      siblings: [unknownYield],
    });
    expect(verdict.skipEnter).toBe(false);
  });

  it("confirms a default two-tick vampire only on the second persisted observation", () => {
    const vampire = {
      address: "Vampire111111111111111111111111111111111111",
      tvlUsd: 100_000,
      volume24hUsd: 600_000,
      fees24hUsd: 1_200, // cheaper fee tier (0.2% vs 0.6%)
    };
    const watched = { ...candidate, volume24hUsd: 600_000, fees24hUsd: 3_600 };
    const t0 = 1_000_000;
    const first = guardCycle({ candidate: watched, siblings: [vampire], observedAtMs: t0 });
    // One tick can never confirm (the kernel's default is 2 consecutive
    // scans), and the tick is remembered for the next cycle.
    expect(first.vamp?.detected).toBe(false);
    expect(first.vampWarning).toBeNull();
    expect(siblingVampHistoryFor(watched.address)).toHaveLength(1);
    const second = guardCycle({
      candidate: watched,
      siblings: [vampire],
      observedAtMs: t0 + 60_000,
    });
    expect(second.vamp?.detected).toBe(true);
    expect(second.vamp?.consecutiveTicks).toBe(2);
    expect(second.vampWarning).toContain("[sibling-vamp]");
    expect(second.skipEnter).toBe(false);
  });

  it("resets a vampire streak when the confirmation tick gap is exceeded", () => {
    const vampire = {
      address: "VampireGap111111111111111111111111111111111",
      tvlUsd: 100_000,
      volume24hUsd: 600_000,
      fees24hUsd: 1_200,
    };
    const watched = { ...candidate, volume24hUsd: 600_000, fees24hUsd: 3_600 };
    const t0 = 2_000_000;
    guardCycle({ candidate: watched, siblings: [vampire], observedAtMs: t0 });
    // The kernel's default max tick gap is 15 minutes; a scan gap beyond it
    // must not bridge into a confirmed streak.
    const stale = guardCycle({
      candidate: watched,
      siblings: [vampire],
      observedAtMs: t0 + 20 * 60_000,
    });
    expect(stale.vamp?.detected).toBe(false);
    expect(stale.vampWarning).toBeNull();
  });

  it("bounds the per-pool observation ring and the tracked-pool count", () => {
    const vampire = {
      address: "VampireBound11111111111111111111111111111111",
      tvlUsd: 100_000,
      volume24hUsd: 600_000,
      fees24hUsd: 1_200,
    };
    const watched = { ...candidate, volume24hUsd: 600_000, fees24hUsd: 3_600 };
    for (let index = 0; index < 12; index += 1) {
      guardCycle({
        candidate: watched,
        siblings: [vampire],
        observedAtMs: 3_000_000 + index * 60_000,
      });
    }
    // Eight observations retained per pool (newest first); the ring is capped.
    expect(siblingVampHistoryFor(watched.address).length).toBe(8);
    // A tick with no known siblings is not stored: it could only break streaks.
    const before = siblingVampHistoryFor(watched.address).length;
    expect(before).toBeGreaterThan(0);
    rememberSiblingVampTick({
      poolAddress: watched.address,
      candidate: watched,
      siblings: [],
      observedAtMs: 5_000_000,
    });
    expect(siblingVampHistoryFor(watched.address).length).toBe(before);
    for (let index = 0; index < 300; index += 1) {
      guardCycle({
        candidate: { ...watched, address: `PoolBound${index}1111111111111111111111111111111111` },
        siblings: [vampire],
        observedAtMs: 4_000_000 + index * 1_000,
      });
    }
    // 300 tracked pools > the 256-pool cap; the LRU evicted the watched pool.
    expect(siblingVampHistoryFor(watched.address)).toHaveLength(0);
  });
});

describe("holder-cluster gate", () => {
  const clusterConfig = holderClusterGateConfig({
    holderClusterScreeningEnabled: true,
    holderClusterMaxTop10Pct: 60,
    holderClusterMaxInsiderPct: 20,
    holderClusterMaxSingleOwnerPct: 15,
    holderClusterMinLpProviders: 8,
    holderClusterTicketTvlPct: 0.02,
    holderClusterStrictLanes: ["launch"],
  });
  const pool = {
    tokenX: SOL_MINT,
    tokenY: MEME_MINT,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
    tvlUsd: 100_000,
  };
  const stablecoins = new Set([USDC_MINT]);

  beforeEach(() => {
    clearRugCheckReportCache();
  });

  function baseRugCheckReport() {
    return {
      mint: MEME_MINT,
      score_normalised: 5,
      rugged: false,
      token: { mintAuthority: null, freezeAuthority: null },
      tokenMeta: { mutable: false },
      totalHolders: 1_000,
      topHolders: [
        { address: "a", owner: "a", pct: 10, insider: false },
        { address: "b", owner: "b", pct: 5, insider: false },
      ],
      risks: [],
      totalLPProviders: 50,
    };
  }

  function report(overrides: Partial<ReturnType<typeof baseRugCheckReport>> = {}) {
    return { ...baseRugCheckReport(), ...overrides };
  }

  /** The mint a RugCheck fetch targets (the helper accepts string | URL | Request). */
  function fetchedMint(input: string | URL | Request): string {
    const url = input instanceof Request ? input.url : input.toString();
    return url.includes(TOKEN2_MINT) ? TOKEN2_MINT : MEME_MINT;
  }

  it("skips major pairs without any fetch", async () => {
    let fetched = 0;
    const gate = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool: { ...pool, tokenY: USDC_MINT, tokenYSymbol: "USDC" },
      stablecoinMints: stablecoins,
      ticketUsd: 200,
      fetchImpl: async () => {
        fetched += 1;
        return Response.json(report());
      },
    });
    expect(gate.blocked).toBe(false);
    expect(isMajorPair(pool.tokenX, USDC_MINT, stablecoins)).toBe(true);
    expect(fetched).toBe(0);
  });

  it("blocks a rugged token", async () => {
    const gate = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool,
      stablecoinMints: stablecoins,
      ticketUsd: 200,
      fetchImpl: async () => Response.json(report({ rugged: true })),
    });
    expect(gate.blocked).toBe(true);
    expect(gate.reason).toContain("[holder-cluster]");
  });

  it("blocks concentrated top-10 holdings", async () => {
    const gate = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool,
      stablecoinMints: stablecoins,
      ticketUsd: 200,
      fetchImpl: async () =>
        Response.json(
          report({
            topHolders: [{ address: "whale", owner: "whale", pct: 80, insider: false }],
          }),
        ),
    });
    expect(gate.blocked).toBe(true);
    expect(gate.verdict?.blockers.some((b) => b.includes("top10"))).toBe(true);
  });

  it("binds the thin-LP check only when the ticket is material to TVL", async () => {
    const thin = async () => Response.json(report({ totalLPProviders: 2 }));
    const small = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool,
      stablecoinMints: stablecoins,
      ticketUsd: 100, // 0.1% of TVL — not material
      fetchImpl: thin,
    });
    expect(small.blocked).toBe(false);
    const material = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool,
      stablecoinMints: stablecoins,
      ticketUsd: 5_000, // 5% of TVL — material
      fetchImpl: thin,
    });
    expect(material.blocked).toBe(true);
    expect(material.verdict?.blockers.some((b) => b.includes("LP providers"))).toBe(true);
  });

  it("fails OPEN on a fetch outage outside strict lanes", async () => {
    const gate = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool,
      stablecoinMints: stablecoins,
      ticketUsd: 200,
      fetchImpl: async () => {
        throw new Error("rugcheck down");
      },
    });
    expect(gate.blocked).toBe(false);
    expect(gate.verdict?.unknownSignals.length).toBeGreaterThan(0);
  });

  it("fails CLOSED on unknown facts in an operator-listed strict lane", async () => {
    const gate = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool,
      stablecoinMints: stablecoins,
      ticketUsd: 200,
      lane: "launch",
      fetchImpl: async () => new Response("nope", { status: 503 }),
    });
    expect(gate.blocked).toBe(true);
    expect(gate.verdict?.blockers.some((b) => b.includes("strict lane"))).toBe(true);
  });

  it("screens exactly the non-major leg when the partner leg is a major", async () => {
    const fetched: string[] = [];
    const gate = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool,
      stablecoinMints: stablecoins,
      ticketUsd: 200,
      fetchImpl: async (input) => {
        fetched.push(fetchedMint(input));
        return Response.json(report());
      },
    });
    expect(gate.blocked).toBe(false);
    expect(fetched).toEqual([MEME_MINT]);
    expect(gate.legs.map((leg) => leg.mint)).toEqual([MEME_MINT]);
  });

  it("screens BOTH non-major legs and blocks when only the second leg is rugged", async () => {
    const twoLegPool = {
      ...pool,
      tokenX: MEME_MINT,
      tokenY: TOKEN2_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "TWO",
    };
    const fetched: string[] = [];
    const gate = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool: twoLegPool,
      stablecoinMints: stablecoins,
      ticketUsd: 200,
      fetchImpl: async (input) => {
        const seen = fetchedMint(input);
        fetched.push(seen);
        return Response.json(report({ mint: seen, rugged: seen === TOKEN2_MINT }));
      },
    });
    // Token X passes, token Y is rugged: the pool must still be rejected.
    expect(fetched).toHaveLength(2);
    expect(gate.legs.map((leg) => leg.mint)).toEqual([MEME_MINT, TOKEN2_MINT]);
    expect(gate.legs[0]?.verdict.blockEnter).toBe(false);
    expect(gate.blocked).toBe(true);
    expect(gate.screenedMint).toBe(TOKEN2_MINT);
    expect(gate.verdict?.blockers).toContain("rugged");
    expect(gate.reason).toContain(TOKEN2_MINT);
  });

  it("admits a two-non-major pool only when every leg passes", async () => {
    const twoLegPool = {
      ...pool,
      tokenX: MEME_MINT,
      tokenY: TOKEN2_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "TWO",
    };
    const fetched: string[] = [];
    const gate = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool: twoLegPool,
      stablecoinMints: stablecoins,
      ticketUsd: 200,
      fetchImpl: async (input) => {
        const seen = fetchedMint(input);
        fetched.push(seen);
        return Response.json(report({ mint: seen }));
      },
    });
    expect(fetched).toEqual([MEME_MINT, TOKEN2_MINT]);
    expect(gate.blocked).toBe(false);
    expect(gate.legs).toHaveLength(2);
    expect(gate.verdict?.blockEnter).toBe(false);
    expect(gate.reason).toContain(MEME_MINT);
    expect(gate.reason).toContain(TOKEN2_MINT);
  });

  it("keeps fail-open unknown handling per leg outside strict lanes", async () => {
    const twoLegPool = {
      ...pool,
      tokenX: MEME_MINT,
      tokenY: TOKEN2_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "TWO",
    };
    const gate = await evaluateHolderClusterGate({
      config: clusterConfig,
      pool: twoLegPool,
      stablecoinMints: stablecoins,
      ticketUsd: 200,
      fetchImpl: async (input) => {
        if (fetchedMint(input) === TOKEN2_MINT) throw new Error("rugcheck down");
        return Response.json(report({ mint: MEME_MINT }));
      },
    });
    // One leg's outage must not block outside strict lanes, and must not stop
    // the healthy leg's verdict from being evaluated.
    expect(gate.blocked).toBe(false);
    expect(gate.legs).toHaveLength(2);
    expect(gate.legs[1]?.verdict.unknownSignals.length).toBeGreaterThan(0);
  });
});

describe("runner sell ladder", () => {
  it("is inert when disabled", () => {
    const plan = planRunnerSellLadder({ enabled: false }, 5000);
    expect(plan.applied).toBe(false);
    expect(plan.lowerBinId).toBeNull();
  });

  it("places the whole ask band strictly above the active bin", () => {
    const plan = planRunnerSellLadder({ enabled: true, gapBins: 1, halfWidthBins: 5 }, 5000);
    expect(plan.applied).toBe(true);
    expect(plan.lowerBinId!).toBe(5002);
    expect(plan.upperBinId!).toBe(5012);
    expect(plan.singleSidedSide).toBe("x");
    // The adapter range guard must accept a forced single-sided-X deposit here.
    const guard = resolveEntryRangeSupport({
      activeBinId: 5000,
      lowerBinId: plan.lowerBinId!,
      upperBinId: plan.upperBinId!,
      depositXAtomic: 1_000n,
      depositYAtomic: 0n,
      forcedSide: "x",
    });
    expect(guard.ok).toBe(true);
  });

  it("matches recommendBinRange geometry exactly (no drift)", () => {
    const plan = planRunnerSellLadder({ enabled: true, gapBins: 2, halfWidthBins: 4 }, 5000);
    const range = DLMMStrategy.recommendBinRange(
      5000,
      10,
      plan.halfWidthBins!,
      plan.dipOffsetBins!,
    );
    expect(range.lowerBinId).toBe(plan.lowerBinId);
    expect(range.upperBinId).toBe(plan.upperBinId);
    expect(range.lowerBinId).toBeGreaterThan(5000 + 2);
  });

  it("fails inert when the operator range cap cannot hold the band", () => {
    const plan = planRunnerSellLadder(
      { enabled: true, gapBins: 1, halfWidthBins: 20, maxRebalanceRangeBins: 10 },
      5000,
    );
    expect(plan.applied).toBe(false);
  });

  it("accepts a band whose DEPOSITED width equals the cap (gap excluded)", () => {
    // gap 1 + halfWidth 5 → bins 5002..5012 = width 10, exactly the cap. The
    // empty gap is not part of the position, so this must apply (it previously
    // measured 12 and fell back to the dip geometry).
    const plan = planRunnerSellLadder(
      { enabled: true, gapBins: 1, halfWidthBins: 5, maxRebalanceRangeBins: 10 },
      5000,
    );
    expect(plan.applied).toBe(true);
    expect(plan.lowerBinId).toBe(5002);
    expect(plan.upperBinId).toBe(5012);
    expect(plan.upperBinId! - plan.lowerBinId!).toBe(10);
  });

  it("normalizes a zero gap to the adapter's minimum so the plan stays broadcastable", () => {
    // RUNNER_SELL_LADDER_GAP_BINS accepts 0, but forced single-sided-X needs at
    // least one empty bin of margin (entry-range-guard).
    const plan = planRunnerSellLadder({ enabled: true, gapBins: 0, halfWidthBins: 5 }, 5000);
    expect(plan.applied).toBe(true);
    expect(plan.lowerBinId).toBe(5002);
    expect(plan.reason).toContain("normalized");
    const guard = resolveEntryRangeSupport({
      activeBinId: 5000,
      lowerBinId: plan.lowerBinId!,
      upperBinId: plan.upperBinId!,
      depositXAtomic: 1_000n,
      depositYAtomic: 0n,
      forcedSide: "x",
    });
    expect(guard.ok).toBe(true);
  });

  it("screens the applied ask band as EXPLICIT bounds (never re-split by the paper ladder)", () => {
    const result = resolveEntryGatePlan({
      decision: {},
      pool: { activeBinId: 5000, binStep: 10 },
      rangeHalfWidth: 20,
      runnerEntry: true,
      config: {
        runnerSellLadderEnabled: true,
        runnerSellLadderGapBins: 1,
        runnerSellLadderHalfWidthBins: 5,
        maxRebalanceRangeBins: 200,
        paperTrading: true,
        solBidResearchEnabled: false,
        launchRunnerDipPct: 0.12,
        launchRunnerHalfWidthBins: 5,
      },
      bloodDecisions: runnerKernelDecisions(
        {
          solBidResearchEnabled: false,
          paperTrading: true,
          launchRunnerDipPct: 0.12,
          launchRunnerHalfWidthBins: 5,
          maxRebalanceRangeBins: 200,
        },
        10,
      ),
      strategy: DLMMStrategy,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const plan = result.plan;
    expect(plan.explicitBounds).toBe(true);
    expect(plan.lowerBinId).toBe(5002);
    expect(plan.upperBinId).toBe(5012);
    expect(plan.halfWidthBins).toBe(5);

    // Even when the generic split WOULD apply, an explicit band is funded as
    // ONE range: the old path widened a leg to 99..115 and crossed the active
    // bin, funding a shape the lane never approved.
    const legs = crowdingLegsForExecutionPlan({
      bounds: { lowerBinId: plan.lowerBinId, upperBinId: plan.upperBinId },
      dipOffsetBins: plan.dipOffsetBins,
      halfWidthBins: plan.halfWidthBins,
      positionSizeUsd: 20,
      ladderSplit: { halfSizeUsd: 10, tightHalf: 3, wideHalf: 8 },
      strategy: DLMMStrategy,
      pool: { activeBinId: 5000, binStep: 10 },
    });
    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({
      label: "single",
      sizeUsd: 20,
      lowerBinId: 5002,
      upperBinId: 5012,
    });
  });

  it("reveals via the dip geometry when the operator cap rejects the ask band", () => {
    const result = resolveEntryGatePlan({
      decision: {},
      pool: { activeBinId: 5000, binStep: 10 },
      rangeHalfWidth: 20,
      runnerEntry: true,
      config: {
        runnerSellLadderEnabled: true,
        runnerSellLadderGapBins: 1,
        runnerSellLadderHalfWidthBins: 20,
        maxRebalanceRangeBins: 10,
        paperTrading: true,
        solBidResearchEnabled: false,
        launchRunnerDipPct: 0.12,
        launchRunnerHalfWidthBins: 5,
      },
      bloodDecisions: runnerKernelDecisions(
        {
          solBidResearchEnabled: false,
          paperTrading: true,
          launchRunnerDipPct: 0.12,
          launchRunnerHalfWidthBins: 5,
          maxRebalanceRangeBins: 10,
        },
        10,
      ),
      strategy: DLMMStrategy,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The oversized band fails INERT (it is never silently narrowed), and the
    // caller keeps the runner dip geometry for that entry.
    expect(result.plan.explicitBounds).toBe(false);
    expect(result.plan.dipOffsetBins).toBeLessThan(0);
  });

  // Issue #618 regression: an infeasible SOL-bid research band must surface
  // as an explicit refusal — the gate plan must NOT fall back to a normal
  // recommendBinRange band centered on the active bin.
  it("refuses the gate plan for an infeasible research band without consulting the normal range", () => {
    let recommendCalls = 0;
    const result = resolveEntryGatePlan({
      decision: {},
      pool: { activeBinId: 5000, binStep: 25 },
      rangeHalfWidth: 20,
      runnerEntry: true,
      config: {
        runnerSellLadderEnabled: true,
        runnerSellLadderGapBins: 1,
        runnerSellLadderHalfWidthBins: 5,
        maxRebalanceRangeBins: 10,
        paperTrading: true,
        solBidResearchEnabled: true,
        solBidResearchDepthPct: 0.71,
        launchRunnerDipPct: 0.12,
        launchRunnerHalfWidthBins: 5,
      },
      bloodDecisions: runnerKernelDecisions(
        {
          solBidResearchEnabled: true,
          paperTrading: true,
          launchRunnerDipPct: 0.12,
          launchRunnerHalfWidthBins: 5,
          maxRebalanceRangeBins: 10,
        },
        25,
      ),
      strategy: {
        recommendBinRange: (...args: Parameters<typeof DLMMStrategy.recommendBinRange>) => {
          recommendCalls += 1;
          return DLMMStrategy.recommendBinRange(...args);
        },
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("[sol-bid-range]");
    expect(result).not.toHaveProperty("plan");
    // The normal-range fallback is the bug: it must never even be consulted.
    expect(recommendCalls).toBe(0);
  });

  it("keeps a feasible research band wholly below the active bin in the gate plan", () => {
    const result = resolveEntryGatePlan({
      decision: {},
      pool: { activeBinId: 5000, binStep: 200 },
      rangeHalfWidth: 20,
      runnerEntry: true,
      config: {
        runnerSellLadderEnabled: false,
        runnerSellLadderGapBins: 1,
        runnerSellLadderHalfWidthBins: 5,
        maxRebalanceRangeBins: 200,
        paperTrading: true,
        solBidResearchEnabled: true,
        solBidResearchDepthPct: 0.71,
        launchRunnerDipPct: 0.12,
        launchRunnerHalfWidthBins: 5,
      },
      bloodDecisions: runnerKernelDecisions(
        {
          solBidResearchEnabled: true,
          paperTrading: true,
          launchRunnerDipPct: 0.12,
          launchRunnerHalfWidthBins: 5,
          maxRebalanceRangeBins: 200,
        },
        200,
      ),
      strategy: DLMMStrategy,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.upperBinId).toBe(4999);
    expect(result.plan.lowerBinId).toBeLessThan(result.plan.upperBinId);
    expect(result.plan.dipOffsetBins).toBeLessThan(0);
    expect(result.plan.halfWidthBins).toBeGreaterThanOrEqual(1);
  });

  it("still resolves a normal (non-runner, non-research) entry plan unchanged", () => {
    const result = resolveEntryGatePlan({
      decision: {},
      pool: { activeBinId: 5000, binStep: 25 },
      rangeHalfWidth: 20,
      runnerEntry: false,
      config: {
        runnerSellLadderEnabled: false,
        runnerSellLadderGapBins: 1,
        runnerSellLadderHalfWidthBins: 5,
        maxRebalanceRangeBins: 200,
        paperTrading: true,
        solBidResearchEnabled: true,
        solBidResearchDepthPct: 0.71,
        launchRunnerDipPct: 0.12,
        launchRunnerHalfWidthBins: 5,
      },
      strategy: DLMMStrategy,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Not a runner entry: the research band is never consulted, so even an
    // infeasible depth cannot block the ordinary centered range.
    expect(result.plan.lowerBinId).toBe(4980);
    expect(result.plan.upperBinId).toBe(5020);
  });
});

describe("paper ladder split (shared by dispatch and the crowding gate)", () => {
  const base = {
    eligible: true,
    positionSizeUsd: 100,
    capacityOk: true,
    halfWidth: 20,
    tightMult: 0.6,
    wideMult: 1.6,
  };

  it("derives tight/wide halves and a half-size per leg", () => {
    const split = resolvePaperLadderSplit(base);
    expect(split).not.toBeNull();
    expect(split!.halfSizeUsd).toBe(50);
    expect(split!.tightHalf).toBe(12);
    expect(split!.wideHalf).toBe(32);
  });

  it("fails closed below $20, without capacity, or when ineligible", () => {
    expect(resolvePaperLadderSplit({ ...base, positionSizeUsd: 19.99 })).toBeNull();
    expect(resolvePaperLadderSplit({ ...base, capacityOk: false })).toBeNull();
    expect(resolvePaperLadderSplit({ ...base, eligible: false })).toBeNull();
  });
});

describe("execution-quality toggles", () => {
  it("dynamic priority enables outbound guards while static prices stay zero", () => {
    expect(resolveTxGuardConfig({ dynamicPriorityFeeEnabled: true }).outboundGuardsEnabled).toBe(
      true,
    );
    expect(resolveTxGuardConfig({}).outboundGuardsEnabled).toBe(false);
    expect(resolveTxGuardConfig({ priorityFeeMicroLamports: 1_000 }).outboundGuardsEnabled).toBe(
      true,
    );
  });

  it("maps landing outcomes: only landed succeeds and unknown is not expired", async () => {
    const landed = await Effect.runPromise(
      landingOutcomeToConfirmation("sig-1", {
        status: "landed",
        signature: "sig-1",
        slot: 1,
        confirmations: 1,
        via: "status",
        sendAttempts: 1,
        elapsedMs: 10,
      }),
    );
    expect(landed.value.err).toBeNull();
    const expired = await Effect.runPromise(
      Effect.result(
        landingOutcomeToConfirmation("sig-2", {
          status: "expired",
          signature: "sig-2",
          lastError: null,
          blockHeight: 999,
          sendAttempts: 2,
          elapsedMs: 1_000,
        }),
      ),
    );
    expect(expired._tag).toBe("Failure");
    const unknown = await Effect.runPromise(
      Effect.result(
        landingOutcomeToConfirmation("sig-3", {
          status: "unknown",
          signature: "sig-3",
          lastError: null,
          blockHeight: null,
          sendAttempts: 2,
          elapsedMs: 60_000,
        }),
      ),
    );
    const unknownMessage = unknown._tag === "Failure" ? unknown.failure.message : "";
    expect(unknownMessage).toContain("may still land");
    expect(unknownMessage).not.toContain("expired");
    // Typed, so an ENTER can persist pending verification instead of rolling
    // back funded prep swaps and retrying (which would duplicate the entry).
    expect(unknown._tag === "Failure" && unknown.failure instanceof TxUnresolvedError).toBe(true);
    expect(expired._tag === "Failure" && expired.failure instanceof TxUnresolvedError).toBe(false);
  });
});
