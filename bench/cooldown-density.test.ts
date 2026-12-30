import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOSS_CAP_COOLDOWN_MS,
  computeCooldownForExit,
  feeDensityPpmPerDay,
  mergePoolCooldown,
  nextOorExitCount,
  type ExitCooldownConfig,
} from "../engine/cooldown.js";
import { resolveFeeDensityPpmPerDay } from "../engine/cycle/program-policy.js";
import type { PoolState } from "../engine/types.js";

function resolveFeeDensityPerDay(
  statsSource: PoolState["statsSource"],
  tvlUsd: number,
  fees24hUsd: number,
): number | null {
  return statsSource === "datapi" && tvlUsd > 0 && Number.isFinite(fees24hUsd) && fees24hUsd >= 0
    ? fees24hUsd / tvlUsd
    : null;
}
import type { PoolCooldown } from "../engine/types.js";

const HOUR = 60 * 60 * 1000;

const config: ExitCooldownConfig = {
  oorCooldownMs: 4 * HOUR,
  repeatOorCooldownMs: 12 * HOUR,
  maxOorCooldownExits: 3,
  feeDensityCooldowns: true,
  feeDensityCooldownMinMs: 1 * HOUR,
  feeDensityHighPct: 0.005,
  feeDensityLowPct: 0.0005,
};

/** Fee density per day (fraction) in the integer ppm unit the cooldown consumes. */
const ppm = (perDay: number): number => Math.round(perDay * 1_000_000);

function lowYield(feeDensityPpmPerDay: number | null, overrides: Partial<ExitCooldownConfig> = {}) {
  return computeCooldownForExit({
    trigger: "low-yield",
    consecutiveOorExits: 0,
    config: { ...config, ...overrides },
    feeDensityPpmPerDay,
  });
}

