/**
 * Tests for the pure, deterministic market-stage classifier (Issue #574 Slice 1).
 *
 * The classifier is observation-only and zero-IO. These tests pin:
 *   - all five stages (growth / reversal / crash / thin / unknown);
 *   - every boundary threshold and precedence order (crash first);
 *   - the honesty invariant: missing or non-finite required signals resolve to
 *     `known: false` and never fabricate a stage;
 *   - compatibility with `assessHerding` and Gecko OHLCV bars;
 *   - deterministic reason ordering and input immutability.
 *
 * Property tests assert the invariants over arbitrary (including NaN/Infinity)
 * inputs rather than sampled examples.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assessHerding } from "../engine/regime-gate.js";
import {
  classifyMarketStage,
  type MarketCrashInput,
  type MarketFeeAltitudeInput,
  type MarketHerdingAssessment,
  type MarketStage,
  type MarketStageInput,
  type MarketStageKnownFlags,
  type MarketStageResult,
  type SolUsdDailySeriesEntry,
} from "../engine/market-stage.js";

const NUM_RUNS = 150;

/** Last-7-day closes engineered so the 3-day SMA sits exactly 3% above/below the 7-day SMA. */
const UP_CLOSES: ReadonlyArray<number> = [97.75, 97.75, 97.75, 97.75, 103, 103, 103];
const DOWN_CLOSES: ReadonlyArray<number> = [102.25, 102.25, 102.25, 102.25, 97, 97, 97];
const FLAT_CLOSES: ReadonlyArray<number> = [100, 100, 100, 100, 100, 100, 100];

const HEALTHY_FEES: MarketFeeAltitudeInput = {
  measured: true,
  currentFeeTvlRatio: 0.02,
  baselineFeeTvlRatio: 0.02,
  sustainedLowObservations: 0,
};

const THIN_FEES: MarketFeeAltitudeInput = {
  measured: true,
  currentFeeTvlRatio: 0.01,
  baselineFeeTvlRatio: 0.02,
  sustainedLowObservations: 2,
};

const CALM_HERDING: MarketHerdingAssessment = {
  known: true,
  pairCount: 20,
  meanCorrelation: 0.1,
  edgeDensity: 0.1,
};

const HIGH_HERDING_EDGE: MarketHerdingAssessment = {
  known: true,
  pairCount: 20,
  meanCorrelation: 0.2,
  edgeDensity: 0.8,
};

const HIGH_HERDING_CORR: MarketHerdingAssessment = {
  known: true,
  pairCount: 20,
  meanCorrelation: 0.6,
  edgeDensity: 0.0,
};

function growthInput(overrides: Partial<MarketStageInput> = {}): MarketStageInput {
  return {
    solUsdDailySeries: UP_CLOSES,
    feeAltitude: HEALTHY_FEES,
    herding: CALM_HERDING,
    ...overrides,
  };
}

function newestFirstBars(closes: ReadonlyArray<number>): Array<SolUsdDailySeriesEntry> {
  return [...closes]
    .reverse()
    .map((close, index) => ({ timestampSec: 1_700_000_000 - index * 86_400, close }));
}

type FreezableInputPart = MarketFeeAltitudeInput | MarketHerdingAssessment | MarketCrashInput;

function freezeOptional(value: FreezableInputPart | null | undefined): void {
  if (value != null) Object.freeze(value);
}

function freezeInput(input: MarketStageInput): MarketStageInput {
  const { solUsdDailySeries, feeAltitude, herding, crash } = input;
  if (solUsdDailySeries != null) {
    for (const entry of solUsdDailySeries) {
      if (Object.prototype.toString.call(entry) === "[object Object]") Object.freeze(entry);
    }
    Object.freeze(solUsdDailySeries);
  }
  freezeOptional(feeAltitude);
  freezeOptional(herding);
  freezeOptional(crash);
  return Object.freeze({ ...input });
}

const STAGES: ReadonlyArray<MarketStage> = ["growth", "reversal", "crash", "thin", "unknown"];

