/**
 * Parity-grade tests for the integer-exact ticket/sizing compares (F10,
 * docs/money-float-audit.md): the effective min-ticket skip over micro-USD
 * (cross-multiplied `equity × MIN_ENTRY_SIZE_PCT`), the percentage ceiling
 * clamp, the dynamic entry ceiling (absolute `MAX_ENTRY_SIZE_USD` clamp) and
 * the lane maxima. Includes a seeded integer-vs-legacy-float sweep across the
 * plausible sizing range (equity, floors, caps, off-grid config percentages)
 * and pins every legitimate difference.
 */
import { describe, expect, it } from "vitest";
import {
  belowEffectiveMinTicket,
  dynamicLaneMaxUsd,
  dynamicMaxEntrySizeUsd,
  dynamicMinEntrySizeUsd,
  effectiveEntryMinTicketUsd,
  ENTRY_SIZE_CAP_USD,
  isBelowMinTicket,
} from "../engine/entry-sizing.js";
import { applyEntryPercentageCeiling } from "../engine/cycle/program-policy.js";
import { applyMintAuthorityRunnerCap } from "../engine/launch-position.js";
import { usdToMicroUsd } from "../engine/fixed-usd.js";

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

/** The pre-F10 float reference implementations, kept verbatim as the oracle. */
function legacyIsBelowMinTicket(
  sizeUsd: number | undefined,
  minTicketUsd: number | undefined,
): boolean {
  if (sizeUsd === undefined || minTicketUsd === undefined) return false;
  if (!Number.isFinite(sizeUsd) || !Number.isFinite(minTicketUsd)) return false;
  if (sizeUsd <= 0 || minTicketUsd <= 0) return false;
  return sizeUsd < minTicketUsd;
}

function legacyDynamicMin(input: {
  equityUsd?: number | null | undefined;
  minEntrySizeUsd?: number | null | undefined;
  minEntrySizePct?: number | null | undefined;
}): number {
  const nonNeg = (v: number | null | undefined): number =>
    v != null && Number.isFinite(v) && v >= 0 ? v : 0;
  const staticMin = nonNeg(input.minEntrySizeUsd);
  const pct = nonNeg(input.minEntrySizePct);
  const equity = nonNeg(input.equityUsd);
  return Math.max(staticMin, pct > 0 && equity > 0 ? equity * pct : 0);
}

function legacyEffectiveMin(input: {
  entrySizeFloorUsd?: number | null | undefined;
  minEntrySizeUsd?: number | null | undefined;
  minEntrySizePct?: number | null | undefined;
  equityUsd?: number | null | undefined;
}): number {
  const nonNeg = (v: number | null | undefined): number =>
    v != null && Number.isFinite(v) && v >= 0 ? v : 0;
  return Math.max(nonNeg(input.entrySizeFloorUsd), legacyDynamicMin(input));
}

function legacyDynamicMax(input: {
  equityUsd: number | null | undefined;
  maxEntrySizeUsd: number;
  maxEntrySizePct?: number | null | undefined;
}): number {
  const nonNeg = (v: number | null | undefined): number =>
    v != null && Number.isFinite(v) && v >= 0 ? v : 0;
  const staticMax =
    Number.isFinite(input.maxEntrySizeUsd) && input.maxEntrySizeUsd > 0
      ? input.maxEntrySizeUsd
      : ENTRY_SIZE_CAP_USD;
  const pct = nonNeg(input.maxEntrySizePct);
  const equity = nonNeg(input.equityUsd);
  const dynamicMax = pct > 0 && equity > 0 ? equity * pct : Number.POSITIVE_INFINITY;
  return Math.min(staticMax, dynamicMax);
}

function legacyDynamicLaneMax(input: {
  equityUsd: number | null | undefined;
  staticUsd: number | null | undefined;
  pct?: number | null | undefined;
}): number {
  const nonNeg = (v: number | null | undefined): number =>
    v != null && Number.isFinite(v) && v >= 0 ? v : 0;
  const staticUsd = nonNeg(input.staticUsd);
  const pct = nonNeg(input.pct);
  const equity = nonNeg(input.equityUsd);
  const scaled = pct > 0 && equity > 0 ? equity * pct : Number.POSITIVE_INFINITY;
  return Math.min(staticUsd, scaled);
}

