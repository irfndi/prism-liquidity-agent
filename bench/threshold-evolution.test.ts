import { describe, it, expect } from "vitest";
import {
  nudgeThreshold,
  computeSignalLift,
  evolveThresholds,
  clampThreshold,
  clampEvolvedThresholds,
  hydrateThresholds,
} from "../engine/strategy-service.js";
import type { EvolvableThresholds, OutcomeRecord } from "../engine/strategy-service.js";
import {
  MIN_FEE_IL_EVOLVED_MIN,
  MIN_FEE_IL_EVOLVED_MAX,
  VOLUME_AUTH_EVOLVED_MIN,
  VOLUME_AUTH_EVOLVED_MAX,
  MIN_BIN_UTIL_EVOLVED_MIN,
  LANE_IDS,
} from "../engine/strategy-service.js";

// ─── clampEvolvedThresholds (persisted-state repair) ────────────────────────

describe("clampEvolvedThresholds", () => {
  it("bands the poisoned values the live database carried", () => {
    // Real persisted rows: volumeAuth 1.01 is unsatisfiable (the score caps at
    // 1.0), so every pool failed the entry pre-filter for weeks.
    const repaired = clampEvolvedThresholds({
      minFeeIlRatio: 5.2078488968299945,
      volumeAuthThreshold: 1.0100459330097955,
      minBinUtilization: 0.2707240533233575,
    });
    expect(repaired).toEqual({
      minFeeIlRatio: MIN_FEE_IL_EVOLVED_MAX,
      volumeAuthThreshold: VOLUME_AUTH_EVOLVED_MAX,
      minBinUtilization: 0.2707240533233575,
    });
    // The repaired gate is now satisfiable: a perfect 1.0 score clears it.
    expect(1).toBeGreaterThan(repaired.volumeAuthThreshold);
  });

  it("leaves in-band thresholds untouched", () => {
    const stored = { minFeeIlRatio: 1.2, volumeAuthThreshold: 0.7, minBinUtilization: 0.3 };
    expect(clampEvolvedThresholds(stored)).toEqual(stored);
  });

  it("falls back to the band floor for non-finite values", () => {
    // clampThreshold returns the band MIN for non-finite input (existing
    // semantics the write path already relies on): corrupt state must not be
    // able to block every entry the way an unsatisfiable ceiling does.
    const repaired = clampEvolvedThresholds({
      minFeeIlRatio: Number.NaN,
      volumeAuthThreshold: Number.POSITIVE_INFINITY,
      minBinUtilization: Number.NEGATIVE_INFINITY,
    });
    expect(repaired).toEqual({
      minFeeIlRatio: MIN_FEE_IL_EVOLVED_MIN,
      volumeAuthThreshold: VOLUME_AUTH_EVOLVED_MIN,
      minBinUtilization: MIN_BIN_UTIL_EVOLVED_MIN,
    });
  });
});

// ─── nudgeThreshold ─────────────────────────────────────────────────────────

describe("nudgeThreshold", () => {
  it("nudges upward when target > current, clamped to ±maxChangePct", () => {
    const result = nudgeThreshold(1.2, 1.5, 0.2);
    expect(result).toBeCloseTo(1.44, 10);
  });

  it("returns target when it is within the maxChangePct band", () => {
    const result = nudgeThreshold(1.2, 1.3, 0.2);
    expect(result).toBeCloseTo(1.3, 10);
  });

  it("clamps downward when target < current", () => {
    const result = nudgeThreshold(1.2, 1.0, 0.2);
    expect(result).toBeCloseTo(1.0, 10);
  });

  it("returns current when target === current", () => {
    const result = nudgeThreshold(1.2, 1.2, 0.2);
    expect(result).toBe(1.2);
  });

  it("handles zero current value by returning target", () => {
    const result = nudgeThreshold(0, 1.5, 0.2);
    expect(result).toBe(1.5);
  });

  it("clamps large upward nudge", () => {
    const result = nudgeThreshold(1.0, 5.0, 0.1);
    expect(result).toBeCloseTo(1.1, 10);
  });

  it("clamps large downward nudge", () => {
    const result = nudgeThreshold(1.0, -2.0, 0.1);
    expect(result).toBeCloseTo(0.9, 10);
  });
});

// ─── computeSignalLift ──────────────────────────────────────────────────────

