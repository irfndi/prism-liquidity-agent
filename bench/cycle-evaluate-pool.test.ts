import { describe, expect, it } from "vitest";
import { evaluateReplayPool } from "../ops/backtest/replay/evaluate-pool.js";
import { expectedEnterProfitUsd } from "../engine/fee-capture.js";
import { evaluateRiskReplay as evaluateRisk } from "../scripts/blood/oracle-replay-risk.js";
import type { PoolMetrics, Position } from "../engine/types.js";
import { feeIlModelForRatio } from "./fixtures/fee-il-model.js";

const metrics: PoolMetrics = {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  pool: { tvlUsd: 200_000, binStep: 10 } as PoolMetrics["pool"],
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  binArray: {} as PoolMetrics["binArray"],
  tvlVelocity: 0,
  // feeIl 3.0 → static confidence exactly 0.65 (passes the gate at drift 0).
  feeIlRatio: 3,
  feeIlModel: feeIlModelForRatio(3),
  volumeAuthenticity: 0.9,
  binUtilization: 0.8,
  provenance: "datapi",
  binUtilizationKnown: true,
  farmAprPct: null,
};

const base = {
  poolAddress: "pool-a",
  activeBinId: 100,
  metrics,
  portfolioValueUsd: 10_000,
  recentPnlUsd: 0,
  trailingStopPct: 0.1,
  risk: {
    confidenceThreshold: 0.65,
    maxRebalanceRangeBins: 50,
    stopLossPct: 0.15,
    maxPerPoolAllocationPct: 0.4,
    maxPositionsPerPool: 2,
  },
  proposedSizeUsd: 9_000,
  ilProtectionEnabled: true,
} as const;

