import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findRetiredConfigTomlKeys,
  findUnknownConfigTomlKeys,
  parseConfigTomlText,
} from "../engine/config-toml.js";
import {
  DIRECT_ENV_READ_CONFIG_KEYS,
  isEnvOnlyConfigKey,
  isRetiredConfigKey,
  KNOWN_CONFIG_KEYS,
} from "../engine/config/fields.js";
import { LEGACY_CONFIG_KEY_MAP } from "../engine/config/parse.js";
import {
  ConfigLive,
  ConfigService,
  clearConfigWarnings,
  configWarnings,
} from "../engine/config-service.js";

const ROOT = process.cwd();
const PROFILE_DIR = join(ROOT, "profiles");

const RETIRED_KEYS = [
  "BIDASK_FLIP_COOLDOWN_MS",
  "BIDASK_FLIP_ENABLED",
  "BIDASK_FLIP_GAP_BINS",
  "BIDASK_FLIP_HALF_WIDTH_BINS",
  "BIDASK_FLIP_MAX_DRAWDOWN_24H_PCT",
  "BIDASK_FLIP_MIN_FEE_DENSITY",
  "IDLE_REDEPLOY_ENABLED",
  "IDLE_REDEPLOY_MAX_SIZE_PCT",
  "IDLE_REDEPLOY_MAX_SIZE_USD",
  "IDLE_REDEPLOY_THRESHOLD_USD",
  "MARKET_SCAN_MIN_TOKEN_MCAP_USD",
  "MARKET_SCAN_RUNNER_CONFIRM_CYCLES",
  "OOR_GRACE_PERIOD_CYCLES",
  "OOR_RECOVERY_LOOKBACK_CYCLES",
  "PYTH_API_KEY",
  "PYTH_BASE_URL",
  "PYTH_ENABLED",
  "PYTH_MAX_STALENESS_MS",
  "SUPPORT_RANGE_ATH_EXTREME_PROXIMITY",
  "SUPPORT_RANGE_DEFAULT_LOWER_PCT",
  "SUPPORT_RANGE_ENABLED",
  "SUPPORT_RANGE_EXTENDED_LOWER_PCT",
  "SUPPORT_RANGE_INVALIDATION_STOP_PCT",
  "SUPPORT_RANGE_MAX_HOLD_MS",
  "SUPPORT_RANGE_UPPER_PCT",
  "TRAILING_STOP_CONFIRM_CYCLES",
  "VOLATILITY_EXIT_STDDEV",
];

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

