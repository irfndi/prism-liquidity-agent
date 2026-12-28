import { describe, expect, it } from "vitest";
import { yieldRegressionFires } from "../engine/hold-policy.js";
import {
  breakEvenHoldMs,
  economicExitMatureAt,
  resolveExitMaturityMs,
  resolveTaMaturityFloorMs,
} from "../engine/hold-policy-replay.js";
import { deriveRebalanceIntervalMs } from "../engine/derived-money-path.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;

describe("breakEvenHoldMs", () => {
  it("is the round-trip cost divided by the position's own realized fee rate", () => {
    // $25 of fees over 10 days on a $1,000 position = $2.50/day.
    // A $5 round trip therefore needs 2 days.
    const hold = breakEvenHoldMs({
      ageMs: 10 * DAY,
      accruedFeesUsd: 25,
      roundTripCostUsd: 5,
    });
    expect(hold).toBeCloseTo(2 * DAY, -3);
  });

  it("matches the identity cost% x 365 / APR% for a position earning its APR", () => {
    // $1,000 at 71% APR for 4 hours earns 1000*0.71*4/(24*365) = $0.3242.
    const accrued = (1000 * 0.71 * 4) / (24 * 365);
    const hold = breakEvenHoldMs({ ageMs: 4 * HOUR, accruedFeesUsd: accrued, roundTripCostUsd: 3 });
    // 0.3% of 1000 = $3 round trip; break-even at 71% APR is 1.54 days.
    expect(hold).toBeGreaterThan(1.5 * DAY);
    expect(hold).toBeLessThan(1.6 * DAY);
  });

  it("is null when nothing has accrued yet (unknown, never zero)", () => {
    expect(breakEvenHoldMs({ ageMs: DAY, accruedFeesUsd: 0, roundTripCostUsd: 5 })).toBeNull();
    expect(breakEvenHoldMs({ ageMs: 0, accruedFeesUsd: 5, roundTripCostUsd: 5 })).toBeNull();
    expect(breakEvenHoldMs({ ageMs: DAY, accruedFeesUsd: 5, roundTripCostUsd: 0 })).toBeNull();
  });

  it("shortens as the fee rate rises", () => {
    const slow =
      breakEvenHoldMs({ ageMs: DAY, accruedFeesUsd: 1, roundTripCostUsd: 3 }) ?? Number.NaN;
    const fast =
      breakEvenHoldMs({ ageMs: DAY, accruedFeesUsd: 10, roundTripCostUsd: 3 }) ?? Number.NaN;
    expect(fast).toBeLessThan(slow);
  });
});

describe("resolveExitMaturityMs", () => {
  const base = { ageMs: DAY, fallbackMs: 12 * HOUR };

  it("uses the measured break-even hold when the rate is known", () => {
    // $10/day on a $5 round trip = 0.5 day.
    const maturity = resolveExitMaturityMs({ ...base, accruedFeesUsd: 10, roundTripCostUsd: 5 });
    expect(maturity).toBeCloseTo(0.5 * DAY, -3);
  });

  it("falls back to the static gate when the rate is unknown", () => {
    const maturity = resolveExitMaturityMs({ ...base, accruedFeesUsd: 0, roundTripCostUsd: 5 });
    expect(maturity).toBe(12 * HOUR);
  });

  it("does NOT cap a slow position by default — the real backstops own dead capital", () => {
    // $0.0001/day against a $5 round trip is ~137 years. Capping that at 24h
    // would re-impose the fixed gate this module removes; MAX_POSITION_AGE_MS
    // (7d) and fee starvation (72h) are the backstops that catch it.
    const maturity = resolveExitMaturityMs({
      ageMs: DAY,
      accruedFeesUsd: 0.0001,
      roundTripCostUsd: 5,
      fallbackMs: 12 * HOUR,
    });
    expect(maturity).toBeGreaterThan(365 * DAY);
  });

  it("still honours an explicit cap for callers that want one", () => {
    const maturity = resolveExitMaturityMs({
      ageMs: DAY,
      accruedFeesUsd: 0.0001,
      roundTripCostUsd: 5,
      fallbackMs: 12 * HOUR,
      capMs: 2 * DAY,
    });
    expect(maturity).toBe(2 * DAY);
  });

  it("lets a high-fee position exit far sooner than the static 12h gate", () => {
    // 31,000% APR on $20 for 5 minutes: ~$0.59, against a $0.06 round trip.
    const accrued = ((20 * 310 * (5 / 60 / 24)) / 365) * 365; // deliberately large
    const maturity = resolveExitMaturityMs({
      ageMs: 5 * 60_000,
      accruedFeesUsd: accrued,
      roundTripCostUsd: 0.06,
      fallbackMs: 12 * HOUR,
    });
    expect(maturity).toBeLessThan(12 * HOUR);
  });

  it("never returns a negative or NaN gate", () => {
    expect(
      resolveExitMaturityMs({ ...base, accruedFeesUsd: 1, roundTripCostUsd: Number.NaN }),
    ).toBe(12 * HOUR);
    expect(
      resolveExitMaturityMs({ ...base, fallbackMs: -5, accruedFeesUsd: 0, roundTripCostUsd: 1 }),
    ).toBe(0);
  });
});