/** Honesty contract that must hold for every possible input. */
function expectHonestResult(result: MarketStageResult): void {
  expect(STAGES).toContain(result.stage);
  const flags = [
    result.known.solTrend,
    result.known.feeAltitude,
    result.known.herding,
    result.known.crash,
  ];
  for (const flag of flags) {
    expect(flag === true || flag === false).toBe(true);
  }
  expect(result.reasons).toHaveLength(5);
  expect(result.reasons[0]).toMatch(/^stage=/);
  expect(result.reasons[1]).toMatch(/^solTrend:/);
  expect(result.reasons[2]).toMatch(/^feeAltitude:/);
  expect(result.reasons[3]).toMatch(/^herding:/);
  expect(result.reasons[4]).toMatch(/^crash:/);

  if (result.stage === "crash") expect(result.known.crash).toBe(true);
  if (result.stage === "thin") expect(result.known.feeAltitude).toBe(true);
  if (result.stage === "growth") {
    expect(result.known.solTrend).toBe(true);
    expect(result.known.feeAltitude).toBe(true);
  }
  if (result.stage === "reversal") {
    expect(result.known.herding || result.known.solTrend).toBe(true);
  }
}

describe("growth stage", () => {
  it("classifies confirmed uptrend + healthy measured fee altitude with exact deterministic reasons", () => {
    const result = classifyMarketStage(growthInput());
    expect(result).toEqual({
      stage: "growth",
      known: { solTrend: true, feeAltitude: true, herding: true, crash: false },
      reasons: [
        "stage=growth: confirmed SOL uptrend + healthy measured fee altitude",
        "solTrend: up (3d/7d MA spread +3.00%)",
        "feeAltitude: ratio=1.00x baseline; healthy (>= 1.00x baseline)",
        "herding: calm (edgeDensity=0.10 meanCorrelation=0.10)",
        "crash: unknown (no finite valid drawdown/ATR input)",
      ],
    });
  });

  it("accepts newest-first OHLCV bars by sorting closes ascending by timestamp", () => {
    const bars = newestFirstBars(UP_CLOSES);
    const result = classifyMarketStage({
      solUsdDailySeries: bars,
      feeAltitude: HEALTHY_FEES,
      herding: CALM_HERDING,
    });
    expect(result.stage).toBe("growth");
    // The input bar order is untouched (sorting happens on a copy).
    expect(bars[0]).toMatchObject({ close: 103 });
    expect(result.reasons[1]).toBe("solTrend: up (3d/7d MA spread +3.00%)");
  });

  it("does not require a known herding assessment for growth (unknown signal is no opinion)", () => {
    const result = classifyMarketStage({
      solUsdDailySeries: UP_CLOSES,
      feeAltitude: HEALTHY_FEES,
    });
    expect(result.stage).toBe("growth");
    expect(result.known.herding).toBe(false);
  });

  it("uses only the trailing 7-day window regardless of older history", () => {
    const closes = [40, 40, 40, 40, ...UP_CLOSES];
    expect(classifyMarketStage(growthInput({ solUsdDailySeries: closes })).stage).toBe("growth");
  });

  it("treats the +3% 3d/7d SMA spread boundary as up and just below as flat", () => {
    const justBelowUp = [97.85, 97.85, 97.85, 97.85, 102.95, 102.95, 102.95];
    expect(classifyMarketStage({ solUsdDailySeries: UP_CLOSES }).reasons[1]).toContain(
      "solTrend: up",
    );
    expect(classifyMarketStage({ solUsdDailySeries: justBelowUp })).toMatchObject({
      stage: "unknown",
      known: { solTrend: true, feeAltitude: false, herding: false, crash: false },
    });
    expect(classifyMarketStage({ solUsdDailySeries: justBelowUp }).reasons[1]).toContain(
      "solTrend: flat",
    );
  });

  it("requires fee altitude at or above 1.0x baseline; 0.999x is not healthy", () => {
    const justBelowHealthy: MarketFeeAltitudeInput = {
      measured: true,
      currentFeeTvlRatio: 0.999,
      baselineFeeTvlRatio: 1,
      sustainedLowObservations: 0,
    };
    const effective: MarketStageInput = {
      solUsdDailySeries: UP_CLOSES,
      feeAltitude: justBelowHealthy,
      herding: CALM_HERDING,
    };
    const result = classifyMarketStage(effective);
    expect(result.stage).toBe("unknown");
    expect(result.known.feeAltitude).toBe(true);
    expect(result.reasons[2]).toContain("neutral (0.50x < ratio < 1.00x)");
  });
});