describe("config surface diet compatibility contract", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    clearConfigWarnings();
  });

  it("keeps every retired key off the known surface", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    for (const key of RETIRED_KEYS) {
      expect(isRetiredConfigKey(key), key).toBe(true);
      expect(known.has(key), key).toBe(false);
    }
  });

  it("keeps every shipped profile loadable with only known keys", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    const profiles = readdirSync(PROFILE_DIR).filter((name) => name.endsWith(".toml"));
    expect(profiles.length).toBeGreaterThan(0);
    for (const name of profiles) {
      const layer = parseConfigTomlText(readFileSync(join(PROFILE_DIR, name), "utf8"));
      expect(layer.parseError).toBeNull();
      expect(layer.warnings, `${name} parser warnings`).toEqual([]);
      const unknown = findUnknownConfigTomlKeys(layer.values);
      expect(unknown, `${name} has unknown keys`).toEqual([]);
      const retired = findRetiredConfigTomlKeys(layer.values);
      expect(retired, `${name} carries retired keys`).toEqual([]);
      for (const key of layer.values.keys()) {
        expect(known.has(key), `${name}: ${key}`).toBe(true);
      }
    }
  });

  it("reports a retired key as retired, not unknown, and never as a typo", () => {
    const retiredKeys = new Map([...RETIRED_KEYS].map((key) => [key, "true"]));
    expect(findUnknownConfigTomlKeys(retiredKeys)).toEqual([]);
    expect(findRetiredConfigTomlKeys(retiredKeys)).toEqual([...RETIRED_KEYS].sort());
  });

  it("loads the retired phase-4 aliases safely and ignores them", async () => {
    // Live prism-new carried VOLATILITY_EXIT_STDDEV=8 and
    // MARKET_SCAN_RUNNER_CONFIRM_CYCLES=2 at a 300s cadence when this landed.
    // A stale pin must never crash startup or override the canonical
    // derivation.
    vi.stubEnv("SCAN_INTERVAL_MS", "300000");
    vi.stubEnv("VOLATILITY_EXIT_STDDEV", "8");
    vi.stubEnv("MARKET_SCAN_RUNNER_CONFIRM_CYCLES", "2");
    vi.stubEnv("OOR_GRACE_PERIOD_CYCLES", "0");
    vi.stubEnv("OOR_RECOVERY_LOOKBACK_CYCLES", "4");
    vi.stubEnv("TRAILING_STOP_CONFIRM_CYCLES", "1");
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MCAP_USD", "1000000");
    vi.stubEnv("MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD", undefined);
    const cfg = await loadConfig();
    expect(cfg.marketScanRunnerConfirmMs).toBe(1_200_000);
    expect(cfg.marketScanRunnerConfirmCycles).toBe(4); // 20 min / 5 min cadence
    expect(cfg.oorGracePeriodMs).toBe(1_800_000);
    expect(cfg.oorRecoveryLookbackMs).toBe(6_000_000);
    expect(cfg.trailingStopConfirmMs).toBe(1_200_000);
    expect(cfg.volatilityExitPriceBps).toBe(500);
    expect(cfg.marketScanMinTokenMarketCapUsd).toBe(0);
    expect("volatilityExitStddev" in cfg).toBe(false);
    expect(configWarnings.some((w) => w.name === "VOLATILITY_EXIT_STDDEV")).toBe(false);
  });

  it("leaves migration-only JEV_* aliases unknown at runtime but migratable", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    for (const alias of [
      "JEV_ENABLED",
      "JEV_TIMEOUT_MS",
      "JEV_STRESS_HALVE_ENABLED",
      "JEV_STRESS_HALVE_THRESHOLD",
    ]) {
      expect(known.has(alias), alias).toBe(false);
      expect(isRetiredConfigKey(alias), alias).toBe(false);
      expect(LEGACY_CONFIG_KEY_MAP[alias], alias).toBeDefined();
      expect(findUnknownConfigTomlKeys(new Map([[alias, "true"]])), alias).toEqual([
        { key: alias },
      ]);
    }
  });

  it("keeps every legacy migration alias pointing at a known key", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    for (const [alias, target] of Object.entries(LEGACY_CONFIG_KEY_MAP)) {
      expect(known.has(target), `${alias} -> ${target}`).toBe(true);
    }
  });

  it("registers the direct-env-read keys as known env-only non-retired keys", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    const expected = [
      "BASE_RPC_URL",
      "BSC_RPC_URL",
      "EVM_PRIVATE_KEY",
      "PRISM_AUDIT_LOG_MAX_FILES",
      "PRISM_AUDIT_LOG_MAX_MB",
      "PRISM_CONFIG_DIR",
      "PRISM_DATA_DIR",
      "PRISM_VEC0_PATH",
    ];
    expect([...DIRECT_ENV_READ_CONFIG_KEYS.keys()].sort()).toEqual(expected);
    for (const key of expected) {
      expect(known.has(key), key).toBe(true);
      expect(isEnvOnlyConfigKey(key), key).toBe(true);
      expect(isRetiredConfigKey(key), key).toBe(false);
    }
  });

  it("keeps the direct-env-read keys off the layered AppConfig (no phantom value)", async () => {
    vi.stubEnv("BASE_RPC_URL", "https://base-rpc.example.invalid");
    vi.stubEnv("BSC_RPC_URL", "https://bsc-rpc.example.invalid");
    vi.stubEnv("EVM_PRIVATE_KEY", `0x${"11".repeat(32)}`);
    vi.stubEnv("PRISM_AUDIT_LOG_MAX_FILES", "4");
    vi.stubEnv("PRISM_AUDIT_LOG_MAX_MB", "8");
    const cfg = await loadConfig();
    for (const field of [
      "baseRpcUrl",
      "bscRpcUrl",
      "evmPrivateKey",
      "prismAuditLogMaxFiles",
      "prismAuditLogMaxMb",
      "prismVec0Path",
    ]) {
      expect(field in cfg, field).toBe(false);
    }
  });

  it("keeps DEAD_CAT_BOUNCE_GUARD_ENABLED layered (a config.toml false must not be dropped)", async () => {
    // Regression (CodeRabbit): as an env-only direct read, a config.toml
    // `DEAD_CAT_BOUNCE_GUARD_ENABLED = false` was discarded and the guard
    // silently re-enabled. It is a layered AppConfig field like
    // EVM_SHADOW_PAPER_ENABLED, so the loader owns precedence.
    expect(DIRECT_ENV_READ_CONFIG_KEYS.has("DEAD_CAT_BOUNCE_GUARD_ENABLED")).toBe(false);
    expect(isEnvOnlyConfigKey("DEAD_CAT_BOUNCE_GUARD_ENABLED")).toBe(false);
    expect(KNOWN_CONFIG_KEYS).toContain("DEAD_CAT_BOUNCE_GUARD_ENABLED");
    const defaults = await loadConfig();
    expect(defaults.deadCatBounceGuardEnabled).toBe(true);
    vi.stubEnv("DEAD_CAT_BOUNCE_GUARD_ENABLED", "false");
    const disabled = await loadConfig();
    expect(disabled.deadCatBounceGuardEnabled).toBe(false);
  });

  it("keeps EVM_SHADOW_PAPER_ENABLED wired through the layered config, not direct env", async () => {
    expect(DIRECT_ENV_READ_CONFIG_KEYS.has("EVM_SHADOW_PAPER_ENABLED")).toBe(false);
    vi.stubEnv("EVM_SHADOW_PAPER_ENABLED", "false");
    const cfg = await loadConfig();
    expect(cfg.evmShadowPaperEnabled).toBe(false);
  });
});