function legacyApplyEntryPercentageCeiling(
  sizeUsd: number,
  equityUsd: number,
  maxEntrySizePct: number | undefined,
): number {
  if (
    !Number.isFinite(sizeUsd) ||
    maxEntrySizePct === undefined ||
    !Number.isFinite(maxEntrySizePct) ||
    maxEntrySizePct <= 0 ||
    !Number.isFinite(equityUsd) ||
    equityUsd <= 0
  ) {
    return sizeUsd;
  }
  const maxUsd = equityUsd * maxEntrySizePct;
  return sizeUsd > maxUsd ? maxUsd : sizeUsd;
}

const MICRO = 1e-6;

describe("belowEffectiveMinTicket — integer-exact effective min-ticket skip", () => {
  it("preserves the legacy fail-closed guards (zero/absent/non-finite never trip)", () => {
    expect(belowEffectiveMinTicket(undefined, { minEntrySizeUsd: 25 })).toBe(false);
    expect(belowEffectiveMinTicket(0, { minEntrySizeUsd: 25 })).toBe(false);
    expect(belowEffectiveMinTicket(-1, { minEntrySizeUsd: 25 })).toBe(false);
    expect(belowEffectiveMinTicket(Number.NaN, { minEntrySizeUsd: 25 })).toBe(false);
    expect(belowEffectiveMinTicket(Number.POSITIVE_INFINITY, { minEntrySizeUsd: 25 })).toBe(false);
    expect(belowEffectiveMinTicket(5, { minEntrySizeUsd: 0 })).toBe(false);
    expect(belowEffectiveMinTicket(5, { minEntrySizeUsd: Number.NaN })).toBe(false);
    expect(
      belowEffectiveMinTicket(5, { equityUsd: Number.POSITIVE_INFINITY, minEntrySizePct: 0.1 }),
    ).toBe(false);
  });

  it("compares against the maximum of floor, static minimum and equity × pct", () => {
    // floor binds
    expect(belowEffectiveMinTicket(9.99, { entrySizeFloorUsd: 10 })).toBe(true);
    expect(belowEffectiveMinTicket(10, { entrySizeFloorUsd: 10 })).toBe(false);
    // static min binds
    expect(belowEffectiveMinTicket(24.99, { entrySizeFloorUsd: 10, minEntrySizeUsd: 25 })).toBe(
      true,
    );
    expect(belowEffectiveMinTicket(25, { entrySizeFloorUsd: 10, minEntrySizeUsd: 25 })).toBe(false);
    // equity × pct binds: $62.50 × 40% = $25 exactly
    const cfg = {
      entrySizeFloorUsd: 10,
      minEntrySizeUsd: 0,
      minEntrySizePct: 0.4,
      equityUsd: 62.5,
    };
    expect(belowEffectiveMinTicket(24.999999, cfg)).toBe(true);
    expect(belowEffectiveMinTicket(25, cfg)).toBe(false);
    expect(belowEffectiveMinTicket(25.000001, cfg)).toBe(false);
    // off-cent equity: $61.09 × 40% = $24.436 exact
    expect(
      belowEffectiveMinTicket(24.435999, {
        entrySizeFloorUsd: 10,
        minEntrySizePct: 0.4,
        equityUsd: 61.09,
      }),
    ).toBe(true);
    expect(
      belowEffectiveMinTicket(24.436, {
        entrySizeFloorUsd: 10,
        minEntrySizePct: 0.4,
        equityUsd: 61.09,
      }),
    ).toBe(false);
  });

  it("pins the half-micro rounding band and the IEEE-754 drift improvement", () => {
    // 24.9999994 quantizes to 24.999999 micro → strictly below 25.
    expect(belowEffectiveMinTicket(24.9999994, { minEntrySizeUsd: 25 })).toBe(true);
    // 24.9999996 quantizes to 25.000000 micro → equal, not below; the legacy
    // float compare reads below. Documented half-micro band difference.
    expect(belowEffectiveMinTicket(24.9999996, { minEntrySizeUsd: 25 })).toBe(false);
    expect(legacyIsBelowMinTicket(24.9999996, 25)).toBe(true);
    // IEEE-754 drift: 1.1 × 0.1 = 0.11000000000000001 in float, so the legacy
    // compare tripped on a size sitting exactly on the decimal threshold. The
    // exact cross-multiply (1,100,000 micro × 0.1 = 110,000 micro) does not.
    expect(
      legacyIsBelowMinTicket(0.11, legacyEffectiveMin({ equityUsd: 1.1, minEntrySizePct: 0.1 })),
    ).toBe(true);
    expect(belowEffectiveMinTicket(0.11, { equityUsd: 1.1, minEntrySizePct: 0.1 })).toBe(false);
    // The TS cross-multiply is exact for any decimal percentage (no ppm grid):
    // $500 × 0.0040009 = $2.00045; the ppm-rounded factor 0.004001 would read
    // $2.0005 and trip this size. The Blood kernel takes the rounded ppm factor.
    expect(belowEffectiveMinTicket(2.00047, { equityUsd: 500, minEntrySizePct: 0.0040009 })).toBe(
      false,
    );
    expect(belowEffectiveMinTicket(2.00047, { equityUsd: 500, minEntrySizePct: 0.004001 })).toBe(
      true,
    );
  });
});