describe("cooldown duration math", () => {
  describe("oor trigger (legacy escalation)", () => {
    it("uses the base duration before the escalation threshold", () => {
      // existing 0 → new count 1 < 3
      expect(
        computeCooldownForExit({
          trigger: "oor",
          consecutiveOorExits: 0,
          config,
          feeDensityPpmPerDay: null,
        }),
      ).toBe(4 * HOUR);
      // existing 1 → new count 2 < 3
      expect(
        computeCooldownForExit({
          trigger: "oor",
          consecutiveOorExits: 1,
          config,
          feeDensityPpmPerDay: null,
        }),
      ).toBe(4 * HOUR);
    });

    it("escalates at the maxOorCooldownExits boundary (inclusive)", () => {
      // existing 2 → new count 3 >= 3 → repeat duration
      expect(
        computeCooldownForExit({
          trigger: "oor",
          consecutiveOorExits: 2,
          config,
          feeDensityPpmPerDay: null,
        }),
      ).toBe(12 * HOUR);
    });

    it("keeps the repeat duration for every subsequent OOR exit", () => {
      expect(
        computeCooldownForExit({
          trigger: "oor",
          consecutiveOorExits: 5,
          config,
          feeDensityPpmPerDay: null,
        }),
      ).toBe(12 * HOUR);
      expect(
        computeCooldownForExit({
          trigger: "oor",
          consecutiveOorExits: 99,
          config,
          feeDensityPpmPerDay: null,
        }),
      ).toBe(12 * HOUR);
    });

    it("ignores fee density for OOR exits even when density is high", () => {
      expect(
        computeCooldownForExit({
          trigger: "oor",
          consecutiveOorExits: 0,
          config,
          feeDensityPpmPerDay: ppm(0.5),
        }),
      ).toBe(4 * HOUR);
    });

    it("escalates at custom thresholds", () => {
      const oneStrike = { ...config, maxOorCooldownExits: 1 };
      expect(
        computeCooldownForExit({
          trigger: "oor",
          consecutiveOorExits: 0,
          config: oneStrike,
          feeDensityPpmPerDay: null,
        }),
      ).toBe(12 * HOUR);
    });
  });

  describe("loss-cap trigger — long block after a hard loss stop", () => {
    it("uses the configured duration", () => {
      expect(
        computeCooldownForExit({
          trigger: "loss-cap",
          consecutiveOorExits: 0,
          config: { ...config, lossCapCooldownMs: 24 * HOUR },
          feeDensityPpmPerDay: null,
        }),
      ).toBe(24 * HOUR);
    });

    it("falls back to the 12h default when the knob is absent", () => {
      expect(
        computeCooldownForExit({
          trigger: "loss-cap",
          consecutiveOorExits: 0,
          config,
          feeDensityPpmPerDay: null,
        }),
      ).toBe(DEFAULT_LOSS_CAP_COOLDOWN_MS);
    });

    it("returns 0 when disabled so the generic re-entry buffer governs", () => {
      expect(
        computeCooldownForExit({
          trigger: "loss-cap",
          consecutiveOorExits: 0,
          config: { ...config, lossCapCooldownMs: 0 },
          feeDensityPpmPerDay: null,
        }),
      ).toBe(0);
    });

    it("never advances the OOR escalation counter", () => {
      expect(nextOorExitCount("loss-cap", 2)).toBe(2);
    });
  });

  describe("low-yield trigger — static fallbacks", () => {
    it("returns exactly the static duration when the feature is disabled", () => {
      expect(lowYield(ppm(0.5), { feeDensityCooldowns: false })).toBe(4 * HOUR);
      expect(lowYield(0, { feeDensityCooldowns: false })).toBe(4 * HOUR);
      expect(lowYield(null, { feeDensityCooldowns: false })).toBe(4 * HOUR);
    });

    it("returns exactly the static duration when density is null", () => {
      expect(lowYield(null)).toBe(4 * HOUR);
    });

    it("returns the static duration for non-finite density instead of crashing", () => {
      expect(lowYield(Number.NaN)).toBe(4 * HOUR);
      expect(lowYield(Number.POSITIVE_INFINITY)).toBe(4 * HOUR);
      expect(lowYield(Number.NEGATIVE_INFINITY)).toBe(4 * HOUR);
    });

    it("returns the static duration for an inverted or collapsed band", () => {
      expect(lowYield(ppm(0.002), { feeDensityLowPct: 0.005, feeDensityHighPct: 0.005 })).toBe(
        4 * HOUR,
      );
      expect(lowYield(ppm(0.002), { feeDensityLowPct: 0.01, feeDensityHighPct: 0.005 })).toBe(
        4 * HOUR,
      );
    });
  });

  describe("low-yield trigger — density scaling", () => {
    it("returns exactly the floor at or above the high threshold", () => {
      expect(lowYield(ppm(0.005))).toBe(1 * HOUR);
      expect(lowYield(ppm(0.0050001))).toBe(1 * HOUR);
      expect(lowYield(ppm(0.27))).toBe(1 * HOUR);
    });

    it("returns exactly the static duration at or below the low threshold", () => {
      expect(lowYield(ppm(0.0005))).toBe(4 * HOUR);
      expect(lowYield(ppm(0.0004999))).toBe(4 * HOUR);
      expect(lowYield(0)).toBe(4 * HOUR);
    });

    it("interpolates linearly between the thresholds (exact midpoint)", () => {
      // density exactly at the band midpoint → duration exactly at the
      // midpoint between static (4h) and floor (1h) = 2.5h
      const midpointDensity = (config.feeDensityHighPct + config.feeDensityLowPct) / 2;
      expect(lowYield(ppm(midpointDensity))).toBe(2.5 * HOUR);
    });

    it("interpolates exactly at the quarter points", () => {
      const band = config.feeDensityHighPct - config.feeDensityLowPct;
      // t = 0.25 → duration = 4h - 0.25 × 3h = 3.25h
      expect(lowYield(ppm(config.feeDensityLowPct + band * 0.25))).toBe(3.25 * HOUR);
      // t = 0.75 → duration = 4h - 0.75 × 3h = 1.75h
      expect(lowYield(ppm(config.feeDensityLowPct + band * 0.75))).toBe(1.75 * HOUR);
    });

    it("treats negative density as below the low threshold (no crash, static)", () => {
      expect(lowYield(ppm(-0.1))).toBe(4 * HOUR);
    });
  });

  describe("low-yield trigger — clamping", () => {
    it("never returns below the floor or above the static duration", () => {
      for (let density = -1; density <= 1; density += 0.02) {
        const duration = lowYield(ppm(density));
        expect(Number.isFinite(duration)).toBe(true);
        expect(duration).toBeGreaterThanOrEqual(1 * HOUR);
        expect(duration).toBeLessThanOrEqual(4 * HOUR);
      }
    });

    it("returns the static duration for every density when the floor exceeds it (never inverts)", () => {
      // The old normalization swapped min/max here and handed thin pools the
      // larger "minimum" while high-density exits got the static duration;
      // the guard rejects the inverted relationship instead.
      const inverted = { feeDensityCooldownMinMs: 10 * HOUR };
      const mid = (config.feeDensityHighPct + config.feeDensityLowPct) / 2;
      expect(lowYield(ppm(0.01), inverted)).toBe(4 * HOUR); // high density
      expect(lowYield(ppm(mid), inverted)).toBe(4 * HOUR); // interpolated density
      expect(lowYield(0, inverted)).toBe(4 * HOUR); // low density
      expect(lowYield(null, inverted)).toBe(4 * HOUR); // missing density
      expect(lowYield(Number.NaN, inverted)).toBe(4 * HOUR);
    });

    it("collapses to a single value when the floor equals the static duration", () => {
      expect(lowYield(ppm(0.5), { feeDensityCooldownMinMs: 4 * HOUR })).toBe(4 * HOUR);
      expect(lowYield(ppm(0.002), { feeDensityCooldownMinMs: 4 * HOUR })).toBe(4 * HOUR);
      expect(lowYield(0, { feeDensityCooldownMinMs: 4 * HOUR })).toBe(4 * HOUR);
    });
  });

  describe("low-yield trigger — monotonicity", () => {
    it("never increases the duration as density rises", () => {
      let previous = lowYield(ppm(-0.01));
      for (let i = 0; i <= 200; i++) {
        const density = -0.01 + (i / 200) * 0.08;
        const duration = lowYield(ppm(density));
        expect(duration).toBeLessThanOrEqual(previous);
        previous = duration;
      }
    });
  });
});

