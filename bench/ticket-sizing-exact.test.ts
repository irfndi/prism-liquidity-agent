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
import { dynamicLaneMaxUsd, dynamicMaxEntrySizeUsd } from "../engine/entry-sizing-replay.js";
import {
  dynamicMinEntrySizeUsd,
  effectiveEntryMinTicketUsd,
  ENTRY_SIZE_CAP_USD,
  isBelowMinTicket,
} from "../engine/entry-sizing.js";
import ticketSizingFixture from "../native/blood/fixtures/ticket-sizing-cases.json";
import { frozenApplyEntryPercentageCeiling as applyEntryPercentageCeiling } from "../scripts/blood/oracle-ticket-sizing.js";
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

describe("ticket-sizing frozen fixture contract", () => {
  it("keeps the committed parity oracle rows, including the off-grid rounding pin", () => {
    const cases = ticketSizingFixture.cases;
    expect(cases.length).toBeGreaterThan(0);
    expect(cases.some((c) => c.expected_below_min_ticket)).toBe(true);
    expect(cases.some((c) => !c.expected_below_min_ticket)).toBe(true);
    expect(cases.some((c) => c.name.startsWith("off-grid-pct-"))).toBe(true);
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
