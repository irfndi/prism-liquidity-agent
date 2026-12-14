/**
 * Toxic-gap signal tests.
 *
 * Failure modes first — every way assessToxicGap could go wrong:
 * - missing/null/NaN/Infinity/zero/negative pool or reference price -> unknown
 * - missing/null/NaN/Infinity/negative/>=1 base fee rate -> unknown
 * - stale reference (age > max, or non-finite age) -> unknown, never toxic
 * - known=false must ALWAYS carry toxic=false with null gap/band/excess
 *   (fail-open invariant: an unknown gap can never block or flag flow)
 * - gap exactly == fee band -> excess 0, not toxic
 * - excess exactly == threshold -> not toxic (strictly-greater boundary)
 * - log symmetry broken: 1.1x up gap must equal 1/1.1x down gap
 * - tiny gap inside the fee band -> not toxic; huge gap -> toxic
 * - referenceAgeMs null/omitted or exactly at max -> still known
 */
import { describe, expect, it } from "vitest";
import { assessToxicGap, TOXIC_GAP_DEFAULTS, type ToxicGapInput } from "../engine/toxic-gap.js";

function input(overrides: Partial<ToxicGapInput> = {}): ToxicGapInput {
  return {
    poolPrice: 100,
    referencePrice: 100,
    baseFeeRate: 0.0025,
    referenceAgeMs: 0,
    maxReferenceAgeMs: 5_000,
    excessThresholdBps: 0,
    ...overrides,
  };
}

