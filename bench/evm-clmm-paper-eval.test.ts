/**
 * Pure read-only BSC / Base EVM CLMM 3-rung below-spot ladder paper evaluator
 * (`engine/venues/evm-clmm-paper-eval.ts`).
 *
 * Scenarios pinned:
 *  - chain/registry shape (BSC 56, Base 8453, protocol lists, gas schedule,
 *    Solana $1.68 comparison baseline, default 3-rung weights sum to 1);
 *  - flat rally: unfilled below-spot rungs, zero IL vs HODL, gas-only drag;
 *  - dip-and-bounce: multi-rung fills, measured fee capture, high fee retention;
 *  - deep crash: honest IL + stop-loss exits at the first threshold breach and
 *    ignores later (worse) observations;
 *  - missing measured volume/fee-rate/TVL: explicit `null` fail-closed (and a
 *    fee transition known -> unknown mid-series returns `maxDrawdownUsd: null`
 *    instead of manufacturing a phantom drawdown equal to prior fees);
 *  - Uniswap V3 half-open rung bounds: a boundary price ($75 / $45) activates
 *    exactly one rung (never both neighbours), and touching an upper edge
 *    ($99) with 0% base converted stays `"unfilled"`;
 *  - invalid rung weights / geometry / chain / protocol: rejected.
 */
import { describe, expect, it } from "vitest";
import {
  EVM_CLMM_CHAINS,
  EVM_CLMM_DEFAULT_RUNGS,
  evaluateEvmClmmLadderPaper,
  type EvmClmmLadderEvaluation,
  type EvmClmmLadderMetrics,
  type EvmClmmObservation,
  type EvmClmmRungSpec,
} from "../engine/venues/evm-clmm-paper-eval.js";

const DEPOSITED = 1_000;
const ENTRY = 100;

function observation(
  timestampMs: number,
  priceUsd: number,
  overrides: Partial<EvmClmmObservation> = {},
): EvmClmmObservation {
  return {
    timestampMs,
    priceUsd,
    volumeUsd: 1_000_000,
    feeRatePct: 0.3,
    poolTvlUsd: 100_000,
    ...overrides,
  };
}

function expectOk(result: EvmClmmLadderEvaluation): EvmClmmLadderMetrics {
  if (!result.ok) {
    throw new Error(
      `expected ok evaluation, got rejection ${result.rejection}: ${result.reasons.join("; ")}`,
    );
  }
  return result;
}

describe("EVM CLMM chain + ladder defaults", () => {
  it("describes BSC (56) and Base (8453) with realistic gas + Solana comparison baseline", () => {
    const bsc = EVM_CLMM_CHAINS.bsc;
    const base = EVM_CLMM_CHAINS.base;
    expect(bsc.chainId).toBe(56);
    expect(base.chainId).toBe(8453);
    expect(bsc.poolKind).toBe("uniswap_v3");
    expect(base.poolKind).toBe("uniswap_v3");
    expect(bsc.protocols.map((protocol) => protocol.id)).toEqual(["pancake-swap-v3", "uniswap-v3"]);
    expect(base.protocols.map((protocol) => protocol.id)).toEqual([
      "uniswap-v3",
      "aerodrome-slipstream",
    ]);
    const bscRoundTrip =
      bsc.defaultGasUsd.mintUsd + bsc.defaultGasUsd.claimUsd + bsc.defaultGasUsd.closeUsd;
    const baseRoundTrip =
      base.defaultGasUsd.mintUsd + base.defaultGasUsd.claimUsd + base.defaultGasUsd.closeUsd;
    expect(bscRoundTrip).toBeCloseTo(0.12, 9);
    expect(baseRoundTrip).toBeCloseTo(0.06, 9);
    expect(bsc.solanaComparisonOverheadUsd).toBe(1.68);
    expect(base.solanaComparisonOverheadUsd).toBe(1.68);
  });

  it("ships the default 3-rung below-spot ladder with weights summing to 1", () => {
    expect(EVM_CLMM_DEFAULT_RUNGS.map((rung) => [rung.lowerDropPct, rung.upperDropPct])).toEqual([
      [0.25, 0.01],
      [0.55, 0.25],
      [0.8, 0.55],
    ]);
    const totalWeight = EVM_CLMM_DEFAULT_RUNGS.reduce((sum, rung) => sum + rung.weight, 0);
    expect(totalWeight).toBeCloseTo(1, 9);
  });
});