describe("reversal stage", () => {
  it("confirms reversal on herding edgeDensity at the 0.8 boundary and outranks growth", () => {
    const result = classifyMarketStage(growthInput({ herding: HIGH_HERDING_EDGE }));
    expect(result.stage).toBe("reversal");
    expect(result.reasons[0]).toBe("stage=reversal: confirmed herding high");
    expect(result.reasons[3]).toBe("herding: high (edgeDensity=0.80 meanCorrelation=0.20)");
  });

  it("confirms reversal on herding meanCorrelation at the 0.6 boundary", () => {
    const result = classifyMarketStage(growthInput({ herding: HIGH_HERDING_CORR }));
    expect(result.stage).toBe("reversal");
    expect(result.reasons[0]).toBe("stage=reversal: confirmed herding high");
  });

  it("confirms reversal on a SOL downtrend (3d/7d SMA spread -3%)", () => {
    const result = classifyMarketStage({
      solUsdDailySeries: DOWN_CLOSES,
      feeAltitude: HEALTHY_FEES,
      herding: CALM_HERDING,
    });
    expect(result.stage).toBe("reversal");
    expect(result.reasons[0]).toBe("stage=reversal: confirmed SOL downtrend");
    expect(result.reasons[1]).toBe("solTrend: down (3d/7d MA spread -3.00%)");
  });

  it("lists both triggers deterministically when herding and downtrend coincide", () => {
    const result = classifyMarketStage({
      solUsdDailySeries: DOWN_CLOSES,
      herding: HIGH_HERDING_EDGE,
    });
    expect(result.stage).toBe("reversal");
    expect(result.reasons[0]).toBe("stage=reversal: confirmed herding high + SOL downtrend");
  });

  it("outranks thin and growth when both reversal and thin fees are present", () => {
    const result = classifyMarketStage({
      solUsdDailySeries: DOWN_CLOSES,
      feeAltitude: THIN_FEES,
      herding: CALM_HERDING,
    });
    expect(result.stage).toBe("reversal");
  });

  it("does not confirm reversal on just-below-threshold herding", () => {
    const calmEdge: MarketHerdingAssessment = {
      known: true,
      pairCount: 20,
      meanCorrelation: 0.59,
      edgeDensity: 0.79,
    };
    const result = classifyMarketStage(growthInput({ herding: calmEdge }));
    expect(result.stage).toBe("growth");
    expect(result.reasons[3]).toContain("herding: calm");
  });

  it("accepts the real assessHerding output shape", () => {
    const base = Array.from({ length: 14 }, (_, index) => Math.sin(index * 1.7) + index * 0.01);
    const herdMap = new Map([
      ["a", base],
      ["b", base.map((v) => v * 2)],
      ["c", base.map((v) => v * 3 + 0.01)],
      ["d", base.map((v) => v + 0.001)],
    ]);
    const herd = assessHerding(herdMap);
    expect(herd.known).toBe(true);
    expect(classifyMarketStage({ herding: herd }).stage).toBe("reversal");

    const thinMap = new Map([
      ["a", [1, 2]],
      ["b", [2, 3]],
    ]);
    const unknown = assessHerding(thinMap);
    expect(unknown.known).toBe(false);
    const result = classifyMarketStage({ herding: unknown });
    expect(result.stage).toBe("unknown");
    expect(result.known.herding).toBe(false);
  });

  it("preserves valid herding at the correlation bound while rejecting materially out-of-range values", () => {
    const base = Array.from({ length: 15 }, (_, index) => (index + 1) * 0.001);
    const herdMap = new Map(
      [1, 3, 6, 9].map((scale) => [`p${scale}`, base.map((v) => v * scale)] as const),
    );
    const herd = assessHerding(herdMap);
    expect(herd.known).toBe(true);
    expect(herd.meanCorrelation).toBe(1);

    const result = classifyMarketStage({ herding: herd });
    expect(result.known.herding).toBe(true);
    expect(result.stage).toBe("reversal");

    const roundoff = classifyMarketStage({
      herding: { known: true, pairCount: 20, meanCorrelation: 1 + 1e-12, edgeDensity: 0 },
    });
    expect(roundoff.known.herding).toBe(true);
    expect(roundoff.stage).toBe("reversal");

    for (const meanCorrelation of [1.01, -1.01, 1.5, -1.5]) {
      const rejected = classifyMarketStage({
        herding: { known: true, pairCount: 20, meanCorrelation, edgeDensity: 0 },
      });
      expect(rejected.known.herding).toBe(false);
      expect(rejected.stage).toBe("unknown");
    }
  });
});

