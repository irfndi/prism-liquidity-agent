import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Database } from "bun:sqlite";
import fs from "fs";
import {
  dbConfigKey,
  DB_CONFIG_KEYS,
  findDbConfigSpec,
  parseDbConfigValue,
  readDbConfigOverrides,
  applyDbConfigOverrides,
  isKnownConfigField,
} from "../engine/db-config.js";
import { asOwner } from "./helpers.js";
import type { AppConfig } from "../engine/config-service.js";

/** AppConfig-shaped base carrying every DB-tunable declared field (so the typo guard sees a realistic resolved config). */
function baseConfig(): AppConfig {
  return asOwner<AppConfig>({
    minPoolTvlUsd: 50_000,
    volumeAuthThreshold: 0.7,
    minFeeIlRatio: 1.2,
    tvlDropExitPct: 0.3,
    maxPerPoolAllocationPct: 0.4,
    maxOpenPositions: 3,
    fallenAngelEnabled: false,
    fallenAngelMinTvlUsd: 50_000,
    fallenAngelMinDrawdownPct: 0.6,
    fallenAngelMaxDrawdownPct: 0.95,
    fallenAngelVolBaselineMin: 0.02,
    fallenAngelVolBaselineMax: 0.35,
    fallenAngelMaxRugcheckScore: 0.7,
    fallenAngelMinHolders: 300,
    fallenAngelMaxTop10HolderPct: 0.5,
    fallenAngelInvalidationStopPct: 0.25,
    fallenAngelMaxPositions: 2,
    minBinUtilization: 0.05,
    confidenceThreshold: 0.65,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
    paperPortfolioUsd: 10_000,
    maxPositionsPerPool: 2,
    scanIntervalMs: 600_000,
    alertsEnabled: true,
    alertCooldownMinutes: 120,
    alertFeeMilestoneUsd: 10,
    dustExitUsd: 5,
    trailingStopConfirmCycles: 2,
    volatilityExitStddev: 0.05,
    entryRangeHalfWidthBins: 0,
    maxRebalanceRangeBins: 50,
    oorCooldownMs: 14_400_000,
    oorGracePeriodCycles: 3,
    feeClaimIntervalMs: 3_600_000,
    minRebalanceIntervalMs: 3_600_000,
    idleRedeployEnabled: false,
    idleRedeployThresholdUsd: 500,
    idleRedeployMaxSizeUsd: 2_000,
    systemOneEnabled: false,
    systemOneProvider: "cloudflare-workers-ai",
    systemOneModel: "clef-2",
    systemOneTimeoutMs: 10_000,
    systemOneCacheTtlMs: 2_700_000,
    systemOneStressHalveEnabled: false,
    systemOneStressHalveThreshold: 0.35,
    agentProposalMode: "autonomous",
    agentProposalStaleMs: 1_800_000,
    agentProposalMaxQueueSize: 50,
    agentProposalMaxPositionSizePct: 0.4,
    agentProposalMinConfidence: 0.65,
  });
}