describe("evaluateEvmClmmLadderPaper — flat rally", () => {
  it("keeps all below-spot rungs unfilled with zero IL, fees 0 and gas-only net PnL on BSC + Base", () => {
    const series = [observation(1_000, 105), observation(2_000, 115), observation(3_000, 130)];
    const bsc = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: series,
        tickSpacing: 60,
      }),
    );
    expect(bsc.chainId).toBe(56);
    expect(bsc.protocol).toBe("pancake-swap-v3");
    expect(bsc.tickSpacingBps).toBe(60);
    expect(bsc.rungs.map((rung) => rung.fillStatus)).toEqual(["unfilled", "unfilled", "unfilled"]);
    expect(bsc.rungs.every((rung) => rung.inRangeIntervals === 0)).toBe(true);
    expect(bsc.accruedFeesUsd).toBe(0);
    expect(bsc.lpValueUsd).toBeCloseTo(DEPOSITED, 9);
    expect(bsc.hodlValueUsd).toBe(DEPOSITED);
    expect(bsc.vsHodlDeltaUsd).toBeCloseTo(0, 9);
    expect(bsc.maxDrawdownUsd).toBe(0);
    // 3 rungs * (mint 0.04 + close 0.04), no claims.
    expect(bsc.gasOverheadUsd).toBeCloseTo(0.24, 9);
    expect(bsc.feeIncludedNetPnlUsd).toBeCloseTo(-0.24, 9);
    expect(bsc.feeRetentionPct).toBeNull();
    expect(bsc.solanaComparisonOverheadUsd).toBe(1.68);
    expect(bsc.solanaOverheadComparisonDeltaUsd).toBeCloseTo(0.24 - 1.68, 9);

    const base = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "base",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: series,
        tickSpacing: 10,
      }),
    );
    expect(base.chainId).toBe(8453);
    expect(base.protocol).toBe("uniswap-v3");
    expect(base.tickSpacingBps).toBe(10);
    expect(base.gasOverheadUsd).toBeCloseTo(0.12, 9);
    expect(base.feeIncludedNetPnlUsd).toBeCloseTo(-0.12, 9);
    expect(base.solanaOverheadComparisonDeltaUsd).toBeCloseTo(0.12 - 1.68, 9);
    expect(base.vsHodlDeltaUsd).toBeCloseTo(0, 9);
  });
});