describe("crash stage", () => {
  it("confirms crash at the 15% multi-day drawdown boundary even with all other inputs unknown", () => {
    const result = classifyMarketStage({ crash: { multiDayDrawdownPct: 15 } });
    expect(result.stage).toBe("crash");
    expect(result.known).toEqual({
      solTrend: false,
      feeAltitude: false,
      herding: false,
      crash: true,
    });
    expect(result.reasons[4]).toBe("crash: confirmed (multiDayDrawdownPct=15.00 >= 15)");
  });

  it("confirms crash at the 3 ATR price-vs-ATR drawdown boundary", () => {
    const result = classifyMarketStage({ crash: { priceVsAtrDrawdown: 3 } });
    expect(result.stage).toBe("crash");
    expect(result.reasons[4]).toBe("crash: confirmed (priceVsAtrDrawdown=3.00 >= 3)");
  });

  it("reports known crash input below thresholds as not confirmed", () => {
    const drawdown = classifyMarketStage({ crash: { multiDayDrawdownPct: 14.99 } });
    expect(drawdown.stage).toBe("unknown");
    expect(drawdown.known.crash).toBe(true);
    expect(drawdown.reasons[4]).toBe("crash: not confirmed (multiDayDrawdownPct=14.99 < 15)");

    const atr = classifyMarketStage({ crash: { priceVsAtrDrawdown: 2.99 } });
    expect(atr.stage).toBe("unknown");
    expect(atr.known.crash).toBe(true);
    expect(atr.reasons[4]).toBe("crash: not confirmed (priceVsAtrDrawdown=2.99 < 3)");
  });

  it("takes highest precedence over growth, reversal, and thin", () => {
    const allSignals: MarketStageInput = {
      solUsdDailySeries: DOWN_CLOSES,
      feeAltitude: THIN_FEES,
      herding: HIGH_HERDING_EDGE,
      crash: { multiDayDrawdownPct: 20, priceVsAtrDrawdown: 4 },
    };
    const result = classifyMarketStage(allSignals);
    expect(result.stage).toBe("crash");
    expect(result.reasons[0]).toBe("stage=crash: confirmed crash takes highest precedence");
    expect(result.reasons[4]).toBe(
      "crash: confirmed (multiDayDrawdownPct=20.00 >= 15, priceVsAtrDrawdown=4.00 >= 3)",
    );

    const growthWithCrash = classifyMarketStage(growthInput({ crash: { priceVsAtrDrawdown: 3 } }));
    expect(growthWithCrash.stage).toBe("crash");
  });

  it("rejects non-finite or out-of-range crash inputs as unknown", () => {
    for (const crash of [
      { multiDayDrawdownPct: Number.NaN },
      { multiDayDrawdownPct: Number.POSITIVE_INFINITY },
      { multiDayDrawdownPct: -1 },
      { multiDayDrawdownPct: 100.1 },
      { priceVsAtrDrawdown: Number.NaN },
      { priceVsAtrDrawdown: Number.NEGATIVE_INFINITY },
      { priceVsAtrDrawdown: -0.01 },
    ] satisfies ReadonlyArray<MarketCrashInput>) {
      const result = classifyMarketStage({ crash });
      expect(result.stage).toBe("unknown");
      expect(result.known.crash).toBe(false);
      expect(result.reasons[4]).toBe("crash: unknown (no finite valid drawdown/ATR input)");
    }
  });
});

