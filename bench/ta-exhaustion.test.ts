/**
 * TA-exhaustion EXIT policy (#237): the confluence is price-only, so the
 * reasoning must not claim a profit the position did not make, and the
 * behavior-changing gates (hold floor, P&L requirement, RSI threshold) are
 * config-driven with behavior-preserving defaults.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import {
  computeBollingerPercentB,
  computeBollingerUpper,
  computeMacdHistogram,
  computeRsi2,
  resolveTaExhaustionPolicy,
  taExhaustionReasoning,
  taExhaustionSignals,
  TA_EXHAUSTION_DEFAULT_POLICY,
  type TaExhaustionPolicy,
  type TaExhaustionExitInput,
} from "../engine/ta-exhaustion.js";
import {
  replayIsTaExhausted as isTaExhausted,
  replayTaExhaustionLabel,
  replayTaExhaustionNetPnlUsd as taExhaustionNetPnlUsd,
  replayTaExhaustionVote as taExhaustionVote,
} from "../engine/ta-exhaustion-replay.js";
import { evaluateTaProfitFloorKernel } from "../engine/blood-ta-profit-floor-kernels.js";
import { maybeTaExhaustionExitKernel } from "../engine/cycle/ta-profit-floor-kernels.js";

async function maybeTaExhaustionExit(input: TaExhaustionExitInput) {
  return Effect.runPromise(maybeTaExhaustionExitKernel(input));
}

async function taExhaustionPnlGateSatisfied(netPnlUsd: number, minNetUsd = 0): Promise<boolean> {
  const decision = await evaluateTaProfitFloorKernel({ netPnlUsd, minNetUsd, minNetPct: 0 });
  return decision.passes;
}

async function taExhaustionEffectiveMinNetUsd(
  policy: Pick<TaExhaustionPolicy, "minNetUsd" | "minNetPct">,
  depositedUsd: number | undefined,
): Promise<number> {
  const decision = await evaluateTaProfitFloorKernel({
    netPnlUsd: 0,
    minNetUsd: policy.minNetUsd,
    minNetPct: policy.minNetPct,
    depositedUsd,
  });
  return decision.effectiveMinNetCents / 100;
}

// 39 flat closes + one uptick: RSI(2) = 100, %B = 1.59 (the exact paper shape
// from the issue: (sqrt(19) + 2) / 4), above BB-upper and first MACD green.
const TRIGGER_CLOSES: readonly number[] = [...Array<number>(39).fill(90), 90.9];

function exitInput(overrides: Partial<TaExhaustionExitInput> = {}): TaExhaustionExitInput {
  return {
    poolAddress: "TaPool111111111111111111111111111111111111",
    positionId: "paper-ta-pos",
    closes: TRIGGER_CLOSES,
    ageMs: 3_600_000,
    netPnlUsd: 5,
    ...overrides,
  };
}

describe("TA-exhaustion reasoning is P&L-honest (#237)", () => {
  const signals = taExhaustionSignals(TRIGGER_CLOSES);
  if (signals === null) throw new Error("trigger fixture must produce signals");

  it("labels a non-negative projected P&L as profit-exhaustion with the net figure", () => {
    const reasoning = taExhaustionReasoning(signals, 2.95, replayTaExhaustionLabel(2.95));
    expect(reasoning).toContain("profit-exhaustion");
    expect(reasoning).toContain("projected +$2.95");
    expect(reasoning).toContain("net of modeled close costs");
  });

  it("never labels a losing exit as profit-exhaustion", () => {
    const reasoning = taExhaustionReasoning(signals, -0.36, replayTaExhaustionLabel(-0.36));
    expect(reasoning).not.toContain("profit-exhaustion");
    expect(reasoning).toContain("losing position");
    expect(reasoning).toContain("projected -$0.36");
  });

  it("reports unknown P&L as unknown instead of claiming either sign", () => {
    const reasoning = taExhaustionReasoning(
      signals,
      Number.NaN,
      replayTaExhaustionLabel(Number.NaN),
    );
    expect(reasoning).not.toContain("profit-exhaustion");
    expect(reasoning).toContain("P&L unknown");
  });

  it("carries the configured RSI threshold into the reasoning", () => {
    const custom = taExhaustionSignals(TRIGGER_CLOSES, 95);
    if (custom === null) throw new Error("trigger fixture must produce signals");
    expect(custom.rsiOverbought).toBe(true);
    expect(taExhaustionReasoning(custom, 1, replayTaExhaustionLabel(1))).toContain("> 95");
  });
});

describe("TA-exhaustion projected P&L (net of modeled close costs)", () => {
  it("a flat paper round trip prices negative by exactly the close cost", () => {
    // The issue's evidence: 10-42 minute holds closed by ta-exhaustion were
    // within ±$0.13 of the deposit; the loss was the round-trip cost.
    const net = taExhaustionNetPnlUsd({
      depositedUsd: 48.07,
      currentValueUsd: 48.07,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: 0,
      paperTrading: true,
    });
    // 2 × 0.5% swaps + 2 × $0.001 txs (measured claim-tx fallback), no
    // harvest/conversion at age 0.
    expect(net).toBeCloseTo(-(2 * 0.005 * 48.07 + 2 * 0.001), 6);
    expect(net).toBeLessThan(0);
  });

  it("adds claimed fees and rewards before debiting close costs", () => {
    const net = taExhaustionNetPnlUsd({
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      cumulativeFeesClaimedUsd: 10,
      cumulativeRewardsClaimedUsd: 2,
      ageMs: 0,
      paperTrading: true,
    });
    // gross 12 − (2 × 0.5% swaps + 2 × $0.001 txs + 5% conversion on $10 fees)
    expect(net).toBeCloseTo(12 - (2 * 0.005 * 1_000 + 2 * 0.001 + 0.05 * 10), 6);
  });

  it("uses a pre-resolved close-cost model override when supplied (research X-leg model)", () => {
    const base = {
      depositedUsd: 100,
      currentValueUsd: 100,
      cumulativeFeesClaimedUsd: 0.5,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: 3_600_000,
      paperTrading: true,
      swapCostPct: 0.005,
    };
    // Generic round-trip count would debit ~$1 > $0.50 fees; the supplied
    // research close cost (unfilled quote bid, X-leg $0) keeps the close
    // profitable by exactly the override.
    const generic = taExhaustionNetPnlUsd(base);
    expect(generic).toBeLessThan(0);
    const withOverride = taExhaustionNetPnlUsd({ ...base, closeCostsUsd: 0.027 });
    expect(withOverride).toBeCloseTo(0.5 - 0.027, 6);
    expect(withOverride).toBeGreaterThan(0);
  });

  it("adds pending live fees and rewards the close sweeps (unreadable → unknown)", () => {
    const base = {
      depositedUsd: 1_000,
      currentValueUsd: 980,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: 0,
      paperTrading: false,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      txCostUsd: 0.005,
    };
    // mark loss 20 + pending 30 − close costs (5 + 2 × 0.005) → +4.99
    expect(taExhaustionNetPnlUsd({ ...base, pendingFeesUsd: 30 })).toBeCloseTo(4.99, 6);
    expect(taExhaustionNetPnlUsd({ ...base, pendingFeesUsd: 0 })).toBeCloseTo(-25.01, 6);
    expect(Number.isNaN(taExhaustionNetPnlUsd({ ...base, pendingFeesUsd: Number.NaN }))).toBe(true);
    // Pending LM rewards are income exactly like pending swap fees.
    expect(taExhaustionNetPnlUsd({ ...base, pendingRewardsUsd: 30 })).toBeCloseTo(4.99, 6);
    expect(Number.isNaN(taExhaustionNetPnlUsd({ ...base, pendingRewardsUsd: Number.NaN }))).toBe(
      true,
    );
  });

  it("debits prior paper rebalance costs the settlement charges", () => {
    const net = taExhaustionNetPnlUsd({
      depositedUsd: 1_000,
      currentValueUsd: 1_011,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: 0,
      paperTrading: true,
      rebalanceCostsUsd: 1.5,
    });
    // 11 − 10.002 close costs − 1.50 rebalance = −0.502 (settlement-identical sign)
    expect(net).toBeCloseTo(-0.502, 6);
  });

  it("a fallback mark (live HODL/deposit) is UNKNOWN, never a profit", () => {
    const net = taExhaustionNetPnlUsd({
      depositedUsd: 1_000,
      currentValueUsd: 1_050,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: 0,
      paperTrading: false,
      markKnown: false,
    });
    expect(Number.isNaN(net)).toBe(true);
  });

  it("a live row without measured entry overhead is UNKNOWN (the ledger books NULL)", () => {
    const net = taExhaustionNetPnlUsd({
      depositedUsd: 1_000,
      currentValueUsd: 1_050,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: 0,
      paperTrading: false,
      entryOverheadKnown: false,
    });
    expect(Number.isNaN(net)).toBe(true);
  });

  it("a transfer-fee leg is UNKNOWN (gross mark differs from the net withdrawal)", () => {
    const net = taExhaustionNetPnlUsd({
      depositedUsd: 1_000,
      currentValueUsd: 1_050,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: 0,
      paperTrading: false,
      transferFeeKnown: false,
    });
    expect(Number.isNaN(net)).toBe(true);
  });

  it("treats a non-finite age as zero days instead of poisoning the projection", () => {
    const net = taExhaustionNetPnlUsd({
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: Number.NaN,
      paperTrading: true,
    });
    expect(Number.isFinite(net)).toBe(true);
  });

  it("the live model debits one exit swap leg plus gas (no conversion)", () => {
    const net = taExhaustionNetPnlUsd({
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      cumulativeFeesClaimedUsd: 5,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: 86_400_000,
      paperTrading: false,
      swapCostPct: 0.005,
      harvestCostUsd: 0.01,
      txCostUsd: 0.005,
    });
    // 5 − (0.005 × 1000 + 2 × 0.005 + 0.01 × 1 day) = −0.02
    expect(net).toBeCloseTo(-0.02, 6);
  });

  it("returns unknown (NaN) when the mark is unpriceable", () => {
    const net = taExhaustionNetPnlUsd({
      depositedUsd: 1_000,
      currentValueUsd: Number.NaN,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      ageMs: 0,
      paperTrading: true,
    });
    expect(Number.isNaN(net)).toBe(true);
  });
});

describe("TA indicator primitives", () => {
  it("RSI(2): flat 50, all-up 100, all-down 0, mixed uses the formula, cold/junk null", () => {
    expect(computeRsi2([100, 100, 100])).toBe(50);
    expect(computeRsi2([100, 101, 102])).toBe(100);
    expect(computeRsi2([100, 99, 98])).toBe(0);
    // +4 then −1 → avgGain 2, avgLoss 0.5 → 100 − 100/(1+4) = 80.
    expect(computeRsi2([100, 104, 103])).toBeCloseTo(80, 10);
    // Longer mixed series exercises Wilder smoothing (gain and loss legs).
    expect(computeRsi2([100, 101, 100, 102, 99])).toBeCloseTo(27.7778, 4);
    expect(computeRsi2([100, 101])).toBeNull();
    expect(computeRsi2([100, 101, Number.NaN])).toBeNull();
  });

  it("Bollinger: cold history null, flat band %B 0.5", () => {
    expect(computeBollingerUpper([...Array<number>(19).fill(100)])).toBeNull();
    expect(computeBollingerPercentB([...Array<number>(19).fill(100)])).toBeNull();
    expect(computeBollingerPercentB([...Array<number>(19).fill(100), Number.NaN])).toBeNull();
    const flat = [...Array<number>(20).fill(100)];
    expect(computeBollingerUpper(flat)).toBe(100);
    expect(computeBollingerPercentB(flat)).toBe(0.5);
  });

  it("MACD: cold history null; the trigger has a first-green histogram", () => {
    expect(computeMacdHistogram([...Array<number>(34).fill(90)])).toBeNull();
    const macd = computeMacdHistogram(TRIGGER_CLOSES);
    expect(macd).not.toBeNull();
    expect(macd!.current).toBeGreaterThan(0);
    expect(macd!.previous).toBeLessThanOrEqual(0);
  });

  it("signals fail open on short history or junk", () => {
    expect(taExhaustionSignals([...Array<number>(34).fill(90)])).toBeNull();
    expect(
      taExhaustionSignals([...Array<number>(39).fill(90), Number.POSITIVE_INFINITY]),
    ).toBeNull();
    // A non-finite threshold falls back to the textbook 90.
    expect(taExhaustionSignals(TRIGGER_CLOSES, Number.NaN)?.rsiThreshold).toBe(90);
  });

  it("reasoning names the MACD leg when BB-upper is not the trigger", () => {
    const signals = taExhaustionSignals(TRIGGER_CLOSES);
    if (signals === null) throw new Error("trigger fixture must produce signals");
    const reasoning = taExhaustionReasoning(
      { ...signals, aboveBbUpper: false },
      1,
      replayTaExhaustionLabel(1),
    );
    expect(reasoning).toContain("first-green MACD histogram");
    expect(reasoning).not.toContain("close above BB-upper");
  });

  it("the confluence truth table is RSI AND (BB OR MACD)", () => {
    expect(isTaExhausted(true, true, false)).toBe(true);
    expect(isTaExhausted(true, false, true)).toBe(true);
    expect(isTaExhausted(false, true, true)).toBe(false);
    expect(isTaExhausted(true, false, false)).toBe(false);
  });
});

describe("TA-exhaustion policy gates", () => {
  it("the pure vote preflight fires only when enabled, mature and confluent", () => {
    expect(taExhaustionVote({ closes: TRIGGER_CLOSES, ageMs: 0 })).not.toBeNull();
    expect(
      taExhaustionVote({
        closes: TRIGGER_CLOSES,
        ageMs: 0,
        policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, enabled: false },
      }),
    ).toBeNull();
    expect(
      taExhaustionVote({
        closes: TRIGGER_CLOSES,
        ageMs: 0,
        policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, minHoldMs: 1 },
      }),
    ).toBeNull();
    expect(taExhaustionVote({ closes: [90, 90.9], ageMs: 0 })).toBeNull();
  });

  it("fires a profit-exhaustion exit by default when projected P&L is non-negative", async () => {
    const decision = await maybeTaExhaustionExit(exitInput({ netPnlUsd: 2.5 }));
    expect(decision).not.toBeNull();
    expect(decision?.action).toBe("EXIT");
    expect(decision?.confidence).toBe(1);
    expect(decision?.reasoning.startsWith("[ta-exhaustion]")).toBe(true);
    expect(decision?.reasoning).toContain("profit-exhaustion");
  });

  it("suppresses a losing or unknown projected P&L by default", async () => {
    expect(await maybeTaExhaustionExit(exitInput({ netPnlUsd: -0.36 }))).toBeNull();
    expect(await maybeTaExhaustionExit(exitInput({ netPnlUsd: Number.NaN }))).toBeNull();
  });

  it("TA_EXHAUSTION_ENABLED=false disables the gate", async () => {
    const decision = await maybeTaExhaustionExit(
      exitInput({ policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, enabled: false } }),
    );
    expect(decision).toBeNull();
  });

  it("TA_EXHAUSTION_MIN_HOLD_MS suppresses an immature position and admits it at the floor", async () => {
    const policy = { ...TA_EXHAUSTION_DEFAULT_POLICY, minHoldMs: 3_600_000 };
    expect(await maybeTaExhaustionExit(exitInput({ ageMs: 59_999, policy }))).toBeNull();
    expect(await maybeTaExhaustionExit(exitInput({ ageMs: 3_600_000, policy }))).not.toBeNull();
  });

  it("TA_EXHAUSTION_RSI_THRESHOLD moves the trip line (100 never trips)", async () => {
    const at90 = await maybeTaExhaustionExit(
      exitInput({ policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, rsiThreshold: 90 } }),
    );
    const at100 = await maybeTaExhaustionExit(
      exitInput({ policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, rsiThreshold: 100 } }),
    );
    expect(at90).not.toBeNull();
    expect(at100).toBeNull();
  });

  it("the P&L gate is profit-only: finite and non-negative passes, loss or unknown fails", async () => {
    expect(await taExhaustionPnlGateSatisfied(0)).toBe(true);
    expect(await taExhaustionPnlGateSatisfied(2.5)).toBe(true);
    expect(await taExhaustionPnlGateSatisfied(-0.01)).toBe(false);
    expect(await taExhaustionPnlGateSatisfied(Number.NaN)).toBe(false);
    expect(await taExhaustionPnlGateSatisfied(Number.POSITIVE_INFINITY)).toBe(false);
    expect(await maybeTaExhaustionExit(exitInput({ netPnlUsd: -0.36 }))).toBeNull();
    expect(await maybeTaExhaustionExit(exitInput({ netPnlUsd: Number.NaN }))).toBeNull();
    expect(await maybeTaExhaustionExit(exitInput({ netPnlUsd: 0 }))).not.toBeNull();
  });

  it("still fails open (no vote) when the price history is cold", async () => {
    expect(await maybeTaExhaustionExit(exitInput({ closes: [90, 90.9] }))).toBeNull();
  });

  it("TA_EXHAUSTION_MIN_NET_USD requires a positive buffer above close costs", async () => {
    expect(await taExhaustionPnlGateSatisfied(0.5, 1)).toBe(false);
    expect(await taExhaustionPnlGateSatisfied(1, 1)).toBe(true);
    expect(await taExhaustionPnlGateSatisfied(0.5, Number.NaN)).toBe(true);
    const policy = { ...TA_EXHAUSTION_DEFAULT_POLICY, minNetUsd: 2 };
    expect(await maybeTaExhaustionExit(exitInput({ netPnlUsd: 1.99, policy }))).toBeNull();
    const admitted = await maybeTaExhaustionExit(exitInput({ netPnlUsd: 2, policy }));
    expect(admitted).not.toBeNull();
    expect(admitted?.reasoning).toContain("profit-exhaustion");
  });

  it("TA_EXHAUSTION_MIN_NET_PCT suppresses micro-wins on a $50 position (IMAGINE +$0.15)", async () => {
    // Default 1% floor: $50 × 0.01 = $0.50. +$0.15 (+0.3%) must not harvest.
    const blocked = await maybeTaExhaustionExit(exitInput({ depositedUsd: 50, netPnlUsd: 0.15 }));
    expect(blocked).toBeNull();
    // +$0.65 (+1.3%) clears the $0.50 floor and exits cleanly.
    const admitted = await maybeTaExhaustionExit(exitInput({ depositedUsd: 50, netPnlUsd: 0.65 }));
    expect(admitted).not.toBeNull();
    expect(admitted?.reasoning).toContain("profit-exhaustion");
  });

  it("the effective floor is max(minNetUsd, depositedUsd × minNetPct)", async () => {
    expect(await taExhaustionEffectiveMinNetUsd({ minNetUsd: 0, minNetPct: 0.01 }, 50)).toBeCloseTo(
      0.5,
      10,
    );
    expect(await taExhaustionEffectiveMinNetUsd({ minNetUsd: 2, minNetPct: 0.01 }, 50)).toBe(2);
    expect(await taExhaustionEffectiveMinNetUsd({ minNetUsd: 0, minNetPct: 0 }, 50)).toBe(0);
    expect(await taExhaustionEffectiveMinNetUsd({ minNetUsd: 0, minNetPct: 0.01 }, 0)).toBe(0);
    expect(await taExhaustionEffectiveMinNetUsd({ minNetUsd: 0, minNetPct: 0.01 }, -50)).toBe(0);
    expect(await taExhaustionEffectiveMinNetUsd({ minNetUsd: 0, minNetPct: 0.01 }, undefined)).toBe(
      0,
    );
    const largeUsdFloor = {
      ...TA_EXHAUSTION_DEFAULT_POLICY,
      minNetUsd: 1,
    };
    expect(
      await maybeTaExhaustionExit(
        exitInput({ depositedUsd: 50, netPnlUsd: 0.65, policy: largeUsdFloor }),
      ),
    ).toBeNull();
  });

  it("TA_EXHAUSTION_MIN_NET_PCT=0 preserves the legacy USD-only floor", async () => {
    const policy = { ...TA_EXHAUSTION_DEFAULT_POLICY, minNetPct: 0 };
    expect(
      await maybeTaExhaustionExit(exitInput({ depositedUsd: 50, netPnlUsd: 0.15, policy })),
    ).not.toBeNull();
    expect(
      await maybeTaExhaustionExit(
        exitInput({ depositedUsd: 50, netPnlUsd: 0.15, policy: { ...policy, minNetUsd: 1 } }),
      ),
    ).toBeNull();
  });
});

describe("resolveTaExhaustionPolicy", () => {
  it("returns the documented defaults for absent/non-finite overrides", () => {
    const policy = resolveTaExhaustionPolicy({
      enabled: undefined,
      rsiThreshold: Number.NaN,
      minHoldMs: Number.NaN,
    });
    expect(policy).toEqual(TA_EXHAUSTION_DEFAULT_POLICY);
  });

  it("keeps an explicit disable and clamps a negative hold floor to 0", () => {
    const policy = resolveTaExhaustionPolicy({
      enabled: false,
      rsiThreshold: 95,
      minHoldMs: -1,
    });
    expect(policy).toEqual({
      enabled: false,
      rsiThreshold: 95,
      minHoldMs: 0,
      minNetUsd: 0,
      minNetPct: 0.01,
    });
  });

  it("defaults minNetPct to 1% and clamps overrides to [0, 0.5]", () => {
    expect(TA_EXHAUSTION_DEFAULT_POLICY.minNetPct).toBe(0.01);
    expect(resolveTaExhaustionPolicy({}).minNetPct).toBe(0.01);
    expect(resolveTaExhaustionPolicy({ minNetPct: Number.NaN }).minNetPct).toBe(0.01);
    expect(resolveTaExhaustionPolicy({ minNetPct: 0.02 }).minNetPct).toBe(0.02);
    expect(resolveTaExhaustionPolicy({ minNetPct: -1 }).minNetPct).toBe(0);
    expect(resolveTaExhaustionPolicy({ minNetPct: 2 }).minNetPct).toBe(0.5);
  });

  it("carries a positive net-P&L buffer and clamps negatives to 0", () => {
    expect(
      resolveTaExhaustionPolicy({
        enabled: true,
        rsiThreshold: 90,
        minHoldMs: 0,
        minNetUsd: 2.5,
      }).minNetUsd,
    ).toBe(2.5);
    expect(
      resolveTaExhaustionPolicy({
        enabled: true,
        rsiThreshold: 90,
        minHoldMs: 0,
        minNetUsd: -3,
      }).minNetUsd,
    ).toBe(0);
    expect(resolveTaExhaustionPolicy({ minNetUsd: Number.NaN }).minNetUsd).toBe(0);
  });
});

describe("property: TA-exhaustion projected P&L and gates (#237)", () => {
  const usd = (max = 1e6) => fc.double({ min: 0, max, noNaN: true });

  it("projection is income minus outgo under the zero-cost model", async () => {
    await fc.assert(
      fc.property(
        usd(),
        usd(),
        usd(),
        usd(),
        usd(),
        usd(),
        usd(),
        (mark, fees, rewards, pendingFees, pendingRewards, deposit, rebalance) => {
          const net = taExhaustionNetPnlUsd({
            depositedUsd: deposit,
            currentValueUsd: mark,
            cumulativeFeesClaimedUsd: fees,
            cumulativeRewardsClaimedUsd: rewards,
            pendingFeesUsd: pendingFees,
            pendingRewardsUsd: pendingRewards,
            rebalanceCostsUsd: rebalance,
            ageMs: 0,
            paperTrading: true,
            swapCostPct: 0,
            harvestCostUsd: 0,
            conversionCostPct: 0,
            txCostUsd: 0,
          });
          expect(net).toBeCloseTo(
            mark + fees + rewards + pendingFees + pendingRewards - deposit - rebalance,
            6,
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  it("a loss never exits and a gain always exits through the TA path", async () => {
    await fc.assert(
      fc.asyncProperty(fc.double({ min: 0.01, max: 1e6, noNaN: true }), async (magnitude) => {
        const loss = await maybeTaExhaustionExit(exitInput({ netPnlUsd: -magnitude }));
        expect(loss).toBeNull();
        const gain = await maybeTaExhaustionExit(exitInput({ netPnlUsd: magnitude }));
        expect(gain?.reasoning).toContain("profit-exhaustion");
      }),
      { numRuns: 100 },
    );
  });

  it("the profit-only P&L gate passes exactly when net >= 0", async () => {
    await fc.assert(
      fc.asyncProperty(fc.double({ min: -1e6, max: 1e6, noNaN: true }), async (net) => {
        const decision = await maybeTaExhaustionExit(exitInput({ netPnlUsd: net }));
        expect(decision !== null).toBe(net >= 0);
      }),
      { numRuns: 100 },
    );
  });

  it("the hold floor passes exactly when age >= minHoldMs", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        async (age, floor) => {
          const policy = { ...TA_EXHAUSTION_DEFAULT_POLICY, minHoldMs: floor };
          const decision = await maybeTaExhaustionExit(exitInput({ ageMs: age, policy }));
          expect(decision !== null).toBe(age >= floor);
        },
      ),
      { numRuns: 100 },
    );
  });
});
