/**
 * Issue #888 Phase 3 (D7): shared venue paper-book config parser + structured
 * `prism.toml` `[venues.<id>]` support, Tier-0 preset promotion, and the EURC
 * default stablecoin allowlist entry.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEnvFileQuiet } from "../engine/load-env.js";
import { resolveConfigKeySource } from "../engine/config-toml.js";
import {
  applyPrismTomlLayer,
  loadPrismTomlLayer,
  serializeTier0Toml,
} from "../engine/config/prism-toml.js";
import {
  expandTier0Preset,
  parseTier0TomlText,
  resolveTier0EnvKey,
  tier0TomlKeyForEnvKey,
  TIER0_ENV_KEYS,
} from "../engine/config/tier0.js";
import { TIER0_PRESET_NAMES } from "../engine/config/presets.js";
import { VENUE_CONFIG_FIELDS } from "../engine/config/sections/venue-paper-shared.js";
import {
  ConfigService,
  ConfigLive,
  clearConfigWarnings,
  reloadConfigSnapshotStrict,
} from "../engine/config-service.js";
import { EURC_MINT } from "../engine/depeg-liquidity-detector.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const PYUSD_MINT = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo";

const tempDirs: string[] = [];

function mkdtemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o600 });
}

afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigWarnings();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function loadStrictConfig(env: Record<string, string | undefined>) {
  return Effect.runPromise(
    reloadConfigSnapshotStrict(env).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
      ),
    ),
  );
}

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

function mutableEnv(): Record<string, string | undefined> {
  return {};
}

const VENUE_FLAT_ENV = {
  RAYDIUM_RADAR_ENABLED: "true",
  RAYDIUM_RADAR_REFRESH_INTERVAL_MS: "120000",
  RAYDIUM_RADAR_TOP_K: "12",
  RAYDIUM_PAPER_ENABLED: "true",
  RAYDIUM_PAPER_PORTFOLIO_USD: "2500",
  RAYDIUM_PAPER_ENTRY_SIZE_USD: "75",
  RAYDIUM_PAPER_MAX_OPEN_POSITIONS: "4",
  RAYDIUM_PAPER_TOP_K: "11",
  RAYDIUM_PAPER_REFRESH_INTERVAL_MS: "45000",
  RAYDIUM_PAPER_MIN_TVL_USD: "15000",
  RAYDIUM_PAPER_MIN_FEE_APR_PCT: "40",
  RAYDIUM_PAPER_MIN_POOL_AGE_HOURS: "18",
  RAYDIUM_PAPER_RANGE_HALF_WIDTH_PCT: "0.12",
  RAYDIUM_PAPER_TAKE_PROFIT_PCT: "0.08",
  RAYDIUM_PAPER_STOP_LOSS_PCT: "0.11",
  RAYDIUM_PAPER_MAX_HOLD_HOURS: "8",
  ORCA_PAPER_ENABLED: "true",
  ORCA_PAPER_PORTFOLIO_USD: "3000",
  ORCA_PAPER_ENTRY_SIZE_USD: "80",
  ORCA_PAPER_MAX_OPEN_POSITIONS: "5",
  ORCA_PAPER_TOP_K: "13",
  ORCA_PAPER_REFRESH_INTERVAL_MS: "50000",
  ORCA_PAPER_MIN_TVL_USD: "16000",
  ORCA_PAPER_MIN_FEE_APR_PCT: "45",
  ORCA_PAPER_MIN_POOL_AGE_HOURS: "19",
  ORCA_PAPER_RANGE_HALF_WIDTH_PCT: "0.13",
  ORCA_PAPER_TAKE_PROFIT_PCT: "0.09",
  ORCA_PAPER_STOP_LOSS_PCT: "0.12",
  ORCA_PAPER_MAX_HOLD_HOURS: "9",
  ORCA_PAPER_POOLS: `${SOL_MINT},${USDC_MINT}`,
  DLMM_PRO_PAPER_ENABLED: "true",
  DLMM_PRO_PAPER_PORTFOLIO_USD: "3500",
  DLMM_PRO_PAPER_ENTRY_SIZE_USD: "85",
  DLMM_PRO_PAPER_MAX_OPEN_POSITIONS: "6",
  DLMM_PRO_PAPER_TOP_K: "14",
  DLMM_PRO_PAPER_REFRESH_INTERVAL_MS: "55000",
  DLMM_PRO_PAPER_MIN_TVL_USD: "17000",
  DLMM_PRO_PAPER_MIN_FEE_APR_PCT: "46",
  DLMM_PRO_PAPER_MIN_POOL_AGE_HOURS: "20",
  DLMM_PRO_PAPER_HOLD_HORIZON_HOURS: "10",
  DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT: "0.14",
  DLMM_PRO_PAPER_TAKE_PROFIT_PCT: "0.07",
  DLMM_PRO_PAPER_STOP_LOSS_PCT: "0.13",
  DLMM_PRO_PAPER_MAX_HOLD_HOURS: "10",
  DLMM_PRO_PAPER_POOLS: USDT_MINT,
} satisfies Record<string, string>;

const VENUE_TOML_TEXT = `schema_version = 1
preset = "balanced"

[venues.raydium]
radar_enabled = true
radar_refresh_interval_ms = 120000
radar_top_k = 12
paper_enabled = true
paper_portfolio_usd = 2500
paper_entry_size_usd = 75
paper_max_open_positions = 4
paper_top_k = 11
paper_refresh_interval_ms = 45000
paper_min_tvl_usd = 15000
paper_min_fee_apr_pct = 40
paper_min_pool_age_hours = 18
paper_range_half_width_pct = 0.12
paper_take_profit_pct = 0.08
paper_stop_loss_pct = 0.11
paper_max_hold_hours = 8

[venues.orca]
paper_enabled = true
paper_portfolio_usd = 3000
paper_entry_size_usd = 80
paper_max_open_positions = 5
paper_top_k = 13
paper_refresh_interval_ms = 50000
paper_min_tvl_usd = 16000
paper_min_fee_apr_pct = 45
paper_min_pool_age_hours = 19
paper_range_half_width_pct = 0.13
paper_take_profit_pct = 0.09
paper_stop_loss_pct = 0.12
paper_max_hold_hours = 9
paper_pools = ["${SOL_MINT}", "${USDC_MINT}"]

[venues.dlmm_pro]
paper_enabled = true
paper_portfolio_usd = 3500
paper_entry_size_usd = 85
paper_max_open_positions = 6
paper_top_k = 14
paper_refresh_interval_ms = 55000
paper_min_tvl_usd = 17000
paper_min_fee_apr_pct = 46
paper_min_pool_age_hours = 20
paper_hold_horizon_hours = 10
paper_range_half_width_pct = 0.14
paper_take_profit_pct = 0.07
paper_stop_loss_pct = 0.13
paper_max_hold_hours = 10
paper_pools = "${USDT_MINT}"
`;

function venueFields(config: Awaited<ReturnType<typeof loadStrictConfig>>) {
  return {
    raydiumRadarEnabled: config.raydiumRadarEnabled,
    raydiumRadarRefreshIntervalMs: config.raydiumRadarRefreshIntervalMs,
    raydiumRadarTopK: config.raydiumRadarTopK,
    raydiumPaperEnabled: config.raydiumPaperEnabled,
    raydiumPaperPortfolioUsd: config.raydiumPaperPortfolioUsd,
    raydiumPaperEntrySizeUsd: config.raydiumPaperEntrySizeUsd,
    raydiumPaperMaxOpenPositions: config.raydiumPaperMaxOpenPositions,
    raydiumPaperTopK: config.raydiumPaperTopK,
    raydiumPaperRefreshIntervalMs: config.raydiumPaperRefreshIntervalMs,
    raydiumPaperMinTvlUsd: config.raydiumPaperMinTvlUsd,
    raydiumPaperMinFeeAprPct: config.raydiumPaperMinFeeAprPct,
    raydiumPaperMinPoolAgeHours: config.raydiumPaperMinPoolAgeHours,
    raydiumPaperRangeHalfWidthPct: config.raydiumPaperRangeHalfWidthPct,
    raydiumPaperTakeProfitPct: config.raydiumPaperTakeProfitPct,
    raydiumPaperStopLossPct: config.raydiumPaperStopLossPct,
    raydiumPaperMaxHoldHours: config.raydiumPaperMaxHoldHours,
    orcaPaperEnabled: config.orcaPaperEnabled,
    orcaPaperPortfolioUsd: config.orcaPaperPortfolioUsd,
    orcaPaperEntrySizeUsd: config.orcaPaperEntrySizeUsd,
    orcaPaperMaxOpenPositions: config.orcaPaperMaxOpenPositions,
    orcaPaperTopK: config.orcaPaperTopK,
    orcaPaperRefreshIntervalMs: config.orcaPaperRefreshIntervalMs,
    orcaPaperMinTvlUsd: config.orcaPaperMinTvlUsd,
    orcaPaperMinFeeAprPct: config.orcaPaperMinFeeAprPct,
    orcaPaperMinPoolAgeHours: config.orcaPaperMinPoolAgeHours,
    orcaPaperRangeHalfWidthPct: config.orcaPaperRangeHalfWidthPct,
    orcaPaperTakeProfitPct: config.orcaPaperTakeProfitPct,
    orcaPaperStopLossPct: config.orcaPaperStopLossPct,
    orcaPaperMaxHoldHours: config.orcaPaperMaxHoldHours,
    orcaPaperPools: config.orcaPaperPools,
    dlmmProPaperEnabled: config.dlmmProPaperEnabled,
    dlmmProPaperPortfolioUsd: config.dlmmProPaperPortfolioUsd,
    dlmmProPaperEntrySizeUsd: config.dlmmProPaperEntrySizeUsd,
    dlmmProPaperMaxOpenPositions: config.dlmmProPaperMaxOpenPositions,
    dlmmProPaperTopK: config.dlmmProPaperTopK,
    dlmmProPaperRefreshIntervalMs: config.dlmmProPaperRefreshIntervalMs,
    dlmmProPaperMinTvlUsd: config.dlmmProPaperMinTvlUsd,
    dlmmProPaperMinFeeAprPct: config.dlmmProPaperMinFeeAprPct,
    dlmmProPaperMinPoolAgeHours: config.dlmmProPaperMinPoolAgeHours,
    dlmmProPaperHoldHorizonHours: config.dlmmProPaperHoldHorizonHours,
    dlmmProPaperRangeHalfWidthPct: config.dlmmProPaperRangeHalfWidthPct,
    dlmmProPaperTakeProfitPct: config.dlmmProPaperTakeProfitPct,
    dlmmProPaperStopLossPct: config.dlmmProPaperStopLossPct,
    dlmmProPaperMaxHoldHours: config.dlmmProPaperMaxHoldHours,
    dlmmProPaperPools: config.dlmmProPaperPools,
  };
}

describe("venue paper-book config consolidation (D7)", () => {
  it("keeps flat env parsing backward compatible across all three venues", async () => {
    const config = await loadStrictConfig(VENUE_FLAT_ENV);
    expect(venueFields(config)).toEqual({
      raydiumRadarEnabled: true,
      raydiumRadarRefreshIntervalMs: 120_000,
      raydiumRadarTopK: 12,
      raydiumPaperEnabled: true,
      raydiumPaperPortfolioUsd: 2500,
      raydiumPaperEntrySizeUsd: 75,
      raydiumPaperMaxOpenPositions: 4,
      raydiumPaperTopK: 11,
      raydiumPaperRefreshIntervalMs: 45_000,
      raydiumPaperMinTvlUsd: 15_000,
      raydiumPaperMinFeeAprPct: 40,
      raydiumPaperMinPoolAgeHours: 18,
      raydiumPaperRangeHalfWidthPct: 0.12,
      raydiumPaperTakeProfitPct: 0.08,
      raydiumPaperStopLossPct: 0.11,
      raydiumPaperMaxHoldHours: 8,
      orcaPaperEnabled: true,
      orcaPaperPortfolioUsd: 3000,
      orcaPaperEntrySizeUsd: 80,
      orcaPaperMaxOpenPositions: 5,
      orcaPaperTopK: 13,
      orcaPaperRefreshIntervalMs: 50_000,
      orcaPaperMinTvlUsd: 16_000,
      orcaPaperMinFeeAprPct: 45,
      orcaPaperMinPoolAgeHours: 19,
      orcaPaperRangeHalfWidthPct: 0.13,
      orcaPaperTakeProfitPct: 0.09,
      orcaPaperStopLossPct: 0.12,
      orcaPaperMaxHoldHours: 9,
      orcaPaperPools: [SOL_MINT, USDC_MINT],
      dlmmProPaperEnabled: true,
      dlmmProPaperPortfolioUsd: 3500,
      dlmmProPaperEntrySizeUsd: 85,
      dlmmProPaperMaxOpenPositions: 6,
      dlmmProPaperTopK: 14,
      dlmmProPaperRefreshIntervalMs: 55_000,
      dlmmProPaperMinTvlUsd: 17_000,
      dlmmProPaperMinFeeAprPct: 46,
      dlmmProPaperMinPoolAgeHours: 20,
      dlmmProPaperHoldHorizonHours: 10,
      dlmmProPaperRangeHalfWidthPct: 0.14,
      dlmmProPaperTakeProfitPct: 0.07,
      dlmmProPaperStopLossPct: 0.13,
      dlmmProPaperMaxHoldHours: 10,
      dlmmProPaperPools: [USDT_MINT],
    });
  });

  it("parses the DLMM Pro paper fast-trade/launch filter knobs and sub-hour max hold", async () => {
    const config = await loadStrictConfig({
      DLMM_PRO_PAPER_ENABLED: "true",
      DLMM_PRO_PAPER_MAX_POOL_AGE_HOURS: "3",
      DLMM_PRO_PAPER_SOL_QUOTE_ONLY: "true",
      DLMM_PRO_PAPER_MIN_VOLUME_30M_USD: "25000",
      DLMM_PRO_PAPER_MIN_FEE_TVL_30M_PCT: "4.5",
      DLMM_PRO_PAPER_MIN_FEE_TVL_1H_PCT: "3.5",
      DLMM_PRO_PAPER_MIN_BASE_FEE_PCT: "2",
      DLMM_PRO_PAPER_REQUIRE_LAUNCHPAD: "true",
      DLMM_PRO_PAPER_REQUIRE_FEE_SCHEDULER: "true",
      DLMM_PRO_PAPER_SCHEDULER_MEASURED_FEE_BASIS: "true",
      DLMM_PRO_PAPER_MAX_HOLD_HOURS: "0.5",
    });
    expect(config.dlmmProPaperMaxPoolAgeHours).toBe(3);
    expect(config.dlmmProPaperSolQuoteOnly).toBe(true);
    expect(config.dlmmProPaperMinVolume30mUsd).toBe(25_000);
    expect(config.dlmmProPaperMinFeeTvl30mPct).toBe(4.5);
    expect(config.dlmmProPaperMinFeeTvl1hPct).toBe(3.5);
    expect(config.dlmmProPaperMinBaseFeePct).toBe(2);
    expect(config.dlmmProPaperRequireLaunchpad).toBe(true);
    expect(config.dlmmProPaperRequireFeeScheduler).toBe(true);
    expect(config.dlmmProPaperSchedulerMeasuredFeeBasis).toBe(true);
    // Sub-hour timebox is accepted for DLMM Pro Paper.
    expect(config.dlmmProPaperMaxHoldHours).toBe(0.5);

    const defaults = await loadStrictConfig({});
    expect(defaults.dlmmProPaperMaxPoolAgeHours).toBe(0);
    expect(defaults.dlmmProPaperSolQuoteOnly).toBe(false);
    expect(defaults.dlmmProPaperMinVolume30mUsd).toBe(0);
    expect(defaults.dlmmProPaperMinFeeTvl30mPct).toBe(0);
    expect(defaults.dlmmProPaperMinFeeTvl1hPct).toBe(0);
    expect(defaults.dlmmProPaperMinBaseFeePct).toBe(0);
    expect(defaults.dlmmProPaperRequireLaunchpad).toBe(false);
    expect(defaults.dlmmProPaperRequireFeeScheduler).toBe(false);
    expect(defaults.dlmmProPaperSchedulerMeasuredFeeBasis).toBe(false);
    expect(defaults.dlmmProPaperMaxHoldHours).toBe(12);

    const parsedToml = parseTier0TomlText(
      `schema_version = 1\n[venues.dlmm_pro]\npaper_max_pool_age_hours = 3\npaper_sol_quote_only = true\npaper_require_launchpad = true\n`,
    );
    expect(parsedToml.ok).toBe(true);
    if (!parsedToml.ok) return;
    expect(parsedToml.explicit.get("DLMM_PRO_PAPER_MAX_POOL_AGE_HOURS")).toBe("3");
    expect(parsedToml.explicit.get("DLMM_PRO_PAPER_SOL_QUOTE_ONLY")).toBe("true");
    expect(parsedToml.explicit.get("DLMM_PRO_PAPER_REQUIRE_LAUNCHPAD")).toBe("true");
  });

  it("maps structured prism.toml [venues.*] tables to canonical keys with full parity", async () => {
    const parsed = parseTier0TomlText(VENUE_TOML_TEXT);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.explicit.get("RAYDIUM_PAPER_ENABLED")).toBe("true");
    expect(parsed.explicit.get("RAYDIUM_PAPER_PORTFOLIO_USD")).toBe("2500");
    expect(parsed.explicit.get("ORCA_PAPER_POOLS")).toBe(`${SOL_MINT},${USDC_MINT}`);
    expect(parsed.explicit.get("DLMM_PRO_PAPER_HOLD_HORIZON_HOURS")).toBe("10");
    expect(parsed.explicit.get("DLMM_PRO_PAPER_POOLS")).toBe(USDT_MINT);
    expect(parsed.tomlKeys.get("RAYDIUM_PAPER_ENABLED")).toBe("venues.raydium.paper_enabled");
    expect(parsed.tomlKeys.get("ORCA_PAPER_POOLS")).toBe("venues.orca.paper_pools");
    expect(parsed.tomlKeys.get("DLMM_PRO_PAPER_TOP_K")).toBe("venues.dlmm_pro.paper_top_k");
    expect(tier0TomlKeyForEnvKey("RAYDIUM_PAPER_ENABLED")).toBe("venues.raydium.paper_enabled");
    expect(resolveTier0EnvKey("venues.raydium.paper_enabled")).toBe("RAYDIUM_PAPER_ENABLED");

    const dir = mkdtemp("prism-venues-structured-");
    writeFile(path.join(dir, "prism.toml"), VENUE_TOML_TEXT);
    const layer = loadPrismTomlLayer(dir, {});
    expect(layer.parseError).toBeNull();
    expect(layer.explicit.get("RAYDIUM_PAPER_ENABLED")).toBe("true");
    expect(layer.values.get("ORCA_PAPER_POOLS")).toBe(`${SOL_MINT},${USDC_MINT}`);
    const env = mutableEnv();
    const applied = applyPrismTomlLayer(layer.values, env, dir);
    expect(applied).toContain("RAYDIUM_PAPER_ENABLED");
    expect(applied).toContain("DLMM_PRO_PAPER_POOLS");
    const structured = await loadStrictConfig(env);
    const flat = await loadStrictConfig(VENUE_FLAT_ENV);
    expect(venueFields(structured)).toEqual(venueFields(flat));
  });

  it("keeps flat env and .env ahead of prism.toml [venues.*] with matching provenance", async () => {
    const dir = mkdtemp("prism-venues-precedence-");
    writeFile(
      path.join(dir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[venues.raydium]\npaper_portfolio_usd = 500\npaper_entry_size_usd = 42\n[venues.orca]\npaper_portfolio_usd = 700\npaper_enabled = true\n`,
    );
    writeFile(path.join(dir, ".env"), "ORCA_PAPER_PORTFOLIO_USD=3000\n");

    const env = mutableEnv();
    env.RAYDIUM_PAPER_PORTFOLIO_USD = "2500";
    const layer = loadPrismTomlLayer(dir, env);
    expect(layer.parseError).toBeNull();
    // Shadowed venue keys are excluded from explicit so config show attributes them to env/.env.
    expect(layer.explicit.has("RAYDIUM_PAPER_PORTFOLIO_USD")).toBe(false);
    expect(layer.explicit.has("ORCA_PAPER_PORTFOLIO_USD")).toBe(false);
    expect(layer.explicit.get("RAYDIUM_PAPER_ENTRY_SIZE_USD")).toBe("42");
    expect(
      resolveConfigKeySource("RAYDIUM_PAPER_PORTFOLIO_USD", {
        prismToml: layer.explicit,
        rawEnv: env,
      }).source,
    ).toBe("env");
    expect(
      resolveConfigKeySource("ORCA_PAPER_PORTFOLIO_USD", {
        prismToml: layer.explicit,
        dotEnv: new Map([["ORCA_PAPER_PORTFOLIO_USD", "3000"]]),
      }).source,
    ).toBe(".env");
    expect(
      resolveConfigKeySource("RAYDIUM_PAPER_ENTRY_SIZE_USD", {
        prismToml: layer.explicit,
        rawEnv: env,
      }).source,
    ).toBe("toml");

    const applied = applyPrismTomlLayer(layer.values, env, dir);
    expect(applied).not.toContain("RAYDIUM_PAPER_PORTFOLIO_USD");
    expect(applied).not.toContain("ORCA_PAPER_PORTFOLIO_USD");
    expect(env.RAYDIUM_PAPER_PORTFOLIO_USD).toBe("2500");
    expect(env.ORCA_PAPER_PORTFOLIO_USD).toBeUndefined();
    expect(env.RAYDIUM_PAPER_ENTRY_SIZE_USD).toBe("42");
    expect(env.ORCA_PAPER_ENABLED).toBe("true");

    loadEnvFileQuiet(path.join(dir, ".env"), env);
    const config = await loadStrictConfig(env);
    expect(config.raydiumPaperPortfolioUsd).toBe(2500);
    expect(config.raydiumPaperEntrySizeUsd).toBe(42);
    expect(config.orcaPaperPortfolioUsd).toBe(3000);
    expect(config.orcaPaperEnabled).toBe(true);
  });

  it("rejects unknown/invalid/secret venue schema input with one key+reason", () => {
    const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
      [
        `schema_version = 1\n[venues.raydum]\npaper_enabled = true\n`,
        "venues.raydum",
        /unknown venue.*did you mean raydium/,
      ],
      [
        `schema_version = 1\n[venues.raydium]\npaper_portfolio_usd = 5\n`,
        "venues.raydium.paper_portfolio_usd",
        /must be >= 10/,
      ],
      [
        `schema_version = 1\n[venues.orca]\npaper_enabled = "yes"\n`,
        "venues.orca.paper_enabled",
        /expected a boolean/,
      ],
      [
        `schema_version = 1\n[venues.raydium]\npaper_enabeld = true\n`,
        "venues.raydium.paper_enabeld",
        /unknown key.*did you mean venues\.raydium\.paper_enabled/,
      ],
      [
        `schema_version = 1\n[venues.orca]\npaper_pools = 5\n`,
        "venues.orca.paper_pools",
        /expected a list of strings/,
      ],
      [
        `schema_version = 1\n[venues.orca]\npaper_pools = ["https://user:pass@rpc.example"]\n`,
        "venues.orca.paper_pools",
        /secret-shaped/,
      ],
      [`schema_version = 1\n[venues]\nraydium = 5\n`, "venues.raydium", /expected a table/],
      [`schema_version = 1\nvenues = 5\n`, "venues", /expected a table/],
    ];
    for (const [text, key, reason] of cases) {
      const parsed = parseTier0TomlText(text);
      expect(parsed.ok, text).toBe(false);
      if (parsed.ok) continue;
      expect(parsed.key, text).toBe(key);
      expect(parsed.reason, text).toMatch(reason);
    }
  });

  it("serializes venue values back into [venues.*] tables and round-trips", () => {
    const values = new Map(expandTier0Preset("balanced"));
    values.set("RAYDIUM_PAPER_ENABLED", "true");
    values.set("ORCA_PAPER_POOLS", `${SOL_MINT},${USDC_MINT}`);
    const text = serializeTier0Toml({ preset: "balanced", provider: "keyless", values });
    expect(text).toContain("[venues.raydium]");
    expect(text).toContain("paper_enabled = true");
    expect(text).toContain("[venues.orca]");
    expect(text).toContain(`paper_pools = ["${SOL_MINT}", "${USDC_MINT}"]`);
    const parsed = parseTier0TomlText(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.explicit.get("RAYDIUM_PAPER_ENABLED")).toBe("true");
    expect(parsed.explicit.get("ORCA_PAPER_POOLS")).toBe(`${SOL_MINT},${USDC_MINT}`);
  });

  it("shares one field registry across all venues and rejects non-finite numeric env values", async () => {
    const byVenue = new Map<string, number>();
    for (const field of VENUE_CONFIG_FIELDS) {
      byVenue.set(field.venue, (byVenue.get(field.venue) ?? 0) + 1);
      expect(field.tomlKey).toBe(`venues.${field.venue}.${field.tomlKey.split(".")[2]}`);
    }
    expect(byVenue.get("raydium")).toBe(16);
    expect(byVenue.get("orca")).toBe(14);
    expect(byVenue.get("dlmm_pro")).toBe(27);

    for (const envKey of [
      "RAYDIUM_PAPER_PORTFOLIO_USD",
      "ORCA_PAPER_PORTFOLIO_USD",
      "DLMM_PRO_PAPER_PORTFOLIO_USD",
    ]) {
      await expect(loadStrictConfig({ [envKey]: "NaN" })).rejects.toThrow(envKey);
    }
  });
});

describe("Tier-0 preset promotion", () => {
  it("promotes capital policy, up-only rebalances, and the 30s risk watchdog in every preset", () => {
    for (const preset of TIER0_PRESET_NAMES) {
      const bundle = expandTier0Preset(preset);
      expect([...bundle.keys()].sort()).toEqual([...TIER0_ENV_KEYS].sort());
      expect(bundle.get("CAPITAL_POLICY_ENABLED"), preset).toBe("true");
      expect(bundle.get("REBALANCE_DIRECTION"), preset).toBe("up");
      expect(bundle.get("POSITION_RISK_POLL_MS"), preset).toBe("30000");
      expect(bundle.get("CAPITAL_PER_POSITION_PCT"), preset).toBe(bundle.get("MAX_ENTRY_SIZE_PCT"));
      expect(bundle.get("CAPITAL_DEPLOYED_PCT"), preset).toBe(
        bundle.get("MAX_PER_POOL_ALLOCATION_PCT"),
      );
      expect(bundle.has("RAYDIUM_PAPER_ENABLED"), preset).toBe(false);
    }
    expect(expandTier0Preset("conservative").get("CAPITAL_PER_POSITION_PCT")).toBe("0.025");
    expect(expandTier0Preset("balanced").get("CAPITAL_DEPLOYED_PCT")).toBe("0.25");
    expect(expandTier0Preset("research").get("CAPITAL_DEPLOYED_PCT")).toBe("0.2");
  });

  it("loads promoted preset values into AppConfig while raw env-only defaults stay unchanged", async () => {
    const raw = await loadStrictConfig({});
    expect(raw.capitalPolicyEnabled).toBe(false);
    expect(raw.capitalPerPositionPct).toBe(0);
    expect(raw.capitalDeployedPct).toBe(0);
    expect(raw.rebalanceDirection).toBe("both");
    expect(raw.positionRiskPollMs).toBe(30_000);

    for (const preset of TIER0_PRESET_NAMES) {
      const parsed = parseTier0TomlText(`schema_version = 1\npreset = "${preset}"\n`);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error(parsed.message);
      const env = mutableEnv();
      applyPrismTomlLayer(parsed.values, env);
      const config = await loadStrictConfig(env);
      expect(config.capitalPolicyEnabled, preset).toBe(true);
      expect(config.rebalanceDirection, preset).toBe("up");
      expect(config.positionRiskPollMs, preset).toBe(30_000);
      expect(config.capitalPerPositionPct, preset).toBeGreaterThan(0);
      expect(config.capitalDeployedPct, preset).toBeGreaterThan(0);
    }
  });

  it("validates the promoted risk keys strictly in prism.toml", () => {
    const ok = parseTier0TomlText(
      `schema_version = 1\npreset = "balanced"\n[risk]\ncapital_policy_enabled = false\nrebalance_direction = "both"\nposition_risk_poll_ms = 60000\n`,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.explicit.get("CAPITAL_POLICY_ENABLED")).toBe("false");
      expect(ok.explicit.get("REBALANCE_DIRECTION")).toBe("both");
      expect(ok.explicit.get("POSITION_RISK_POLL_MS")).toBe("60000");
    }
    const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
      [
        `schema_version = 1\n[risk]\nrebalance_direction = "sideways"\n`,
        "risk.rebalance_direction",
        /invalid value/,
      ],
      [
        `schema_version = 1\n[risk]\ncapital_policy_enabled = "yes"\n`,
        "risk.capital_policy_enabled",
        /expected a boolean/,
      ],
      [
        `schema_version = 1\n[risk]\ncapital_per_position_pct = 2\n`,
        "risk.capital_per_position_pct",
        /must be <= 1/,
      ],
      [
        `schema_version = 1\n[risk]\nposition_risk_poll_ms = -1\n`,
        "risk.position_risk_poll_ms",
        /must be >= 0/,
      ],
    ];
    for (const [text, key, reason] of cases) {
      const parsed = parseTier0TomlText(text);
      expect(parsed.ok, text).toBe(false);
      if (parsed.ok) continue;
      expect(parsed.key).toBe(key);
      expect(parsed.reason).toMatch(reason);
    }
  });
});

describe("default STABLECOIN_MINTS includes EURC", () => {
  it("allows USDC, USDT, PYUSD, and EURC by default and stays disableable with empty string", async () => {
    const config = await loadConfig();
    expect(config.stablecoinMints).toEqual(new Set([USDC_MINT, USDT_MINT, PYUSD_MINT, EURC_MINT]));
    const disabled = await loadStrictConfig({ STABLECOIN_MINTS: "" });
    expect(disabled.stablecoinMints).toEqual(new Set());
    const custom = await loadStrictConfig({ STABLECOIN_MINTS: USDC_MINT });
    expect(custom.stablecoinMints).toEqual(new Set([USDC_MINT]));
  });
});