describe("thin stage", () => {
  it("confirms thin at the 0.5x ratio boundary with 2 sustained low observations", () => {
    const result = classifyMarketStage({
      solUsdDailySeries: FLAT_CLOSES,
      feeAltitude: THIN_FEES,
      herding: CALM_HERDING,
    });
    expect(result.stage).toBe("thin");
    expect(result.known).toEqual({
      solTrend: true,
      feeAltitude: true,
      herding: true,
      crash: false,
    });
    expect(result.reasons[0]).toBe("stage=thin: sustained low measured fee altitude");
    expect(result.reasons[1]).toBe("solTrend: flat (3d/7d MA spread 0.00%)");
    expect(result.reasons[2]).toBe(
      "feeAltitude: ratio=0.50x baseline; thin confirmed (<= 0.50x baseline for >= 2 observations)",
    );
  });

  it("confirms a holiday fee-density collapse without SOL or herding inputs", () => {
    const holidayCollapse: MarketFeeAltitudeInput = {
      measured: true,
      currentFeeTvlRatio: 0.0004,
      baselineFeeTvlRatio: 0.002,
      sustainedLowObservations: 3,
    };
    const result = classifyMarketStage({ feeAltitude: holidayCollapse });
    expect(result.stage).toBe("thin");
    expect(result.known).toEqual({
      solTrend: false,
      feeAltitude: true,
      herding: false,
      crash: false,
    });
    expect(result.reasons[2]).toContain("ratio=0.20x baseline; thin confirmed");
  });

  it("requires sustained observations: one low reading is not thin", () => {
    const transient: MarketFeeAltitudeInput = {
      measured: true,
      currentFeeTvlRatio: 0.01,
      baselineFeeTvlRatio: 0.02,
      sustainedLowObservations: 1,
    };
    const result = classifyMarketStage({ solUsdDailySeries: FLAT_CLOSES, feeAltitude: transient });
    expect(result.stage).toBe("unknown");
    expect(result.known.feeAltitude).toBe(true);
    expect(result.reasons[2]).toBe(
      "feeAltitude: ratio=0.50x baseline; low but sustained-low observations unavailable or < 2",
    );
  });

  it("treats missing or invalid sustained observations as unconfirmed", () => {
    for (const sustainedLowObservations of [undefined, null, Number.NaN, -1, 1.5]) {
      const result = classifyMarketStage({
        feeAltitude: {
          measured: true,
          currentFeeTvlRatio: 0.01,
          baselineFeeTvlRatio: 0.02,
          sustainedLowObservations,
        },
      });
      expect(result.stage).toBe("unknown");
      expect(result.known.feeAltitude).toBe(true);
    }
  });

  it("rejects ratios above 0.5x as not thin even with a long low streak", () => {
    const result = classifyMarketStage({
      feeAltitude: {
        measured: true,
        currentFeeTvlRatio: 0.5001,
        baselineFeeTvlRatio: 1,
        sustainedLowObservations: 10,
      },
    });
    expect(result.stage).toBe("unknown");
    expect(result.reasons[2]).toContain("neutral (0.50x < ratio < 1.00x)");
  });

  it("never classifies modeled/heuristic (unmeasured) fees as thin or healthy", () => {
    const unmeasured: MarketFeeAltitudeInput = {
      ...THIN_FEES,
      measured: false,
    };
    const result = classifyMarketStage({
      solUsdDailySeries: UP_CLOSES,
      feeAltitude: unmeasured,
      herding: CALM_HERDING,
    });
    expect(result.stage).toBe("unknown");
    expect(result.known.feeAltitude).toBe(false);
    expect(result.reasons[2]).toBe("feeAltitude: unknown (unmeasured source; datapi-only)");
  });

  it("outranks growth when sustained thin fees coexist with an uptrend", () => {
    const result = classifyMarketStage(growthInput({ feeAltitude: THIN_FEES }));
    expect(result.stage).toBe("thin");
  });
});