describe("evaluateReplayPool", () => {
  it("caps an ENTER through the same per-pool risk gate as the engine", async () => {
    const result = await evaluateReplayPool({ ...base, position: undefined, openPositions: [] });

    expect(result.decision.action).toBe("ENTER");
    expect(result.riskApproved).toBe(true);
    expect(result.adjustedSizeUsd).toBe(4_000);
  });

  it("caps no-wallet proposals before expected-profit is evaluated", async () => {
    const expectedProfit = {
      dailyFeesUsd: 20_000,
      holdingDays: 1,
      rangeHalfWidthBins: 1_000,
      volatilityStddev: 0,
      txCostUsd: 300,
      timeInRangePct: 1,
    };
    const profitAtProposal = expectedEnterProfitUsd({
      ...expectedProfit,
      positionSizeUsd: 9_000,
      poolTvlUsd: 200_000,
      binStep: 10,
      swapCostPct: undefined,
      harvestCostUsd: undefined,
      conversionCostPct: undefined,
    });
    const profitAtHeadroom = expectedEnterProfitUsd({
      ...expectedProfit,
      positionSizeUsd: 4_000,
      poolTvlUsd: 200_000,
      binStep: 10,
      swapCostPct: undefined,
      harvestCostUsd: undefined,
      conversionCostPct: undefined,
    });
    expect(profitAtProposal).toBeGreaterThan(0);
    expect(profitAtHeadroom).toBeLessThanOrEqual(0);

    const result = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      expectedProfit,
    });

    expect(result.rejectTag).toBe("[expected-profit]");
    expect(result.adjustedSizeUsd).toBe(4_000);
    expect(result.decision.reasoning).toContain("size $4000");
  });

  it("forces a capital-protection EXIT when the trailing stop is breached", async () => {
    const result = await evaluateReplayPool({
      ...base,
      openPositions: [],
      position: {
        poolAddress: "pool-a",
        positionPubKey: "position-1",
        lowerBinId: 90,
        upperBinId: 110,
        depositedUsd: 1_000,
        currentValueUsd: 800,
        highestValueUsd: 1_000,
      },
    });

    expect(result.decision.action).toBe("EXIT");
    expect(result.riskApproved).toBe(true);
    expect(result.riskReason).toContain("capital protection");
  });

  it("rejects ENTER when provenance confidence falls below the gate (feeIl 2.0 static)", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: { ...metrics, feeIlRatio: 2, feeIlModel: feeIlModelForRatio(2) },
    });

    expect(result.riskApproved).toBe(false);
    expect(result.riskReason).toContain("below threshold");
  });

  it("rejects ENTER at the fee/IL hard floor and candidate gate (live tags)", async () => {
    const lowFeeIl = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: { ...metrics, feeIlRatio: 0.5, feeIlModel: feeIlModelForRatio(0.5) },
    });
    expect(lowFeeIl.riskApproved).toBe(false);
    expect(lowFeeIl.rejectTag).toBe("[fee-il-gate]");

    const lowAuth = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: { ...metrics, volumeAuthenticity: 0.5 },
    });
    expect(lowAuth.riskApproved).toBe(false);
    expect(lowAuth.rejectTag).toBe("[candidate-gate]");
  });

  it("rejects ENTER at the bear-lane [ta-gate] when the driver flags it", async () => {
    const taBlocked = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      taEnterBlocked: true,
    });
    expect(taBlocked.riskApproved).toBe(false);
    expect(taBlocked.rejectTag).toBe("[ta-gate]");

    const taClear = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      taEnterBlocked: false,
      walletBalanceUsd: 400,
    });
    expect(taClear.decision.action).toBe("ENTER");
  });

  it("sizes ENTER from cash via computeEntrySizeUsd when wallet is supplied", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      walletBalanceUsd: 400,
    });
    // min(0.5*400, 0.5%*100000, 500) = 200 (risk allocation cap 40% of 10k does not bind)
    expect(result.decision.action).toBe("ENTER");
    expect(result.adjustedSizeUsd).toBe(200);
  });

  it("keeps the percentage cap active when maxEntrySizeUsd is omitted", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      walletBalanceUsd: 10_000,
      maxEntrySizePct: 0.01,
    });
    expect(result.decision.action).toBe("ENTER");
    expect(result.adjustedSizeUsd).toBe(100);
  });

  it("rejects a below-minimum finalized size at the [min-ticket] gate (AX-X)", async () => {
    // wallet $100 → conservative size $50 (above the $10 dust floor).
    const skipped = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      walletBalanceUsd: 100,
      minEntrySizeUsd: 100,
    });
    expect(skipped.riskApproved).toBe(false);
    expect(skipped.rejectTag).toBe("[min-ticket]");

    const admitted = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      walletBalanceUsd: 100,
      minEntrySizeUsd: 25,
    });
    expect(admitted.decision.action).toBe("ENTER");
    expect(admitted.adjustedSizeUsd).toBe(50);

    const disabled = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      walletBalanceUsd: 100,
      minEntrySizeUsd: 0,
    });
    expect(disabled.decision.action).toBe("ENTER");
  });

  it("matches the engine decision for a recorded trailing-stop snapshot", async () => {
    const position = {
      poolAddress: "pool-a",
      positionPubKey: "position-1",
      lowerBinId: 90,
      upperBinId: 110,
      depositedUsd: 1_000,
      currentValueUsd: 800,
      highestValueUsd: 1_000,
    };
    const replay = await evaluateReplayPool({
      ...base,
      position,
      openPositions: [position],
    });
    const enginePosition: Position = {
      id: position.positionPubKey,
      poolAddress: position.poolAddress,
      poolName: position.poolAddress,
      lowerBinId: position.lowerBinId,
      upperBinId: position.upperBinId,
      liquidityShares: 0n,
      depositedUsd: position.depositedUsd,
      currentValueUsd: position.currentValueUsd,
      unrealizedPnlUsd: position.currentValueUsd - position.depositedUsd,
      feesEarnedUsd: 0,
      openedAt: 1_700_000_000_000,
    };
    const engineRisk = evaluateRisk(
      base.risk,
      {
        action: "EXIT",
        poolAddress: position.poolAddress,
        confidence: 0.8,
        reasoning: "Trailing stop from recorded snapshot",
      },
      {
        openPositions: [enginePosition],
        portfolioValueUsd: base.portfolioValueUsd,
        recentPnlUsd: 0,
        poolAddress: position.poolAddress,
        activeBinId: base.activeBinId,
      },
    );

    expect(replay.decision.action).toBe("EXIT");
    expect(replay.riskApproved).toBe(engineRisk.approved);
    expect(replay.decision.poolAddress).toBe(position.poolAddress);
  });

  it("rejects ENTER when the W10 per-pool position cap is reached", async () => {
    const positions = [1, 2].map((index) => ({
      poolAddress: "pool-a",
      positionPubKey: `position-${index}`,
      lowerBinId: 90,
      upperBinId: 110,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      highestValueUsd: 1_000,
    }));
    const result = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: positions,
    });

    expect(result.riskApproved).toBe(false);
    expect(result.riskReason).toContain("Per-pool position cap reached");
  });

  // ─── IL-dominance fast EXIT (W15 seam, replay kernel) ────────────────────

  const ilPosition = {
    poolAddress: "pool-a",
    positionPubKey: "position-1",
    lowerBinId: 90,
    upperBinId: 110,
    depositedUsd: 1_000,
    currentValueUsd: 950, // in-range mark close to HODL → no IL dominance below
    highestValueUsd: 1_000,
    outOfRange: true, // active bin has left the range → fees stopped, pure bleed
    hodlValueUsd: 1_000,
    cumulativeFeesClaimedUsd: 10,
  };

  it("fires an IL-dominance EXIT when OOR IL exceeds fees × factor and the USD floor", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 900 }, // IL = 100
      openPositions: [],
      ilProtectionEnabled: true,
      ilDominanceExitFactor: 2,
      ilDominanceMinUsd: 5,
    });

    expect(result.decision.action).toBe("EXIT");
    expect(result.decision.reasoning).toContain("IL dominance");
    expect(result.decision.confidence).toBe(1); // live IL-dominance confidence
    expect(result.riskApproved).toBe(true);
  });

  it("leaves the trailing counter untouched when IL-dominance fires (live ?? chain)", async () => {
    // Both exits would fire (mark 800 vs peak 1000 = 20% trailing breach);
    // live short-circuits on IL, so the trailing counter is neither
    // incremented nor reset.
    const result = await evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 800 },
      openPositions: [],
      ilProtectionEnabled: true,
      ilDominanceExitFactor: 2,
      ilDominanceMinUsd: 5,
      trailingStopConfirmCycles: 2,
      trailingBreachCount: 1,
    });

    expect(result.decision.action).toBe("EXIT");
    expect(result.decision.reasoning).toContain("IL dominance");
    expect(result.trailingBreachCount).toBe(1);
  });

  it("does NOT fire the IL-dominance EXIT when IL protection is off", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 900 }, // IL = 100
      openPositions: [],
      ilProtectionEnabled: false,
    });

    // IL dominance is off → the position falls through to HOLD (drawdown 5% < 10%)
    expect(result.decision.action).toBe("HOLD");
  });

  it("does NOT fire the IL-dominance EXIT when the position is in range", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 900, outOfRange: false },
      openPositions: [],
      ilProtectionEnabled: true,
    });

    expect(result.decision.action).toBe("HOLD");
  });

  it("does NOT fire the IL-dominance EXIT when IL is below the USD floor", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 903 }, // IL = 97 > fees*2=20, < floor 100
      openPositions: [],
      ilProtectionEnabled: true,
      ilDominanceExitFactor: 2,
      ilDominanceMinUsd: 100,
    });

    expect(result.decision.action).toBe("HOLD");
  });

  it("keeps legacy replay callers behavior-identical when IL inputs are absent", async () => {
    const legacy = {
      poolAddress: "pool-a",
      positionPubKey: "position-1",
      lowerBinId: 90,
      upperBinId: 110,
      depositedUsd: 1_000,
      currentValueUsd: 900, // drawdown 10% == trail stop, but captured below
      highestValueUsd: 1_000,
    };
    // No IL context and no trail breach (drawdown 10% not > 10%) → HOLD
    const result = await evaluateReplayPool({
      ...base,
      position: legacy,
      openPositions: [legacy],
    });

    expect(result.decision.action).toBe("HOLD");
  });

  // ─── Equity trailing stop (confirm cycles + launch exemption) ─────────────

  const trailingPosition = {
    poolAddress: "pool-a",
    positionPubKey: "position-1",
    lowerBinId: 90,
    upperBinId: 110,
    depositedUsd: 1_000,
    currentValueUsd: 800, // 20% mark drawdown vs peak 1000
    highestValueUsd: 1_000,
  };

  it("holds when banked fees cover the mark dip (equity drawdown, not mark)", async () => {
    // Equity = 800 + 150 banked = 950 → 5% equity drawdown < 10% stop.
    // The fee-blind mark drawdown (20%) would have exited.
    const result = await evaluateReplayPool({
      ...base,
      position: { ...trailingPosition, cumulativeFeesClaimedUsd: 150 },
      openPositions: [],
      trailingStopConfirmCycles: 1,
    });

    expect(result.decision.action).toBe("HOLD");
    expect(result.trailingBreachCount).toBe(0);
  });

  it("requires consecutive breach confirmations before firing (live default 2)", async () => {
    const firstBreach = await evaluateReplayPool({
      ...base,
      position: trailingPosition,
      openPositions: [],
      trailingStopConfirmCycles: 2,
      trailingBreachCount: 0,
    });
    expect(firstBreach.decision.action).toBe("HOLD");
    expect(firstBreach.trailingBreachCount).toBe(1);

    const confirmed = await evaluateReplayPool({
      ...base,
      position: trailingPosition,
      openPositions: [],
      trailingStopConfirmCycles: 2,
      trailingBreachCount: firstBreach.trailingBreachCount,
    });
    expect(confirmed.decision.action).toBe("EXIT");
    expect(confirmed.decision.confidence).toBe(0.8); // live trailing-stop confidence
    expect(confirmed.decision.reasoning).toContain("[trailing-stop]");
    expect(confirmed.decision.reasoning).toContain("(2/2 cycles)");
    expect(confirmed.trailingBreachCount).toBe(2);
  });

  it("resets the breach counter on a non-breaching cycle", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: { ...trailingPosition, currentValueUsd: 995 },
      openPositions: [],
      trailingStopConfirmCycles: 2,
      trailingBreachCount: 1,
    });

    expect(result.decision.action).toBe("HOLD");
    expect(result.trailingBreachCount).toBe(0);
  });

  it("exempts launch-mode positions from the trailing stop entirely", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: { ...trailingPosition, positionMode: "launch" as const },
      openPositions: [],
      trailingStopConfirmCycles: 1,
      // prev > 0: a reset-to-0 bug would also pass with prev=0 — pin pass-through.
      trailingBreachCount: 3,
    });

    expect(result.decision.action).toBe("HOLD");
    // Live returns before touching the counter — passes through untouched.
    expect(result.trailingBreachCount).toBe(3);
  });

  it("fires at the third confirmation with (n/3 cycles) reasoning", async () => {
    const secondBreach = await evaluateReplayPool({
      ...base,
      position: trailingPosition,
      openPositions: [],
      trailingStopConfirmCycles: 3,
      trailingBreachCount: 1,
    });
    expect(secondBreach.decision.action).toBe("HOLD");
    expect(secondBreach.trailingBreachCount).toBe(2);

    const thirdBreach = await evaluateReplayPool({
      ...base,
      position: trailingPosition,
      openPositions: [],
      trailingStopConfirmCycles: 3,
      trailingBreachCount: secondBreach.trailingBreachCount,
    });
    expect(thirdBreach.decision.action).toBe("EXIT");
    expect(thirdBreach.decision.reasoning).toContain("(3/3 cycles)");
  });

  it("fires immediately on a stale counter already past the requirement", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: trailingPosition,
      openPositions: [],
      trailingStopConfirmCycles: 2,
      trailingBreachCount: 5,
    });

    expect(result.decision.action).toBe("EXIT");
    expect(result.decision.reasoning).toContain("(6/2 cycles)");
  });

  it("clamps programmatic confirm-cycle values into the live [1,10] domain", async () => {
    const zeroRequired = await evaluateReplayPool({
      ...base,
      position: trailingPosition,
      openPositions: [],
      trailingStopConfirmCycles: 0, // clamps to 1: first breach fires
      trailingBreachCount: 0,
    });
    expect(zeroRequired.decision.action).toBe("EXIT");
    expect(zeroRequired.decision.reasoning).toContain("(1/1 cycles)");
  });

  it("treats trailingStopPct 0 as breach-on-any-drawdown (and only then)", async () => {
    const atPeak = await evaluateReplayPool({
      ...base,
      position: { ...trailingPosition, currentValueUsd: 1_000 },
      openPositions: [],
      trailingStopPct: 0,
      trailingStopConfirmCycles: 1,
    });
    expect(atPeak.decision.action).toBe("HOLD");
    expect(atPeak.trailingBreachCount).toBe(0);

    const belowPeak = await evaluateReplayPool({
      ...base,
      position: { ...trailingPosition, currentValueUsd: 999 },
      openPositions: [],
      trailingStopPct: 0,
      trailingStopConfirmCycles: 1,
    });
    expect(belowPeak.decision.action).toBe("EXIT");
  });

  it("seeds the peak at the deposited size (live null-peak fallback equivalent)", async () => {
    // highestValueUsd == depositedUsd is the driver's ENTER seed; a 20% mark
    // drop from it must breach exactly like a ratcheted peak would.
    const result = await evaluateReplayPool({
      ...base,
      position: { ...trailingPosition, highestValueUsd: 1_000, depositedUsd: 1_000 },
      openPositions: [],
      trailingStopConfirmCycles: 1,
    });
    expect(result.decision.action).toBe("EXIT");
  });

  // ─── TA-exhaustion EXIT (BR8) ─────────────────────────────────────────────

  // Flat 100 ×30 then a sharp rise: RSI(2) saturates and the close breaks
  // the Bollinger upper band (confluence the live vote requires).
  const taCloses = [...Array.from({ length: 30 }, () => 100), 102, 104, 107, 111, 116, 122, 130];
  const taPosition = {
    poolAddress: "pool-a",
    positionPubKey: "position-1",
    lowerBinId: 90,
    upperBinId: 110,
    depositedUsd: 1_000,
    currentValueUsd: 1_050,
    highestValueUsd: 1_050,
    cumulativeFeesClaimedUsd: 20,
  };
  const taPolicy = {
    enabled: true,
    rsiThreshold: 90,
    minHoldMs: 0,
    minNetUsd: 0,
    minNetPct: 0.01,
  } as const;

  it("fires a TA-exhaustion EXIT at confidence 1 on confluence + maturity", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      taCloses,
      positionAgeMs: 86_400_000,
      taPolicy,
      trailingBreachCount: 2,
    });

    expect(result.decision.action).toBe("EXIT");
    expect(result.decision.confidence).toBe(1);
    expect(result.decision.reasoning).toContain("[ta-exhaustion]");
    // TA short-circuits the trailing check (live ?? chain): counter untouched.
    expect(result.trailingBreachCount).toBe(2);
  });

  it("does not vote on cold closes (<35 points, fail-open)", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      taCloses: taCloses.slice(0, 20),
      positionAgeMs: 86_400_000,
      taPolicy,
    });

    expect(result.decision.action).toBe("HOLD");
  });

  it("applies the relative TA profit floor (minNetPct) on top of minNetUsd", async () => {
    // Projected net ≈ +$60 on a $1,000 position; a 10% relative floor ($100)
    // blocks it, while minNetPct=0 admits the same confluence exit.
    const blocked = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      taCloses,
      positionAgeMs: 86_400_000,
      taPolicy: { ...taPolicy, minNetUsd: 0, minNetPct: 0.1 },
    });
    expect(blocked.decision.action).toBe("HOLD");

    const allowed = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      taCloses,
      positionAgeMs: 86_400_000,
      taPolicy: { ...taPolicy, minNetUsd: 0, minNetPct: 0 },
    });
    expect(allowed.decision.action).toBe("EXIT");
    expect(allowed.decision.reasoning).toContain("[ta-exhaustion]");
  });

  it("respects the maturity min-hold even with confluence present", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      taCloses,
      positionAgeMs: 6 * 3_600_000, // 6h < 12h floor
      taPolicy: { ...taPolicy, minHoldMs: 12 * 3_600_000 },
    });

    expect(result.decision.action).toBe("HOLD");
  });

  it("P&L gate blocks a losing exhaustion exit regardless of measured fee/IL", async () => {
    const losing = {
      ...taPosition,
      currentValueUsd: 700,
      highestValueUsd: 1_000,
      cumulativeFeesClaimedUsd: 0,
    };
    for (const feeIlRatio of [0.5, 2]) {
      const gated = await evaluateReplayPool({
        ...base,
        // trailingStopPct 0.9 isolates the TA gate (mark DD is 30%).
        trailingStopPct: 0.9,
        position: losing,
        openPositions: [],
        taCloses,
        positionAgeMs: 86_400_000,
        taPolicy,
        metrics: { ...metrics, feeIlRatio, feeIlModel: feeIlModelForRatio(feeIlRatio) },
      });
      expect(gated.decision.action).toBe("HOLD");
    }
  });

  it("TA preempts IL-dominance when both would fire on a profitable position (live ?? chain order)", async () => {
    const result = await evaluateReplayPool({
      ...base,
      // TA projected net ≈ +$29.5 (mark 1030 + fees 10 − deposit 1000 − costs)
      // AND IL dominance also holds: hodl 1200 − mark 1030 = 170 > fees 10 × 2
      // and > $5 floor.
      position: { ...ilPosition, currentValueUsd: 1_030, hodlValueUsd: 1_200 },
      openPositions: [],
      ilProtectionEnabled: true,
      taCloses,
      positionAgeMs: 86_400_000,
      taPolicy,
      trailingBreachCount: 1,
    });

    expect(result.decision.action).toBe("EXIT");
    expect(result.decision.reasoning).toContain("[ta-exhaustion]");
    expect(result.trailingBreachCount).toBe(1); // untouched (short-circuit)
  });

  it("falls through to IL-dominance when the TA P&L gate blocks", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 800 },
      openPositions: [],
      ilProtectionEnabled: true,
      taCloses,
      positionAgeMs: 86_400_000,
      taPolicy,
      metrics: { ...metrics, feeIlRatio: 0.5, feeIlModel: feeIlModelForRatio(0.5) },
    });

    expect(result.decision.action).toBe("EXIT");
    expect(result.decision.reasoning).toContain("IL dominance");
  });

  it("modeled (geckoterminal) fee/IL cannot admit a losing TA exit", async () => {
    const losing = {
      ...taPosition,
      currentValueUsd: 700,
      highestValueUsd: 1_000,
      cumulativeFeesClaimedUsd: 0,
    };
    const result = await evaluateReplayPool({
      ...base,
      trailingStopPct: 0.9,
      position: losing,
      openPositions: [],
      taCloses,
      positionAgeMs: 86_400_000,
      taPolicy,
      metrics: {
        ...metrics,
        provenance: "geckoterminal",
        feeIlRatio: 5,
        feeIlModel: feeIlModelForRatio(5),
      },
    });

    expect(result.decision.action).toBe("HOLD");
  });

  // ─── Yield-regression EXIT (BR9) ──────────────────────────────────────────

  const yieldMetrics = (fees24hUsd: number, statsSource: PoolMetrics["provenance"] = "datapi") => ({
    ...metrics,
    provenance: statsSource,
    // SAFETY: fixture pool carries only the fields the kernel reads
    // (tvl/fees/statsSource); the cast mirrors the file's pool fixture above.
    pool: { tvlUsd: 200_000, fees24hUsd, statsSource } as PoolMetrics["pool"],
  });

  it("fires yield-regression when measured APR decays below half the entry baseline", async () => {
    // Entry 500% APR; current = 2000×36500/200000 = 365% < 250% threshold? No —
    // 365 > 250, so use fees 1000 → 182.5% < 250% ✓.
    const result = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: yieldMetrics(1_000),
      yieldEntryAprPct: 500,
      yieldMature: true,
    });

    expect(result.decision.action).toBe("EXIT");
    expect(result.decision.confidence).toBe(1);
    expect(result.decision.reasoning).toContain("[yield-regression] APR 183% < 50% of entry 500%");
  });

  it("holds yield-regression while immature, on modeled sources, and for launch mode", async () => {
    const immature = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: yieldMetrics(1_000),
      yieldEntryAprPct: 500,
      yieldMature: false,
    });
    expect(immature.decision.action).toBe("HOLD");

    const modeled = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: yieldMetrics(1_000, "geckoterminal"),
      yieldEntryAprPct: 500,
      yieldMature: true,
    });
    expect(modeled.decision.action).toBe("HOLD");

    const launch = await evaluateReplayPool({
      ...base,
      position: { ...taPosition, positionMode: "launch" as const },
      openPositions: [],
      metrics: yieldMetrics(1_000),
      yieldEntryAprPct: 500,
      yieldMature: true,
    });
    expect(launch.decision.action).toBe("HOLD");
  });

  it("hold-bias suppresses yield-regression on in-range, near-deposit positions", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: taPosition, // mark 1050 ≥ 90% of 1000, outOfRange unset
      openPositions: [],
      metrics: yieldMetrics(1_000),
      yieldEntryAprPct: 500,
      yieldMature: true,
      holdBiasEnabled: true,
    });

    expect(result.decision.action).toBe("HOLD");
  });

  it("yield-regression branches: null entry, zero TVL, exact threshold, custom pct", async () => {
    const noEntry = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: yieldMetrics(1_000),
      yieldEntryAprPct: null,
      yieldMature: true,
    });
    expect(noEntry.decision.action).toBe("HOLD");

    const zeroTvl = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: {
        ...yieldMetrics(1_000),
        // SAFETY: fixture pool carries only kernel-read fields (see yieldMetrics).
        pool: { tvlUsd: 0, fees24hUsd: 1_000, statsSource: "datapi" } as PoolMetrics["pool"],
      },
      yieldEntryAprPct: 500,
      yieldMature: true,
    });
    expect(zeroTvl.decision.action).toBe("HOLD");

    // Exact threshold: current 365% == 0.5 × entry 730% → strict < holds.
    const atThreshold = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: yieldMetrics(2_000),
      yieldEntryAprPct: 730,
      yieldMature: true,
    });
    expect(atThreshold.decision.action).toBe("HOLD");

    // Custom pct 0.9: 365 < 450 fires where the 0.5 default would hold.
    const customPct = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: yieldMetrics(2_000),
      yieldEntryAprPct: 500,
      yieldMature: true,
      yieldRegressionPct: 0.9,
    });
    expect(customPct.decision.action).toBe("EXIT");
    expect(customPct.decision.reasoning).toContain("[yield-regression]");
  });

  it("hold-bias does not suppress yield-regression when out-of-range or underwater", async () => {
    const oor = await evaluateReplayPool({
      ...base,
      position: { ...taPosition, outOfRange: true },
      openPositions: [],
      metrics: yieldMetrics(1_000),
      yieldEntryAprPct: 500,
      yieldMature: true,
      holdBiasEnabled: true,
    });
    expect(oor.decision.action).toBe("EXIT");

    const underwater = await evaluateReplayPool({
      ...base,
      trailingStopPct: 0.9,
      position: { ...taPosition, currentValueUsd: 800, highestValueUsd: 1_000 },
      openPositions: [],
      metrics: yieldMetrics(1_000),
      yieldEntryAprPct: 500,
      yieldMature: true,
      holdBiasEnabled: true,
    });
    expect(underwater.decision.action).toBe("EXIT");
    expect(underwater.decision.reasoning).toContain("[yield-regression]");
  });

  it("yield-regression preempts trailing with breach counter untouched; TA preempts yield", async () => {
    const yielded = await evaluateReplayPool({
      ...base,
      // Mark 800 vs peak 1000 = trailing breach too — yield must win and
      // leave the counter untouched (?? chain).
      position: { ...taPosition, currentValueUsd: 800, highestValueUsd: 1_000 },
      openPositions: [],
      metrics: yieldMetrics(1_000),
      yieldEntryAprPct: 500,
      yieldMature: true,
      trailingBreachCount: 1,
    });
    expect(yielded.decision.action).toBe("EXIT");
    expect(yielded.decision.reasoning).toContain("[yield-regression]");
    expect(yielded.trailingBreachCount).toBe(1);

    const both = await evaluateReplayPool({
      ...base,
      // Profitable (mark 1050 + fees 20 − deposit 1000 − costs > 0) so the TA
      // profit-exhaustion exit is admitted and preempts yield-regression.
      position: { ...taPosition, currentValueUsd: 1_050, highestValueUsd: 1_050 },
      openPositions: [],
      metrics: yieldMetrics(1_000),
      yieldEntryAprPct: 500,
      yieldMature: true,
      taCloses,
      positionAgeMs: 86_400_000,
      taPolicy,
    });
    expect(both.decision.reasoning).toContain("[ta-exhaustion]");
  });

  // ─── Expected-profit ENTER gate (BR10) ────────────────────────────────────

  const profitMetrics = (fees24hUsd: number) => ({
    ...metrics,
    // SAFETY: fixture pool carries only kernel-read fields (see yieldMetrics).
    pool: {
      tvlUsd: 200_000,
      fees24hUsd,
      statsSource: "datapi",
      binStep: 10,
    } as PoolMetrics["pool"],
  });

  it("blocks ENTER when modeled net over the holding period is ≤ 0", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: profitMetrics(1_000),
      expectedProfit: {
        dailyFeesUsd: 0.5, // ~$0.48/day captured vs ~$90 round trip at $9k size
        holdingDays: 1,
        rangeHalfWidthBins: 10,
        volatilityStddev: 0,
        timeInRangePct: 1,
      },
    });

    expect(result.riskApproved).toBe(false);
    expect(result.rejectTag).toBe("[expected-profit]");
    expect(result.decision.reasoning).toContain("[expected-profit] expected net $");
    expect(result.decision.reasoning).toContain("fees do not cover entry/exit costs");
  });

  it("passes expected-profit when modeled net clears the allowance", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: profitMetrics(1_000),
      expectedProfit: {
        dailyFeesUsd: 500,
        holdingDays: 1,
        rangeHalfWidthBins: 10,
        volatilityStddev: 0,
        timeInRangePct: 1,
      },
    });

    expect(result.decision.action).toBe("ENTER");
    expect(result.riskApproved).toBe(true);
  });

  it("fails open on unmeasurable daily fees (null)", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: profitMetrics(1_000),
      expectedProfit: {
        dailyFeesUsd: null,
        holdingDays: 1,
        rangeHalfWidthBins: 10,
        volatilityStddev: 0,
        timeInRangePct: 1,
      },
    });

    expect(result.decision.action).toBe("ENTER");
    expect(result.riskApproved).toBe(true);
  });

  it("expected-profit frontier: expected == minNet blocks; epsilon above passes; null fails open", async () => {
    const ep = {
      dailyFeesUsd: 500,
      holdingDays: 1,
      rangeHalfWidthBins: 10,
      volatilityStddev: 0,
      timeInRangePct: 1,
    };
    const expected = expectedEnterProfitUsd({
      ...ep,
      positionSizeUsd: 4_000,
      poolTvlUsd: 200_000,
      binStep: 10,
      swapCostPct: undefined,
      harvestCostUsd: undefined,
      conversionCostPct: undefined,
      txCostUsd: undefined,
      timeInRangePct: 1,
    });
    if (expected === null) throw new Error("fixture must be measurable");

    const atFrontier = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: profitMetrics(1_000),
      expectedProfit: { ...ep, minNetUsd: expected },
    });
    expect(atFrontier.rejectTag).toBe("[expected-profit]");

    const aboveFrontier = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: profitMetrics(1_000),
      expectedProfit: { ...ep, minNetUsd: expected - 0.01 },
    });
    expect(aboveFrontier.decision.action).toBe("ENTER");

    // holdingDays 0 → expectedEnterProfitUsd null → fail open (no reject).
    const nullExpected = await evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: profitMetrics(1_000),
      expectedProfit: { ...ep, holdingDays: 0 },
    });
    expect(nullExpected.rejectTag).not.toBe("[expected-profit]");
  });

  // ─── Volume-authenticity + fee/IL EXITs (BR11) ────────────────────────────

  it("fires volume-authenticity exit below threshold (measured only, strict <)", async () => {
    const fired = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: { ...metrics, volumeAuthenticity: 0.5 },
    });
    expect(fired.decision.action).toBe("EXIT");
    expect(fired.decision.confidence).toBe(0.8);
    expect(fired.decision.reasoning).toContain("[volume-authenticity]");

    const atThreshold = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: { ...metrics, volumeAuthenticity: 0.7 },
    });
    expect(atThreshold.decision.action).toBe("HOLD");

    const unmeasured = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: { ...metrics, provenance: "heuristic", volumeAuthenticity: 0.1 },
    });
    expect(unmeasured.decision.action).toBe("HOLD");
  });

  it("hold-bias suppresses volume-auth in-range but not out-of-range", async () => {
    const suppressed = await evaluateReplayPool({
      ...base,
      position: taPosition,
      openPositions: [],
      metrics: { ...metrics, volumeAuthenticity: 0.5 },
      holdBiasEnabled: true,
    });
    expect(suppressed.decision.action).toBe("HOLD");

    const oor = await evaluateReplayPool({
      ...base,
      position: { ...taPosition, outOfRange: true },
      openPositions: [],
      metrics: { ...metrics, volumeAuthenticity: 0.5 },
      holdBiasEnabled: true,
    });
    expect(oor.decision.action).toBe("EXIT");
    expect(oor.decision.reasoning).toContain("[volume-authenticity]");
  });

  it("fires fee/IL exit when mature + measured + bins known + ratio < 0.5", async () => {
    const fired = await evaluateReplayPool({
      ...base,
      trailingStopPct: 0.9,
      position: taPosition,
      openPositions: [],
      metrics: {
        ...metrics,
        feeIlRatio: 0.4,
        feeIlModel: feeIlModelForRatio(0.4),
        volumeAuthenticity: 0.95,
      },
      yieldMature: true,
    });
    expect(fired.decision.action).toBe("EXIT");
    expect(fired.decision.confidence).toBe(0.75);
    expect(fired.decision.reasoning).toContain("[fee-il]");

    const immature = await evaluateReplayPool({
      ...base,
      trailingStopPct: 0.9,
      position: taPosition,
      openPositions: [],
      metrics: {
        ...metrics,
        feeIlRatio: 0.4,
        feeIlModel: feeIlModelForRatio(0.4),
        volumeAuthenticity: 0.95,
      },
      yieldMature: false,
    });
    expect(immature.decision.action).toBe("HOLD");

    const binsUnknown = await evaluateReplayPool({
      ...base,
      trailingStopPct: 0.9,
      position: taPosition,
      openPositions: [],
      metrics: {
        ...metrics,
        feeIlRatio: 0.4,
        feeIlModel: feeIlModelForRatio(0.4),
        volumeAuthenticity: 0.95,
        binUtilizationKnown: false,
      },
      yieldMature: true,
    });
    expect(binsUnknown.decision.action).toBe("HOLD");
  });

  it("fee/IL precedence: volume-auth wins ties; fee/IL preempts yield; counter untouched", async () => {
    const both = await evaluateReplayPool({
      ...base,
      trailingStopPct: 0.9,
      position: taPosition,
      openPositions: [],
      metrics: {
        ...metrics,
        feeIlRatio: 0.4,
        feeIlModel: feeIlModelForRatio(0.4),
        volumeAuthenticity: 0.5,
      },
      yieldMature: true,
      yieldEntryAprPct: 500,
    });
    expect(both.decision.reasoning).toContain("[volume-authenticity]");

    const feeIlFirst = await evaluateReplayPool({
      ...base,
      trailingStopPct: 0.9,
      position: { ...taPosition, currentValueUsd: 800, highestValueUsd: 1_000 },
      openPositions: [],
      metrics: {
        ...metrics,
        feeIlRatio: 0.4,
        feeIlModel: feeIlModelForRatio(0.4),
        volumeAuthenticity: 0.95,
        // SAFETY: fixture pool carries only kernel-read fields (see yieldMetrics).
        pool: {
          tvlUsd: 200_000,
          fees24hUsd: 1_000,
          statsSource: "datapi",
          binStep: 10,
        } as PoolMetrics["pool"],
      },
      yieldMature: true,
      yieldEntryAprPct: 500,
      trailingBreachCount: 1,
    });
    expect(feeIlFirst.decision.reasoning).toContain("[fee-il]");
    expect(feeIlFirst.trailingBreachCount).toBe(1);
  });

  it("holds and resets when equity sits above the recorded peak", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: { ...trailingPosition, currentValueUsd: 1_100 },
      openPositions: [],
      trailingStopConfirmCycles: 2,
      trailingBreachCount: 2,
    });

    expect(result.decision.action).toBe("HOLD");
    expect(result.trailingBreachCount).toBe(0);
  });

  it("does not breach at exactly the threshold (strict >)", async () => {
    const result = await evaluateReplayPool({
      ...base,
      position: { ...trailingPosition, currentValueUsd: 900 }, // exactly 10%
      openPositions: [],
      trailingStopConfirmCycles: 1,
    });

    expect(result.decision.action).toBe("HOLD");
    expect(result.trailingBreachCount).toBe(0);
  });
});
