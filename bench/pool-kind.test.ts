/**
 * Pool-kind foundation tests (multi-venue/multi-chain seam).
 *
 * Ways this could fail, enumerated before implementation:
 *  1. Program-ID classification guesses an unknown program (must be exact-match
 *     or null — a wrong guess routes capital to the wrong adapter).
 *  2. binStep/tickSpacing conflated: DLMM binStep is already bps; a CLMM
 *     tickSpacing must be ×1bp (1 tick = 0.01%). CPMM has no spacing → null,
 *     never fabricated.
 *  3. Range conversion breaks on pct <= -100, spacing <= 0, NaN/Infinity.
 *  4. Scheduled-fee average lies: horizon 0, non-finite horizon, cliff < floor,
 *     decay <= 0, period <= 0, or a huge horizon/period ratio must return null
 *     or the exact closed-form average — never an approximate/unbounded loop.
 *  5. ENTER eligibility passes a DLMM Pro pool whose withdrawals are locked or
 *     whose circuit breaker disabled RemoveLiquidity (trapped capital), or
 *     passes on UNKNOWN access state (fail-open).
 *  6. Limit-order support claimed for venues that don't natively provide it
 *     (only DLMM Pro today; classic-DLMM LO-mode is W14-blocked in Prism).
 *  7. Legacy DLMM path changes behaviour: eligibility for "dlmm" must stay
 *     unconditionally eligible, and market-gate must keep admitting it.
 */
import { describe, it, expect } from "vitest";
import {
  DLMM_PRO_PROGRAM_ID,
  METEORA_DLMM_PROGRAM_ID,
  ORCA_WHIRLPOOL_PROGRAM_ID,
  RAYDIUM_CLMM_PROGRAM_ID,
  classifySolanaPoolKind,
  expectedAverageFeePct,
  feePctAt,
  isTickPoolKind,
  poolEnterEligibility,
  spacingBpsForKind,
  supportsNativeLimitOrders,
  ticksForPctMove,
  usableStepsForPctMove,
  type FeeSchedule,
} from "../engine/pool-kind.js";

describe("classifySolanaPoolKind", () => {
  it("classifies the known Solana CLMM/DLMM programs exactly", () => {
    expect(classifySolanaPoolKind(METEORA_DLMM_PROGRAM_ID)).toBe("dlmm");
    expect(classifySolanaPoolKind(DLMM_PRO_PROGRAM_ID)).toBe("dlmm_pro");
    expect(classifySolanaPoolKind(ORCA_WHIRLPOOL_PROGRAM_ID)).toBe("orca_whirlpool");
    expect(classifySolanaPoolKind(RAYDIUM_CLMM_PROGRAM_ID)).toBe("raydium_clmm");
  });

  it("returns null (never guesses) for unknown/missing/garbage program ids", () => {
    expect(classifySolanaPoolKind("SomeOtherProgram1111111111111111111111111")).toBeNull();
    expect(classifySolanaPoolKind(null)).toBeNull();
    expect(classifySolanaPoolKind(undefined)).toBeNull();
    expect(classifySolanaPoolKind("")).toBeNull();
    expect(classifySolanaPoolKind(" dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n")).toBeNull();
  });

  it("returns null for registered venues outside the kind taxonomy (AMM v4/DAMM v2)", () => {
    expect(classifySolanaPoolKind("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8")).toBeNull();
    expect(classifySolanaPoolKind("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG")).toBeNull();
  });
});

describe("kind taxonomy", () => {
  it("marks tick venues (Pro/Orca/Raydium/Uniswap) and not bins/cpmm", () => {
    expect(isTickPoolKind("dlmm_pro")).toBe(true);
    expect(isTickPoolKind("orca_whirlpool")).toBe(true);
    expect(isTickPoolKind("raydium_clmm")).toBe(true);
    expect(isTickPoolKind("uniswap_v3")).toBe(true);
    expect(isTickPoolKind("uniswap_v4")).toBe(true);
    expect(isTickPoolKind("dlmm")).toBe(false);
    expect(isTickPoolKind("cpmm")).toBe(false);
  });

  it("claims native limit orders ONLY for DLMM Pro today", () => {
    expect(supportsNativeLimitOrders("dlmm_pro")).toBe(true);
    // Classic DLMM LO-mode pools exist, but Prism W14 is blocked there — the
    // foundation must not claim support the engine cannot execute.
    expect(supportsNativeLimitOrders("dlmm")).toBe(false);
    expect(supportsNativeLimitOrders("orca_whirlpool")).toBe(false);
    expect(supportsNativeLimitOrders("uniswap_v4")).toBe(false);
    expect(supportsNativeLimitOrders("cpmm")).toBe(false);
  });
});