describe("unknown stage and fail-closed honesty", () => {
  it("returns unknown with all known flags false for empty, undefined, and null inputs", () => {
    for (const input of [undefined, null, {}] as const) {
      const result = input === undefined ? classifyMarketStage() : classifyMarketStage(input);
      expect(result).toEqual({
        stage: "unknown",
        known: { solTrend: false, feeAltitude: false, herding: false, crash: false },
        reasons: [
          "stage=unknown: no stage rule confirmed",
          "solTrend: unknown (need >=7 finite positive daily closes; series unavailable or invalid)",
          "feeAltitude: unknown (no datapi aggregate fee altitude supplied)",
          "herding: unknown (assessment missing, known=false, or non-finite/out-of-range)",
          "crash: unknown (no finite valid drawdown/ATR input)",
        ],
      });
    }
  });

  it("returns unknown when all known signals are flat/calm/healthy — a stage must be positively confirmed", () => {
    const result = classifyMarketStage({
      solUsdDailySeries: FLAT_CLOSES,
      feeAltitude: HEALTHY_FEES,
      herding: CALM_HERDING,
    });
    expect(result.stage).toBe("unknown");
    expect(result.known).toEqual({
      solTrend: true,
      feeAltitude: true,
      herding: true,
      crash: false,
    });
  });

  it("returns unknown when SOL trend is unknown even if fee altitude is healthy", () => {
    const result = classifyMarketStage({ feeAltitude: HEALTHY_FEES, herding: CALM_HERDING });
    expect(result.stage).toBe("unknown");
    expect(result.known.solTrend).toBe(false);
    expect(result.known.feeAltitude).toBe(true);
  });

  it("rejects OHLCV bars with duplicate timestampSec values as unknown", () => {
    const duplicateTimestampBars: ReadonlyArray<SolUsdDailySeriesEntry> = UP_CLOSES.map(
      (close, index) => ({
        timestampSec: 1_700_000_000 + (index === 6 ? 5 : index) * 86_400,
        close,
      }),
    );
    const result = classifyMarketStage(growthInput({ solUsdDailySeries: duplicateTimestampBars }));
    expect(result.stage).toBe("unknown");
    expect(result.known.solTrend).toBe(false);
    expect(result.reasons[1]).toContain("solTrend: unknown");
  });

  it("requires at least 7 finite positive SOL closes and rejects NaN/Infinity/zero/negative/mixed input", () => {
    const tooShort = UP_CLOSES.slice(0, 6);
    expect(classifyMarketStage({ solUsdDailySeries: tooShort }).known.solTrend).toBe(false);

    const invalidSeriesList: ReadonlyArray<ReadonlyArray<SolUsdDailySeriesEntry>> = [
      [],
      [100, 100, 100, 100, 100, 100, Number.NaN],
      [100, 100, 100, 100, 100, 100, Number.POSITIVE_INFINITY],
      [100, 100, 100, 100, 100, 100, 0],
      [100, 100, 100, 100, 100, 100, -1],
      [100, 100, 100, 100, 100, 100, 101, 102, 103, 104, 105, 106, 107, 108].map((v, i) =>
        i === 3 ? Number.NaN : v,
      ),
      [...UP_CLOSES.slice(0, 6), { timestampSec: 1, close: Number.NaN }],
      [...UP_CLOSES.slice(0, 6), { timestampSec: Number.NaN, close: 103 }],
      [...UP_CLOSES.slice(0, 6), { timestampSec: 1, close: 0 }],
      [...UP_CLOSES.slice(0, 5), 103, { timestampSec: 1, close: 103 }],
    ];
    for (const solUsdDailySeries of invalidSeriesList) {
      const result = classifyMarketStage({
        solUsdDailySeries,
        feeAltitude: HEALTHY_FEES,
        herding: CALM_HERDING,
      });
      expect(result.stage).toBe("unknown");
      expect(result.known.solTrend).toBe(false);
      expect(result.reasons[1]).toContain("solTrend: unknown");
    }
  });

  it("rejects non-finite/invalid fee altitude inputs without fabricating a ratio", () => {
    const invalid: ReadonlyArray<MarketFeeAltitudeInput> = [
      { measured: true, currentFeeTvlRatio: Number.NaN, baselineFeeTvlRatio: 0.02 },
      {
        measured: true,
        currentFeeTvlRatio: Number.POSITIVE_INFINITY,
        baselineFeeTvlRatio: 0.02,
      },
      { measured: true, currentFeeTvlRatio: -0.01, baselineFeeTvlRatio: 0.02 },
      { measured: true, currentFeeTvlRatio: 0.02, baselineFeeTvlRatio: 0 },
      { measured: true, currentFeeTvlRatio: 0.02, baselineFeeTvlRatio: -0.02 },
      { measured: true, currentFeeTvlRatio: 0.02, baselineFeeTvlRatio: Number.NaN },
      { measured: true },
    ];
    for (const feeAltitude of invalid) {
      const result = classifyMarketStage({
        solUsdDailySeries: UP_CLOSES,
        feeAltitude,
        herding: CALM_HERDING,
      });
      expect(result.stage).toBe("unknown");
      expect(result.known.feeAltitude).toBe(false);
      expect(result.reasons[2]).toContain("feeAltitude: unknown");
    }
  });

  it("rejects unknown, non-finite, out-of-range, or non-positive-pair herding assessments", () => {
    const invalid: ReadonlyArray<MarketHerdingAssessment> = [
      { known: false, pairCount: 20, meanCorrelation: 0.9, edgeDensity: 0.9 },
      { known: true, pairCount: 0, meanCorrelation: 0.1, edgeDensity: 0.1 },
      { known: true, pairCount: Number.NaN, meanCorrelation: 0.1, edgeDensity: 0.1 },
      { known: true, pairCount: 20, meanCorrelation: Number.NaN, edgeDensity: 0.1 },
      { known: true, pairCount: 20, meanCorrelation: 1.1, edgeDensity: 0.1 },
      { known: true, pairCount: 20, meanCorrelation: 0.1, edgeDensity: Number.NaN },
      { known: true, pairCount: 20, meanCorrelation: 0.1, edgeDensity: -0.1 },
      { known: true, pairCount: 20, meanCorrelation: 0.1, edgeDensity: 1.01 },
    ];
    for (const herding of invalid) {
      const result = classifyMarketStage({
        solUsdDailySeries: UP_CLOSES,
        feeAltitude: HEALTHY_FEES,
        herding,
      });
      expect(result.stage).toBe("growth");
      expect(result.known.herding).toBe(false);
      expect(result.reasons[3]).toContain("herding: unknown");
    }
  });

  it("never throws when a valid signal is replaced by NaN (non-finite required signals are unknown)", () => {
    const badSol = classifyMarketStage(
      growthInput({
        solUsdDailySeries: UP_CLOSES.map((v, index) => (index === 6 ? Number.NaN : v)),
      }),
    );
    expect(badSol.stage).toBe("unknown");
    expect(badSol.known.solTrend).toBe(false);

    const badFees = classifyMarketStage(
      growthInput({
        feeAltitude: {
          measured: true,
          currentFeeTvlRatio: Number.NaN,
          baselineFeeTvlRatio: 0.02,
          sustainedLowObservations: 2,
        },
      }),
    );
    expect(badFees.stage).toBe("unknown");
    expect(badFees.known.feeAltitude).toBe(false);
  });
});