describe("evaluateEvmClmmLadderPaper — dip-and-bounce", () => {
  it("captures fees across multiple rungs and exits with high fee retention once price recovers", () => {
    // Ranges: rung1 [75,99], rung2 [45,75], rung3 [20,45].
    const series = [
      observation(1_000, 90), // rung1 active
      observation(2_000, 70), // rung2 active, rung1 fully converted
      observation(3_000, 50), // rung2 active
      observation(4_000, 44), // rung3 active, rung2 fully converted
      observation(5_000, 100), // bounce above all bands: all back to quote
    ];
    const bsc = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        protocol: "pancake-swap-v3",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: series,
      }),
    );
    expect(bsc.exitReason).toBe("series-end");
    expect(bsc.stoppedOut).toBe(false);
    expect(bsc.observationsEvaluated).toBe(5);
    expect(bsc.rungs.map((rung) => rung.fillStatus)).toEqual(["filled", "filled", "partial"]);
    expect(bsc.rungs.map((rung) => rung.inRangeIntervals)).toEqual([1, 2, 1]);
    expect(bsc.rungs.every((rung) => (rung.accruedFeesUsd ?? 0) > 0)).toBe(true);
    expect(bsc.accruedFeesUsd).not.toBeNull();
    expect(bsc.accruedFeesUsd!).toBeGreaterThan(0);
    // Fees counted once: LP mark returned to deposited when price is back above all bands.
    expect(bsc.lpValueUsd).toBeCloseTo(DEPOSITED, 9);
    expect(bsc.vsHodlDeltaUsd).toBeCloseTo(0, 9);
    expect(bsc.maxDrawdownUsd).toBeGreaterThan(0);
    // 3 rungs * (mint + close) + 3 active rungs * claim = 0.36 on BSC.
    expect(bsc.gasOverheadUsd).toBeCloseTo(0.36, 9);
    expect(bsc.feeIncludedNetPnlUsd).toBeCloseTo(
      bsc.lpValueUsd + bsc.accruedFeesUsd! - DEPOSITED - bsc.gasOverheadUsd,
      9,
    );
    expect(bsc.feeIncludedNetPnlUsd!).toBeGreaterThan(0);
    expect(bsc.feeRetentionPct).not.toBeNull();
    expect(bsc.feeRetentionPct!).toBeGreaterThan(95);
    expect(bsc.solanaOverheadComparisonDeltaUsd).toBeCloseTo(0.36 - 1.68, 9);

    const base = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "base",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: series,
      }),
    );
    expect(base.gasOverheadUsd).toBeCloseTo(0.18, 9);
    // Same fee stream, Base gas is 0.18 cheaper than BSC gas.
    expect(base.accruedFeesUsd).toBeCloseTo(bsc.accruedFeesUsd!, 9);
    expect(base.feeIncludedNetPnlUsd! - bsc.feeIncludedNetPnlUsd!).toBeCloseTo(0.18, 9);
    expect(base.feeRetentionPct!).toBeGreaterThan(95);
    expect(base.solanaOverheadComparisonDeltaUsd).toBeCloseTo(0.18 - 1.68, 9);
  });
});

describe("evaluateEvmClmmLadderPaper — deep crash + stop-loss", () => {
  const crashSeries = [
    observation(1_000, 70),
    observation(2_000, 40),
    observation(3_000, 10),
    observation(4_000, 5),
  ];

  it("stops out at the first threshold breach with honest IL and ignores later observations", () => {
    const stopped = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: crashSeries,
        stopLossPct: 0.35,
      }),
    );
    expect(stopped.stoppedOut).toBe(true);
    expect(stopped.exitReason).toBe("stop-loss");
    expect(stopped.exitPriceUsd).toBe(10);
    expect(stopped.exitTimestampMs).toBe(3_000);
    expect(stopped.observationsEvaluated).toBe(3);
    expect(stopped.rungs.map((rung) => rung.fillStatus)).toEqual(["filled", "filled", "filled"]);
    expect(stopped.vsHodlDeltaUsd).toBeLessThan(-700);
    expect(stopped.lpValueUsd).toBeGreaterThan(0);
    expect(stopped.lpValueUsd).toBeLessThan(DEPOSITED * 0.25);
    expect(stopped.maxDrawdownUsd).toBeGreaterThan(DEPOSITED * 0.7);
    expect(stopped.feeIncludedNetPnlUsd).not.toBeNull();
    expect(stopped.feeIncludedNetPnlUsd!).toBeLessThan(0);
    expect(stopped.warnings.some((warning) => warning.includes("stop-loss"))).toBe(true);
  });

  it("without stop-loss (0) keeps falling with the series and realizes a deeper loss", () => {
    const held = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: crashSeries,
        stopLossPct: 0,
      }),
    );
    expect(held.stoppedOut).toBe(false);
    expect(held.exitReason).toBe("series-end");
    expect(held.exitPriceUsd).toBe(5);
    expect(held.exitTimestampMs).toBe(4_000);
    expect(held.observationsEvaluated).toBe(4);
    expect(held.lpValueUsd).toBeLessThan(100);
    expect(held.vsHodlDeltaUsd).toBeLessThan(-900);
    expect(held.maxDrawdownUsd).toBeGreaterThan(850);
    // Stop-loss saved the difference between the exit mark and the final mark.
    const stopped = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: crashSeries,
        stopLossPct: 0.35,
      }),
    );
    expect(stopped.lpValueUsd).toBeGreaterThan(held.lpValueUsd);
  });
});