describe("mergePoolCooldown — active horizons are never shortened", () => {
  const existingLong: PoolCooldown = {
    poolAddress: "pool-a",
    cooldownUntil: 20_000,
    reason: "OOR exit (#2)",
    consecutiveOorExits: 2,
  };

  it("returns the candidate when there is no existing cooldown", () => {
    const candidate: PoolCooldown = {
      poolAddress: "pool-a",
      cooldownUntil: 5_000,
      reason: "Low yield exit",
      consecutiveOorExits: 0,
    };
    expect(mergePoolCooldown(null, candidate)).toEqual(candidate);
  });

  it("keeps the longer existing horizon and its reason when a later exit is shorter", () => {
    // Two positions on one pool: OOR armed 4h, then a churn-throttle/low-yield
    // exit computes a 2h horizon. The persisted active 4h cooldown must stand.
    const merged = mergePoolCooldown(existingLong, {
      poolAddress: "pool-a",
      cooldownUntil: 12_000,
      reason: "Re-entry cooldown after exit (churn throttle)",
      consecutiveOorExits: 2,
    });
    expect(merged).toEqual({
      poolAddress: "pool-a",
      cooldownUntil: 20_000,
      reason: "OOR exit (#2)",
      consecutiveOorExits: 2,
    });
  });

  it("adopts a longer candidate horizon and its reason", () => {
    const merged = mergePoolCooldown(existingLong, {
      poolAddress: "pool-a",
      cooldownUntil: 30_000,
      reason: "OOR exit (#3)",
      consecutiveOorExits: 3,
    });
    expect(merged.cooldownUntil).toBe(30_000);
    expect(merged.reason).toBe("OOR exit (#3)");
  });

  it("keeps the OOR escalation count monotonic even when the horizon keeps existing", () => {
    const merged = mergePoolCooldown(existingLong, {
      poolAddress: "pool-a",
      cooldownUntil: 5_000,
      reason: "OOR exit (#3)",
      consecutiveOorExits: 3,
    });
    expect(merged.cooldownUntil).toBe(20_000);
    expect(merged.reason).toBe("OOR exit (#2)");
    expect(merged.consecutiveOorExits).toBe(3);
  });

  it("sanitizes non-finite persisted values to the candidate", () => {
    const merged = mergePoolCooldown(
      {
        poolAddress: "pool-a",
        cooldownUntil: Number.NaN,
        reason: "corrupt",
        consecutiveOorExits: Number.POSITIVE_INFINITY,
      },
      {
        poolAddress: "pool-a",
        cooldownUntil: 5_000,
        reason: "Low yield exit",
        consecutiveOorExits: 1,
      },
    );
    expect(merged).toEqual({
      poolAddress: "pool-a",
      cooldownUntil: 5_000,
      reason: "Low yield exit",
      consecutiveOorExits: 1,
    });
  });
});