describe("determinism, ordering, and purity", () => {
  it("returns identical output for identical input and emits reasons in fixed order", () => {
    const input = growthInput({ crash: { multiDayDrawdownPct: 8 } });
    const first = classifyMarketStage(input);
    const second = classifyMarketStage(input);
    expect(first).toEqual(second);
    expect(first.reasons.map((reason) => reason.split(":")[0])).toEqual([
      "stage=growth",
      "solTrend",
      "feeAltitude",
      "herding",
      "crash",
    ]);
  });

  it("does not mutate frozen inputs (closes array, bar array, nested objects)", () => {
    const closes = Object.freeze([...UP_CLOSES]);
    const bars = Object.freeze(newestFirstBars(UP_CLOSES).map((bar) => Object.freeze(bar)));
    const fee = Object.freeze({ ...HEALTHY_FEES });
    const herding = Object.freeze({ ...CALM_HERDING });
    const crash = Object.freeze({ multiDayDrawdownPct: 8 });

    expect(
      classifyMarketStage({ solUsdDailySeries: closes, feeAltitude: fee, herding, crash }).stage,
    ).toBe("growth");
    expect(
      classifyMarketStage({ solUsdDailySeries: bars, feeAltitude: fee, herding, crash }).stage,
    ).toBe("growth");
    expect(closes).toEqual(UP_CLOSES);
  });
});

// ─── Property tests ─────────────────────────────────────────────────────────

const weirdNumber: fc.Arbitrary<number> = fc.oneof(
  fc.double({ min: -200, max: 200 }),
  fc.constantFrom(
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -0,
    1,
    15,
    100,
  ),
);

const feeArbitrary: fc.Arbitrary<MarketFeeAltitudeInput> = fc.record({
  measured: fc.boolean(),
  currentFeeTvlRatio: fc.option(weirdNumber, { nil: undefined }),
  baselineFeeTvlRatio: fc.option(weirdNumber, { nil: undefined }),
  sustainedLowObservations: fc.option(fc.oneof(fc.integer({ min: -2, max: 5 }), weirdNumber), {
    nil: undefined,
  }),
});

const herdingArbitrary: fc.Arbitrary<MarketHerdingAssessment> = fc.record({
  known: fc.boolean(),
  pairCount: fc.oneof(fc.integer({ min: 0, max: 100 }), weirdNumber),
  meanCorrelation: weirdNumber,
  edgeDensity: weirdNumber,
});

const crashArbitrary: fc.Arbitrary<MarketCrashInput> = fc.record({
  multiDayDrawdownPct: fc.option(weirdNumber, { nil: undefined }),
  priceVsAtrDrawdown: fc.option(weirdNumber, { nil: undefined }),
});

