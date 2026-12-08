import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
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

const densityArb = fc.oneof(
  fc.double({ min: 0, max: 1, noNaN: true }),
  fc.constant(null),
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
);

function lowYield(config: ExitCooldownConfig, feeDensityPerDay: number | null): number {
  return computeCooldownForExit({
    trigger: "low-yield",
    consecutiveOorExits: 0,
    config,
    feeDensityPerDay,
  });
}

/** The fee-density scaling is only defined for this exact config/density shape. */
function floorApplies(config: ExitCooldownConfig, density: number | null): boolean {
  return (
    config.feeDensityCooldowns &&
    density !== null &&
    Number.isFinite(density) &&
    config.feeDensityHighPct > config.feeDensityLowPct &&
    config.feeDensityCooldownMinMs < config.oorCooldownMs
  );
}

describe("property: low-yield cooldown stays inside its configured band", () => {
  it("returns the static duration unless the density band and floor are usable", () => {
    fc.assert(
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

  it("is monotone non-increasing in measured fee density", () => {
    const pair = fc.tuple(
      fc.double({ min: 0, max: 1, noNaN: true }),
      fc.double({ min: 0, max: 1, noNaN: true }),
    );
    fc.assert(
      fc.property(configArb, pair, (config, [a, b]) => {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        // More fee density means the pool earns its way back sooner; the
        // interpolation must never invert that (the old min/max normalization
        // bug did exactly that).
        expect(lowYield(config, lo)).toBeGreaterThanOrEqual(lowYield(config, hi));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("pins the band endpoints exactly", () => {
    fc.assert(
      fc.property(configArb, fc.double({ min: 0, max: 1, noNaN: true }), (config, d) => {
        if (!floorApplies(config, d)) return;
        if (d >= config.feeDensityHighPct) {
          expect(lowYield(config, d)).toBe(config.feeDensityCooldownMinMs);
        }
        if (d <= config.feeDensityLowPct) {
          expect(lowYield(config, d)).toBe(config.oorCooldownMs);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: OOR escalation is density-independent", () => {
  it("uses the base duration until the exit count reaches the threshold, then repeats", () => {
    fc.assert(
      fc.property(
        configArb,
        fc.integer({ min: 0, max: 20 }),
        densityArb,
        (config, existing, density) => {
          const got = computeCooldownForExit({
            trigger: "oor",
            consecutiveOorExits: existing,
            config,
            feeDensityPerDay: density,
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

  it("advances the persisted counter only for OOR exits", () => {
    fc.assert(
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