// The persisted counter is what carries OOR escalation across exit kinds.
// setPoolCooldown is an INSERT OR REPLACE, so a writer that resets it silently
// demotes a pool from REPEAT_OOR_COOLDOWN_MS back to the base duration after
// one low-yield exit in between.
describe("OOR escalation counter persists across exit kinds", () => {
  const escalatedConfig: ExitCooldownConfig = {
    ...config,
    maxOorCooldownExits: 3,
  };

  it("advances only on an OOR exit", () => {
    expect(nextOorExitCount("oor", 0)).toBe(1);
    expect(nextOorExitCount("oor", 2)).toBe(3);
  });

  it("preserves the count for a low-yield exit", () => {
    // setPoolCooldown is INSERT OR REPLACE, so writing 0 here is what wiped the
    // escalation; the pure decision now has to return the existing value.
    expect(nextOorExitCount("low-yield", 2)).toBe(2);
    expect(nextOorExitCount("low-yield", 0)).toBe(0);
  });

  it("keeps the escalated duration for the OOR exit after a low-yield one", () => {
    // Given two OOR exits, then a low-yield exit that must carry the count.
    const afterLowYield = nextOorExitCount("low-yield", nextOorExitCount("oor", 1));
    expect(afterLowYield).toBe(2);

    // When the next OOR exit computes its duration from the preserved count.
    const duration = computeCooldownForExit({
      trigger: "oor",
      consecutiveOorExits: afterLowYield,
      config: escalatedConfig,
      feeDensityPpmPerDay: null,
    });

    // Then it escalates. Resetting the counter (the bug) demotes it to base.
    expect(duration).toBe(escalatedConfig.repeatOorCooldownMs);
    expect(
      computeCooldownForExit({
        trigger: "oor",
        consecutiveOorExits: 0,
        config: escalatedConfig,
        feeDensityPpmPerDay: null,
      }),
    ).toBe(escalatedConfig.oorCooldownMs);
  });
});

// ─── Integer ppm density equivalence ────────────────────────────────────────
//
// The cooldown decision now interpolates in integer ppm + integer ms
// (`computeLowYieldCooldownMs`, matching the Lean `cooldown_low_yield_ms` and
// Blood kernels). The reference below is the pre-migration float formula,
// evaluated on the same provenance-gated density (`resolveFeeDensityPerDay`).
// The integer kernel returns the exact rational interpolation rounded UP to
// the next whole millisecond (floor of the reduction), so:
//   - when the exact rational lands on a whole millisecond that both sides
//     compute exactly, the results are equal;
//   - when the exact rational is fractional, the float path returns a
//     fractional ms and the integer path returns its ceiling (difference < 1 ms);
//   - when an exact whole-millisecond rational is left a hair above that integer
//     by IEEE-754 division (`ceil(float)` would jump +1 ms), the integer path
//     keeps the exact whole millisecond. This is the only legitimate divergence
//     from a raw `Math.ceil(floatMs)`, and it is why the assertion subtracts a
//     1e-6 ms roundoff epsilon. The difference is never more than one ms and
//     never crosses a clamp edge (floor/static are returned directly).
const LEGACY_FLOAT_ROUNDOFF_MS = 1e-6;

