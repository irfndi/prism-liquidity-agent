import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  applyMinReentryFloor,
  computeCooldownForExit,
  nextOorExitCount,
  type ExitCooldownConfig,
} from "../engine/cooldown.js";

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
