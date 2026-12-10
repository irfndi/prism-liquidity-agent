import { describe, expect, it } from "vitest";
import { evaluateReplayPool } from "../engine/cycle/evaluate-pool.js";
import { evaluateRisk } from "../engine/risk-service.js";
import type { PoolMetrics, Position } from "../engine/types.js";

const metrics: PoolMetrics = {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  pool: { tvlUsd: 200_000 } as PoolMetrics["pool"],
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  binArray: {} as PoolMetrics["binArray"],
  tvlVelocity: 0,
  // feeIl 3.0 → static confidence exactly 0.65 (passes the gate at drift 0).
  feeIlRatio: 3,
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
  it("caps an ENTER through the same per-pool risk gate as the engine", () => {
    const result = evaluateReplayPool({ ...base, position: undefined, openPositions: [] });

    expect(result.decision.action).toBe("ENTER");
    expect(result.riskApproved).toBe(true);
    expect(result.adjustedSizeUsd).toBe(4_000);
  });

  it("forces a capital-protection EXIT when the trailing stop is breached", () => {
    const result = evaluateReplayPool({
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

  it("rejects ENTER when provenance confidence falls below the gate (feeIl 2.0 static)", () => {
    const result = evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: { ...metrics, feeIlRatio: 2 },
    });

    expect(result.riskApproved).toBe(false);
    expect(result.riskReason).toContain("below threshold");
  });

  it("rejects ENTER at the fee/IL hard floor and candidate gate (live tags)", () => {
    const lowFeeIl = evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: { ...metrics, feeIlRatio: 0.5 },
    });
    expect(lowFeeIl.riskApproved).toBe(false);
    expect(lowFeeIl.rejectTag).toBe("[fee-il-gate]");

    const lowAuth = evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      metrics: { ...metrics, volumeAuthenticity: 0.5 },
    });
    expect(lowAuth.riskApproved).toBe(false);
    expect(lowAuth.rejectTag).toBe("[candidate-gate]");
  });

  it("sizes ENTER from cash via computeEntrySizeUsd when wallet is supplied", () => {
    const result = evaluateReplayPool({
      ...base,
      position: undefined,
      openPositions: [],
      walletBalanceUsd: 400,
    });
    // min(0.5*400, 0.5%*100000, 500) = 200 (risk allocation cap 40% of 10k does not bind)
    expect(result.decision.action).toBe("ENTER");
    expect(result.adjustedSizeUsd).toBe(200);
  });

  it("matches the engine decision for a recorded trailing-stop snapshot", () => {
    const position = {
      poolAddress: "pool-a",
      positionPubKey: "position-1",
      lowerBinId: 90,
      upperBinId: 110,
      depositedUsd: 1_000,
      currentValueUsd: 800,
      highestValueUsd: 1_000,
    };
    const replay = evaluateReplayPool({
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

  it("rejects ENTER when the W10 per-pool position cap is reached", () => {
    const positions = [1, 2].map((index) => ({
      poolAddress: "pool-a",
      positionPubKey: `position-${index}`,
      lowerBinId: 90,
      upperBinId: 110,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      highestValueUsd: 1_000,
    }));
    const result = evaluateReplayPool({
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

  it("fires an IL-dominance EXIT when OOR IL exceeds fees × factor and the USD floor", () => {
    const result = evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 900 }, // IL = 100
      openPositions: [],
      ilProtectionEnabled: true,
      ilDominanceExitFactor: 2,
      ilDominanceMinUsd: 5,
    });

    expect(result.decision.action).toBe("EXIT");
    expect(result.decision.reasoning).toContain("IL dominance");
    expect(result.riskApproved).toBe(true);
  });

  it("does NOT fire the IL-dominance EXIT when IL protection is off", () => {
    const result = evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 900 }, // IL = 100
      openPositions: [],
      ilProtectionEnabled: false,
    });

    // IL dominance is off → the position falls through to HOLD (drawdown 5% < 10%)
    expect(result.decision.action).toBe("HOLD");
  });

  it("does NOT fire the IL-dominance EXIT when the position is in range", () => {
    const result = evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 900, outOfRange: false },
      openPositions: [],
      ilProtectionEnabled: true,
    });

    expect(result.decision.action).toBe("HOLD");
  });

  it("does NOT fire the IL-dominance EXIT when IL is below the USD floor", () => {
    const result = evaluateReplayPool({
      ...base,
      position: { ...ilPosition, currentValueUsd: 903 }, // IL = 97 > fees*2=20, < floor 100
      openPositions: [],
      ilProtectionEnabled: true,
      ilDominanceExitFactor: 2,
      ilDominanceMinUsd: 100,
    });

    expect(result.decision.action).toBe("HOLD");
  });

  it("keeps legacy replay callers behavior-identical when IL inputs are absent", () => {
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
    const result = evaluateReplayPool({
      ...base,
      position: legacy,
      openPositions: [legacy],
    });

    expect(result.decision.action).toBe("HOLD");
  });
});
