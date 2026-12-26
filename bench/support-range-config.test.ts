import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import * as Effect from "effect/Effect";
import {
  ConfigService,
  ConfigLive,
  clearConfigWarnings,
  configWarnings,
} from "../engine/config-service.js";

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

const SUPPORT_RANGE_ENV_KEYS = [
  "SUPPORT_RANGE_ENABLED",
  "SUPPORT_RANGE_DEFAULT_LOWER_PCT",
  "SUPPORT_RANGE_EXTENDED_LOWER_PCT",
  "SUPPORT_RANGE_UPPER_PCT",
  "SUPPORT_RANGE_ATH_EXTREME_PROXIMITY",
  "SUPPORT_RANGE_INVALIDATION_STOP_PCT",
  "SUPPORT_RANGE_MAX_HOLD_MS",
] as const;

beforeEach(() => {
  clearConfigWarnings();
  // Isolate from any inherited shell/.env SUPPORT_RANGE_* or PAPER_TRADING;
  // individual tests override what they exercise.
  for (const key of SUPPORT_RANGE_ENV_KEYS) vi.stubEnv(key, undefined);
  vi.stubEnv("PAPER_TRADING", "true");
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigWarnings();
});

describe("ConfigService SUPPORT_RANGE (paper-first A/B lane)", () => {
  it("defaults OFF with conservative -50%/-70%/5% bands and 8% invalidation", async () => {
    const cfg = await loadConfig();
    expect(cfg.supportRangeEnabled).toBe(false);
    expect(cfg.supportRangeDefaultLowerPct).toBe(0.5);
    expect(cfg.supportRangeExtendedLowerPct).toBe(0.7);
    expect(cfg.supportRangeUpperPct).toBe(0.05);
    expect(cfg.supportRangeAthExtremeProximity).toBe(0.95);
    expect(cfg.supportRangeInvalidationStopPct).toBe(0.08);
    expect(cfg.supportRangeMaxHoldMs).toBe(0);
  });

  it("carries valid paper-profile values", async () => {
    vi.stubEnv("PAPER_TRADING", "true");
    vi.stubEnv("SUPPORT_RANGE_ENABLED", "true");
    vi.stubEnv("SUPPORT_RANGE_DEFAULT_LOWER_PCT", "0.45");
    vi.stubEnv("SUPPORT_RANGE_EXTENDED_LOWER_PCT", "0.65");
    vi.stubEnv("SUPPORT_RANGE_UPPER_PCT", "0.08");
    vi.stubEnv("SUPPORT_RANGE_ATH_EXTREME_PROXIMITY", "0.9");
    vi.stubEnv("SUPPORT_RANGE_INVALIDATION_STOP_PCT", "0.12");
    vi.stubEnv("SUPPORT_RANGE_MAX_HOLD_MS", "259200000");
    const cfg = await loadConfig();
    expect(cfg.supportRangeEnabled).toBe(true);
    expect(cfg.supportRangeDefaultLowerPct).toBe(0.45);
    expect(cfg.supportRangeExtendedLowerPct).toBe(0.65);
    expect(cfg.supportRangeUpperPct).toBe(0.08);
    expect(cfg.supportRangeAthExtremeProximity).toBe(0.9);
    expect(cfg.supportRangeInvalidationStopPct).toBe(0.12);
    expect(cfg.supportRangeMaxHoldMs).toBe(259_200_000);
  });

  it("clamps numeric bounds and warns on garbage", async () => {
    vi.stubEnv("SUPPORT_RANGE_DEFAULT_LOWER_PCT", "banana");
    vi.stubEnv("SUPPORT_RANGE_EXTENDED_LOWER_PCT", "2");
    vi.stubEnv("SUPPORT_RANGE_UPPER_PCT", "-1");
    vi.stubEnv("SUPPORT_RANGE_ATH_EXTREME_PROXIMITY", "0.1");
    vi.stubEnv("SUPPORT_RANGE_INVALIDATION_STOP_PCT", "2");
    vi.stubEnv("SUPPORT_RANGE_MAX_HOLD_MS", "99999999999999");
    const cfg = await loadConfig();
    expect(cfg.supportRangeDefaultLowerPct).toBe(0.5);
    expect(cfg.supportRangeExtendedLowerPct).toBe(0.95);
    expect(cfg.supportRangeUpperPct).toBe(0);
    expect(cfg.supportRangeAthExtremeProximity).toBe(0.5);
    expect(cfg.supportRangeInvalidationStopPct).toBe(0.5);
    expect(cfg.supportRangeMaxHoldMs).toBe(30 * 24 * 60 * 60 * 1000);
    expect(configWarnings.some((w) => w.name === "SUPPORT_RANGE_DEFAULT_LOWER_PCT")).toBe(true);
  });

  it("fails closed when the extended band is narrower than the default", async () => {
    vi.stubEnv("SUPPORT_RANGE_DEFAULT_LOWER_PCT", "0.6");
    vi.stubEnv("SUPPORT_RANGE_EXTENDED_LOWER_PCT", "0.55");
    const cfg = await loadConfig();
    expect(cfg.supportRangeDefaultLowerPct).toBe(0.6);
    expect(cfg.supportRangeExtendedLowerPct).toBe(0.6);
    expect(configWarnings).toContainEqual({
      name: "SUPPORT_RANGE_EXTENDED_LOWER_PCT",
      raw: "0.55",
      applied: "0.6",
    });
  });

  it("dies at config load when enabled outside paper trading", async () => {
    vi.stubEnv("PAPER_TRADING", "false");
    vi.stubEnv("SUPPORT_RANGE_ENABLED", "true");
    await expect(loadConfig()).rejects.toThrow("SUPPORT_RANGE_ENABLED is paper-only");
  });

  it("allows disabled support-range config in live mode", async () => {
    vi.stubEnv("PAPER_TRADING", "false");
    vi.stubEnv("SUPPORT_RANGE_ENABLED", "false");
    const cfg = await loadConfig();
    expect(cfg.paperTrading).toBe(false);
    expect(cfg.supportRangeEnabled).toBe(false);
  });
});
