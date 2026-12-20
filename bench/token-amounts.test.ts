import { describe, it, expect } from "vitest";
import { tokenAmountToUsd } from "../engine/risk-service.js";

describe("tokenAmountToUsd", () => {
  it("converts SOL raw amount to USD using solPriceUsd", () => {
    // 1.5 SOL raw = 1.5e9 lamports; solPrice = $150 → $225
    expect(tokenAmountToUsd(1_500_000_000, "SOL", 150)).toBeCloseTo(225);
  });

  it("converts USDC raw amount using par ($1)", () => {
    // 100 USDC raw = 100e6 base units → $100
    expect(tokenAmountToUsd(100_000_000, "USDC", 150)).toBeCloseTo(100);
  });

  it("treats USDT same as USDC", () => {
    expect(tokenAmountToUsd(50_000_000, "USDT", 150)).toBeCloseTo(50);
  });

  it("returns 0 for unknown tokens (fail-closed — do not estimate)", () => {
    expect(tokenAmountToUsd(2_000_000_000, "???", 150)).toBe(0);
    expect(tokenAmountToUsd(1_000_000_000, "BONK", 150)).toBe(0);
  });

  it("returns 0 for zero raw amount", () => {
    expect(tokenAmountToUsd(0, "SOL", 150)).toBe(0);
  });
});

describe("two-leg fee sums via tokenAmountToUsd", () => {
  // The deprecated symbol-based two-leg wrapper is gone: live claims price
  // both legs mint-based inside the adapter (`claimFees().netFeesUsd` — see
  // bench/adapter-exit-fees.test.ts, including the null-on-unpriceable-leg
  // cases). These cases pin the per-leg decimal math that wrapper used to
  // compose, so a lamports+base-units regression still fails here.
  it("sums SOL + USDC fees using correct decimals per token", () => {
    // 0.5 SOL ($75 at $150) + 100 USDC ($100) = $175
    const usd =
      tokenAmountToUsd(500_000_000, "SOL", 150) + tokenAmountToUsd(100_000_000, "USDC", 150);
    expect(usd).toBeCloseTo(175);
  });

  it("handles reversed token order (USDC as X, SOL as Y)", () => {
    // 100 USDC ($100) + 0.5 SOL ($75) = $175
    const usd =
      tokenAmountToUsd(100_000_000, "USDC", 150) + tokenAmountToUsd(500_000_000, "SOL", 150);
    expect(usd).toBeCloseTo(175);
  });

  it("returns 0 when both fees are zero", () => {
    const usd = tokenAmountToUsd(0, "SOL", 150) + tokenAmountToUsd(0, "USDC", 150);
    expect(usd).toBe(0);
  });

  it("does NOT multiply SOL lamports by solPrice (the bug we're fixing)", () => {
    // Old buggy formula: (netFeeX + netFeeY) * solPrice
    // For 1 SOL + 100 USDC: (1e9 + 1e8) * 150 = 165 BILLION
    // Correct: 150 + 100 = 250
    const usd =
      tokenAmountToUsd(1_000_000_000, "SOL", 150) + tokenAmountToUsd(100_000_000, "USDC", 150);
    expect(usd).toBeLessThan(1000); // proves we're not producing billions
    expect(usd).toBeCloseTo(250);
  });
});