// Bun auto-loads `.env` into process.env, and this repo's own .env sets many of
// the same keys (e.g. MIN_POOL_TVL_USD). Clear every overridable key so the
// sidecar's precedence decisions are deterministic in tests.
beforeEach(() => {
  for (const spec of DB_CONFIG_KEYS) {
    vi.stubEnv(spec.envKey, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("db-config registry", () => {
  it("covers the market-scan and post-#157 tuning knobs (runtime-tunable)", () => {
    for (const envKey of [
      "MARKET_SCAN_ENABLED",
      "MARKET_SCAN_REFRESH_INTERVAL_MS",
      "MARKET_SCAN_UNIVERSE_PAGES",
      "MARKET_SCAN_MIN_TVL_USD",
      "MARKET_SCAN_MIN_FEE_APR",
      "MARKET_SCAN_TOP_K",
      "MARKET_SCAN_MAX_POOLS",
      "MARKET_SCAN_MAX_POOLS_PER_PAIR",
      "MARKET_SCAN_MIN_HOLDERS",
      "MARKET_SCAN_MIN_BIN_STEP",
      "MARKET_SCAN_MAX_BIN_STEP",
      "DUST_EXIT_USD",
      "TRAILING_STOP_CONFIRM_CYCLES",
      "VOLATILITY_EXIT_STDDEV",
      "ENTRY_RANGE_HALF_WIDTH_BINS",
      "MAX_REBALANCE_RANGE_BINS",
      "OOR_COOLDOWN_MS",
      "OOR_GRACE_PERIOD_CYCLES",
      "FEE_CLAIM_INTERVAL_MS",
      "MIN_REBALANCE_INTERVAL_MS",
      "IDLE_REDEPLOY_ENABLED",
      "IDLE_REDEPLOY_THRESHOLD_USD",
      "IDLE_REDEPLOY_MAX_SIZE_USD",
    ]) {
      expect(findDbConfigSpec(envKey), `${envKey} must be DB-overridable`).toBeDefined();
    }
  });

  it("applies a market-scan override onto the config (env unset)", () => {
    const base = baseConfig();
    const overridden = applyDbConfigOverrides(
      base,
      new Map([[dbConfigKey("MARKET_SCAN_ENABLED"), "true"]]),
    );
    expect(overridden.marketScanEnabled).toBe(true);
  });

  it("clamps market-scan values to their bounds", () => {
    expect(parseDbConfigValue(findDbConfigSpec("MARKET_SCAN_TOP_K")!, "999")).toBe(200);
    expect(parseDbConfigValue(findDbConfigSpec("MARKET_SCAN_MAX_POOLS_PER_PAIR")!, "999")).toBe(
      200,
    );
    expect(parseDbConfigValue(findDbConfigSpec("MARKET_SCAN_MAX_POOLS_PER_PAIR")!, "-1")).toBe(0);
    expect(parseDbConfigValue(findDbConfigSpec("MARKET_SCAN_REFRESH_INTERVAL_MS")!, "1000")).toBe(
      60_000,
    );
    expect(parseDbConfigValue(findDbConfigSpec("MARKET_SCAN_MIN_BIN_STEP")!, "500")).toBe(100);
    expect(parseDbConfigValue(findDbConfigSpec("MARKET_SCAN_MIN_BIN_STEP")!, "-5")).toBe(0);
    expect(parseDbConfigValue(findDbConfigSpec("MARKET_SCAN_MAX_BIN_STEP")!, "9999")).toBe(2000);
    expect(parseDbConfigValue(findDbConfigSpec("MARKET_SCAN_MAX_BIN_STEP")!, "0")).toBe(1);
  });

  it("guards spec fields against typos (declared, forward-ref, unknown)", () => {
    const base = baseConfig();
    expect(isKnownConfigField("minPoolTvlUsd", base)).toBe(true);
    expect(isKnownConfigField("marketScanEnabled", base)).toBe(true);
    expect(isKnownConfigField("marketScanMinBinStep", base)).toBe(true);
    expect(isKnownConfigField("minPoolTvlUsdX", base)).toBe(false);
  });

  it("normalizes an inverted bin-step range from DB rows", () => {
    const overridden = applyDbConfigOverrides(
      baseConfig(),
      new Map([
        [dbConfigKey("MARKET_SCAN_MIN_BIN_STEP"), "100"],
        [dbConfigKey("MARKET_SCAN_MAX_BIN_STEP"), "1"],
      ]),
    );
    const cfg = overridden;
    expect(cfg.marketScanMinBinStep).toBe(100);
    expect(cfg.marketScanMaxBinStep).toBe(100);
  });

  it("normalizes an inverted bin-step range from env vars (env wins)", () => {
    vi.stubEnv("MARKET_SCAN_MIN_BIN_STEP", "100");
    vi.stubEnv("MARKET_SCAN_MAX_BIN_STEP", "1");
    const overridden = applyDbConfigOverrides(baseConfig(), new Map());
    const cfg = overridden;
    expect(cfg.marketScanMinBinStep).toBe(100);
    expect(cfg.marketScanMaxBinStep).toBe(100);
  });

  it("normalizes with the caller's reload env instead of the boot process env", () => {
    // A reload passes its rebuilt layers: inverted DB rows must not normalize
    // (and silently overwrite) the reloaded MIN=2/MAX=200 pair.
    const base = asOwner<AppConfig>({
      ...baseConfig(),
      marketScanMinBinStep: 2,
      marketScanMaxBinStep: 200,
    });
    const overridden = applyDbConfigOverrides(
      base,
      new Map([
        [dbConfigKey("MARKET_SCAN_MIN_BIN_STEP"), "100"],
        [dbConfigKey("MARKET_SCAN_MAX_BIN_STEP"), "1"],
      ]),
      undefined,
      { MARKET_SCAN_MIN_BIN_STEP: "2", MARKET_SCAN_MAX_BIN_STEP: "200" },
    );
    const cfg = overridden;
    expect(cfg.marketScanMinBinStep).toBe(2);
    expect(cfg.marketScanMaxBinStep).toBe(200);
  });

  it("rejects edits to non-allowlisted values (secrets cannot be stored)", () => {
    for (const spec of DB_CONFIG_KEYS) {
      expect(["WALLET_PRIVATE_KEY", "HELIUS_API_KEY", "SOLANA_RPC_URL"]).not.toContain(spec.envKey);
    }
  });
});

describe("parseDbConfigValue", () => {
  it("parses booleans", () => {
    const spec = { envKey: "X", kind: "boolean", field: "fallenAngelEnabled" } as const;
    expect(parseDbConfigValue(spec, "true")).toBe(true);
    expect(parseDbConfigValue(spec, "1")).toBe(true);
    expect(parseDbConfigValue(spec, "false")).toBe(false);
    expect(parseDbConfigValue(spec, "0")).toBe(false);
    expect(parseDbConfigValue(spec, "maybe")).toBeNull();
  });

  it("rejects a negative System One daily budget but keeps explicit 0 unlimited", () => {
    const spec = findDbConfigSpec("SYSTEMONE_DAILY_BUDGET_USD");
    if (spec === undefined) throw new Error("SYSTEMONE_DAILY_BUDGET_USD spec missing");
    expect(parseDbConfigValue(spec, "-1")).toBeNull();
    expect(parseDbConfigValue(spec, "0")).toBe(0);
    expect(parseDbConfigValue(spec, "5")).toBe(5);
    expect(parseDbConfigValue(spec, "99999")).toBe(1_000);
  });

  it("parses numbers and clamps to bounds", () => {
    const num = { envKey: "X", kind: "number", field: "minPoolTvlUsd", min: 0 } as const;
    expect(parseDbConfigValue(num, "25000")).toBe(25_000);
    const pct = {
      envKey: "X",
      kind: "number",
      field: "volumeAuthThreshold",
      min: 0,
      max: 1,
    } as const;
    // clamp below min
    expect(parseDbConfigValue(pct, "-2")).toBe(0);
    // clamp above max
    expect(parseDbConfigValue(pct, "5")).toBe(1);
    // non-finite
    expect(parseDbConfigValue(num, "abc")).toBeNull();
    // empty
    expect(parseDbConfigValue(num, "  ")).toBeNull();
  });

  it("parses enum kinds against the allowed values only", () => {
    const mode = {
      envKey: "AGENT_PROPOSAL_MODE",
      kind: "enum",
      field: "agentProposalMode",
      values: ["autonomous", "supervised"],
    } as const;
    expect(parseDbConfigValue(mode, "supervised")).toBe("supervised");
    expect(parseDbConfigValue(mode, "autonomous")).toBe("autonomous");
    expect(parseDbConfigValue(mode, "veto")).toBeNull();
    expect(parseDbConfigValue(mode, "full")).toBeNull();
  });

  it("registers the System One + proposal knobs (credentials stay out)", () => {
    expect(findDbConfigSpec("SYSTEMONE_ENABLED")?.field).toBe("systemOneEnabled");
    expect(findDbConfigSpec("SYSTEMONE_CACHE_TTL_MS")?.field).toBe("systemOneCacheTtlMs");
    expect(findDbConfigSpec("SYSTEMONE_STRESS_HALVE_THRESHOLD")?.field).toBe(
      "systemOneStressHalveThreshold",
    );
    expect(findDbConfigSpec("AGENT_PROPOSAL_MODE")?.kind).toBe("enum");
    expect(findDbConfigSpec("CLOUDFLARE_API_TOKEN")).toBeUndefined();
    expect(findDbConfigSpec("CLOUDFLARE_ACCOUNT_ID")).toBeUndefined();
  });

  it("applies System One + proposal-mode DB overrides", () => {
    const base = baseConfig();
    const applied = applyDbConfigOverrides(
      base,
      new Map([
        [dbConfigKey("SYSTEMONE_ENABLED"), "true"],
        [dbConfigKey("SYSTEMONE_CACHE_TTL_MS"), "60000"],
        [dbConfigKey("AGENT_PROPOSAL_MODE"), "supervised"],
        [dbConfigKey("AGENT_PROPOSAL_STALE_MS"), "600000"],
      ]),
    );
    expect(applied.systemOneEnabled).toBe(true);
    expect(applied.systemOneCacheTtlMs).toBe(60_000);
    expect(applied.agentProposalMode).toBe("supervised");
    expect(applied.agentProposalStaleMs).toBe(600_000);
  });

  it("resolves the provider-default model after a DB provider override", () => {
    const base = baseConfig();
    const applied = applyDbConfigOverrides(
      base,
      new Map([[dbConfigKey("SYSTEMONE_PROVIDER"), "gemini-decisions"]]),
    );
    expect(applied.systemOneProvider).toBe("gemini-decisions");
    expect(applied.systemOneModel).toBe("gemini-decision-2");

    const explicitBase = { ...baseConfig(), systemOneModel: "custom-model" };
    const explicitApplied = applyDbConfigOverrides(
      explicitBase,
      new Map([[dbConfigKey("SYSTEMONE_PROVIDER"), "gemini-decisions"]]),
    );
    expect(explicitApplied.systemOneModel).toBe("custom-model");

    const dbModelApplied = applyDbConfigOverrides(
      base,
      new Map([
        [dbConfigKey("SYSTEMONE_PROVIDER"), "gemini-decisions"],
        [dbConfigKey("SYSTEMONE_MODEL"), "custom-db-model"],
      ]),
    );
    expect(dbModelApplied.systemOneModel).toBe("custom-db-model");
  });

  it("keeps an explicit model from the effective reload environment", () => {
    const base = baseConfig();
    const explicit = applyDbConfigOverrides(
      base,
      new Map([[dbConfigKey("SYSTEMONE_PROVIDER"), "gemini-decisions"]]),
      undefined,
      { SYSTEMONE_MODEL: "clef-2" },
    );
    // The reconstructed reload env names the model explicitly, so it is not
    // the implicit Cloudflare default and must survive the provider switch.
    expect(explicit.systemOneProvider).toBe("gemini-decisions");
    expect(explicit.systemOneModel).toBe("clef-2");

    const implicit = applyDbConfigOverrides(
      base,
      new Map([[dbConfigKey("SYSTEMONE_PROVIDER"), "gemini-decisions"]]),
      undefined,
      {},
    );
    expect(implicit.systemOneModel).toBe("gemini-decision-2");
  });
});

describe("readDbConfigOverrides + applyDbConfigOverrides", () => {
  it("reads persisted rows from the metadata table", () => {
    const path = "/tmp/prism-db-config-test.sqlite";
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      fs.rmSync(`${path}${suffix}`, { force: true });
    }
    const fileDb = new Database(path);
    fileDb.exec(
      "CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
    );
    fileDb.run("INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)", [
      "config.MIN_POOL_TVL_USD",
      "12345",
      Date.now(),
    ]);
    fileDb.run("INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)", [
      "other.key",
      "junk",
      Date.now(),
    ]);
    fileDb.close();

    const map = readDbConfigOverrides(path);
    expect(map.get("config.MIN_POOL_TVL_USD")).toBe("12345");
    expect(map.get("other.key")).toBeUndefined();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      fs.rmSync(`${path}${suffix}`, { force: true });
    }
  });

  it("returns empty map for missing DB (fail-open)", () => {
    expect(readDbConfigOverrides("/nonexistent/nope.sqlite").size).toBe(0);
  });

  it("returns empty map when the DB predates the metadata table", () => {
    const path = "/tmp/prism-db-config-predate.sqlite";
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      fs.rmSync(`${path}${suffix}`, { force: true });
    }
    const db = new Database(path);
    db.exec("CREATE TABLE other_table (id INTEGER PRIMARY KEY)");
    db.close();
    expect(readDbConfigOverrides(path).size).toBe(0);
    fs.rmSync(path, { force: true });
  });

  it("applies DB overrides for keys whose env var is unset", () => {
    const base = baseConfig();
    const overrides = new Map([
      [dbConfigKey("MIN_POOL_TVL_USD"), "12345"],
      [dbConfigKey("FALLEN_ANGEL_ENABLED"), "true"],
    ]);
    const applied = applyDbConfigOverrides(base, overrides);
    expect(applied.minPoolTvlUsd).toBe(12_345);
    expect(applied.fallenAngelEnabled).toBe(true);
    // untouched key keeps its value
    expect(applied.volumeAuthThreshold).toBe(0.7);
  });

  it("env var beats the DB row", () => {
    vi.stubEnv("MIN_POOL_TVL_USD", "999999");
    const base = baseConfig();
    const overrides = new Map([[dbConfigKey("MIN_POOL_TVL_USD"), "12345"]]);
    const applied = applyDbConfigOverrides(base, overrides);
    // DB row ignored (env present); the env value itself is applied by
    // loadConfig, NOT by this sidecar layer.
    expect(applied.minPoolTvlUsd).toBe(50_000);
  });

  it("skips malformed rows instead of crashing", () => {
    const base = baseConfig();
    const overrides = new Map([[dbConfigKey("FALLEN_ANGEL_ENABLED"), "definitely"]]);
    const applied = applyDbConfigOverrides(base, overrides);
    expect(applied.fallenAngelEnabled).toBe(false);
    expect(applied.minPoolTvlUsd).toBe(50_000);
  });

  it("does not mutate the base object", () => {
    const base = baseConfig();
    const overrides = new Map([[dbConfigKey("MIN_POOL_TVL_USD"), "12345"]]);
    const applied = applyDbConfigOverrides(base, overrides);
    expect(base.minPoolTvlUsd).toBe(50_000);
    expect(applied.minPoolTvlUsd).toBe(12_345);
    expect(applied).not.toBe(base);
  });
});
