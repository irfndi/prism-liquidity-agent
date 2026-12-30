import { describe, expect, it } from "vitest";
import {
  GAS_RESERVE_LAMPORTS,
  MIN_SOL_FOR_ENTRY_LAMPORTS,
  SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS,
  SOL_MINT,
} from "../engine/constants.js";
import {
  effectiveSolPriceUsd,
  fitEntrySizeToSolBudget,
  freeEntrySolLamports,
  hasNativeSolLeg,
  resolveCycleSolPriceUsd,
} from "../engine/entry-sol-budget.js";
import {
  replayEstimateEntrySolLamports as estimateEntrySolLamports,
  replayUsdToLamports as usdToLamports,
} from "../scripts/blood/oracle-replay-wallet-reserve.js";

describe("effectiveSolPriceUsd", () => {
  it("uses dynamic cycle prices only, else 0 (fail closed) — never a static config price", async () => {
    // Both inputs are DYNAMIC prices: the budget-slot live price wins,
    // then the full live cycle price.
    expect(effectiveSolPriceUsd(58, 150)).toBe(58);
    expect(effectiveSolPriceUsd(0, 150)).toBe(150);
    // No dynamic price resolved → 0 so live money paths fail closed.
    expect(effectiveSolPriceUsd(0, null)).toBe(0);
    expect(effectiveSolPriceUsd(0, undefined)).toBe(0);
    expect(effectiveSolPriceUsd(Number.NaN, Number.NaN)).toBe(0);
    expect(effectiveSolPriceUsd(-1, -5)).toBe(0);
  });
});

describe("resolveCycleSolPriceUsd", () => {
  it("live mode ignores the paper fixture fallback entirely", async () => {
    // Even with a $150 paper fixture configured, a live cycle with no
    // dynamic price resolves to 0 (fail closed), never $150.
    expect(
      resolveCycleSolPriceUsd({
        paperTrading: false,
        entrySolPriceUsd: 0,
        liveCycleSolPriceUsd: null,
        paperFallbackSolPriceUsd: 150,
      }),
    ).toBe(0);
    expect(
      resolveCycleSolPriceUsd({
        paperTrading: false,
        entrySolPriceUsd: 0,
        liveCycleSolPriceUsd: 57,
        paperFallbackSolPriceUsd: 150,
      }),
    ).toBe(57);
  });

  it("paper mode falls back to the explicit paper fixture only when no dynamic price resolved", async () => {
    expect(
      resolveCycleSolPriceUsd({
        paperTrading: true,
        entrySolPriceUsd: 0,
        liveCycleSolPriceUsd: null,
        paperFallbackSolPriceUsd: 150,
      }),
    ).toBe(150);
    // A dynamic price still wins in paper.
    expect(
      resolveCycleSolPriceUsd({
        paperTrading: true,
        entrySolPriceUsd: 0,
        liveCycleSolPriceUsd: 57,
        paperFallbackSolPriceUsd: 150,
      }),
    ).toBe(57);
  });
});

describe("estimateEntrySolLamports", () => {
  it("covers the full entry with SOL in solFunded mode (worst case) plus overhead and wSOL wrap", async () => {
    // $27 entry at $270/SOL ≈ 0.101 SOL; + 0.18 overhead + 0.05 wrap buffer.
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: 27,
        solPriceUsd: 270,
        poolHasSolLeg: true,
        solFunded: true,
      }),
    ).toBe(MIN_SOL_FOR_ENTRY_LAMPORTS + 101_000_000n + SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS);
  });

  it("skips the wSOL wrap buffer for SOL-funded pools without a SOL leg", async () => {
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: 27,
        solPriceUsd: 270,
        poolHasSolLeg: false,
        solFunded: true,
      }),
    ).toBe(MIN_SOL_FOR_ENTRY_LAMPORTS + 101_000_000n);
  });

  it("counts only the SOL leg (half the entry) when not solFunded", async () => {
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: 27,
        solPriceUsd: 270,
        poolHasSolLeg: true,
        solFunded: false,
      }),
    ).toBe(MIN_SOL_FOR_ENTRY_LAMPORTS + 50_500_000n + SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS);
  });

  it("is just the overhead for non-SOL pools outside solFunded mode", async () => {
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: 27,
        solPriceUsd: 270,
        poolHasSolLeg: false,
        solFunded: false,
      }),
    ).toBe(MIN_SOL_FOR_ENTRY_LAMPORTS);
  });

  it("never falls below the per-entry SOL floor (0.18) even for a zero-size entry", async () => {
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: 0,
        solPriceUsd: 270,
        poolHasSolLeg: false,
        solFunded: true,
      }),
    ).toBe(MIN_SOL_FOR_ENTRY_LAMPORTS);
  });

  it("fails closed to overhead when the SOL price is unknown", async () => {
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: 27,
        solPriceUsd: 0,
        poolHasSolLeg: true,
        solFunded: true,
      }),
    ).toBe(MIN_SOL_FOR_ENTRY_LAMPORTS + SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS);
  });

  it("honors micro-profile floor/wrap overrides instead of the constants", async () => {
    // $5 at $60/SOL solFunded: leg = ceil(5 × 1.01 / 60 × 1e9) = 84_166_667.
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: 5,
        solPriceUsd: 60,
        poolHasSolLeg: true,
        solFunded: true,
        minEntryLamports: 80_000_000n,
        wrapBufferLamports: 50_000_000n,
      }),
    ).toBe(80_000_000n + 84_166_667n + 50_000_000n);
    // The same entry at default floors needs 0.18 + leg + 0.05 — unaffordable
    // at a 0.28 SOL wallet, which is exactly the micro-profile problem.
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: 5,
        solPriceUsd: 60,
        poolHasSolLeg: true,
        solFunded: true,
      }),
    ).toBeGreaterThan(280_000_000n);
  });

  it("estimates grow with the position size (10x size, solFunded, SOL-leg pool)", async () => {
    const small = estimateEntrySolLamports({
      positionSizeUsd: 27,
      solPriceUsd: 270,
      poolHasSolLeg: true,
      solFunded: true,
    });
    const large = estimateEntrySolLamports({
      positionSizeUsd: 270,
      solPriceUsd: 270,
      poolHasSolLeg: true,
      solFunded: true,
    });
    // (270 − 27)/270 × 1.01 = 0.909 SOL difference.
    expect(large - small).toBe(909_000_000n);
  });
});

