/**
 * Parity-grade tests for the integer-exact wallet/reserve compares (F11,
 * docs/money-float-audit.md): the portfolio drawdown gate, the per-pool
 * allocation cap/headroom compares, and the SOL-budget USD→lamport conversion
 * + resize. Includes seeded integer-vs-legacy-float sweeps over wallet
 * balances, SOL prices (including extreme prices) and thresholds, with every
 * legitimate difference pinned.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  replayAllocationCapUsd as allocationCapUsd,
  replayAllocationHeadroomUsd as allocationHeadroomUsd,
  replayEstimateEntrySolLamports as estimateEntrySolLamports,
  replayEvaluatePerPoolAllocation as evaluatePerPoolAllocation,
  replayPortfolioDrawdownExceeded as portfolioDrawdownExceeded,
  replayUsdToLamports as usdToLamports,
  replayWithinAllocationCap as withinAllocationCap,
} from "../scripts/blood/oracle-replay-wallet-reserve.js";
import { fitEntrySizeToSolBudget } from "../engine/entry-sol-budget.js";
import {
  GAS_RESERVE_LAMPORTS,
  MIN_SOL_FOR_ENTRY_LAMPORTS,
  SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS,
} from "../engine/constants.js";
import { microUsdToUsd, usdToMicroUsd } from "../engine/fixed-usd.js";
import { resizeEnterToFreeSol } from "../engine/cycle/sol-budget.js";
import type { Position } from "../engine/types.js";

/** Deterministic seeded generator (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function logUniform(rand: () => number, lo: number, hi: number): number {
  return 10 ** (Math.log10(lo) + rand() * (Math.log10(hi) - Math.log10(lo)));
}

const MICRO = 1e-6;
const SOL_PRICE_BUFFER_PCT = 1.01;

/** The pre-F11 float reference implementations, kept verbatim as the oracle. */
function legacyDrawdownExceeded(
  portfolioValueUsd: number,
  recentPnlUsd: number,
  maxDrawdownPct = 0.1,
): boolean {
  if (
    !Number.isFinite(portfolioValueUsd) ||
    !Number.isFinite(recentPnlUsd) ||
    !Number.isFinite(maxDrawdownPct)
  ) {
    return false;
  }
  if (portfolioValueUsd > 0) {
    const drawdownPct = Math.abs(recentPnlUsd) / portfolioValueUsd;
    if (recentPnlUsd < 0 && drawdownPct > maxDrawdownPct) return true;
  }
  return false;
}

function legacyWithinAllocationCap(
  sizeUsd: number,
  portfolioValueUsd: number,
  maxAllocationPct: number,
  existingExposureUsd: number,
): boolean {
  const perPoolCapUsd = Math.max(portfolioValueUsd * maxAllocationPct, 0);
  const headroomUsd = Math.max(perPoolCapUsd - existingExposureUsd, 0);
  return sizeUsd <= headroomUsd;
}

function legacyHeadroom(
  portfolioValueUsd: number,
  maxAllocationPct: number,
  existingExposureUsd: number,
): number {
  const perPoolCapUsd = Math.max(portfolioValueUsd * maxAllocationPct, 0);
  return Math.max(perPoolCapUsd - existingExposureUsd, 0);
}

function legacyUsdToLamports(usd: number, solPriceUsd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) return 0n;
  if (!Number.isFinite(solPriceUsd) || solPriceUsd <= 0) return 0n;
  return BigInt(Math.ceil((usd / solPriceUsd) * 1e9));
}

interface LegacyEstimateInput {
  readonly positionSizeUsd: number;
  readonly solPriceUsd: number;
  readonly poolHasSolLeg: boolean;
  readonly solFunded: boolean;
  readonly minEntryLamports?: bigint | undefined;
  readonly wrapBufferLamports?: bigint | undefined;
}

function legacyEstimateEntrySolLamports(input: LegacyEstimateInput): bigint {
  const legFraction = input.solFunded ? 1 : input.poolHasSolLeg ? 0.5 : 0;
  const legLamports = legacyUsdToLamports(
    input.positionSizeUsd * legFraction * SOL_PRICE_BUFFER_PCT,
    input.solPriceUsd,
  );
  const wrapBuffer = input.poolHasSolLeg
    ? (input.wrapBufferLamports ?? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS)
    : 0n;
  return (input.minEntryLamports ?? MIN_SOL_FOR_ENTRY_LAMPORTS) + legLamports + wrapBuffer;
}