describe("computeSignalLift", () => {
  it("returns positive lift when winners have higher signal values", () => {
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 2.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.7,
        pnlUsd: 50,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 1.8,
        volumeAuthenticity: 0.85,
        binUtilization: 0.6,
        pnlUsd: 30,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.5,
        volumeAuthenticity: 0.4,
        binUtilization: 0.2,
        pnlUsd: -20,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.3,
        volumeAuthenticity: 0.3,
        binUtilization: 0.1,
        pnlUsd: -40,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const lift = computeSignalLift(outcomes, "feeIlRatio");
    expect(lift).toBeGreaterThan(0);
  });

  it("returns negative lift when winners have lower signal values", () => {
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 0.3,
        volumeAuthenticity: 0.3,
        binUtilization: 0.1,
        pnlUsd: 50,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.4,
        volumeAuthenticity: 0.4,
        binUtilization: 0.2,
        pnlUsd: 30,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 2.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.7,
        pnlUsd: -20,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 1.8,
        volumeAuthenticity: 0.85,
        binUtilization: 0.6,
        pnlUsd: -40,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const lift = computeSignalLift(outcomes, "feeIlRatio");
    expect(lift).toBeLessThan(0);
  });

  it("returns 0 when all outcomes are winners", () => {
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 2.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.7,
        pnlUsd: 50,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 1.0,
        volumeAuthenticity: 0.5,
        binUtilization: 0.4,
        pnlUsd: 10,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const lift = computeSignalLift(outcomes, "feeIlRatio");
    expect(lift).toBe(0);
  });

  it("returns 0 when all outcomes are losers", () => {
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 2.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.7,
        pnlUsd: -10,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 1.0,
        volumeAuthenticity: 0.5,
        binUtilization: 0.4,
        pnlUsd: -20,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const lift = computeSignalLift(outcomes, "feeIlRatio");
    expect(lift).toBe(0);
  });

  it("returns 0 for empty outcomes", () => {
    const lift = computeSignalLift([], "feeIlRatio");
    expect(lift).toBe(0);
  });

  it("excludes rows with unknown provenance for that signal only (per-signal gate)", () => {
    const outcomes: OutcomeRecord[] = [
      // Measured everywhere.
      {
        feeIlRatio: 2.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.5,
        pnlUsd: 50,
        outcomeRecordedAt: Date.now(),
        feeIlKnown: true,
        volumeAuthKnown: true,
        binUtilKnown: true,
      },
      {
        feeIlRatio: 1.0,
        volumeAuthenticity: 0.3,
        binUtilization: 0.5,
        pnlUsd: -20,
        outcomeRecordedAt: Date.now(),
        feeIlKnown: true,
        volumeAuthKnown: true,
        binUtilKnown: true,
      },
      // Modeled fee (gecko-style) but REAL volume: the extreme fee values
      // must not train the fee lift, while the volume values still train it.
      {
        feeIlRatio: 0.1,
        volumeAuthenticity: 0.9,
        binUtilization: 0.5,
        pnlUsd: 50,
        outcomeRecordedAt: Date.now(),
        feeIlKnown: false,
        volumeAuthKnown: true,
        binUtilKnown: true,
      },
      {
        feeIlRatio: 5.0,
        volumeAuthenticity: 0.3,
        binUtilization: 0.5,
        pnlUsd: -20,
        outcomeRecordedAt: Date.now(),
        feeIlKnown: false,
        volumeAuthKnown: true,
        binUtilKnown: true,
      },
    ];
    // Fee lift from measured rows only: (2.0 − 1.0) / 2.0.
    expect(computeSignalLift(outcomes, "feeIlRatio")).toBeCloseTo(0.5, 10);
    // Volume lift includes the gecko rows (volume measured): (0.9 − 0.3) / 0.9.
    expect(computeSignalLift(outcomes, "volumeAuthenticity")).toBeCloseTo(0.6 / 0.9, 10);
  });

  it("weights winners and losers by |pnlUsd| so a +$0.01 scratch cannot outweigh a big win", () => {
    const now = Date.now();
    const outcomes: OutcomeRecord[] = [
      // Tiny scratch winner with a very high signal.
      {
        feeIlRatio: 5.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.9,
        pnlUsd: 0.01,
        outcomeRecordedAt: now,
      },
      // Real winner with a low signal dominates by PnL weight.
      {
        feeIlRatio: 0.1,
        volumeAuthenticity: 0.1,
        binUtilization: 0.1,
        pnlUsd: 1_000,
        outcomeRecordedAt: now,
      },
      // Real loser with a mid signal.
      {
        feeIlRatio: 1.0,
        volumeAuthenticity: 0.5,
        binUtilization: 0.5,
        pnlUsd: -100,
        outcomeRecordedAt: now,
      },
    ];
    expect(computeSignalLift(outcomes, "feeIlRatio")).toBeLessThan(0);
  });

  it("works with binUtilization signal key", () => {
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 1.0,
        volumeAuthenticity: 0.5,
        binUtilization: 0.8,
        pnlUsd: 50,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 1.0,
        volumeAuthenticity: 0.5,
        binUtilization: 0.2,
        pnlUsd: -20,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const lift = computeSignalLift(outcomes, "binUtilization");
    expect(lift).toBeGreaterThan(0);
  });
});