// BR8: the TA maturity composition (cliff guard + static max + floor toggle),
// tested unconditionally (not only behind the Lean-availability gate).
describe("resolveTaMaturityFloorMs (BR8 composition)", () => {
  const base = {
    enabled: true,
    ageMs: 6 * HOUR,
    accruedFeesUsd: 2,
    roundTripCostUsd: 1,
    fallbackMs: 12 * HOUR,
    staticMinHoldMs: 0,
  };

  it("floor off returns the static hold verbatim", () => {
    expect(resolveTaMaturityFloorMs({ ...base, enabled: false, staticMinHoldMs: 2 * HOUR })).toBe(
      2 * HOUR,
    );
  });

  it("cliff guard: uncovered fees take the fallback, never the exploded identity", () => {
    // $0.01 accrued vs $5 roundtrip at 1h: raw break-even would be 500h.
    expect(
      resolveTaMaturityFloorMs({ ...base, ageMs: HOUR, accruedFeesUsd: 0.01, roundTripCostUsd: 5 }),
    ).toBe(12 * HOUR);
  });

  it("covered fees bind the break-even hold (halved at 2x cover)", () => {
    expect(resolveTaMaturityFloorMs(base)).toBe(3 * HOUR);
    expect(resolveTaMaturityFloorMs({ ...base, accruedFeesUsd: 1 })).toBe(6 * HOUR);
  });

  it("static hold dominates when larger; uncovered static-vs-fallback max applies", () => {
    expect(resolveTaMaturityFloorMs({ ...base, staticMinHoldMs: 24 * HOUR })).toBe(24 * HOUR);
    expect(
      resolveTaMaturityFloorMs({
        ...base,
        accruedFeesUsd: 0.01,
        roundTripCostUsd: 5,
        staticMinHoldMs: 24 * HOUR,
      }),
    ).toBe(24 * HOUR);
  });

  it("sanitizes NaN/negative bounds instead of propagating them (BR9)", () => {
    expect(resolveTaMaturityFloorMs({ ...base, fallbackMs: Number.NaN })).toBe(3 * HOUR);
    expect(
      resolveTaMaturityFloorMs({
        ...base,
        accruedFeesUsd: 0.01,
        roundTripCostUsd: 5,
        fallbackMs: Number.NaN,
      }),
    ).toBe(0);
    expect(resolveTaMaturityFloorMs({ ...base, staticMinHoldMs: Number.NaN, enabled: false })).toBe(
      0,
    );
  });
});