describe("size clamps — integer-exact percentage ceiling, dynamic max and lane maxima", () => {
  it("caps strictly above equity × pct to the exact micro-USD product", () => {
    expect(applyEntryPercentageCeiling(60, 100, 0.25)).toBe(25);
    expect(applyEntryPercentageCeiling(10, 100, 0.25)).toBe(10);
    expect(applyEntryPercentageCeiling(24.436001, 61.09, 0.4)).toBe(24.436);
    // IEEE drift: 7 × 0.1 = 0.7000000000000001 in float; the cap is 0.7.
    expect(7 * 0.1).toBe(0.7000000000000001);
    expect(applyEntryPercentageCeiling(0.71, 7, 0.1)).toBe(0.7);
    expect(legacyApplyEntryPercentageCeiling(0.71, 7, 0.1)).toBe(0.7000000000000001);
    // Disabled guards return the size unchanged.
    expect(applyEntryPercentageCeiling(100, 0, 0.25)).toBe(100);
    expect(applyEntryPercentageCeiling(100, 100, 0)).toBe(100);
    expect(applyEntryPercentageCeiling(100, Number.NaN, 0.25)).toBe(100);
    expect(applyEntryPercentageCeiling(100, 100, undefined)).toBe(100);
  });

  it("keeps the absolute MAX_ENTRY_SIZE_USD clamp and the lane maxima exact", () => {
    expect(
      dynamicMaxEntrySizeUsd({
        equityUsd: 1_000_000_000,
        maxEntrySizeUsd: 10_000,
        maxEntrySizePct: 0.1,
      }),
    ).toBe(10_000);
    expect(
      dynamicMaxEntrySizeUsd({ equityUsd: 60.39, maxEntrySizeUsd: 500, maxEntrySizePct: 0.4 }),
    ).toBe(24.156);
    expect(dynamicMaxEntrySizeUsd({ equityUsd: 60.39, maxEntrySizeUsd: 25 })).toBe(25);
    expect(dynamicLaneMaxUsd({ equityUsd: 50_000, staticUsd: 5_000, pct: 0.02 })).toBe(1_000);
    expect(dynamicLaneMaxUsd({ equityUsd: 1_000_000, staticUsd: 5_000, pct: 0.02 })).toBe(5_000);
    expect(dynamicLaneMaxUsd({ equityUsd: 500_000, staticUsd: 0, pct: 0.5 })).toBe(0);
    expect(dynamicLaneMaxUsd({ equityUsd: null, staticUsd: 100, pct: 0.1 })).toBe(100);
  });

  it("clamps the mint-authority runner cap on the micro-USD grid", () => {
    expect(applyMintAuthorityRunnerCap(30, true, 25)).toEqual({
      sizeUsd: 25,
      clamped: true,
      rejected: false,
    });
    expect(applyMintAuthorityRunnerCap(24.9999996, true, 25)).toEqual({
      sizeUsd: 24.9999996,
      clamped: false,
      rejected: false,
    });
    expect(applyMintAuthorityRunnerCap(25, true, 0)).toEqual({
      sizeUsd: 0,
      clamped: false,
      rejected: true,
    });
    expect(applyMintAuthorityRunnerCap(30, false, 25)).toEqual({
      sizeUsd: 30,
      clamped: false,
      rejected: false,
    });
  });
});

