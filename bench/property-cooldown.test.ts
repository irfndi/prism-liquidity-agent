import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  applyMinReentryFloor,
  computeCooldownForExit,
  isWinReentryEligible,
  nextOorExitCount,
  resolveReentryCooldownMs,
  type ExitCooldownConfig,
} from "../engine/cooldown.js";
import { isTpRearmEligible } from "../engine/tp-rearm.js";

const NUM_RUNS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

const configArb: fc.Arbitrary<ExitCooldownConfig> = fc.record({
  oorCooldownMs: fc.integer({ min: 0, max: DAY_MS }),
  repeatOorCooldownMs: fc.integer({ min: 0, max: DAY_MS }),
  maxOorCooldownExits: fc.integer({ min: 1, max: 8 }),
  feeDensityCooldowns: fc.boolean(),
  feeDensityCooldownMinMs: fc.integer({ min: 0, max: DAY_MS }),
  feeDensityHighPct: fc.double({ min: 0, max: 1, noNaN: true }),
  feeDensityLowPct: fc.double({ min: 0, max: 1, noNaN: true }),
});

const PPM = 1_000_000;
const densityArb = fc.oneof(
  fc.integer({ min: 0, max: PPM }),
  fc.constant(null),
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
);

function lowYield(config: ExitCooldownConfig, feeDensityPpmPerDay: number | null): number {
  return computeCooldownForExit({
    trigger: "low-yield",
    consecutiveOorExits: 0,
    config,
    feeDensityPpmPerDay,
  });
}

/** The fee-density scaling is only defined for this exact config/density shape. */
function floorApplies(config: ExitCooldownConfig, density: number | null): boolean {
  const highPpm = Math.round(config.feeDensityHighPct * PPM);
  const lowPpm = Math.round(config.feeDensityLowPct * PPM);
  return (
    config.feeDensityCooldowns &&
    density !== null &&
    Number.isFinite(density) &&
    highPpm > lowPpm &&
    config.feeDensityCooldownMinMs < config.oorCooldownMs
  );
}