describe("fitEntrySizeToSolBudget", () => {
  const base = {
    solPriceUsd: 100,
    poolHasSolLeg: true,
    solFunded: true,
    minSizeUsd: 10,
  } as const;

  it("keeps the desired size when it fits", async () => {
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 20,
        freeSolLamports: 2_000_000_000n,
      }),
    ).toBe(20);
  });

  it("shrinks to the largest whole-dollar size the free SOL can fund", async () => {
    // fixed 0.23 SOL; 1.07 SOL left ≈ $107 → $105 entry after the 1.01 buffer.
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 500,
        freeSolLamports: 1_300_000_000n,
      }),
    ).toBe(105);
  });

  it("returns null when even the floor does not fit", async () => {
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 500,
        freeSolLamports: 240_000_000n,
      }),
    ).toBeNull();
  });

  it("never returns a size below the floor or above the desired size", async () => {
    const fitted = await fitEntrySizeToSolBudget({
      ...base,
      desiredSizeUsd: 12,
      freeSolLamports: 400_000_000n,
    });
    expect(fitted).not.toBeNull();
    expect(fitted).toBeGreaterThanOrEqual(10);
    expect(fitted).toBeLessThanOrEqual(12);
  });

  it("returns null for unusable inputs (price, floor, free SOL)", async () => {
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 20,
        solPriceUsd: 0,
        freeSolLamports: 1n,
      }),
    ).toBeNull();
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 20,
        minSizeUsd: 0,
        freeSolLamports: 1n,
      }),
    ).toBeNull();
    expect(
      await fitEntrySizeToSolBudget({ ...base, desiredSizeUsd: 20, freeSolLamports: 0n }),
    ).toBeNull();
  });
});

describe("freeEntrySolLamports", () => {
  it("reserves the gas reserve for the rest of the cycle", async () => {
    expect(freeEntrySolLamports(100_000_000n)).toBe(80_000_000n);
  });

  it("is zero when the balance cannot cover the gas reserve", async () => {
    expect(freeEntrySolLamports(GAS_RESERVE_LAMPORTS)).toBe(0n);
    expect(freeEntrySolLamports(0n)).toBe(0n);
  });
});

describe("micro-profile overrides", () => {
  it("freeEntrySolLamports honors a custom gas reserve", async () => {
    expect(freeEntrySolLamports(280_000_000n, 20_000_000n)).toBe(260_000_000n);
    expect(freeEntrySolLamports(280_000_000n, 100_000_000n)).toBe(180_000_000n);
    expect(freeEntrySolLamports(50_000_000n, 100_000_000n)).toBe(0n);
  });

  it("fitEntrySizeToSolBudget fits a $5 micro entry at a 0.28 SOL wallet with lowered floors", async () => {
    const base = {
      solPriceUsd: 60,
      poolHasSolLeg: true,
      solFunded: true,
      freeSolLamports: 260_000_000n,
      minSizeUsd: 5,
    };
    // Default floors: even the $5 minimum does not fit (0.18+0.05+0.084 > free).
    expect(await fitEntrySizeToSolBudget({ ...base, desiredSizeUsd: 5 })).toBeNull();
    // Micro floors (0.08 min + 0.05 wrap): $5 fits with headroom to spare.
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 5,
        minEntryLamports: 80_000_000n,
        wrapBufferLamports: 50_000_000n,
      }),
    ).toBe(5);
  });
});

describe("hasNativeSolLeg", () => {
  it("is true when either leg is native SOL", async () => {
    expect(hasNativeSolLeg({ tokenX: SOL_MINT, tokenY: "other" })).toBe(true);
    expect(hasNativeSolLeg({ tokenX: "other", tokenY: SOL_MINT })).toBe(true);
  });

  it("is false for wSOL or non-SOL pairs", async () => {
    expect(hasNativeSolLeg({ tokenX: "wSOL-mint", tokenY: "other" })).toBe(false);
    expect(hasNativeSolLeg({ tokenX: null, tokenY: null })).toBe(false);
  });
});

describe("usdToLamports", () => {
  it("converts USD to lamports at the SOL price", async () => {
    expect(usdToLamports(1, 100)).toBe(10_000_000n);
  });

  it("rounds up so the estimate never under-counts", async () => {
    expect(usdToLamports(0.01, 270)).toBe(37_038n); // 37037.037… → ceil
  });

  it("is zero for non-positive prices or amounts", async () => {
    expect(usdToLamports(1, 0)).toBe(0n);
    expect(usdToLamports(0, 100)).toBe(0n);
    expect(usdToLamports(Number.NaN, 100)).toBe(0n);
  });
});