interface FitInput {
  readonly desiredSizeUsd: number;
  readonly freeSolLamports: bigint;
  readonly solPriceUsd: number;
  readonly poolHasSolLeg: boolean;
  readonly solFunded: boolean;
  readonly minSizeUsd: number;
  readonly minEntryLamports?: bigint | undefined;
  readonly wrapBufferLamports?: bigint | undefined;
}

function legacyFitsSolBudget(sizeUsd: number, input: FitInput): boolean {
  return (
    legacyEstimateEntrySolLamports({ ...input, positionSizeUsd: sizeUsd }) <= input.freeSolLamports
  );
}

function legacyMaxAffordableEntryUsd(input: FitInput): number | null {
  const legFraction = input.solFunded ? 1 : input.poolHasSolLeg ? 0.5 : 0;
  const fixed =
    (input.minEntryLamports ?? MIN_SOL_FOR_ENTRY_LAMPORTS) +
    (input.poolHasSolLeg
      ? (input.wrapBufferLamports ?? SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS)
      : 0n);
  if (legFraction === 0 || input.freeSolLamports <= fixed) return null;
  const legBudgetSol = Number(input.freeSolLamports - fixed) / 1e9;
  return (legBudgetSol * input.solPriceUsd) / (legFraction * SOL_PRICE_BUFFER_PCT);
}

function legacyUsableFitInput(input: FitInput): boolean {
  return (
    Number.isFinite(input.desiredSizeUsd) &&
    input.desiredSizeUsd > 0 &&
    Number.isFinite(input.solPriceUsd) &&
    input.solPriceUsd > 0 &&
    Number.isFinite(input.minSizeUsd) &&
    input.minSizeUsd > 0 &&
    input.freeSolLamports > 0n
  );
}

function legacyFittedSize(input: FitInput): number | null {
  const maxUsd = legacyMaxAffordableEntryUsd(input);
  if (maxUsd === null) return null;
  const fitted = Math.floor(Math.min(input.desiredSizeUsd, maxUsd));
  return Number.isFinite(fitted) ? fitted : null;
}

function legacyFitEntrySizeToSolBudget(input: FitInput): number | null {
  if (!legacyUsableFitInput(input)) return null;
  if (legacyFitsSolBudget(input.desiredSizeUsd, input)) return input.desiredSizeUsd;
  const fitted = legacyFittedSize(input);
  if (fitted === null) return null;
  if (fitted < input.minSizeUsd) {
    return input.minSizeUsd <= input.desiredSizeUsd && legacyFitsSolBudget(input.minSizeUsd, input)
      ? input.minSizeUsd
      : null;
  }
  for (let size = fitted; size >= input.minSizeUsd; size -= 1) {
    if (legacyFitsSolBudget(size, input)) return size;
  }
  return null;
}