describe("property: low-yield cooldown stays inside its configured band", () => {
  it("returns the static duration unless the density band and floor are usable", async () => {
    await fc.assert(
      fc.property(configArb, densityArb, (config, density) => {
        const got = lowYield(config, density);
        expect(Number.isFinite(got)).toBe(true);

        if (!floorApplies(config, density)) {
          // Fail-safe: an unusable density, inverted band or inverted floor must
          // never fabricate a scaled duration (a NaN or a negative cooldown
          // would re-admit a bleeding pool immediately).
          expect(got).toBe(config.oorCooldownMs);
          return;
        }
        expect(got).toBeGreaterThanOrEqual(config.feeDensityCooldownMinMs);
        expect(got).toBeLessThanOrEqual(config.oorCooldownMs);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("is monotone non-increasing in measured fee density", async () => {
    const pair = fc.tuple(
      fc.double({ min: 0, max: 1, noNaN: true }),
      fc.double({ min: 0, max: 1, noNaN: true }),
    );
    await fc.assert(
      fc.property(configArb, pair, (config, [a, b]) => {
        const lo = Math.round(Math.min(a, b) * PPM);
        const hi = Math.round(Math.max(a, b) * PPM);
        // More fee density means the pool earns its way back sooner; the
        // interpolation must never invert that (the old min/max normalization
        // bug did exactly that).
        expect(lowYield(config, lo)).toBeGreaterThanOrEqual(lowYield(config, hi));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("interpolates linearly between the endpoints (exact interior values)", () => {
    // Bounds/endpoints alone cannot distinguish the true interpolation from a
    // widened span that the clamp then truncates; pin exact interior points.
    const config: ExitCooldownConfig = {
      oorCooldownMs: 1000,
      repeatOorCooldownMs: 2000,
      maxOorCooldownExits: 3,
      feeDensityCooldowns: true,
      feeDensityCooldownMinMs: 200,
      feeDensityHighPct: 0.005,
      feeDensityLowPct: 0.001,
    };
    // t = 0.5 (density midway): 1000 − 0.5·(1000−200) = 600.
    expect(lowYield(config, 3_000)).toBe(600);
    // t = 0.25: 1000 − 0.25·800 = 800. t = 0.75: 1000 − 600 = 400.
    expect(lowYield(config, 2_000)).toBe(800);
    expect(lowYield(config, 4_000)).toBe(400);
  });

  it("pins the band endpoints exactly", async () => {
    await fc.assert(
      fc.property(configArb, fc.integer({ min: 0, max: PPM }), (config, d) => {
        if (!floorApplies(config, d)) return;
        if (d >= Math.round(config.feeDensityHighPct * PPM)) {
          expect(lowYield(config, d)).toBe(config.feeDensityCooldownMinMs);
        }
        if (d <= Math.round(config.feeDensityLowPct * PPM)) {
          expect(lowYield(config, d)).toBe(config.oorCooldownMs);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: MIN_REENTRY_COOLDOWN_MS floors every exit cooldown", () => {
  it("returns max(trigger, minReentry) and never shortens either duration", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: DAY_MS }),
        fc.integer({ min: 0, max: DAY_MS }),
        (triggerMs, minReentryMs) => {
          const got = applyMinReentryFloor(triggerMs, minReentryMs);
          expect(got).toBe(Math.max(triggerMs, minReentryMs));
          expect(got).toBeGreaterThanOrEqual(triggerMs);
          expect(got).toBeGreaterThanOrEqual(minReentryMs);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: win-aware re-entry cooldown", () => {
  const eligibleReasons = [
    "[ta-exhaustion] RSI overbought",
    "[tp-target] Price reached target",
    "Trailing stop: value dropped 12% from peak",
    "[ta-profit-lock] extended top",
    "High volatility (σ=3.10) + 5% drift — exit",
  ];
  const ineligibleReasons = [
    "[position-loss-cap] mark PnL -$5",
    "[oor] out of range",
    "[il-dominance] IL exceeds fees",
    "Fee/IL ratio 0.2 below 0.5",
    "[net-bleed] runner net bleed",
    "[dust-cleanup] below floor",
    "TVL dropped 40.0% — capital protection exit",
    "[rotation] runner rotation",
    "unknown exit",
  ];
  const base = {
    winReentryCooldownMs: 300_000,
    winReentryMinNetUsd: 0.05,
    minReentryCooldownMs: 7_200_000,
  };

  it("uses the capped win cooldown for verified profitable eligible exits", () => {
    for (const exitReason of eligibleReasons) {
      expect(
        resolveReentryCooldownMs({ ...base, exitReason, realizedPnlUsd: 0.05 }),
        exitReason,
      ).toBe(300_000);
      expect(
        resolveReentryCooldownMs({ ...base, exitReason, realizedPnlUsd: 2.5 }),
        exitReason,
      ).toBe(300_000);
    }
  });

  it("fails closed to the full floor for losses, unknown PnL and ineligible tags", () => {
    for (const exitReason of eligibleReasons) {
      for (const realizedPnlUsd of [null, Number.NaN, Number.POSITIVE_INFINITY, 0.0499, 0, -1]) {
        expect(
          resolveReentryCooldownMs({ ...base, exitReason, realizedPnlUsd }),
          `${exitReason} @ ${String(realizedPnlUsd)}`,
        ).toBe(base.minReentryCooldownMs);
      }
    }
    for (const exitReason of ineligibleReasons) {
      expect(resolveReentryCooldownMs({ ...base, exitReason, realizedPnlUsd: 5 }), exitReason).toBe(
        base.minReentryCooldownMs,
      );
    }
  });

  it("never lengthens a shorter generic floor and caps the win duration at the floor", () => {
    expect(
      resolveReentryCooldownMs({
        ...base,
        exitReason: "[tp-target]",
        realizedPnlUsd: 1,
        minReentryCooldownMs: 60_000,
      }),
    ).toBe(60_000);
    expect(
      resolveReentryCooldownMs({
        ...base,
        exitReason: "[tp-target]",
        realizedPnlUsd: 1,
        winReentryCooldownMs: 0,
      }),
    ).toBe(0);
    expect(
      resolveReentryCooldownMs({
        ...base,
        exitReason: "[tp-target]",
        realizedPnlUsd: 1,
        winReentryCooldownMs: 86_400_000,
      }),
    ).toBe(base.minReentryCooldownMs);
    expect(
      resolveReentryCooldownMs({
        ...base,
        exitReason: "[tp-target]",
        realizedPnlUsd: 1,
        winReentryMinNetUsd: Number.NaN,
      }),
    ).toBe(base.minReentryCooldownMs);
  });

  it("property: win-aware result is bounded by the floor and ineligible never shortens", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: DAY_MS }),
        fc.integer({ min: 0, max: DAY_MS }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.oneof(fc.constant(null), fc.double({ min: -100, max: 100, noNaN: false })),
        fc.boolean(),
        (minMs, winMs, minNetMicro, realized, eligible) => {
          const exitReason = eligible ? "[tp-target] done" : "[position-loss-cap] stop";
          const got = resolveReentryCooldownMs({
            exitReason,
            realizedPnlUsd: realized,
            winReentryCooldownMs: winMs,
            winReentryMinNetUsd: minNetMicro / 1_000_000,
            minReentryCooldownMs: minMs,
          });
          expect(Number.isFinite(got)).toBe(true);
          expect(got).toBeGreaterThanOrEqual(0);
          expect(got).toBeLessThanOrEqual(minMs);
          if (!eligible) expect(got).toBe(minMs);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("only arms TP re-arm for profitable [tp-target] wins", () => {
    expect(isTpRearmEligible("[tp-target] reached", 0.05, 0.05)).toBe(true);
    expect(isTpRearmEligible("[tp-target] reached", 0.049, 0.05)).toBe(false);
    expect(isTpRearmEligible("[tp-target] reached", null, 0.05)).toBe(false);
    expect(isTpRearmEligible("[trailing-stop] exit", 2, 0.05)).toBe(false);
    expect(isWinReentryEligible("[tp-target] reached", Number.NaN, 0.05)).toBe(false);
    expect(isWinReentryEligible("[volatility] exit", 1, 0.05)).toBe(true);
    expect(isWinReentryEligible("[il-dominance] exit", 1, 0.05)).toBe(false);
  });
});

describe("property: OOR escalation is density-independent", () => {
  it("uses the base duration until the exit count reaches the threshold, then repeats", async () => {
    await fc.assert(
      fc.property(
        configArb,
        fc.integer({ min: 0, max: 20 }),
        densityArb,
        (config, existing, density) => {
          const got = computeCooldownForExit({
            trigger: "oor",
            consecutiveOorExits: existing,
            config,
            feeDensityPpmPerDay: density,
          });
          const expected =
            existing + 1 >= config.maxOorCooldownExits
              ? config.repeatOorCooldownMs
              : config.oorCooldownMs;
          // Fee density is a low-yield-only input; an OOR exit must not have its
          // legacy escalation reshaped by it.
          expect(got).toBe(expected);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("advances the persisted counter only for OOR exits", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e6 }), (existing) => {
        expect(nextOorExitCount("oor", existing)).toBe(existing + 1);
        // INSERT OR REPLACE: a non-OOR writer that passed 0 would wipe the
        // pool's OOR history and silently demote it from the repeat cooldown.
        expect(nextOorExitCount("low-yield", existing)).toBe(existing);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