describe("evaluateEvmClmmLadderPaper — half-open Uniswap V3 rung bounds", () => {
  it("activates exactly one rung on the shared $75 / $45 boundaries (never both)", () => {
    // Default rungs: rung1 [75,99], rung2 [45,75], rung3 [20,45].
    const atSeventyFive = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: [observation(1_000, 75)],
      }),
    );
    expect(atSeventyFive.rungs.map((rung) => rung.inRangeIntervals)).toEqual([1, 0, 0]);
    expect(atSeventyFive.rungs.map((rung) => rung.fillStatus)).toEqual([
      "filled",
      "unfilled",
      "unfilled",
    ]);
    // 3 rungs * (mint + close) + ONE claim, not two.
    expect(atSeventyFive.gasOverheadUsd).toBeCloseTo(0.28, 9);

    const atFortyFive = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: [observation(1_000, 45)],
      }),
    );
    expect(atFortyFive.rungs.map((rung) => rung.inRangeIntervals)).toEqual([0, 1, 0]);
    expect(atFortyFive.gasOverheadUsd).toBeCloseTo(0.28, 9);
  });

  it("keeps a touch of the upper edge ($99, 0% base converted) unfilled with no active rung", () => {
    const touchedUpper = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: [observation(1_000, 99)],
      }),
    );
    expect(touchedUpper.rungs.map((rung) => rung.inRangeIntervals)).toEqual([0, 0, 0]);
    expect(touchedUpper.rungs.map((rung) => rung.fillStatus)).toEqual([
      "unfilled",
      "unfilled",
      "unfilled",
    ]);
    // No in-range rung means measured zero fees and no claim gas.
    expect(touchedUpper.accruedFeesUsd).toBe(0);
    expect(touchedUpper.gasOverheadUsd).toBeCloseTo(0.24, 9);
  });
});

describe("evaluateEvmClmmLadderPaper — max drawdown never jumps when fees go unknown", () => {
  it("returns maxDrawdownUsd null after a known-fee observation when fees become unknown at an unchanged price", () => {
    const known = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: [observation(1_000, 90), observation(2_000, 90)],
      }),
    );
    expect(known.accruedFeesUsd).not.toBeNull();
    expect(known.accruedFeesUsd!).toBeGreaterThan(0);
    expect(known.maxDrawdownUsd).toBe(0);

    const transitioned = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: [observation(1_000, 90), observation(2_000, 90, { feeRatePct: null })],
      }),
    );
    // Fees accrue on observation 0, then observation 1 lacks measured inputs at
    // the SAME price: a fee-blind equity mark would show a drawdown equal to the
    // prior accrued fees. The honest answer is unknown, never a phantom jump.
    expect(transitioned.accruedFeesUsd).toBeNull();
    expect(transitioned.feeIncludedNetPnlUsd).toBeNull();
    expect(transitioned.maxDrawdownUsd).toBeNull();
  });
});