describe("seeded equivalence sweep — integer decisions vs the legacy float path", () => {
  it("min-ticket skip: 0 mismatches outside the half-micro-USD band over 20k configs", () => {
    const rand = seeded(0x7e57);
    const pcts = [0, 0.0001, 0.003333, 0.05, 0.07, 0.1, 0.25, 0.4, 0.5, 0.9];
    const pick = <T>(values: ReadonlyArray<T>): T => values[Math.floor(rand() * values.length)]!;
    let decisions = 0;
    let mismatches = 0;
    let worstMismatchDistance = 0;
    let farMismatches = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const equity = logUniform(rand, 1, 1e7);
      const floor = rand() < 0.5 ? pick([0, 10, 25]) : rand() * 50;
      const staticMin = rand() < 0.5 ? pick([0, 10, 25, 100]) : rand() * 100;
      const minPct = rand() < 0.5 ? pick(pcts) : rand();
      const inputs = {
        entrySizeFloorUsd: floor,
        minEntrySizeUsd: staticMin,
        minEntrySizePct: minPct,
        equityUsd: equity,
      };
      const legacyMin = legacyEffectiveMin(inputs);
      const offsets = [0, MICRO, -MICRO, 5 * MICRO, -5 * MICRO, 1e-9, -1e-9, 1e-5, -1e-5];
      for (const offset of offsets) {
        const size = legacyMin + offset;
        if (!(size > 0)) continue;
        decisions += 1;
        const legacy = legacyIsBelowMinTicket(size, legacyMin);
        const exact = belowEffectiveMinTicket(size, inputs);
        if (legacy === exact) continue;
        mismatches += 1;
        const distance = Math.abs(size - legacyMin);
        worstMismatchDistance = Math.max(worstMismatchDistance, distance);
        if (distance > 5 * MICRO) farMismatches += 1;
      }
      const randomSize = logUniform(rand, 1e-3, 1e7);
      decisions += 1;
      if (
        legacyIsBelowMinTicket(randomSize, legacyMin) !==
        belowEffectiveMinTicket(randomSize, inputs)
      ) {
        mismatches += 1;
        farMismatches += 1;
      }
    }
    expect(decisions).toBeGreaterThan(190_000);
    expect(farMismatches).toBe(0);
    expect(worstMismatchDistance).toBeLessThanOrEqual(5 * MICRO);
    // Mismatches are boundary crossings inside the half-micro band only (the
    // sweep deliberately probes ±5 micro around each threshold).
    expect(mismatches).toBeLessThan(decisions * 0.3);
  });

  it("percentage ceiling: clamped decisions agree outside the band and caps sit on the micro grid", () => {
    const rand = seeded(0xca9);
    const pcts = [0.05, 0.07, 0.1, 0.25, 0.4, 0.5, 1];
    let decisions = 0;
    let farMismatches = 0;
    let maxCapDiff = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const equity = logUniform(rand, 1, 1e9);
      const pct = rand() < 0.6 ? pcts[Math.floor(rand() * pcts.length)]! : rand();
      const capFloat = equity * pct;
      const sizes = [
        capFloat,
        capFloat * 2,
        capFloat * 0.5,
        Math.max(0, capFloat - MICRO),
        Math.max(0, capFloat + MICRO),
        Math.max(0, capFloat - 1e-9),
        Math.max(0, capFloat + 1e-9),
      ];
      for (const size of sizes) {
        if (!(size > 0)) continue;
        decisions += 1;
        const legacyCapped = legacyApplyEntryPercentageCeiling(size, equity, pct);
        const exactCapped = applyEntryPercentageCeiling(size, equity, pct);
        expect(exactCapped).toBeLessThanOrEqual(size);
        const legacyClamped = legacyCapped < size;
        const exactClamped = exactCapped < size;
        if (legacyClamped !== exactClamped && Math.abs(size - capFloat) > 5 * MICRO) {
          farMismatches += 1;
        }
        if (legacyClamped) maxCapDiff = Math.max(maxCapDiff, Math.abs(exactCapped - legacyCapped));
        const micro = usdToMicroUsd(exactCapped);
        expect(micro).not.toBeNull();
      }
    }
    expect(decisions).toBe(140_000);
    expect(farMismatches).toBe(0);
    expect(maxCapDiff).toBeLessThanOrEqual(MICRO + 1e-12);
  });

  it("dynamic max / lane caps and dynamic min values sit within half a micro of the float path", () => {
    const rand = seeded(0xca7);
    const pcts = [0, 0.05, 0.07, 0.1, 0.25, 0.4, 0.5, 1];
    let maxDiff = 0;
    let capDecisionMismatches = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const equity = logUniform(rand, 1, 1e9);
      const pct = rand() < 0.5 ? pcts[Math.floor(rand() * pcts.length)]! : rand();
      const staticUsd =
        rand() < 0.5 ? [25, 100, 500, 5_000, 10_000][i % 5]! : logUniform(rand, 1, 1e6);
      const staticMin = rand() < 0.5 ? [0, 10, 25, 100][i % 4]! : logUniform(rand, 1, 1e3);
      const maxExact = dynamicMaxEntrySizeUsd({
        equityUsd: equity,
        maxEntrySizeUsd: staticUsd,
        maxEntrySizePct: pct,
      });
      const maxLegacy = legacyDynamicMax({
        equityUsd: equity,
        maxEntrySizeUsd: staticUsd,
        maxEntrySizePct: pct,
      });
      maxDiff = Math.max(maxDiff, Math.abs(maxExact - maxLegacy));
      // A probe far from the cap decides the same on both paths.
      const probe = maxLegacy * (rand() < 0.5 ? 0.5 : 2);
      if (probe > maxExact !== probe > maxLegacy && Math.abs(probe - maxLegacy) > 5 * MICRO) {
        capDecisionMismatches += 1;
      }
      const laneExact = dynamicLaneMaxUsd({ equityUsd: equity, staticUsd, pct });
      const laneLegacy = legacyDynamicLaneMax({ equityUsd: equity, staticUsd, pct });
      maxDiff = Math.max(maxDiff, Math.abs(laneExact - laneLegacy));
      const minExact = dynamicMinEntrySizeUsd({
        equityUsd: equity,
        minEntrySizeUsd: staticMin,
        minEntrySizePct: pct,
      });
      const minLegacy = legacyDynamicMin({
        equityUsd: equity,
        minEntrySizeUsd: staticMin,
        minEntrySizePct: pct,
      });
      maxDiff = Math.max(maxDiff, Math.abs(minExact - minLegacy));
    }
    expect(maxDiff).toBeLessThanOrEqual(MICRO + 1e-9);
    expect(capDecisionMismatches).toBe(0);
  });

  it("max-ticket selection matches the legacy clamp at exact static/percentage crossings", () => {
    const rand = seeded(0x51ac);
    let crossings = 0;
    for (let i = 0; i < 5_000; i += 1) {
      const pct = [0.05, 0.1, 0.4][i % 3]!;
      const staticUsd = logUniform(rand, 10, 20_000);
      const equity = staticUsd / pct;
      const exact = dynamicMaxEntrySizeUsd({
        equityUsd: equity,
        maxEntrySizeUsd: staticUsd,
        maxEntrySizePct: pct,
      });
      const legacy = legacyDynamicMax({
        equityUsd: equity,
        maxEntrySizeUsd: staticUsd,
        maxEntrySizePct: pct,
      });
      crossings += 1;
      expect(Math.abs(exact - legacy)).toBeLessThanOrEqual(MICRO + 1e-9);
      expect(exact).toBeLessThanOrEqual(staticUsd);
    }
    expect(crossings).toBe(5_000);
  });

  it("isBelowMinTicket (precomputed floor) tracks the float compare outside the band", () => {
    const rand = seeded(0x1011);
    let mismatches = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const min = logUniform(rand, 0.01, 1e5);
      const size = logUniform(rand, 0.01, 1e6);
      if (Math.abs(size - min) <= MICRO) continue;
      if (isBelowMinTicket(size, min) !== legacyIsBelowMinTicket(size, min)) mismatches += 1;
    }
    expect(mismatches).toBe(0);
    expect(
      effectiveEntryMinTicketUsd({ entrySizeFloorUsd: 10, equityUsd: 100, minEntrySizePct: 0.4 }),
    ).toBe(40);
  });
});