const solEntryArbitrary: fc.Arbitrary<SolUsdDailySeriesEntry> = fc.oneof(
  weirdNumber,
  fc.record({ timestampSec: weirdNumber, close: weirdNumber }),
);

const inputArbitrary: fc.Arbitrary<MarketStageInput> = fc.record({
  solUsdDailySeries: fc.option(fc.array(solEntryArbitrary, { maxLength: 12 }), { nil: undefined }),
  feeAltitude: fc.option(feeArbitrary, { nil: undefined }),
  herding: fc.option(herdingArbitrary, { nil: undefined }),
  crash: fc.option(crashArbitrary, { nil: undefined }),
});

describe("property invariants", () => {
  it("holds the honesty, shape, determinism, and immutability contract over arbitrary junk inputs", async () => {
    await fc.assert(
      fc.property(inputArbitrary, (generated) => {
        const input = freezeInput(generated);
        const snapshot = JSON.stringify(input);
        const first = classifyMarketStage(input);
        const second = classifyMarketStage(input);

        expectHonestResult(first);
        expect(second).toEqual(first);
        expect(JSON.stringify(first)).toBe(JSON.stringify(second));
        expect(JSON.stringify(input)).toBe(snapshot);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("confirmed crash overrides every other signal combination", async () => {
    const crashBreachArbitrary = fc.oneof(
      fc
        .double({ min: 15, max: 100, noNaN: true })
        .map((multiDayDrawdownPct): MarketCrashInput => ({ multiDayDrawdownPct })),
      fc
        .double({ min: 3, max: 500, noNaN: true })
        .map((priceVsAtrDrawdown): MarketCrashInput => ({ priceVsAtrDrawdown })),
    );
    await fc.assert(
      fc.property(inputArbitrary, crashBreachArbitrary, (input, crash) => {
        const result = classifyMarketStage({ ...input, crash });
        expect(result.stage).toBe("crash");
        expect(result.known.crash).toBe(true);
        expect(result.reasons[0]).toBe("stage=crash: confirmed crash takes highest precedence");
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("unmeasured fee altitude can never produce growth or thin", async () => {
    await fc.assert(
      fc.property(
        fc.option(fc.array(weirdNumber, { maxLength: 12 }), { nil: undefined }),
        feeArbitrary,
        fc.option(herdingArbitrary, { nil: undefined }),
        fc.option(crashArbitrary, { nil: undefined }),
        (solUsdDailySeries, fee, herding, crash) => {
          // Remove any confirmed crash so the assertion concerns the fee rule.
          const safeCrash =
            crash !== undefined && crash.multiDayDrawdownPct !== undefined
              ? { ...crash, multiDayDrawdownPct: 0 }
              : crash;
          const result = classifyMarketStage({
            solUsdDailySeries,
            feeAltitude: { ...fee, measured: false },
            herding,
            crash: safeCrash,
          });
          expect(result.known.feeAltitude).toBe(false);
          expect(result.stage).not.toBe("growth");
          expect(result.stage).not.toBe("thin");
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("any NaN/Infinity close in the SOL series makes solTrend unknown and blocks growth", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.double({ min: 0.5, max: 500, noNaN: true }), {
          minLength: 7,
          maxLength: 14,
        }),
        fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
        fc.integer({ min: 0, max: 6 }),
        (closes, poison, index) => {
          const poisoned = [...closes];
          const target = Math.min(index, poisoned.length - 1);
          poisoned[target] = poison;
          const result = classifyMarketStage({
            solUsdDailySeries: poisoned,
            feeAltitude: HEALTHY_FEES,
            herding: CALM_HERDING,
          });
          expect(result.known.solTrend).toBe(false);
          expect(result.stage).not.toBe("growth");
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("stage output depends only on the documented inputs and never on object property order", async () => {
    await fc.assert(
      fc.property(inputArbitrary, (generated) => {
        const reordered: MarketStageInput = {
          crash: generated.crash,
          herding: generated.herding,
          feeAltitude: generated.feeAltitude,
          solUsdDailySeries: generated.solUsdDailySeries,
        };
        expect(classifyMarketStage(reordered)).toEqual(classifyMarketStage(generated));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("known flag set is exactly the four advertised keys", async () => {
    await fc.assert(
      fc.property(inputArbitrary, (generated) => {
        const known: MarketStageKnownFlags = classifyMarketStage(generated).known;
        expect(Object.keys(known).sort()).toEqual(["crash", "feeAltitude", "herding", "solTrend"]);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