describe("portfolioDrawdownExceeded — integer-exact wallet drawdown gate", () => {
  it("keeps the legacy fail-closed guards and strict 10% semantics", async () => {
    expect(portfolioDrawdownExceeded(1_000, -100)).toBe(false); // exactly 10%
    expect(portfolioDrawdownExceeded(1_000, -100.000001)).toBe(true);
    expect(portfolioDrawdownExceeded(1_000, 100)).toBe(false); // gain
    expect(portfolioDrawdownExceeded(0, -100)).toBe(false);
    expect(portfolioDrawdownExceeded(-100, -100)).toBe(false);
    expect(portfolioDrawdownExceeded(Number.NaN, -100)).toBe(false);
    expect(portfolioDrawdownExceeded(1_000, Number.NEGATIVE_INFINITY)).toBe(false);
    expect(portfolioDrawdownExceeded(1_000, -100, Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("pins the half-micro band and the IEEE-754 drift improvement", async () => {
    // 0.1000004 quantizes to 0.100000 micro = exactly 10%: not strictly above.
    expect(portfolioDrawdownExceeded(1, -0.1000004)).toBe(false);
    expect(legacyDrawdownExceeded(1, -0.1000004)).toBe(true);
    // 0.1000006 quantizes to 0.100001 micro: strictly above.
    expect(portfolioDrawdownExceeded(1, -0.1000006)).toBe(true);
    // IEEE drift: 0.07 / 0.7 is 0.10000000000000002 in float, so the legacy
    // gate fired on an exact 10% drawdown; the decimal cross-multiply does not.
    expect(legacyDrawdownExceeded(0.7, -0.07)).toBe(true);
    expect(portfolioDrawdownExceeded(0.7, -0.07)).toBe(false);
    expect(legacyDrawdownExceeded(1.4, -0.14)).toBe(true);
    expect(portfolioDrawdownExceeded(1.4, -0.14)).toBe(false);
  });

  it("matches the legacy float gate across a seeded sweep outside the half-micro band", async () => {
    const rand = seeded(0xf11);
    let comparisons = 0;
    let nearBoundaryDifferences = 0;
    for (let i = 0; i < 4_000; i += 1) {
      const portfolio = logUniform(rand, 0.01, 1e7);
      const fraction = rand() < 0.5 ? 0.1 * (1 + (rand() - 0.5) * 1e-6) : rand() * 0.4;
      const recentPnl = -portfolio * fraction;
      const legacy = legacyDrawdownExceeded(portfolio, recentPnl);
      const now = portfolioDrawdownExceeded(portfolio, recentPnl);
      comparisons += 1;
      if (legacy === now) continue;
      const portfolioMicro = usdToMicroUsd(portfolio)!;
      const lossMicro = usdToMicroUsd(Math.abs(recentPnl))!;
      const crossDiff =
        lossMicro * 10n >= portfolioMicro
          ? lossMicro * 10n - portfolioMicro
          : portfolioMicro - lossMicro * 10n;
      // A mismatch is only legitimate inside the two half-micro rounding
      // bands (≤ 0.5 micro on each operand → ≤ 5.5 in 10× micro units).
      expect(crossDiff).toBeLessThanOrEqual(6n);
      nearBoundaryDifferences += 1;
    }
    expect(comparisons).toBe(4_000);
    // The band accounts for a small share of random points, never the whole sweep.
    expect(nearBoundaryDifferences).toBeLessThan(600);
  });
});

describe("allocation cap/headroom — integer-exact micro-USD compares", () => {
  it("cross-multiplies size + exposure against portfolio × pct exactly", async () => {
    expect(withinAllocationCap(25, 100, 0.25, 0)).toBe(true);
    expect(withinAllocationCap(25.000001, 100, 0.25, 0)).toBe(false);
    // Exposure consumes headroom: 25% of $100 = $25, $20 held leaves $5.
    expect(withinAllocationCap(5, 100, 0.25, 20)).toBe(true);
    expect(withinAllocationCap(5.000001, 100, 0.25, 20)).toBe(false);
    // A pct of 0 only admits zero exposure/size.
    expect(withinAllocationCap(0, 100, 0, 0)).toBe(true);
    expect(withinAllocationCap(0.000001, 100, 0, 0)).toBe(false);
    // Headroom matches the legacy float value within the micro-USD grain.
    expect(allocationCapUsd(60.39, 0.4)).toBe(24.156);
    expect(allocationHeadroomUsd(1000, 0.4, 350)).toBe(50);
    expect(allocationHeadroomUsd(1000, 0.4, 400)).toBe(0);
    expect(allocationHeadroomUsd(1000, 0.4, 450)).toBe(0);
    // Half-micro band: a $0.10 micro portfolio at 50% rounds to 0 micro-USD.
    expect(allocationCapUsd(1e-7, 0.5)).toBe(0);
    expect(1e-7 * 0.5).toBeGreaterThan(0);
  });

  it("uses the same floored cap boundary for validation and clamping", async () => {
    // $100.000002 × 40% = $40.0000008: both the cap and the headroom floor at
    // $40.000000, so a $40.000001 size fails validation and can never exceed
    // the same boundary when clamped.
    expect(allocationCapUsd(100.000002, 0.4)).toBe(40);
    expect(allocationHeadroomUsd(100.000002, 0.4, 0)).toBe(40);
    expect(withinAllocationCap(40, 100.000002, 0.4, 0)).toBe(true);
    expect(withinAllocationCap(40.000001, 100.000002, 0.4, 0)).toBe(false);
  });

  it("keeps the evaluatePerPoolAllocation adjusted size on the micro grid", async () => {
    const positions: Position[] = [
      {
        id: "p1",
        poolAddress: "pool",
        poolName: "Pool",
        lowerBinId: 0,
        upperBinId: 1,
        liquidityShares: 0n,
        depositedUsd: 350,
        currentValueUsd: 350,
        unrealizedPnlUsd: 0,
        feesEarnedUsd: 0,
        openedAt: 0,
      },
    ];
    const result = evaluatePerPoolAllocation({
      proposedDepositUsd: 100,
      portfolioValueUsd: 1_000,
      openPositions: positions,
      maxPerPoolAllocationPct: 0.4,
      maxOpenPositions: 5,
      poolAddress: "pool",
      maxPositionsPerPool: 2,
    });
    expect(result.approved).toBe(true);
    expect(result.adjustedDepositUsd).toBe(50);
  });

  it("matches the legacy float decision and headroom across a seeded sweep", async () => {
    const rand = seeded(0xf110);
    const pcts = [0, 0.05, 0.1, 0.25, 0.4, 0.5, 1];
    let differences = 0;
    for (let i = 0; i < 4_000; i += 1) {
      const portfolio = logUniform(rand, 0.01, 1e7);
      const pct = pcts[Math.floor(rand() * pcts.length)]!;
      const cap = portfolio * pct;
      const exposure = rand() * Math.max(cap, 0.01);
      const positiveSize = Math.max(cap - exposure, 0) * (0.5 + rand());
      const size = positiveSize > 0 ? positiveSize : Math.max(cap, 0.01) * 0.5;
      const legacy = legacyWithinAllocationCap(size, portfolio, pct, exposure);
      const now = withinAllocationCap(size, portfolio, pct, exposure);
      if (legacy !== now) {
        differences += 1;
        const sizeMicro = usdToMicroUsd(size)!;
        const exposureMicro = usdToMicroUsd(exposure)!;
        const portfolioMicro = usdToMicroUsd(portfolio)!;
        const ppm = BigInt(Math.round(pct * 1_000_000));
        const left = (sizeMicro + exposureMicro) * 1_000_000n;
        const right = portfolioMicro * ppm;
        const crossDiff = left >= right ? left - right : right - left;
        expect(crossDiff).toBeLessThanOrEqual(1_000_000n);
      }
      const legacyHeadroomUsd = legacyHeadroom(portfolio, pct, exposure);
      expect(
        Math.abs(allocationHeadroomUsd(portfolio, pct, exposure) - legacyHeadroomUsd),
      ).toBeLessThanOrEqual(2 * MICRO);
    }
    expect(differences).toBeLessThan(40);
  });
});

describe("usdToLamports — exact ceiling over micro-USD and SOL price", () => {
  it("preserves fail-closed zeroes and exact ceiling rounding", async () => {
    expect(usdToLamports(1, 100)).toBe(10_000_000n);
    expect(usdToLamports(0.01, 270)).toBe(37_038n);
    expect(usdToLamports(1, 0)).toBe(0n);
    expect(usdToLamports(0, 100)).toBe(0n);
    expect(usdToLamports(Number.NaN, 100)).toBe(0n);
    expect(usdToLamports(1, Number.NaN)).toBe(0n);
    expect(usdToLamports(1, -1)).toBe(0n);
    // Exact division leaves no ceiling bump.
    expect(usdToLamports(27, 270)).toBe(100_000_000n);
  });

  it("handles extreme SOL prices without overflow or division-by-float", async () => {
    // $1 at $1,000,000/SOL = 1000 lamports; at $1/SOL = 1e9 lamports.
    expect(usdToLamports(1, 1_000_000)).toBe(1_000n);
    expect(usdToLamports(1, 1)).toBe(1_000_000_000n);
    // $1 at $0.01/SOL = 1e11 lamports.
    expect(usdToLamports(1, 0.01)).toBe(100_000_000_000n);
    // $1,000,000 at $1e9/SOL = 0.001 SOL = 1e6 lamports.
    expect(usdToLamports(1_000_000, 1e9)).toBe(1_000_000n);
  });

  it("rejects a positive SOL price that quantizes to zero micro-USD", async () => {
    expect(usdToLamports(1, 4e-7)).toBe(0n);
    expect(usdToLamports(1, 5e-7)).not.toBe(0n);
    expect(
      await fitEntrySizeToSolBudget({
        desiredSizeUsd: 20,
        freeSolLamports: 1_000_000_000n,
        solPriceUsd: 4e-7,
        poolHasSolLeg: true,
        solFunded: true,
        minSizeUsd: 10,
      }),
    ).toBeNull();
  });

  it("matches the legacy float conversion within the micro-USD quantization bound", async () => {
    const rand = seeded(0xf111);
    for (let i = 0; i < 3_000; i += 1) {
      const usd = logUniform(rand, 0.001, 1e5);
      const sol = logUniform(rand, 0.01, 1e5);
      const legacy = legacyUsdToLamports(usd, sol);
      const now = usdToLamports(usd, sol);
      const diff = legacy > now ? Number(legacy - now) : Number(now - legacy);
      // ≤0.5 micro-USD on the amount + ≤0.5 micro-USD on the SOL price, plus
      // the double's integer-resolution loss for very large lamport counts.
      const bound =
        Math.ceil((0.5e-6 / sol) * 1e9 + (usd / sol) * 1e9 * (0.5e-6 / sol)) +
        Math.ceil(Number(now) * 2 ** -51) +
        2;
      expect(diff).toBeLessThanOrEqual(bound);
    }
  });
});

describe("fitEntrySizeToSolBudget — integer-exact SOL-budget resize", () => {
  it("pins the existing resize contract on extreme and unknown prices", async () => {
    const base = {
      solPriceUsd: 100,
      poolHasSolLeg: true,
      solFunded: true,
      minSizeUsd: 10,
    } as const;
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 20,
        freeSolLamports: 2_000_000_000n,
      }),
    ).toBe(20);
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 500,
        freeSolLamports: 1_300_000_000n,
      }),
    ).toBe(105);
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 500,
        freeSolLamports: 240_000_000n,
      }),
    ).toBeNull();
    expect(
      await fitEntrySizeToSolBudget({
        ...base,
        desiredSizeUsd: 20,
        solPriceUsd: 0,
        freeSolLamports: 1n,
      }),
    ).toBeNull();
    // Unknown price fails closed to the lamport floor; a SOL-leg wrap still applies.
    expect(estimateEntrySolLamports({ ...base, solPriceUsd: 0, positionSizeUsd: 27 })).toBe(
      MIN_SOL_FOR_ENTRY_LAMPORTS + SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS,
    );
  });

  it("matches the legacy float resize across a seeded sweep", async () => {
    const rand = seeded(0xf112);
    let mismatches = 0;
    for (let i = 0; i < 3_000; i += 1) {
      const desiredSizeUsd = Math.round(logUniform(rand, 5, 500));
      const solPriceUsd = logUniform(rand, 1, 5_000);
      const freeSolLamports = BigInt(Math.round(logUniform(rand, 0.01, 10) * 1e9));
      const poolHasSolLeg = rand() < 0.7;
      const solFunded = rand() < 0.7;
      const minEntryLamports = rand() < 0.3 ? 80_000_000n : MIN_SOL_FOR_ENTRY_LAMPORTS;
      const wrapBufferLamports = rand() < 0.3 ? 50_000_000n : SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS;
      const input: FitInput = {
        desiredSizeUsd,
        freeSolLamports,
        solPriceUsd,
        poolHasSolLeg,
        solFunded,
        minSizeUsd: 10,
        minEntryLamports,
        wrapBufferLamports,
      };
      const now = await fitEntrySizeToSolBudget(input);
      const legacy = legacyFitEntrySizeToSolBudget(input);
      if (now !== legacy) mismatches += 1;
      expect(now).toBe(legacy);
    }
    expect(mismatches).toBe(0);
  });

  it("keeps a resize decision driven by lamports, not quantized size equality", async () => {
    // The reported edge ($10.000000499 at $100/SOL with a 331M budget) fits
    // exactly on the micro grid (the leg rounds to 10.100000 USD), so no
    // shrink is needed; the decision is the lamport check, not equality of
    // quantized sizes. One lamport short and the minimum no longer fits.
    const input = {
      desiredSizeUsd: 10.000000499,
      solPriceUsd: 100,
      poolHasSolLeg: true,
    } as const;
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: input.desiredSizeUsd,
        solPriceUsd: input.solPriceUsd,
        poolHasSolLeg: input.poolHasSolLeg,
        solFunded: true,
      }),
    ).toBe(331_000_000n);
    expect(
      await Effect.runPromise(resizeEnterToFreeSol({ ...input, freeSolLamports: 331_000_000n })),
    ).toBeNull();
    expect(
      await Effect.runPromise(resizeEnterToFreeSol({ ...input, freeSolLamports: 330_999_999n })),
    ).toBeNull();
  });

  it("rounds the entry leg on the exact decimal product (float-drift pin)", async () => {
    // $25.00145 × 1.01 = $25.2514645 → half-away micro $25.251465; the old
    // float product read $25.251464 (one micro low) at $1/SOL.
    expect(
      estimateEntrySolLamports({
        positionSizeUsd: 25.00145,
        solPriceUsd: 1,
        poolHasSolLeg: false,
        solFunded: true,
        minEntryLamports: 0n,
        wrapBufferLamports: 0n,
      }),
    ).toBe(25_251_465_000n);
  });

  it("keeps the gas-reserve floor exact (bigint lamports)", async () => {
    expect(GAS_RESERVE_LAMPORTS).toBe(20_000_000n);
    expect(usdToLamports(microUsdToUsd(1_000_000n), 1)).toBe(1_000_000_000n);
  });
});