describe("assessToxicGap", () => {
  it("matches hand-computed values: pool 100, ref 101, fee 0.0025", () => {
    // gap = |ln(100/101)| * 10000 = 99.5033...; band = -ln(0.9975) * 10000 = 25.0313...
    const verdict = assessToxicGap(input({ poolPrice: 100, referencePrice: 101 }));
    expect(verdict.known).toBe(true);
    expect(verdict.gapBps).toBeCloseTo(99.5033, 3);
    expect(verdict.feeBandBps).toBeCloseTo(25.0313, 3);
    expect(verdict.excessBps).toBeCloseTo(74.472, 3);
    expect(verdict.toxic).toBe(true);
    expect(verdict.reason).toBe("toxic-gap");
  });

  it("matches hand-computed values: pool 110, ref 100, fee 0.01", () => {
    // gap = ln(1.1) * 10000 = 953.1018...; band = -ln(0.99) * 10000 = 100.5034...
    const verdict = assessToxicGap(
      input({ poolPrice: 110, referencePrice: 100, baseFeeRate: 0.01 }),
    );
    expect(verdict.known).toBe(true);
    expect(verdict.gapBps).toBeCloseTo(953.1018, 3);
    expect(verdict.feeBandBps).toBeCloseTo(100.5034, 3);
    expect(verdict.excessBps).toBeCloseTo(852.5984, 3);
    expect(verdict.toxic).toBe(true);
  });

  it("is not toxic for a tiny gap inside the fee band", () => {
    const verdict = assessToxicGap(input({ poolPrice: 100, referencePrice: 100.1 }));
    expect(verdict.known).toBe(true);
    expect(verdict.toxic).toBe(false);
    expect(verdict.excessBps).toBe(0);
    expect(verdict.reason).toBe("within-fee-band");
  });

  it("is toxic for a huge gap", () => {
    const verdict = assessToxicGap(input({ poolPrice: 200, referencePrice: 100 }));
    expect(verdict.known).toBe(true);
    expect(verdict.toxic).toBe(true);
    expect(verdict.gapBps).toBeCloseTo(Math.log(2) * 10_000, 6);
  });

  it("scores a gap exactly equal to the fee band as excess 0, not toxic", () => {
    // pool/ref = 1 / (1 - fee) puts the log gap exactly on the -ln(1 - f) band.
    const verdict = assessToxicGap(input({ poolPrice: 100 / 0.9975, referencePrice: 100 }));
    expect(verdict.known).toBe(true);
    expect(verdict.gapBps).toBeCloseTo(verdict.feeBandBps!, 6);
    expect(verdict.excessBps).toBe(0);
    expect(verdict.toxic).toBe(false);
    expect(verdict.reason).toBe("within-fee-band");
  });

  it("treats excess exactly equal to the threshold as not toxic", () => {
    const probe = assessToxicGap(input({ poolPrice: 100, referencePrice: 101 }));
    expect(probe.excessBps).not.toBeNull();
    const atBoundary = assessToxicGap(
      input({ poolPrice: 100, referencePrice: 101, excessThresholdBps: probe.excessBps! }),
    );
    expect(atBoundary.toxic).toBe(false);
    const justBelow = assessToxicGap(
      input({ poolPrice: 100, referencePrice: 101, excessThresholdBps: probe.excessBps! - 0.001 }),
    );
    expect(justBelow.toxic).toBe(true);
  });

  it("is symmetric for up vs down gaps (log ratio)", () => {
    const up = assessToxicGap(input({ poolPrice: 110, referencePrice: 100 }));
    const down = assessToxicGap(input({ poolPrice: 100, referencePrice: 110 }));
    expect(up.gapBps).toBeCloseTo(953.1018, 3);
    expect(down.gapBps).toBeCloseTo(up.gapBps!, 9);
    expect(down.excessBps).toBeCloseTo(up.excessBps!, 9);
  });

  it("accepts a zero fee rate with a zero fee band", () => {
    const verdict = assessToxicGap(input({ poolPrice: 101, referencePrice: 100, baseFeeRate: 0 }));
    expect(verdict.known).toBe(true);
    expect(verdict.feeBandBps).toBe(0);
    expect(verdict.excessBps).toBeCloseTo(verdict.gapBps!, 9);
    expect(verdict.toxic).toBe(true);
  });

  it.each([
    ["pool price null", { poolPrice: null }],
    ["reference price null", { referencePrice: null }],
    ["pool price NaN", { poolPrice: Number.NaN }],
    ["reference price NaN", { referencePrice: Number.NaN }],
    ["pool price Infinity", { poolPrice: Number.POSITIVE_INFINITY }],
    ["reference price -Infinity", { referencePrice: Number.NEGATIVE_INFINITY }],
    ["pool price zero", { poolPrice: 0 }],
    ["reference price zero", { referencePrice: 0 }],
    ["pool price negative", { poolPrice: -1 }],
    ["reference price negative", { referencePrice: -100 }],
  ])("is unknown (never toxic) when %s", (_label, overrides) => {
    const verdict = assessToxicGap(input(overrides));
    expect(verdict).toEqual({
      known: false,
      toxic: false,
      gapBps: null,
      feeBandBps: null,
      excessBps: null,
      reason: "unknown:missing-price",
    });
  });

  it.each([
    ["fee rate null", { baseFeeRate: null }],
    ["fee rate NaN", { baseFeeRate: Number.NaN }],
    ["fee rate Infinity", { baseFeeRate: Number.POSITIVE_INFINITY }],
    ["fee rate negative", { baseFeeRate: -0.001 }],
    ["fee rate exactly 1", { baseFeeRate: 1 }],
    ["fee rate above 1", { baseFeeRate: 1.5 }],
  ])("is unknown (never toxic) when %s", (_label, overrides) => {
    const verdict = assessToxicGap(input({ poolPrice: 200, ...overrides }));
    expect(verdict).toEqual({
      known: false,
      toxic: false,
      gapBps: null,
      feeBandBps: null,
      excessBps: null,
      reason: "unknown:invalid-fee-rate",
    });
  });

  it("is unknown (never toxic) for a stale reference, however large the gap", () => {
    const verdict = assessToxicGap(
      input({ poolPrice: 200, referencePrice: 100, referenceAgeMs: 5_001 }),
    );
    expect(verdict).toEqual({
      known: false,
      toxic: false,
      gapBps: null,
      feeBandBps: null,
      excessBps: null,
      reason: "unknown:stale-reference",
    });
  });

  it.each([
    ["age NaN", Number.NaN],
    ["age Infinity", Number.POSITIVE_INFINITY],
  ])("is unknown (never toxic) when reference age is %s", (_label, age) => {
    const verdict = assessToxicGap(input({ poolPrice: 200, referenceAgeMs: age }));
    expect(verdict.known).toBe(false);
    expect(verdict.toxic).toBe(false);
    expect(verdict.reason).toBe("unknown:stale-reference");
  });

  it("stays known when the reference age is exactly at the max, null, or omitted", () => {
    const atMax = assessToxicGap(input({ poolPrice: 200, referenceAgeMs: 5_000 }));
    expect(atMax.known).toBe(true);
    expect(atMax.toxic).toBe(true);
    const nullAge = assessToxicGap(input({ poolPrice: 200, referenceAgeMs: null }));
    expect(nullAge.known).toBe(true);
    const omitted = assessToxicGap({
      poolPrice: 200,
      referencePrice: 100,
      baseFeeRate: 0.0025,
      maxReferenceAgeMs: 5_000,
      excessThresholdBps: 0,
    });
    expect(omitted.known).toBe(true);
    expect(omitted.toxic).toBe(true);
  });
});

describe("TOXIC_GAP_DEFAULTS", () => {
  it("defaults to a 5s freshness window and any-excess-is-toxic", () => {
    expect(TOXIC_GAP_DEFAULTS).toEqual({ maxReferenceAgeMs: 5_000, excessThresholdBps: 0 });
  });
});