describe("evaluateEvmClmmLadderPaper — fail-closed fees + input validation", () => {
  it("returns explicit null accrued fees / net PnL when an active interval lacks measured volume or fee rate", () => {
    const missingFeeRate = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "base",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: [observation(1_000, 90, { feeRatePct: null })],
      }),
    );
    expect(missingFeeRate.accruedFeesUsd).toBeNull();
    expect(missingFeeRate.feeIncludedNetPnlUsd).toBeNull();
    expect(missingFeeRate.feeRetentionPct).toBeNull();
    expect(missingFeeRate.maxDrawdownUsd).toBeNull();
    expect(missingFeeRate.rungs[0]?.accruedFeesUsd).toBeNull();
    // Mark math still works; no fabricated fees.
    expect(missingFeeRate.lpValueUsd).toBeLessThan(DEPOSITED);

    const missingVolume = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: [observation(1_000, 60, { volumeUsd: undefined })],
      }),
    );
    expect(missingVolume.accruedFeesUsd).toBeNull();
    expect(missingVolume.feeIncludedNetPnlUsd).toBeNull();
    expect(missingVolume.rungs[1]?.accruedFeesUsd).toBeNull();

    const missingTvl = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "base",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: [observation(1_000, 90, { poolTvlUsd: null })],
      }),
    );
    expect(missingTvl.accruedFeesUsd).toBeNull();
    expect(missingTvl.feeIncludedNetPnlUsd).toBeNull();
  });

  it("never needs fee inputs when no rung is in range (unfilled rally accrues measured 0)", () => {
    const result = expectOk(
      evaluateEvmClmmLadderPaper({
        chain: "bsc",
        depositedUsd: DEPOSITED,
        entryPriceUsd: ENTRY,
        observations: [
          {
            timestampMs: 1_000,
            priceUsd: 110,
            volumeUsd: null,
            feeRatePct: null,
            poolTvlUsd: null,
          },
        ],
      }),
    );
    expect(result.accruedFeesUsd).toBe(0);
    expect(result.feeIncludedNetPnlUsd).toBeCloseTo(-result.gasOverheadUsd, 9);
  });

  it("rejects invalid rung weights, geometry, chain, protocol and tick spacing", () => {
    const baseInput = {
      chain: "bsc" as const,
      depositedUsd: DEPOSITED,
      entryPriceUsd: ENTRY,
      observations: [observation(1_000, 100)],
    };
    const badWeightSum: EvmClmmRungSpec[] = [
      { lowerDropPct: 0.25, upperDropPct: 0.01, weight: 0.5 },
      { lowerDropPct: 0.55, upperDropPct: 0.25, weight: 0.5 },
      { lowerDropPct: 0.8, upperDropPct: 0.55, weight: 0.5 },
    ];
    const sumResult = evaluateEvmClmmLadderPaper({ ...baseInput, rungs: badWeightSum });
    expect(sumResult.ok).toBe(false);
    if (!sumResult.ok) {
      expect(sumResult.rejection).toBe("invalid-rung-weights");
      expect(sumResult.reasons.join(" ")).toContain("sum to 1");
    }

    const negativeWeight = evaluateEvmClmmLadderPaper({
      ...baseInput,
      rungs: [
        { lowerDropPct: 0.25, upperDropPct: 0.01, weight: 1.2 },
        { lowerDropPct: 0.55, upperDropPct: 0.25, weight: -0.2 },
      ],
    });
    expect(negativeWeight.ok).toBe(false);
    if (!negativeWeight.ok) {
      expect(negativeWeight.rejection).toBe("invalid-rung-weights");
    }

    const badGeometry = evaluateEvmClmmLadderPaper({
      ...baseInput,
      rungs: [{ lowerDropPct: 0.01, upperDropPct: 0.25, weight: 1 }],
    });
    expect(badGeometry.ok).toBe(false);
    if (!badGeometry.ok) expect(badGeometry.rejection).toBe("invalid-rungs");

    // SAFETY: deliberately invalid runtime chain value to prove the evaluator rejects it.
    const invalidChain = "ethereum" as "bsc";
    const badChain = evaluateEvmClmmLadderPaper({
      ...baseInput,
      chain: invalidChain,
    });
    expect(badChain.ok).toBe(false);
    if (!badChain.ok) expect(badChain.rejection).toBe("invalid-chain");

    const badProtocol = evaluateEvmClmmLadderPaper({
      ...baseInput,
      protocol: "aerodrome-slipstream",
    });
    expect(badProtocol.ok).toBe(false);
    if (!badProtocol.ok) expect(badProtocol.rejection).toBe("invalid-protocol");

    const badTickSpacing = evaluateEvmClmmLadderPaper({ ...baseInput, tickSpacing: 0 });
    expect(badTickSpacing.ok).toBe(false);
    if (!badTickSpacing.ok) expect(badTickSpacing.rejection).toBe("invalid-tick-spacing");
  });
});