// ─── evolveThresholds ───────────────────────────────────────────────────────

function makeCurrent(): EvolvableThresholds {
  return {
    minFeeIlRatio: 1.2,
    volumeAuthThreshold: 0.7,
    minBinUtilization: 0.3,
  };
}

describe("evolveThresholds", () => {
  it("returns current unchanged when outcomes < minOutcomes", () => {
    const current = makeCurrent();
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 2.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.7,
        pnlUsd: 50,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.5,
        volumeAuthenticity: 0.3,
        binUtilization: 0.2,
        pnlUsd: -20,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const result = evolveThresholds(outcomes, current);
    expect(result.changed).toBe(false);
    expect(result.thresholds).toEqual(current);
  });

  it("returns current unchanged when minOutcomes defaults to 5", () => {
    const current = makeCurrent();
    const outcomes: OutcomeRecord[] = Array.from({ length: 4 }, (_, i) => ({
      feeIlRatio: 1.0 + i * 0.1,
      volumeAuthenticity: 0.5 + i * 0.05,
      binUtilization: 0.3 + i * 0.05,
      pnlUsd: i % 2 === 0 ? 10 : -10,
      outcomeRecordedAt: Date.now(),
    }));
    const result = evolveThresholds(outcomes, current);
    expect(result.changed).toBe(false);
  });

  it("leaves a leg unchanged when its measured sample is below minOutcomes (provenance gate)", () => {
    const current = makeCurrent();
    // Six outcomes total (≥ default minOutcomes 5) but EVERY fee value is
    // modeled (feeIlKnown=false) with an extreme fake pattern that would
    // drag the fee threshold if trained on. Volume/bin are measured.
    const outcomes: OutcomeRecord[] = Array.from({ length: 6 }, (_, i) => {
      const winner = i < 3;
      return {
        feeIlRatio: winner ? 0.1 : 5.0,
        volumeAuthenticity: winner ? 0.95 : 0.35,
        binUtilization: winner ? 0.75 : 0.25,
        pnlUsd: winner ? 100 : -50,
        outcomeRecordedAt: Date.now(),
        feeIlKnown: false,
        volumeAuthKnown: true,
        binUtilKnown: true,
      };
    });
    const result = evolveThresholds(outcomes, current);
    // Fee leg: zero measured rows → unchanged, despite 6 total outcomes.
    expect(result.thresholds.minFeeIlRatio).toBe(current.minFeeIlRatio);
    // Measured legs still evolve: auth nudged +20% toward its lift target.
    expect(result.thresholds.volumeAuthThreshold).toBeCloseTo(0.84, 10);
    expect(result.thresholds.minBinUtilization).toBeGreaterThan(current.minBinUtilization);
  });

  it("raises thresholds when higher signals correlate with wins", () => {
    const current = makeCurrent();
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 3.0,
        volumeAuthenticity: 0.95,
        binUtilization: 0.9,
        pnlUsd: 100,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 2.8,
        volumeAuthenticity: 0.9,
        binUtilization: 0.85,
        pnlUsd: 80,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 2.5,
        volumeAuthenticity: 0.85,
        binUtilization: 0.8,
        pnlUsd: 60,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.3,
        volumeAuthenticity: 0.2,
        binUtilization: 0.1,
        pnlUsd: -50,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.2,
        volumeAuthenticity: 0.15,
        binUtilization: 0.05,
        pnlUsd: -70,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.1,
        volumeAuthenticity: 0.1,
        binUtilization: 0.02,
        pnlUsd: -90,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const result = evolveThresholds(outcomes, current, { minOutcomes: 3 });
    expect(result.changed).toBe(true);
    expect(result.thresholds.minFeeIlRatio).toBeGreaterThan(current.minFeeIlRatio);
    expect(result.thresholds.volumeAuthThreshold).toBeGreaterThan(current.volumeAuthThreshold);
    expect(result.thresholds.minBinUtilization).toBeGreaterThan(current.minBinUtilization);
  });

  it("lowers thresholds when lower signals correlate with wins", () => {
    const current = { minFeeIlRatio: 2.0, volumeAuthThreshold: 0.8, minBinUtilization: 0.6 };
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 0.3,
        volumeAuthenticity: 0.2,
        binUtilization: 0.1,
        pnlUsd: 100,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.4,
        volumeAuthenticity: 0.25,
        binUtilization: 0.15,
        pnlUsd: 80,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.5,
        volumeAuthenticity: 0.3,
        binUtilization: 0.2,
        pnlUsd: 60,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 3.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.9,
        pnlUsd: -50,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 2.8,
        volumeAuthenticity: 0.85,
        binUtilization: 0.85,
        pnlUsd: -70,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 2.5,
        volumeAuthenticity: 0.8,
        binUtilization: 0.8,
        pnlUsd: -90,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const result = evolveThresholds(outcomes, current, { minOutcomes: 3 });
    expect(result.changed).toBe(true);
    expect(result.thresholds.minFeeIlRatio).toBeLessThan(current.minFeeIlRatio);
    expect(result.thresholds.volumeAuthThreshold).toBeLessThan(current.volumeAuthThreshold);
    expect(result.thresholds.minBinUtilization).toBeLessThan(current.minBinUtilization);
  });

  it("respects maxChangePct clamp on evolution", () => {
    const current = makeCurrent();
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 5.0,
        volumeAuthenticity: 1.0,
        binUtilization: 1.0,
        pnlUsd: 100,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 5.0,
        volumeAuthenticity: 1.0,
        binUtilization: 1.0,
        pnlUsd: 100,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 5.0,
        volumeAuthenticity: 1.0,
        binUtilization: 1.0,
        pnlUsd: 100,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.1,
        volumeAuthenticity: 0.05,
        binUtilization: 0.01,
        pnlUsd: -100,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.1,
        volumeAuthenticity: 0.05,
        binUtilization: 0.01,
        pnlUsd: -100,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.1,
        volumeAuthenticity: 0.05,
        binUtilization: 0.01,
        pnlUsd: -100,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const result = evolveThresholds(outcomes, current, {
      minOutcomes: 3,
      maxChangePct: 0.1,
    });
    expect(result.changed).toBe(true);
    expect(result.thresholds.minFeeIlRatio).toBeLessThanOrEqual(current.minFeeIlRatio * 1.1);
    expect(result.thresholds.volumeAuthThreshold).toBeLessThanOrEqual(
      current.volumeAuthThreshold * 1.1,
    );
    expect(result.thresholds.minBinUtilization).toBeLessThanOrEqual(
      current.minBinUtilization * 1.1,
    );
  });

  it("returns unchanged when all pnlUsd values are 0 (all losers)", () => {
    const current = makeCurrent();
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 2.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.7,
        pnlUsd: 0,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 1.0,
        volumeAuthenticity: 0.5,
        binUtilization: 0.4,
        pnlUsd: 0,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.5,
        volumeAuthenticity: 0.3,
        binUtilization: 0.2,
        pnlUsd: 0,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const result = evolveThresholds(outcomes, current, { minOutcomes: 2 });
    expect(result.changed).toBe(false);
  });

  it("evolves thresholds when custom minOutcomes is met", () => {
    const current = makeCurrent();
    const outcomes: OutcomeRecord[] = [
      {
        feeIlRatio: 2.0,
        volumeAuthenticity: 0.9,
        binUtilization: 0.7,
        pnlUsd: 50,
        outcomeRecordedAt: Date.now(),
      },
      {
        feeIlRatio: 0.5,
        volumeAuthenticity: 0.3,
        binUtilization: 0.2,
        pnlUsd: -20,
        outcomeRecordedAt: Date.now(),
      },
    ];
    const result = evolveThresholds(outcomes, current, { minOutcomes: 2 });
    expect(result.changed).toBe(true);
  });
});