// BR9: yield-regression predicate — unconditional units (not Lean-gated).
describe("yieldRegressionFires", () => {
  it("fires strictly below pct × entry; holds at/above it", () => {
    expect(yieldRegressionFires({ entryAprPct: 500, currentAprPct: 249, regressionPct: 0.5 })).toBe(
      true,
    );
    expect(yieldRegressionFires({ entryAprPct: 500, currentAprPct: 250, regressionPct: 0.5 })).toBe(
      false,
    );
    expect(yieldRegressionFires({ entryAprPct: 500, currentAprPct: 499, regressionPct: 0.5 })).toBe(
      false,
    );
  });

  it("never fires without a positive entry baseline or current print", () => {
    expect(yieldRegressionFires({ entryAprPct: null, currentAprPct: 1, regressionPct: 0.5 })).toBe(
      false,
    );
    expect(yieldRegressionFires({ entryAprPct: 0, currentAprPct: 1, regressionPct: 0.5 })).toBe(
      false,
    );
    expect(yieldRegressionFires({ entryAprPct: -5, currentAprPct: 1, regressionPct: 0.5 })).toBe(
      false,
    );
    expect(yieldRegressionFires({ entryAprPct: 500, currentAprPct: 0, regressionPct: 0.5 })).toBe(
      false,
    );
    expect(yieldRegressionFires({ entryAprPct: 500, currentAprPct: -1, regressionPct: 0.5 })).toBe(
      false,
    );
  });

  it("NaN inputs never fire (live inline condition parity)", () => {
    expect(
      yieldRegressionFires({ entryAprPct: Number.NaN, currentAprPct: 1, regressionPct: 0.5 }),
    ).toBe(false);
    expect(
      yieldRegressionFires({ entryAprPct: 500, currentAprPct: Number.NaN, regressionPct: 0.5 }),
    ).toBe(false);
  });

  it("pct 0 disables; pct 1 fires on any decline", () => {
    expect(yieldRegressionFires({ entryAprPct: 500, currentAprPct: 0.001, regressionPct: 0 })).toBe(
      false,
    );
    expect(yieldRegressionFires({ entryAprPct: 500, currentAprPct: 499.9, regressionPct: 1 })).toBe(
      true,
    );
    expect(yieldRegressionFires({ entryAprPct: 500, currentAprPct: -1, regressionPct: 0 })).toBe(
      false,
    );
  });
});

// §10.3: exit and rebalance share one break-even identity but are separate
// gates — an economic exit must never be blocked by the rebalance dwell.
describe("§10.3 exit-vs-rebalance ordering invariant", () => {
  const CLOSE_COSTS = { swapCostPct: 0.005, harvestCostUsd: 0.01, txCostUsd: 0.001 } as const;

  it("economic exit maturity can be satisfied while the rebalance dwell is not", () => {
    const ageMs = 13 * HOUR;
    const accruedFeesUsd = 25; // ~$46/day on the $1,000 ticket
    const roundTripCostUsd = 5;
    const dwell = deriveRebalanceIntervalMs({
      roundTripCostUsd,
      feeRateUsdPerMs: accruedFeesUsd / ageMs,
      configuredMs: DAY,
    });
    expect(dwell.value).toBe(DAY);
    expect(ageMs).toBeLessThan(dwell.value);

    expect(
      economicExitMatureAt({
        ageMs,
        accruedFeesUsd,
        positionSizeUsd: 1_000,
        costs: CLOSE_COSTS,
        fallbackMs: 12 * HOUR,
      }),
    ).toBe(true);
  });

  it("exit maturity and rebalance dwell read the same break-even identity", () => {
    const ageMs = 2 * DAY;
    const accruedFeesUsd = 25;
    const roundTripCostUsd = 5;
    const exitMaturity = resolveExitMaturityMs({
      ageMs,
      accruedFeesUsd,
      roundTripCostUsd,
      fallbackMs: 12 * HOUR,
    });
    const dwell = deriveRebalanceIntervalMs({
      roundTripCostUsd,
      feeRateUsdPerMs: accruedFeesUsd / ageMs,
      configuredMs: HOUR,
    });
    expect(exitMaturity).toBeCloseTo((5 / (25 / 2)) * DAY, -3);
    expect(dwell.value).toBeCloseTo(exitMaturity, -3);
  });
});