describe("spacingBpsForKind", () => {
  it("DLMM: binStep is already bps", () => {
    expect(spacingBpsForKind("dlmm", 100)).toBe(100);
    expect(spacingBpsForKind("dlmm", 25)).toBe(25);
  });

  it("tick venues: tickSpacing × 1bp (spacing 100 ≈ 1.005% ≈ 100bp)", () => {
    expect(spacingBpsForKind("dlmm_pro", 100)).toBe(100);
    expect(spacingBpsForKind("dlmm_pro", 256)).toBe(256);
    expect(spacingBpsForKind("orca_whirlpool", 64)).toBe(64);
    expect(spacingBpsForKind("uniswap_v4", 200)).toBe(200);
  });

  it("null (unknown) for cpmm and for invalid spacing — never fabricates", () => {
    expect(spacingBpsForKind("cpmm", 100)).toBeNull();
    expect(spacingBpsForKind("dlmm", 0)).toBeNull();
    expect(spacingBpsForKind("dlmm", -5)).toBeNull();
    expect(spacingBpsForKind("dlmm_pro", Number.NaN)).toBeNull();
    expect(spacingBpsForKind("dlmm_pro", Number.POSITIVE_INFINITY)).toBeNull();
    expect(spacingBpsForKind("dlmm_pro", null)).toBeNull();
    expect(spacingBpsForKind("dlmm_pro", undefined)).toBeNull();
  });
});

describe("range conversions", () => {
  it("ticksForPctMove: +1% ≈ 99.5 ticks of 0.01%", () => {
    expect(ticksForPctMove(1)).toBeCloseTo(99.5, 0);
    expect(ticksForPctMove(0)).toBe(0);
    expect(ticksForPctMove(-50)).toBeCloseTo(Math.log(0.5) / Math.log(1.0001), 6);
  });

  it("usableStepsForPctMove: +10% at 100bp spacing ≈ 9.58 steps", () => {
    expect(usableStepsForPctMove(10, 100)).toBeCloseTo(9.58, 2);
    expect(usableStepsForPctMove(5, 25)).toBeCloseTo(Math.log(1.05) / Math.log(1.0025), 6);
  });

  it("null on unpriceable inputs", () => {
    expect(ticksForPctMove(-100)).toBeNull();
    expect(ticksForPctMove(-150)).toBeNull();
    expect(ticksForPctMove(Number.NaN)).toBeNull();
    expect(usableStepsForPctMove(10, 0)).toBeNull();
    expect(usableStepsForPctMove(10, -25)).toBeNull();
    expect(usableStepsForPctMove(Number.POSITIVE_INFINITY, 25)).toBeNull();
  });
});