// ─── Absolute evolution bands (field incident 2026-09) ───────────────────────

describe("evolution bands", () => {
  it("clampThreshold pins to the band", () => {
    expect(clampThreshold(13.92, MIN_FEE_IL_EVOLVED_MIN, MIN_FEE_IL_EVOLVED_MAX)).toBe(
      MIN_FEE_IL_EVOLVED_MAX,
    );
    expect(clampThreshold(0.01, MIN_FEE_IL_EVOLVED_MIN, MIN_FEE_IL_EVOLVED_MAX)).toBe(
      MIN_FEE_IL_EVOLVED_MIN,
    );
    expect(clampThreshold(Number.NaN, MIN_FEE_IL_EVOLVED_MIN, MIN_FEE_IL_EVOLVED_MAX)).toBe(
      MIN_FEE_IL_EVOLVED_MIN,
    );
  });
  it("caps runaway feeIl lift at the band ceiling (growth 1.2 → 13.92 incident)", () => {
    const current = { minFeeIlRatio: 13.92, volumeAuthThreshold: 0.7, minBinUtilization: 0.3 };
    const outcomes = Array.from({ length: 6 }, (_, i) => ({
      feeIlRatio: 20,
      volumeAuthenticity: 0.9,
      binUtilization: 0.7,
      pnlUsd: i % 2 === 0 ? 10 : -10,
      outcomeRecordedAt: Date.now(),
    }));
    const result = evolveThresholds(outcomes, current);
    expect(result.thresholds.minFeeIlRatio).toBeLessThanOrEqual(MIN_FEE_IL_EVOLVED_MAX);
    expect(result.thresholds.minFeeIlRatio).toBeGreaterThanOrEqual(MIN_FEE_IL_EVOLVED_MIN);
  });
  it("keeps auth inside its score domain under extreme lift", () => {
    const current = { minFeeIlRatio: 1.2, volumeAuthThreshold: 0.85, minBinUtilization: 0.3 };
    const outcomes = Array.from({ length: 6 }, (_, i) => ({
      feeIlRatio: 2,
      volumeAuthenticity: i % 2 === 0 ? 1 : 0,
      binUtilization: 0.7,
      pnlUsd: i % 2 === 0 ? 10 : -10,
      outcomeRecordedAt: Date.now(),
    }));
    const result = evolveThresholds(outcomes, current);
    expect(result.thresholds.volumeAuthThreshold).toBeLessThanOrEqual(VOLUME_AUTH_EVOLVED_MAX);
    expect(result.thresholds.volumeAuthThreshold).toBeGreaterThanOrEqual(VOLUME_AUTH_EVOLVED_MIN);
  });
  it("never evolves volumeAuthThreshold past the 0.85 default ENTER floor", () => {
    const outcomes = Array.from({ length: 6 }, (_, i) => ({
      feeIlRatio: 2,
      volumeAuthenticity: i % 2 === 0 ? 1 : 0.1,
      binUtilization: 0.7,
      pnlUsd: i % 2 === 0 ? 100 : -50,
      outcomeRecordedAt: Date.now(),
    }));
    const atFloor = evolveThresholds(outcomes, {
      minFeeIlRatio: 1.2,
      volumeAuthThreshold: 0.85,
      minBinUtilization: 0.3,
    });
    expect(atFloor.thresholds.volumeAuthThreshold).toBe(0.85);
    const nearCeiling = evolveThresholds(
      outcomes,
      { minFeeIlRatio: 1.2, volumeAuthThreshold: 0.84, minBinUtilization: 0.3 },
      { maxChangePct: 0.2 },
    );
    expect(nearCeiling.thresholds.volumeAuthThreshold).toBe(0.85);
    expect(nearCeiling.thresholds.volumeAuthThreshold).toBeLessThanOrEqual(VOLUME_AUTH_EVOLVED_MAX);
  });
});