function legacyFloatCooldownMs(config: ExitCooldownConfig, densityPerDay: number | null): number {
  const staticMs = config.oorCooldownMs;
  if (!config.feeDensityCooldowns || densityPerDay === null) return staticMs;
  if (!Number.isFinite(densityPerDay)) return staticMs;
  const highPct = config.feeDensityHighPct;
  const lowPct = config.feeDensityLowPct;
  if (!(highPct > lowPct)) return staticMs;
  const minMs = config.feeDensityCooldownMinMs;
  if (!(minMs < staticMs)) return staticMs;
  if (densityPerDay >= highPct) return minMs;
  if (densityPerDay <= lowPct) return staticMs;
  const t = (densityPerDay - lowPct) / (highPct - lowPct);
  const interpolated = staticMs - t * (staticMs - minMs);
  return Math.min(staticMs, Math.max(minMs, interpolated));
}

describe("integer ppm density equals the float cooldown decision", () => {
  const configs: ReadonlyArray<ExitCooldownConfig> = [
    config,
    {
      ...config,
      oorCooldownMs: 3_600_007,
      feeDensityCooldownMinMs: 1_234_567,
    },
    {
      ...config,
      oorCooldownMs: 999_983,
      feeDensityCooldownMinMs: 123_457,
      feeDensityHighPct: 0.002,
      feeDensityLowPct: 0.00001,
    },
  ];

  it("matches the float path on a seeded sweep of thousands of density points", () => {
    let state = 0x51ed;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    let compared = 0;
    let fractionalCeil = 0;
    let roundoffBoundary = 0;
    for (const cfg of configs) {
      const highPpm = Math.round(cfg.feeDensityHighPct * 1_000_000);
      const lowPpm = Math.round(cfg.feeDensityLowPct * 1_000_000);
      const points = new Set<number>([
        0,
        lowPpm - 1,
        lowPpm,
        lowPpm + 1,
        highPpm - 1,
        highPpm,
        highPpm + 1,
        Math.round((lowPpm + highPpm) / 2),
        Math.round(lowPpm + (highPpm - lowPpm) * 0.25),
        Math.round(lowPpm + (highPpm - lowPpm) * 0.75),
      ]);
      for (let i = 0; i < 3_000; i++) {
        const ppm = Math.floor(lowPpm - 500 + next() * (highPpm - lowPpm + 1_000));
        points.add(ppm);
      }
      for (const ppm of points) {
        // tvl = 1e6 so fees/tvl is exactly ppm * 1e-6 (the density point).
        const fees24hUsd = ppm;
        const tvlUsd = 1_000_000;
        const intMs = computeCooldownForExit({
          trigger: "low-yield",
          consecutiveOorExits: 0,
          config: cfg,
          feeDensityPpmPerDay: resolveFeeDensityPpmPerDay("datapi", tvlUsd, fees24hUsd),
        });
        const floatMs = legacyFloatCooldownMs(
          cfg,
          resolveFeeDensityPerDay("datapi", tvlUsd, fees24hUsd),
        );
        expect(Number.isInteger(intMs), `ppm=${ppm} int=${intMs}`).toBe(true);
        expect(intMs, `ppm=${ppm} int=${intMs} float=${floatMs}`).toBe(
          Math.ceil(floatMs - LEGACY_FLOAT_ROUNDOFF_MS),
        );
        expect(Math.abs(intMs - floatMs), `ppm=${ppm}`).toBeLessThan(1);
        if (intMs === floatMs) {
          // exact whole-millisecond rational on both sides
        } else if (intMs !== Math.ceil(floatMs)) {
          roundoffBoundary += 1;
        } else {
          fractionalCeil += 1;
        }
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(6_000);
    // Both populations occurred across the sweep: fractional interpolation and
    // exact-integer float-roundoff boundaries.
    expect(fractionalCeil).toBeGreaterThan(0);
    expect(roundoffBoundary).toBeGreaterThan(0);
  });

  it("bounds the quantization difference for arbitrary fees/TVL inputs", () => {
    let state = 0x9e3779b9;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    let state2 = 0x2545f491;
    const next2 = () => {
      state2 = (Math.imul(state2, 1664525) + 1013904223) >>> 0;
      return state2 / 4294967296;
    };
    let compared = 0;
    for (const cfg of configs) {
      const spanPpm =
        Math.round(cfg.feeDensityHighPct * 1_000_000) -
        Math.round(cfg.feeDensityLowPct * 1_000_000);
      const deltaMs = cfg.oorCooldownMs - cfg.feeDensityCooldownMinMs;
      // Revenue of ≤0.5 ppm density quantization: at most half the per-ppm
      // slope of the band plus the 1 ms integer ceiling.
      const boundMs = Math.ceil((deltaMs / spanPpm) * 0.5) + 1;
      for (let i = 0; i < 2_000; i++) {
        const tvlUsd = 1 + next() * 10_000_000;
        const fees24hUsd = next2() * 0.02 * tvlUsd;
        const intMs = computeCooldownForExit({
          trigger: "low-yield",
          consecutiveOorExits: 0,
          config: cfg,
          feeDensityPpmPerDay: resolveFeeDensityPpmPerDay("datapi", tvlUsd, fees24hUsd),
        });
        const floatMs = legacyFloatCooldownMs(
          cfg,
          resolveFeeDensityPerDay("datapi", tvlUsd, fees24hUsd),
        );
        expect(Math.abs(intMs - floatMs), `tvl=${tvlUsd} fees=${fees24hUsd}`).toBeLessThanOrEqual(
          boundMs,
        );
        compared += 1;
      }
    }
    expect(compared).toBe(6_000);
  });

  it("keeps unknown or unmeasured density failing closed to the static duration", () => {
    for (const cfg of configs) {
      const staticMs = cfg.oorCooldownMs;
      // zero TVL
      expect(resolveFeeDensityPpmPerDay("datapi", 0, 100)).toBeNull();
      expect(resolveFeeDensityPpmPerDay("datapi", -1, 100)).toBeNull();
      expect(resolveFeeDensityPpmPerDay("datapi", Number.NaN, 100)).toBeNull();
      // absent or invalid fees
      expect(resolveFeeDensityPpmPerDay("datapi", 1_000, Number.NaN)).toBeNull();
      expect(resolveFeeDensityPpmPerDay("datapi", 1_000, Number.POSITIVE_INFINITY)).toBeNull();
      expect(resolveFeeDensityPpmPerDay("datapi", 1_000, -1)).toBeNull();
      // non-datapi provenance never gates: no modeled/fabricated fee vote
      for (const source of ["geckoterminal", "heuristic"] as const) {
        expect(resolveFeeDensityPpmPerDay(source, 1_000, 5)).toBeNull();
      }
      for (const density of [
        resolveFeeDensityPpmPerDay("datapi", 0, 100),
        resolveFeeDensityPpmPerDay("datapi", 1_000, Number.NaN),
        resolveFeeDensityPpmPerDay("geckoterminal", 1_000, 5),
        resolveFeeDensityPpmPerDay("heuristic", 1_000, 5),
      ]) {
        expect(density).toBeNull();
        expect(
          computeCooldownForExit({
            trigger: "low-yield",
            consecutiveOorExits: 0,
            config: cfg,
            feeDensityPpmPerDay: density,
          }),
        ).toBe(staticMs);
      }
    }
  });

  it("rounds the derived density to the nearest ppm (half up)", () => {
    expect(feeDensityPpmPerDay(1, 3)).toBe(333_333);
    expect(feeDensityPpmPerDay(2, 3)).toBe(666_667);
    expect(feeDensityPpmPerDay(1, 2_000_000)).toBe(1); // 0.5 ppm rounds up
    expect(feeDensityPpmPerDay(0, 1)).toBe(0);
    expect(feeDensityPpmPerDay(0.005, 1)).toBe(5_000);
    expect(feeDensityPpmPerDay(0.0005, 1)).toBe(500);
  });
});