describe("fee schedules (DLMM Pro cliff-decay economics)", () => {
  const linear: FeeSchedule = {
    mode: "time_linear",
    cliffFeePct: 5,
    floorFeePct: 1,
    periodSeconds: 3600,
    decayPerPeriodPct: 0.5,
  };
  const exponential: FeeSchedule = {
    mode: "time_exponential",
    cliffFeePct: 4,
    floorFeePct: 1,
    periodSeconds: 100,
    decayFractionPerPeriod: 0.5,
  };

  it("feePctAt: fixed is constant; linear steps down to the floor; exp halves", () => {
    expect(feePctAt({ mode: "fixed", cliffFeePct: 2, floorFeePct: 2 }, 999999)).toBe(2);
    expect(feePctAt(linear, 0)).toBe(5);
    expect(feePctAt(linear, 3599)).toBe(5);
    expect(feePctAt(linear, 3600)).toBe(4.5);
    expect(feePctAt(linear, 3600 * 100)).toBe(1);
    expect(feePctAt(exponential, 0)).toBe(4);
    expect(feePctAt(exponential, 100)).toBe(2);
    expect(feePctAt(exponential, 200)).toBe(1);
    expect(feePctAt(exponential, 10_000)).toBe(1);
  });

  it("feePctAt: invalid schedules/inputs are null", () => {
    expect(feePctAt({ ...linear, floorFeePct: 9 }, 0)).toBeNull();
    expect(feePctAt({ ...linear, decayPerPeriodPct: 0 }, 3600)).toBeNull();
    expect(feePctAt({ ...linear, periodSeconds: 0 }, 3600)).toBeNull();
    expect(feePctAt({ ...exponential, decayFractionPerPeriod: 0 }, 100)).toBeNull();
    expect(feePctAt({ ...exponential, decayFractionPerPeriod: 1.5 }, 100)).toBeNull();
    expect(feePctAt(linear, -1)).toBeNull();
    expect(feePctAt({ mode: "fixed", cliffFeePct: 150, floorFeePct: 150 }, 0)).toBeNull();
  });

  it("expectedAverageFeePct: fixed horizon average = the fee", () => {
    expect(expectedAverageFeePct({ mode: "fixed", cliffFeePct: 2, floorFeePct: 2 }, 3600)).toBe(2);
    expect(expectedAverageFeePct({ mode: "fixed", cliffFeePct: 2, floorFeePct: 2 }, 0)).toBe(2);
  });

  it("expectedAverageFeePct: linear over 2 periods (5 then 4.5) = 4.75", () => {
    expect(expectedAverageFeePct(linear, 7200)).toBeCloseTo(4.75, 9);
    // Half-way through period 2: (5*3600 + 4.5*1800)/5400
    expect(expectedAverageFeePct(linear, 5400)).toBeCloseTo((5 * 3600 + 4.5 * 1800) / 5400, 9);
  });

  it("expectedAverageFeePct: exp over 3 periods (4,2,1) = 7/3", () => {
    expect(expectedAverageFeePct(exponential, 300)).toBeCloseTo(7 / 3, 9);
  });

  it("expectedAverageFeePct: long horizon converges toward (but weighted by) the floor", () => {
    const avg = expectedAverageFeePct(linear, 3600 * 1000);
    expect(avg).not.toBeNull();
    // 8 decaying periods (5,4.5,...,1.5 → 8 values) then floor for the rest.
    const decayedSum = 5 + 4.5 + 4 + 3.5 + 3 + 2.5 + 2 + 1.5;
    expect(avg).toBeCloseTo((decayedSum + 1 * (1000 - 8)) / 1000, 6);
  });

  it("expectedAverageFeePct: invalid horizon/schedule is null", () => {
    expect(expectedAverageFeePct(linear, -10)).toBeNull();
    expect(expectedAverageFeePct(linear, Number.NaN)).toBeNull();
    expect(expectedAverageFeePct({ ...linear, periodSeconds: -1 }, 100)).toBeNull();
  });

  it("expectedAverageFeePct: extreme exponential decay fractions stay finite and never hang", () => {
    const slowExponential = (decayFractionPerPeriod: number): FeeSchedule => ({
      mode: "time_exponential",
      cliffFeePct: 10,
      floorFeePct: 0.1,
      periodSeconds: 3600,
      decayFractionPerPeriod,
    });
    // 1e-3: kFloor = 4603 (floor 0.1 reached at period 4603, still above at 4602).
    const thousandth = slowExponential(1e-3);
    expect(feePctAt(thousandth, 3600 * 4602)).toBeGreaterThan(0.1);
    expect(feePctAt(thousandth, 3600 * 4603)).toBe(0.1);
    expect(expectedAverageFeePct(thousandth, 3600 * 5000)).not.toBeNull();

    // 1e-16: kFloor exceeds Number.MAX_SAFE_INTEGER — must terminate and stay finite.
    const tiny = slowExponential(1e-16);
    expect(feePctAt(tiny, 0)).toBe(10);
    const tinyAverage = expectedAverageFeePct(tiny, 3600);
    expect(tinyAverage).not.toBeNull();
    expect(Number.isFinite(tinyAverage ?? Number.NaN)).toBe(true);
    expect(tinyAverage).toBeCloseTo(10, 8);

    // 1e-17: 1 - fraction rounds to 1 (unrepresentable decay) — rejected fail-closed.
    const unrepresentable = slowExponential(1e-17);
    expect(feePctAt(unrepresentable, 0)).toBeNull();
    expect(expectedAverageFeePct(unrepresentable, 3600)).toBeNull();
  });
});

describe("poolEnterEligibility (trapped-capital guard)", () => {
  it("legacy kinds stay eligible with no access state (behaviour unchanged)", () => {
    expect(poolEnterEligibility("dlmm").eligible).toBe(true);
    expect(poolEnterEligibility("dlmm", {}).eligible).toBe(true);
    expect(poolEnterEligibility("cpmm").eligible).toBe(true);
  });

  it("DLMM Pro fully open access is eligible", () => {
    const verdict = poolEnterEligibility("dlmm_pro", {
      depositsOpen: true,
      withdrawalsOpen: true,
      removeLiquidityEnabled: true,
    });
    expect(verdict.eligible).toBe(true);
    expect(verdict.reasons).toEqual([]);
  });

  it("DLMM Pro with UNKNOWN access fails closed (all three reasons)", () => {
    const verdict = poolEnterEligibility("dlmm_pro");
    expect(verdict.eligible).toBe(false);
    expect(verdict.reasons).toHaveLength(3);
    const partial = poolEnterEligibility("dlmm_pro", { depositsOpen: true });
    expect(partial.eligible).toBe(false);
    expect(partial.reasons).toHaveLength(2);
  });

  it("locked withdrawals or a disabled remove-liquidity breaker block entry", () => {
    const locked = poolEnterEligibility("dlmm_pro", {
      depositsOpen: true,
      withdrawalsOpen: false,
      removeLiquidityEnabled: true,
    });
    expect(locked.eligible).toBe(false);
    expect(locked.reasons.join(" ")).toContain("withdrawals");

    const breaker = poolEnterEligibility("dlmm_pro", {
      depositsOpen: true,
      withdrawalsOpen: true,
      removeLiquidityEnabled: false,
    });
    expect(breaker.eligible).toBe(false);
    expect(breaker.reasons.join(" ")).toContain("remove-liquidity");
  });

  it("other tick venues fail closed on unknown access too", () => {
    expect(poolEnterEligibility("orca_whirlpool").eligible).toBe(false);
    expect(poolEnterEligibility("uniswap_v4", {}).eligible).toBe(false);
  });
});