// ─── Startup hydration + override reporting (reset → config re-seed) ────────

describe("hydrateThresholds", () => {
  const configured: EvolvableThresholds = {
    minFeeIlRatio: 1.2,
    volumeAuthThreshold: 0.7,
    minBinUtilization: 0.3,
  };

  it("re-seeds global and every lane from config when no persisted rows exist (post-reset)", () => {
    const hydrated = hydrateThresholds({
      configured,
      persistedGlobal: null,
      persistedLanes: {},
    });
    expect(hydrated.global).toEqual(configured);
    expect(hydrated.lanes).toEqual({
      normal: configured,
      launch: configured,
      "fallen-angel": configured,
      "hot-window": configured,
    });
    expect(hydrated.globalEvolved).toBe(false);
    expect([...hydrated.evolvedLanes]).toEqual([]);
    expect(hydrated.globalRepaired).toBe(false);
    expect(hydrated.overrides).toEqual([]);
  });

  it("applies persisted global + lane rows and reports every scope overriding config", () => {
    const hydrated = hydrateThresholds({
      configured,
      // Live incident values: global pushed far above MIN_FEE_IL_RATIO=1.2 and
      // the normal lane pushed to the Lean-pinned 3.0 band ceiling.
      persistedGlobal: {
        minFeeIlRatio: 2.7372,
        volumeAuthThreshold: 0.7,
        minBinUtilization: 0.3,
      },
      persistedLanes: {
        normal: { minFeeIlRatio: 3.0, volumeAuthThreshold: 0.7, minBinUtilization: 0.3 },
      },
    });
    expect(hydrated.globalEvolved).toBe(true);
    expect(hydrated.globalRepaired).toBe(false);
    expect(hydrated.global).toEqual({
      minFeeIlRatio: 2.7372,
      volumeAuthThreshold: 0.7,
      minBinUtilization: 0.3,
    });
    expect(hydrated.lanes.normal).toEqual({
      minFeeIlRatio: 3.0,
      volumeAuthThreshold: 0.7,
      minBinUtilization: 0.3,
    });
    // Lanes without a lane row inherit the evolved global.
    expect(hydrated.lanes.launch).toEqual(hydrated.global);
    expect(hydrated.lanes["fallen-angel"]).toEqual(hydrated.global);
    expect(hydrated.lanes["hot-window"]).toEqual(hydrated.global);
    expect([...hydrated.evolvedLanes]).toEqual([...LANE_IDS]);

    expect(hydrated.overrides.map((override) => override.scope)).toEqual([
      "global",
      "normal",
      "launch",
      "fallen-angel",
      "hot-window",
    ]);
    expect(hydrated.overrides[0]?.fields).toEqual([
      { field: "minFeeIlRatio", configured: 1.2, effective: 2.7372 },
    ]);
    expect(hydrated.overrides[1]?.fields).toEqual([
      { field: "minFeeIlRatio", configured: 1.2, effective: 3.0 },
    ]);
    // The inherited lanes report the global effective value, not the lane override.
    expect(hydrated.overrides[2]?.fields).toEqual([
      { field: "minFeeIlRatio", configured: 1.2, effective: 2.7372 },
    ]);
  });

  it("clamps out-of-band persisted global rows into the Lean band and flags the repair", () => {
    const hydrated = hydrateThresholds({
      configured,
      persistedGlobal: {
        minFeeIlRatio: 5.2078,
        volumeAuthThreshold: 1.01,
        minBinUtilization: 0.2707,
      },
      persistedLanes: {},
    });
    expect(hydrated.globalRepaired).toBe(true);
    expect(hydrated.global).toEqual({
      minFeeIlRatio: MIN_FEE_IL_EVOLVED_MAX,
      volumeAuthThreshold: VOLUME_AUTH_EVOLVED_MAX,
      minBinUtilization: 0.2707,
    });
    expect(hydrated.lanes.normal).toEqual(hydrated.global);
  });

  it("reports no overrides when persisted thresholds equal configured values", () => {
    const hydrated = hydrateThresholds({
      configured,
      persistedGlobal: configured,
      persistedLanes: { launch: configured },
    });
    expect(hydrated.globalEvolved).toBe(true);
    expect(hydrated.globalRepaired).toBe(false);
    expect(hydrated.overrides).toEqual([]);
  });

  it("applies a lane-only persisted row without marking global or sibling lanes evolved", () => {
    const hydrated = hydrateThresholds({
      configured,
      persistedGlobal: null,
      persistedLanes: {
        launch: { minFeeIlRatio: 2.5, volumeAuthThreshold: 0.7, minBinUtilization: 0.3 },
      },
    });
    expect(hydrated.globalEvolved).toBe(false);
    expect(hydrated.global).toEqual(configured);
    expect(hydrated.lanes.normal).toEqual(configured);
    expect(hydrated.lanes.launch.minFeeIlRatio).toBe(2.5);
    expect(hydrated.lanes["fallen-angel"]).toEqual(configured);
    expect(hydrated.lanes["hot-window"]).toEqual(configured);
    expect([...hydrated.evolvedLanes]).toEqual(["launch"]);
    expect(hydrated.overrides).toEqual([
      {
        scope: "launch",
        fields: [{ field: "minFeeIlRatio", configured: 1.2, effective: 2.5 }],
      },
    ]);
  });
});
