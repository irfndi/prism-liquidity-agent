/**
 * Issue #888 Phase 2 (Unit fixes): scale-invariant volatility normalization
 * (price bps = stddev_bins × binStep) + wall-clock ms cycle windows with
 * derived effective cycles, legacy explicit overrides, and config-show
 * provenance.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import {
  DEFAULT_VOLATILITY_EXIT_PRICE_BPS,
  binVolatilityPriceBps,
  isHighVolatilityForPool,
  isHighVolatilityPriceBps,
} from "../engine/volatility-units.js";
import {
  isHighVolatilityPriceBpsMilliKernel,
  volatilityPriceBpsMilliKernel,
  effectiveCyclesForDurationKernel,
} from "../engine/blood-config-units-kernels.js";
import { CYCLE_KNOB_DEFINITIONS, cycleKnobForCyclesKey } from "../engine/config/cycle-units.js";
import { recommendStrategy } from "../engine/strategy-service.js";
import { ConfigLive, ConfigService, clearConfigWarnings } from "../engine/config-service.js";
import { buildShowRows } from "../cli/lib/config-layers.js";

const PHASE2_KEYS = [
  "SCAN_INTERVAL_MS",
  "VOLATILITY_EXIT_PRICE_BPS",
  "VOLATILITY_EXIT_STDDEV",
  "OOR_GRACE_PERIOD_CYCLES",
  "OOR_GRACE_PERIOD_MS",
  "OOR_RECOVERY_LOOKBACK_CYCLES",
  "OOR_RECOVERY_LOOKBACK_MS",
  "TRAILING_STOP_CONFIRM_CYCLES",
  "TRAILING_STOP_CONFIRM_MS",
  "MARKET_SCAN_RUNNER_CONFIRM_CYCLES",
  "MARKET_SCAN_RUNNER_CONFIRM_MS",
] as const;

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

beforeEach(() => {
  clearConfigWarnings();
  for (const key of PHASE2_KEYS) vi.stubEnv(key, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigWarnings();
});

describe("volatility price-bps normalization (pure kernel)", () => {
  it("compares binStep=1 and binStep=100 equivalently at the same price move", async () => {
    // 100 bins × 1 bps/bin == 1 bin × 100 bps/bin == 100 bps (100,000 milli-bps).
    expect(await volatilityPriceBpsMilliKernel(100_000, 1)).toBe(100_000);
    expect(await volatilityPriceBpsMilliKernel(1_000, 100)).toBe(100_000);
    expect(await binVolatilityPriceBps(100, 1)).toBe(100);
    expect(await binVolatilityPriceBps(1, 100)).toBe(100);
    expect(await isHighVolatilityPriceBpsMilliKernel(100_000, 1, 100)).toBe(true);
    expect(await isHighVolatilityPriceBpsMilliKernel(1_000, 100, 100)).toBe(true);
    expect(await isHighVolatilityPriceBps(100, 1, 100)).toBe(true);
    expect(await isHighVolatilityPriceBps(1, 100, 100)).toBe(true);
  });

  it("honors the inclusive >= boundary at equality and rejects one milli-bps below", async () => {
    expect(await isHighVolatilityPriceBpsMilliKernel(50_000, 1, 50)).toBe(true);
    expect(await isHighVolatilityPriceBpsMilliKernel(49_999, 1, 50)).toBe(false);
    expect(await isHighVolatilityPriceBps(50, 1, 50)).toBe(true);
    expect(await isHighVolatilityPriceBps(0.049999, 1, 50)).toBe(false);
  });

  it("preserves decimal threshold precision in the integer projection", async () => {
    expect(await isHighVolatilityPriceBps(5, 100, 500.4)).toBe(false);
    expect(await isHighVolatilityPriceBps(5, 100, 500)).toBe(true);
    expect(await isHighVolatilityPriceBps(0, 100, 0.1)).toBe(false);
    expect(await isHighVolatilityPriceBps(0, 100, 0)).toBe(true);
  });

  it("fails closed (false / null) on unknown or invalid inputs", async () => {
    expect(await binVolatilityPriceBps(Number.NaN, 100)).toBeNull();
    expect(await binVolatilityPriceBps(1, 0)).toBeNull();
    expect(await binVolatilityPriceBps(1, -4)).toBeNull();
    expect(await binVolatilityPriceBps(-1, 100)).toBeNull();
    expect(await volatilityPriceBpsMilliKernel(1, Number.NaN)).toBeNull();
    expect(await volatilityPriceBpsMilliKernel(-1, 100)).toBeNull();
    expect(await isHighVolatilityPriceBps(Number.NaN, 100, 50)).toBe(false);
    expect(await isHighVolatilityPriceBps(1, Number.NaN, 50)).toBe(false);
    expect(await isHighVolatilityPriceBps(1, 0, 50)).toBe(false);
    expect(await isHighVolatilityPriceBps(1, 100, Number.NaN)).toBe(false);
    expect(await isHighVolatilityPriceBpsMilliKernel(1, 100, -1)).toBe(false);
    // Cold-start 0 stddev is not high-vol unless the threshold itself is 0.
    expect(await isHighVolatilityPriceBps(0, 100, 500)).toBe(false);
    expect(await isHighVolatilityPriceBps(0, 100, 0)).toBe(true);
  });

  it("explicit legacy VOLATILITY_EXIT_STDDEV keeps raw-bin semantics and wins", async () => {
    // 1 bin at binStep 100 is only 100 bps, far below 500 bps normalized, but
    // an explicit legacy threshold of 5 bins treats it as below 5 raw bins.
    expect(await isHighVolatilityForPool({ stddevBins: 1, binStep: 100 })).toBe(false);
    expect(
      await isHighVolatilityForPool({
        stddevBins: 1,
        binStep: 100,
        volatilityExitPriceBps: 100,
        volatilityExitStddev: 5,
      }),
    ).toBe(false);
    expect(
      await isHighVolatilityForPool({
        stddevBins: 6,
        binStep: 1,
        volatilityExitPriceBps: 100,
        volatilityExitStddev: 5,
      }),
      "legacy raw-bin compare fires even though 6 bps < 100 bps",
    ).toBe(true);
    expect(
      await isHighVolatilityForPool({
        stddevBins: 100,
        binStep: 1,
        volatilityExitPriceBps: 100,
      }),
    ).toBe(true);
  });

  it("recommendStrategy uses normalized threshold when binStep is present", async () => {
    expect(
      await recommendStrategy({
        volatilityStddev: 100,
        highVolThreshold: 5,
        netDriftBins: 0,
        binStep: 1,
        volatilityExitPriceBps: 100,
      }),
    ).toBe("spot");
    expect(
      await recommendStrategy({
        volatilityStddev: 1,
        highVolThreshold: 5,
        netDriftBins: 0,
        binStep: 100,
        volatilityExitPriceBps: 100,
      }),
    ).toBe("spot");
    expect(
      await recommendStrategy({
        volatilityStddev: 1,
        highVolThreshold: 5,
        netDriftBins: 0,
        binStep: 100,
        volatilityExitPriceBps: 101,
      }),
    ).toBe("curve");
  });
});

describe("effective cycle window kernel", () => {
  it("derives max(2, ceil(duration / cycle)) and preserves 0-ms disable", async () => {
    expect(await effectiveCyclesForDurationKernel(0, 600_000)).toBe(0);
    expect(await effectiveCyclesForDurationKernel(1, 600_000)).toBe(2);
    expect(await effectiveCyclesForDurationKernel(600_000, 600_000)).toBe(2);
    expect(await effectiveCyclesForDurationKernel(1_200_000, 600_000)).toBe(2);
    expect(await effectiveCyclesForDurationKernel(1_800_000, 600_000)).toBe(3);
    expect(await effectiveCyclesForDurationKernel(6_000_000, 600_000)).toBe(10);
    expect(await effectiveCyclesForDurationKernel(1_200_000, 60_000)).toBe(20);
    expect(await effectiveCyclesForDurationKernel(1_200_000, 10_000)).toBe(120);
    expect(await effectiveCyclesForDurationKernel(1_200_000, 0)).toBe(2);
    expect(await effectiveCyclesForDurationKernel(Number.NaN, 600_000)).toBe(0);
  });
});

describe("ConfigService unit-normalized defaults and wall-clock derivation", () => {
  it("defaults preserve legacy cycles at the default 10-minute cadence", async () => {
    const cfg = await loadConfig();
    expect(cfg.scanIntervalMs).toBe(600_000);
    expect(cfg.volatilityExitPriceBps).toBe(DEFAULT_VOLATILITY_EXIT_PRICE_BPS);
    expect(cfg.volatilityExitPriceBps).toBe(500);
    expect(cfg.volatilityExitStddev).toBeUndefined();
    expect(cfg.oorGracePeriodMs).toBe(1_800_000);
    expect(cfg.oorGracePeriodCycles).toBe(3);
    expect(cfg.oorRecoveryLookbackMs).toBe(6_000_000);
    expect(cfg.oorRecoveryLookbackCycles).toBe(10);
    expect(cfg.trailingStopConfirmMs).toBe(1_200_000);
    expect(cfg.trailingStopConfirmCycles).toBe(2);
    expect(cfg.marketScanRunnerConfirmMs).toBe(1_200_000);
    expect(cfg.marketScanRunnerConfirmCycles).toBe(2);
  });

  it("keeps wall-clock windows fixed when scan cadence changes", async () => {
    vi.stubEnv("SCAN_INTERVAL_MS", "60000");
    const cfg = await loadConfig();
    expect(cfg.oorGracePeriodMs).toBe(1_800_000);
    expect(cfg.oorGracePeriodCycles).toBe(30);
    expect(cfg.oorRecoveryLookbackMs).toBe(6_000_000);
    expect(cfg.oorRecoveryLookbackCycles).toBe(100);
    expect(cfg.trailingStopConfirmMs).toBe(1_200_000);
    expect(cfg.trailingStopConfirmCycles).toBe(20);
    expect(cfg.marketScanRunnerConfirmMs).toBe(1_200_000);
    expect(cfg.marketScanRunnerConfirmCycles).toBe(20);
  });

  it("explicit canonical MS keys override defaults and derive against cadence", async () => {
    vi.stubEnv("SCAN_INTERVAL_MS", "30000");
    vi.stubEnv("TRAILING_STOP_CONFIRM_MS", "300000");
    vi.stubEnv("OOR_GRACE_PERIOD_MS", "0");
    vi.stubEnv("OOR_RECOVERY_LOOKBACK_MS", "3600000");
    vi.stubEnv("MARKET_SCAN_RUNNER_CONFIRM_MS", "9999999");
    const cfg = await loadConfig();
    expect(cfg.trailingStopConfirmMs).toBe(300_000);
    expect(cfg.trailingStopConfirmCycles).toBe(10);
    expect(cfg.oorGracePeriodMs).toBe(0);
    expect(cfg.oorGracePeriodCycles).toBe(0);
    expect(cfg.oorRecoveryLookbackMs).toBe(3_600_000);
    expect(cfg.oorRecoveryLookbackCycles).toBe(120);
    // Max clamp (old 4 cycles × 10m = 2.4M ms); 30s cadence → 80 cycles.
    expect(cfg.marketScanRunnerConfirmMs).toBe(2_400_000);
    expect(cfg.marketScanRunnerConfirmCycles).toBe(80);
  });

  it("preserves explicit legacy *_CYCLES overrides verbatim and canonical MS wins when both set", async () => {
    vi.stubEnv("SCAN_INTERVAL_MS", "60000");
    vi.stubEnv("TRAILING_STOP_CONFIRM_CYCLES", "1");
    vi.stubEnv("OOR_GRACE_PERIOD_CYCLES", "0");
    vi.stubEnv("OOR_RECOVERY_LOOKBACK_CYCLES", "4");
    vi.stubEnv("MARKET_SCAN_RUNNER_CONFIRM_CYCLES", "4");
    const cfg = await loadConfig();
    expect(cfg.trailingStopConfirmCycles).toBe(1);
    expect(cfg.trailingStopConfirmMs).toBe(60_000);
    expect(cfg.oorGracePeriodCycles).toBe(0);
    expect(cfg.oorGracePeriodMs).toBe(0);
    expect(cfg.oorRecoveryLookbackCycles).toBe(4);
    expect(cfg.marketScanRunnerConfirmCycles).toBe(4);

    vi.stubEnv("TRAILING_STOP_CONFIRM_MS", "1200000");
    const both = await loadConfig();
    expect(both.trailingStopConfirmCycles).toBe(20);
    expect(both.trailingStopConfirmMs).toBe(1_200_000);
  });

  it("loads volatility price-bps threshold and recognizes explicit legacy stddev", async () => {
    vi.stubEnv("VOLATILITY_EXIT_PRICE_BPS", "250");
    const normalized = await loadConfig();
    expect(normalized.volatilityExitPriceBps).toBe(250);
    expect(normalized.volatilityExitStddev).toBeUndefined();

    vi.stubEnv("VOLATILITY_EXIT_STDDEV", "5");
    const legacy = await loadConfig();
    expect(legacy.volatilityExitStddev).toBe(5);
    expect(legacy.volatilityExitPriceBps).toBe(250);

    vi.stubEnv("VOLATILITY_EXIT_PRICE_BPS", "999999");
    expect((await loadConfig()).volatilityExitPriceBps).toBe(10_000);
  });

  it("every cycle knob definition mirrors the loader defaults", async () => {
    expect(CYCLE_KNOB_DEFINITIONS.map((d) => d.cyclesKey)).toEqual([
      "OOR_GRACE_PERIOD_CYCLES",
      "OOR_RECOVERY_LOOKBACK_CYCLES",
      "TRAILING_STOP_CONFIRM_CYCLES",
      "MARKET_SCAN_RUNNER_CONFIRM_CYCLES",
    ]);
    expect(cycleKnobForCyclesKey("OOR_GRACE_PERIOD_CYCLES")?.defaultMs).toBe(1_800_000);
    expect(cycleKnobForCyclesKey("OOR_RECOVERY_LOOKBACK_CYCLES")?.defaultMs).toBe(6_000_000);
    expect(cycleKnobForCyclesKey("TRAILING_STOP_CONFIRM_CYCLES")?.defaultMs).toBe(1_200_000);
    expect(cycleKnobForCyclesKey("MARKET_SCAN_RUNNER_CONFIRM_CYCLES")?.defaultMs).toBe(1_200_000);
  });
});

describe("prism config show derived provenance for cycle windows", () => {
  const emptyBuilt = {
    dotEnv: new Map<string, string>(),
    toml: new Map<string, string>(),
    db: new Map<string, string>(),
    prismToml: new Map<string, string>(),
    preset: new Map<string, string>(),
    presetName: null,
  };

  it("reports derived source + inputs + formula when no explicit layer sets the cycles key", async () => {
    const rows = await buildShowRows(emptyBuilt, undefined, true);
    const row = rows.find((r) => r.key === "TRAILING_STOP_CONFIRM_CYCLES");
    expect(row?.source).toBe("derived");
    expect(row?.display).toBe("2");
    expect(row?.provenance?.resolved).toBe("derived");
    expect(row?.provenance?.derived).toMatchObject({
      rule: "cycle-window",
      formula: "durationMs == 0 ? 0 : max(2, ceil(durationMs / effectiveCycleMs))",
      inputs: {
        durationMs: 1_200_000,
        effectiveCycleMs: 600_000,
        scanIntervalMs: 600_000,
        durationSource: "default",
      },
      fallback: true,
    });
    expect(rows.find((r) => r.key === "OOR_GRACE_PERIOD_CYCLES")?.display).toBe("3");
    expect(rows.find((r) => r.key === "OOR_RECOVERY_LOOKBACK_CYCLES")?.display).toBe("10");
    expect(rows.find((r) => r.key === "MARKET_SCAN_RUNNER_CONFIRM_CYCLES")?.display).toBe("2");
  });

  it("derives from an explicit canonical MS key and scan cadence (fallback false)", async () => {
    const rows = await buildShowRows(
      {
        ...emptyBuilt,
        dotEnv: new Map([
          ["SCAN_INTERVAL_MS", "60000"],
          ["TRAILING_STOP_CONFIRM_MS", "600000"],
        ]),
      },
      "TRAILING_STOP_CONFIRM_CYCLES",
      true,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBe("derived");
    expect(rows[0]?.display).toBe("10");
    expect(rows[0]?.provenance?.derived).toMatchObject({
      rule: "cycle-window",
      inputs: {
        durationMs: 600_000,
        effectiveCycleMs: 60_000,
        scanIntervalMs: 60_000,
        durationSource: "ms-explicit",
      },
      fallback: false,
    });
  });

  it("explicit legacy *_CYCLES always outranks derivation", async () => {
    const rows = await buildShowRows(
      {
        ...emptyBuilt,
        dotEnv: new Map([["TRAILING_STOP_CONFIRM_CYCLES", "1"]]),
      },
      "TRAILING_STOP_CONFIRM_CYCLES",
      true,
    );
    expect(rows[0]?.source).toBe(".env");
    expect(rows[0]?.display).toBe("1");
    expect(rows[0]?.provenance?.resolved).toBe(".env");
    expect(rows[0]?.provenance?.derived).toBeNull();
  });
});
