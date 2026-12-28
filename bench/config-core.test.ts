import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  applyCapitalTierDefaults,
  ConfigService,
  ConfigLive,
  KNOWN_CONFIG_KEYS,
  LEGACY_CONFIG_KEY_MAP,
  mapLegacyConfigValue,
  INTENTIONAL_EMPTY_KEYS,
  classifyConfigKeyForMigration,
  configDefaultFor,
  configWarnings,
  clearConfigWarnings,
  parseConfigBoolean,
  parsePctList,
  PUBLIC_SOLANA_RPC_URL,
  PUBLICNODE_SOLANA_RPC_URL,
  normalizeHeliusUrl,
  resolveCapitalTier,
  CURRENT_CONFIG_VERSION,
  MIN_AUTO_MIGRATE_VERSION,
  CONFIG_MIGRATION_STEPS,
  CONFIG_VERSION_MARKER,
  detectConfigVersion,
  isBreakingMigrationPath,
} from "../engine/config-service.js";
import { clampEntryVolumeAuthFloor, resolvePrimaryRpcUrl } from "../engine/config/parse.js";
import {
  applyConfigReload,
  planConfigReload,
  resolveHotReloadEnv,
} from "../engine/config/hot-reload.js";
import { defaultAppConfig } from "./helpers.js";
import {
  applyConfigTomlLayer,
  isSecretConfigKey,
  parseDotEnvText,
  redactConfigValue,
  resolveConfigKeySource,
} from "../engine/config-toml.js";
import { RiskLiveFromConfig } from "../engine/risk-service.js";
import { RiskService } from "../engine/services.js";
import {
  DB_CONFIG_KEYS,
  dbConfigKey,
  findDbConfigSpec,
  parseDbConfigValue,
  applyDbConfigOverrides,
} from "../engine/db-config.js";
import { asOwner } from "./helpers.js";
import type { AppConfig } from "../engine/config-service.js";

const isRoot = process.getuid?.() === 0;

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

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

beforeEach(() => {
  clearConfigWarnings();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("ENTRY_VOLUME_AUTH_MIN (the ENTER volume-auth floor is a knob, not a constant)", () => {
  // The bug this names: the ENTER candidate gate used a hardcoded 0.8 while
  // VOLUME_AUTH_THRESHOLD (0.7) was the visible knob, so an operator lowering
  // the knob changed nothing and no audit row said why. Two symptoms, both
  // covered here — the knob must reach the gate, and a value below the
  // pre-filter bar must be reported as raised rather than silently ignored.
  it("defaults to 0.85 (the same bar as the old strict > 0.8) and flows into the config the ENTER gate reads", async () => {
    delete process.env.ENTRY_VOLUME_AUTH_MIN;
    delete process.env.VOLUME_AUTH_THRESHOLD;
    const config = await loadConfig();
    expect(config.volumeAuthThreshold).toBe(0.7);
    expect(config.entryVolumeAuthMin).toBe(0.85);
  });

  it("a lowered ENTRY_VOLUME_AUTH_MIN reaches the gate instead of being overridden by a constant", async () => {
    vi.stubEnv("VOLUME_AUTH_THRESHOLD", "0.7");
    vi.stubEnv("ENTRY_VOLUME_AUTH_MIN", "0.7");
    const config = await loadConfig();
    expect(config.entryVolumeAuthMin).toBe(0.7);
    expect(configWarnings.some((w) => w.name === "ENTRY_VOLUME_AUTH_MIN")).toBe(false);
  });

  it("clamps up to VOLUME_AUTH_THRESHOLD and says so, so the knob cannot claim more than it applies", async () => {
    vi.stubEnv("VOLUME_AUTH_THRESHOLD", "0.7");
    vi.stubEnv("ENTRY_VOLUME_AUTH_MIN", "0.5");
    const config = await loadConfig();
    expect(config.entryVolumeAuthMin).toBe(0.7);
    const warning = configWarnings.find((w) => w.name === "ENTRY_VOLUME_AUTH_MIN");
    expect(warning?.raw).toBe("0.5");
    expect(warning?.applied).toContain("0.7");
  });

  it("follows an operator raising the pre-filter bar above the ENTER default", async () => {
    vi.stubEnv("VOLUME_AUTH_THRESHOLD", "0.9");
    delete process.env.ENTRY_VOLUME_AUTH_MIN;
    const config = await loadConfig();
    expect(config.entryVolumeAuthMin).toBe(0.9);
  });

  it("clamps against the effective threshold after DB overrides resolve", () => {
    // ENTRY_VOLUME_AUTH_MIN=0.6 + DB VOLUME_AUTH_THRESHOLD=0.6: the early
    // env-only clamp would have raised 0.6 to the default 0.7 before the DB
    // layer lowered the threshold. Clamping after every layer keeps 0.6.
    const envEntry = {
      ...defaultAppConfig(),
      entryVolumeAuthMin: 0.6,
      volumeAuthThreshold: 0.7,
    };
    const lowered = clampEntryVolumeAuthFloor(
      applyDbConfigOverrides(envEntry, new Map([[dbConfigKey("VOLUME_AUTH_THRESHOLD"), "0.6"]])),
    );
    expect(lowered.entryVolumeAuthMin).toBe(0.6);
    expect(lowered.volumeAuthThreshold).toBe(0.6);
    expect(configWarnings.some((w) => w.name === "ENTRY_VOLUME_AUTH_MIN")).toBe(false);

    // DB threshold 0.9 with the default ENTER floor 0.85 raises the floor to
    // 0.9 and records the clamp warning.
    const raised = clampEntryVolumeAuthFloor(
      applyDbConfigOverrides(
        { ...defaultAppConfig(), entryVolumeAuthMin: 0.85, volumeAuthThreshold: 0.7 },
        new Map([[dbConfigKey("VOLUME_AUTH_THRESHOLD"), "0.9"]]),
      ),
    );
    expect(raised.entryVolumeAuthMin).toBe(0.9);
    const warning = configWarnings.find((w) => w.name === "ENTRY_VOLUME_AUTH_MIN");
    expect(warning?.raw).toBe("0.85");
    expect(warning?.applied).toContain("0.9");
  });
});

describe("parseConfigBoolean", () => {
  it.each(["true", "TRUE", "True", "yes", "Yes", "on", "ON", "1", "y", "Y", " true "])(
    "parses %j as true",
    (raw) => {
      expect(parseConfigBoolean(raw)).toBe(true);
    },
  );

  it.each(["false", "FALSE", "no", "No", "off", "OFF", "0", "n", "N", " false "])(
    "parses %j as false",
    (raw) => {
      expect(parseConfigBoolean(raw)).toBe(false);
    },
  );

  it.each(["", "  ", "maybe", "2", "truthy", "-1"])("returns undefined for %j", (raw) => {
    expect(parseConfigBoolean(raw)).toBeUndefined();
  });
});

describe("fee-decay config knobs (#575)", () => {
  it("defaults off (25% / 15m) and loads/clamps overrides", async () => {
    vi.stubEnv("FEE_DECAY_EXIT_ENABLED", undefined);
    vi.stubEnv("FEE_DECAY_EXIT_PCT", undefined);
    vi.stubEnv("FEE_DECAY_EXIT_MIN_AGE_MS", undefined);
    const defaults = await loadConfig();
    expect(defaults.feeDecayExitEnabled).toBe(false);
    expect(defaults.feeDecayExitPct).toBe(0.25);
    expect(defaults.feeDecayExitMinAgeMs).toBe(900_000);

    vi.stubEnv("FEE_DECAY_EXIT_ENABLED", "true");
    vi.stubEnv("FEE_DECAY_EXIT_PCT", "0.5");
    vi.stubEnv("FEE_DECAY_EXIT_MIN_AGE_MS", "300000");
    const tuned = await loadConfig();
    expect(tuned.feeDecayExitEnabled).toBe(true);
    expect(tuned.feeDecayExitPct).toBe(0.5);
    expect(tuned.feeDecayExitMinAgeMs).toBe(300_000);

    vi.stubEnv("FEE_DECAY_EXIT_PCT", "5");
    vi.stubEnv("FEE_DECAY_EXIT_MIN_AGE_MS", "999999999");
    const clamped = await loadConfig();
    expect(clamped.feeDecayExitPct).toBe(1);
    expect(clamped.feeDecayExitMinAgeMs).toBe(86_400_000);
  });
});

describe("launch stale exit config knob", () => {
  it("defaults to 20, supports 0 disable, clamps to 240, and is DB-overridable", async () => {
    vi.stubEnv("LAUNCH_STALE_EXIT_MINUTES", undefined);
    expect((await loadConfig()).launchStaleExitMinutes).toBe(20);
    vi.stubEnv("LAUNCH_STALE_EXIT_MINUTES", "0");
    expect((await loadConfig()).launchStaleExitMinutes).toBe(0);
    vi.stubEnv("LAUNCH_STALE_EXIT_MINUTES", "999");
    expect((await loadConfig()).launchStaleExitMinutes).toBe(240);
    const spec = findDbConfigSpec("LAUNCH_STALE_EXIT_MINUTES");
    expect(spec?.field).toBe("launchStaleExitMinutes");
    if (spec === undefined) throw new Error("LAUNCH_STALE_EXIT_MINUTES spec missing");
    expect(parseDbConfigValue(spec, "300")).toBe(240);
    expect(parseDbConfigValue(spec, "0")).toBe(0);
  });
});

describe("validatedNumber parse-failure + clamp warnings", () => {
  it("warns and falls back on garbage (the old silent orElseSucceed hid this)", async () => {
    vi.stubEnv("SOL_PRICE_USD", "banana");
    const cfg = await loadConfig();
    expect(cfg.solPriceUsd).toBe(150);
    expect(configWarnings).toContainEqual({
      name: "SOL_PRICE_USD",
      raw: "banana",
      applied: "150",
    });
  });

  it("records clamp overrides in the collector too", async () => {
    vi.stubEnv("PAPER_PORTFOLIO_USD", "-5");
    const cfg = await loadConfig();
    expect(cfg.paperPortfolioUsd).toBe(1);
    expect(configWarnings).toContainEqual({
      name: "PAPER_PORTFOLIO_USD",
      raw: "-5",
      applied: "1",
    });
  });

  it("does not warn for a missing key", async () => {
    vi.stubEnv("SOL_PRICE_USD", undefined);
    await loadConfig();
    expect(configWarnings.some((w) => w.name === "SOL_PRICE_USD")).toBe(false);
  });
});

describe("validatedBoolean through loadConfig", () => {
  it("accepts yes/on variants", async () => {
    vi.stubEnv("IL_PROTECTION_ENABLED", "off");
    expect((await loadConfig()).ilProtectionEnabled).toBe(false);
    vi.stubEnv("IL_PROTECTION_ENABLED", "yes");
    expect((await loadConfig()).ilProtectionEnabled).toBe(true);
  });

  it("falls back with a warning on garbage", async () => {
    vi.stubEnv("IL_PROTECTION_ENABLED", "burned-key");
    const cfg = await loadConfig();
    expect(cfg.ilProtectionEnabled).toBe(true);
    expect(configWarnings).toContainEqual({
      name: "IL_PROTECTION_ENABLED",
      raw: "burned-key",
      applied: "true",
    });
  });
});

describe("validatedEnum FEE_DESTINATION (warn+fallback, no die)", () => {
  it("falls back to compound on garbage with a warning", async () => {
    vi.stubEnv("FEE_DESTINATION", "burn-it");
    const cfg = await loadConfig();
    expect(cfg.feeDestination).toBe("compound");
    expect(configWarnings.some((w) => w.name === "FEE_DESTINATION")).toBe(true);
  });

  it("accepts each documented literal", async () => {
    for (const v of ["compound", "accumulate-quote", "accumulate-sol"] as const) {
      vi.stubEnv("FEE_DESTINATION", v);
      expect((await loadConfig()).feeDestination).toBe(v);
    }
  });
});

describe("band cross-checks", () => {
  it("raises market-scan bin-step max to min when inverted", async () => {
    vi.stubEnv("MARKET_SCAN_MIN_BIN_STEP", "100");
    vi.stubEnv("MARKET_SCAN_MAX_BIN_STEP", "10");
    const cfg = await loadConfig();
    expect(cfg.marketScanMinBinStep).toBe(100);
    expect(cfg.marketScanMaxBinStep).toBe(100);
    expect(configWarnings).toContainEqual({
      name: "MARKET_SCAN_MAX_BIN_STEP",
      raw: "10",
      applied: "100",
    });
  });

  it("resets an inverted turnover band to defaults for both ends", async () => {
    vi.stubEnv("MARKET_SCAN_MIN_TURNOVER", "10");
    vi.stubEnv("MARKET_SCAN_MAX_TURNOVER", "1");
    const cfg = await loadConfig();
    expect(cfg.marketScanMinTurnover).toBe(0.02);
    expect(cfg.marketScanMaxTurnover).toBe(50);
    expect(configWarnings.some((w) => w.name === "MARKET_SCAN_MIN_TURNOVER")).toBe(true);
    expect(configWarnings.some((w) => w.name === "MARKET_SCAN_MAX_TURNOVER")).toBe(true);
  });

  it("resets an inverted launch TVL band to defaults for both ends", async () => {
    vi.stubEnv("LAUNCH_SCAN_MIN_TVL_USD", "2000000");
    vi.stubEnv("LAUNCH_SCAN_MAX_TVL_USD", "1000");
    const cfg = await loadConfig();
    expect(cfg.launchScanMinTvlUsd).toBe(5_000);
    expect(cfg.launchScanMaxTvlUsd).toBe(1_000_000);
    expect(configWarnings.some((w) => w.name === "LAUNCH_SCAN_MIN_TVL_USD")).toBe(true);
  });

  it("leaves a sane band untouched", async () => {
    vi.stubEnv("MARKET_SCAN_MIN_BIN_STEP", "5");
    vi.stubEnv("MARKET_SCAN_MAX_BIN_STEP", "50");
    const cfg = await loadConfig();
    expect(cfg.marketScanMinBinStep).toBe(5);
    expect(cfg.marketScanMaxBinStep).toBe(50);
  });
});

describe("empty-string = unset (toml layer)", () => {
  it("skips empty toml values for ordinary keys", () => {
    const env: Record<string, string | undefined> = {};
    const applied = applyConfigTomlLayer(new Map([["SCAN_INTERVAL_MS", ""]]), env);
    expect(applied).toEqual([]);
    expect(env.SCAN_INTERVAL_MS).toBeUndefined();
  });

  it("lets toml fill an empty env value for ordinary keys", () => {
    const env = { SCAN_INTERVAL_MS: "" } satisfies Record<string, string | undefined>;
    const applied = applyConfigTomlLayer(new Map([["SCAN_INTERVAL_MS", "60000"]]), env);
    expect(applied).toEqual(["SCAN_INTERVAL_MS"]);
    expect(env.SCAN_INTERVAL_MS).toBe("60000");
  });

  it("keeps intentional-empty keys meaningful in both directions", () => {
    const env = { STABLECOIN_MINTS: "" } satisfies Record<string, string | undefined>;
    // env "" is the operator's value: toml must not overwrite it.
    const applied = applyConfigTomlLayer(new Map([["STABLECOIN_MINTS", USDC]]), env);
    expect(applied).toEqual([]);
    expect(env.STABLECOIN_MINTS).toBe("");
    // and an empty toml value for an intentional key still applies.
    const env2 = { STABLECOIN_MINTS: undefined } satisfies Record<string, string | undefined>;
    expect(applyConfigTomlLayer(new Map([["STABLECOIN_MINTS", ""]]), env2)).toEqual([
      "STABLECOIN_MINTS",
    ]);
    expect(env2.STABLECOIN_MINTS).toBe("");
  });
});

describe("empty-string = unset (db layer)", () => {
  function base(): AppConfig {
    return asOwner<AppConfig>({
      minPoolTvlUsd: 50_000,
      stablecoinMints: new Set([USDC]),
      watchlistPools: [],
    });
  }

  it("lets a DB row win over an empty env value for ordinary keys", () => {
    vi.stubEnv("MIN_POOL_TVL_USD", "");
    const applied = applyDbConfigOverrides(
      base(),
      new Map([[dbConfigKey("MIN_POOL_TVL_USD"), "12345"]]),
    );
    expect(applied.minPoolTvlUsd).toBe(12345);
  });

  it("keeps an intentional empty env value winning over the DB row", () => {
    vi.stubEnv("STABLECOIN_MINTS", "");
    const applied = applyDbConfigOverrides(
      base(),
      new Map([[dbConfigKey("STABLECOIN_MINTS"), USDC]]),
    );
    expect(applied.stablecoinMints).toEqual(new Set([USDC]));
  });
});

describe("normalizeHeliusUrl preserves present api-key values", () => {
  it("keeps a present per-leg key untouched even when HELIUS_API_KEY differs", () => {
    const { url, normalized } = normalizeHeliusUrl(
      "https://mainnet.helius-rpc.com/?api-key=per-leg-key",
      "shared-key",
    );
    expect(url).toBe("https://mainnet.helius-rpc.com/?api-key=per-leg-key");
    expect(normalized).toBe(false);
    expect(configWarnings.some((w) => w.name === "HELIUS_API_KEY")).toBe(false);
  });

  it("leaves a matching api-key untouched", () => {
    const { url, normalized } = normalizeHeliusUrl(
      "https://mainnet.helius-rpc.com/?api-key=fresh-key",
      "fresh-key",
    );
    expect(url).toContain("api-key=fresh-key");
    expect(normalized).toBe(false);
  });
});

describe("resolvePrimaryRpcUrl uses the layered RPC value, not process.env", () => {
  it("keeps an explicit layered SOLANA_RPC_URL even when process.env has none", () => {
    vi.stubEnv("SOLANA_RPC_URL", "");
    expect(
      resolvePrimaryRpcUrl(
        "https://rpc.example.com",
        false,
        "helius-secret-key",
        "https://rpc.example.com",
      ),
    ).toBe("https://rpc.example.com");
  });

  it("prefers Helius when the layered SOLANA_RPC_URL is unset", () => {
    vi.stubEnv("SOLANA_RPC_URL", "https://rpc.example.com");
    expect(
      resolvePrimaryRpcUrl("https://api.mainnet-beta.solana.com", false, "helius-secret-key", ""),
    ).toBe("https://mainnet.helius-rpc.com/?api-key=helius-secret-key");
  });
});

describe("HELIUS_API_KEY shadowed by an explicit keyless public SOLANA_RPC_URL", () => {
  it("records a masked config warning without changing RPC precedence", async () => {
    vi.stubEnv("HELIUS_API_KEY", "helius-secret-key");
    vi.stubEnv("SOLANA_RPC_URL", PUBLIC_SOLANA_RPC_URL);
    const cfg = await loadConfig();
    const warning = configWarnings.find((w) => w.name === "SOLANA_RPC_URL");
    expect(warning).toEqual({
      name: "SOLANA_RPC_URL",
      raw: PUBLIC_SOLANA_RPC_URL,
      applied: "HELIUS_API_KEY is set — unset SOLANA_RPC_URL to prefer Helius as the primary RPC",
    });
    expect(cfg.solanaRpcUrl).toBe(PUBLIC_SOLANA_RPC_URL);
    expect(JSON.stringify(warning)).not.toContain("helius-secret-key");
  });

  it("warns for a comma-separated keyless public primary list too", async () => {
    vi.stubEnv("HELIUS_API_KEY", "helius-secret-key");
    vi.stubEnv("SOLANA_RPC_URL", `${PUBLIC_SOLANA_RPC_URL},${PUBLICNODE_SOLANA_RPC_URL}`);
    await loadConfig();
    expect(configWarnings.some((w) => w.name === "SOLANA_RPC_URL")).toBe(true);
  });

  it("stays silent for custom primaries and an unset SOLANA_RPC_URL", async () => {
    vi.stubEnv("HELIUS_API_KEY", "helius-secret-key");
    vi.stubEnv("SOLANA_RPC_URL", "https://rpc.example.com");
    await loadConfig();
    expect(configWarnings.some((w) => w.name === "SOLANA_RPC_URL")).toBe(false);

    clearConfigWarnings();
    vi.stubEnv("SOLANA_RPC_URL", "");
    await loadConfig();
    expect(configWarnings.some((w) => w.name === "SOLANA_RPC_URL")).toBe(false);
  });
});

describe("COPY_SIGNAL_WALLETS validation", () => {
  it("dies with a per-entry message on garbage", async () => {
    vi.stubEnv("COPY_SIGNAL_WALLETS", "not-a-wallet");
    await expect(loadConfig()).rejects.toThrow("COPY_SIGNAL_WALLETS");
  });

  it("accepts valid wallets and empty", async () => {
    vi.stubEnv("COPY_SIGNAL_WALLETS", USDC);
    expect((await loadConfig()).copySignalWallets).toEqual([USDC]);
    vi.stubEnv("COPY_SIGNAL_WALLETS", "");
    expect((await loadConfig()).copySignalWallets).toEqual([]);
  });
});

describe("COPY_SIGNALS_V2 trust pinning", () => {
  function rawEd25519Hex(): string {
    const pair = generateKeyPairSync("ed25519");
    const der = pair.publicKey.export({ type: "spki", format: "der" });
    return Buffer.from(der.subarray(der.length - 32)).toString("hex");
  }

  it("loads pinned pubkeys (normalized to SPKI PEM) and the feedId binding", async () => {
    vi.stubEnv("COPY_SIGNALS_V2_PUBKEYS", rawEd25519Hex());
    vi.stubEnv("COPY_SIGNALS_V2_FEED_ID", "sol-runner-feed");
    const cfg = await loadConfig();
    expect(cfg.copySignalsV2Pubkeys).toHaveLength(1);
    expect(cfg.copySignalsV2Pubkeys?.[0]).toContain("BEGIN PUBLIC KEY");
    expect(cfg.copySignalsV2FeedId).toBe("sol-runner-feed");
  });

  it("defaults to no pinned trust (v2 rejected fail-closed downstream)", async () => {
    const cfg = await loadConfig();
    expect(cfg.copySignalsV2Pubkeys).toEqual([]);
    expect(cfg.copySignalsV2FeedId).toBe("");
  });

  it("dies on a garbage pinned pubkey and on an invalid feedId", async () => {
    vi.stubEnv("COPY_SIGNALS_V2_PUBKEYS", "not-a-key!!");
    await expect(loadConfig()).rejects.toThrow("COPY_SIGNALS_V2_PUBKEYS");
    vi.unstubAllEnvs();
    vi.stubEnv("COPY_SIGNALS_V2_FEED_ID", "bad feed id!");
    await expect(loadConfig()).rejects.toThrow("COPY_SIGNALS_V2_FEED_ID");
  });

  it("classifies both trust keys as env-only secrets (redacted, never TOML/DB/pack)", () => {
    expect(isSecretConfigKey("COPY_SIGNALS_V2_PUBKEYS")).toBe(true);
    expect(isSecretConfigKey("COPY_SIGNALS_V2_FEED_ID")).toBe(true);
    expect(redactConfigValue("COPY_SIGNALS_V2_PUBKEYS", "anything")).toBe("***");
    expect(redactConfigValue("COPY_SIGNALS_V2_FEED_ID", "anything")).toBe("***");
    expect(classifyConfigKeyForMigration("COPY_SIGNALS_V2_PUBKEYS")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("COPY_SIGNALS_V2_FEED_ID")).toBe("secret-env");
  });
});

describe("parsePctList", () => {
  it("warns per dropped entry and falls back when nothing survives", () => {
    const out = parsePctList("FALLEN_ANGEL_TP_RUNGS", "abc,0.2x", [0.15, 0.3, 0.5]);
    expect(out).toEqual([0.15, 0.3, 0.5]);
    expect(configWarnings.filter((w) => w.name === "FALLEN_ANGEL_TP_RUNGS")).toHaveLength(2);
  });

  it("keeps finite entries and warns only on dropped ones", () => {
    expect(parsePctList("FALLEN_ANGEL_TP_RUNGS", "0.1,junk,0.3", [0.15])).toEqual([0.1, 0.3]);
    expect(configWarnings).toHaveLength(1);
  });

  it("falls back through loadConfig when the whole list is garbage", async () => {
    vi.stubEnv("FALLEN_ANGEL_TP_RUNGS", "garbage");
    vi.stubEnv("FALLEN_ANGEL_TP_FRACTIONS", "also-garbage");
    const cfg = await loadConfig();
    expect(cfg.fallenAngelTpRungs).toEqual([0.15, 0.3, 0.5]);
    expect(cfg.fallenAngelTpFractions).toEqual([0.4, 0.3, 0.3]);
  });
});

describe("DB_CONFIG_KEYS new kinds + bounds", () => {
  function specFor(envKey: string) {
    const spec = findDbConfigSpec(envKey);
    expect(spec, `${envKey} spec`).toBeDefined();
    return spec!;
  }

  it("validates/rejects enum values", () => {
    expect(parseDbConfigValue(specFor("AUTONOMOUS_TOKEN_MODE"), "shadow")).toBe("shadow");
    expect(parseDbConfigValue(specFor("AUTONOMOUS_TOKEN_MODE"), "live")).toBe("live");
    expect(parseDbConfigValue(specFor("AUTONOMOUS_TOKEN_MODE"), "turbo")).toBeNull();
    expect(parseDbConfigValue(specFor("ENTRY_STRATEGY_TYPE"), "curve")).toBe("curve");
    expect(parseDbConfigValue(specFor("ENTRY_STRATEGY_TYPE"), "spiral")).toBeNull();
    expect(parseDbConfigValue(specFor("FEE_DESTINATION"), "accumulate-sol")).toBe("accumulate-sol");
    expect(parseDbConfigValue(specFor("FEE_DESTINATION"), "burn")).toBeNull();
    expect(parseDbConfigValue(specFor("UPDATE_CHANNEL"), "beta")).toBe("beta");
    expect(parseDbConfigValue(specFor("UPDATE_CHANNEL"), "nightly")).toBeNull();
  });

  it("registers the TA lanes and AUTO_SWAP_ENTRY", () => {
    for (const k of ["TA_GATE_ENABLED", "TA_LIMIT_PROXY_ENABLED", "TA_EXHAUSTION_ENABLED"]) {
      expect(specFor(k).kind).toBe("boolean");
    }
    expect(specFor("AUTO_SWAP_ENTRY").kind).toBe("boolean");
    expect(parseDbConfigValue(specFor("TA_GATE_ENABLED"), "on")).toBe(true);
    expect(parseDbConfigValue(specFor("TA_EXHAUSTION_ENABLED"), "off")).toBe(false);
  });

  it("validates/rejects pubkey lists", () => {
    expect(parseDbConfigValue(specFor("WATCHLIST_POOLS"), USDC)).toEqual([USDC]);
    expect(parseDbConfigValue(specFor("WATCHLIST_POOLS"), "not-a-key")).toBeNull();
    expect(parseDbConfigValue(specFor("STABLECOIN_MINTS"), "")).toEqual([]);
  });

  it("matches the engine bounds (fee-claim min 0, scan-interval max 1h)", () => {
    expect(specFor("FEE_CLAIM_INTERVAL_MS").min).toBe(0);
    expect(parseDbConfigValue(specFor("FEE_CLAIM_INTERVAL_MS"), "0")).toBe(0);
    expect(specFor("SCAN_INTERVAL_MS").max).toBe(3_600_000);
    expect(parseDbConfigValue(specFor("SCAN_INTERVAL_MS"), "99999999")).toBe(3_600_000);
  });

  it("applies enum/pubkey-list overrides onto AppConfig", () => {
    vi.stubEnv("ENTRY_STRATEGY_TYPE", undefined);
    vi.stubEnv("WATCHLIST_POOLS", undefined);
    vi.stubEnv("STABLECOIN_MINTS", undefined);
    vi.stubEnv("AUTONOMOUS_TOKEN_MODE", undefined);
    const base = asOwner<AppConfig>({
      entryStrategyType: "spot",
      watchlistPools: [],
      stablecoinMints: new Set([USDC]),
      autonomousTokenMode: "off",
    });
    const applied = applyDbConfigOverrides(
      base,
      new Map([
        [dbConfigKey("ENTRY_STRATEGY_TYPE"), "curve"],
        [dbConfigKey("WATCHLIST_POOLS"), USDC],
        [dbConfigKey("STABLECOIN_MINTS"), ""],
        [dbConfigKey("AUTONOMOUS_TOKEN_MODE"), "shadow"],
      ]),
    );
    expect(applied.entryStrategyType).toBe("curve");
    expect(applied.watchlistPools).toEqual([USDC]);
    expect(applied.stablecoinMints).toEqual(new Set());
    expect(applied.autonomousTokenMode).toBe("shadow");
  });
});

describe("layered direct-env knobs", () => {
  it("loads the formerly process.env-only keys through loadConfig", async () => {
    vi.stubEnv("JUPITER_API_KEY", "jup-key");
    vi.stubEnv("GECKO_TERMINAL_API_URL", "https://gecko.example");
    vi.stubEnv("RUGCHECK_API_URL", "https://rug.example");
    const cfg = await loadConfig();
    expect(cfg.jupiterApiKey).toBe("jup-key");
    expect(cfg.geckoTerminalApiUrl).toBe("https://gecko.example");
    expect(cfg.rugcheckApiUrl).toBe("https://rug.example");
  });
});

describe("KNOWN_CONFIG_KEYS registry", () => {
  it("is sorted, deduped, and covers the new layered knobs", () => {
    expect(KNOWN_CONFIG_KEYS.length).toBeGreaterThan(300);
    expect([...new Set(KNOWN_CONFIG_KEYS)]).toEqual([...KNOWN_CONFIG_KEYS]);
    expect([...KNOWN_CONFIG_KEYS]).toEqual([...KNOWN_CONFIG_KEYS].sort());
    for (const k of [
      "JUPITER_API_KEY",
      "PRISM_API_URL",
      "PRISM_VEC0_PATH",
      "GECKO_TERMINAL_API_URL",
      "DEXSCREENER_TOKEN_API_URL",
      "TA_GATE_ENABLED",
      "AUTONOMOUS_TOKEN_MODE",
    ]) {
      expect(KNOWN_CONFIG_KEYS).toContain(k);
    }
  });

  it("has no secrets/DB-settable drift: every DB spec key is known", () => {
    for (const spec of DB_CONFIG_KEYS) {
      expect(KNOWN_CONFIG_KEYS).toContain(spec.envKey);
    }
  });

  it("keeps the DLMM Pro canary caps non-secret, sorted and config.toml-admissible", async () => {
    for (const key of ["DLMM_PRO_LIVE_MAX_SIZE_USD", "DLMM_PRO_LIVE_MAX_OPEN_POSITIONS"]) {
      expect(KNOWN_CONFIG_KEYS).toContain(key);
      expect(isSecretConfigKey(key)).toBe(false);
    }
    // New live knobs are inserted alphabetically into the shared registry, so
    // assert the lane's live keys form one sorted block with the canary caps
    // inside it rather than pinning fixed offsets from DLMM_PRO_LIVE_ENABLED.
    const liveKeys = KNOWN_CONFIG_KEYS.filter((key) => key.startsWith("DLMM_PRO_LIVE_"));
    expect(liveKeys).toEqual([...liveKeys].sort());
    expect(liveKeys).toContain("DLMM_PRO_LIVE_ENABLED");
    const firstLiveIndex = KNOWN_CONFIG_KEYS.indexOf(liveKeys[0] ?? "");
    expect(KNOWN_CONFIG_KEYS.slice(firstLiveIndex, firstLiveIndex + liveKeys.length)).toEqual(
      liveKeys,
    );
    const enabledIndex = liveKeys.indexOf("DLMM_PRO_LIVE_ENABLED");
    const maxOpenIndex = liveKeys.indexOf("DLMM_PRO_LIVE_MAX_OPEN_POSITIONS");
    const maxSizeIndex = liveKeys.indexOf("DLMM_PRO_LIVE_MAX_SIZE_USD");
    expect(maxOpenIndex).toBeGreaterThan(enabledIndex);
    expect(maxSizeIndex).toBeGreaterThan(maxOpenIndex);
    const defaults = await loadConfig();
    expect(defaults.dlmmProLiveMaxSizeUsd).toBe(25);
    expect(defaults.dlmmProLiveMaxOpenPositions).toBe(1);
    vi.stubEnv("DLMM_PRO_LIVE_MAX_SIZE_USD", "900");
    vi.stubEnv("DLMM_PRO_LIVE_MAX_OPEN_POSITIONS", "9");
    const clamped = await loadConfig();
    expect(clamped.dlmmProLiveMaxSizeUsd).toBe(500);
    expect(clamped.dlmmProLiveMaxOpenPositions).toBe(5);
  });
});

describe("migration classification + defaults", () => {
  it("classifies secrets as secret-env even when DB-settable-looking", () => {
    expect(classifyConfigKeyForMigration("WALLET_PRIVATE_KEY")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("HELIUS_API_KEY")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("SOLANA_RPC_URL")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("SOLANA_RPC_FALLBACK_URL")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("GITHUB_TOKEN")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("CLOUDFLARE_API_TOKEN")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("CLOUDFLARE_ACCOUNT_ID")).toBe("secret-env");
    expect(classifyConfigKeyForMigration("PRISM_CREDENTIALS_FILE")).toBe("secret-env");
  });

  it("classifies DB specs db-settable and other known tuning tuning-toml", () => {
    expect(classifyConfigKeyForMigration("MIN_POOL_TVL_USD")).toBe("db-settable");
    expect(classifyConfigKeyForMigration("TA_GATE_ENABLED")).toBe("db-settable");
    expect(classifyConfigKeyForMigration("STABLECOIN_MINTS")).toBe("db-settable");
    expect(classifyConfigKeyForMigration("PAPER_TRADING")).toBe("tuning-toml");
    // TOKEN in the middle is not a credential suffix.
    expect(classifyConfigKeyForMigration("MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD")).toBe(
      "tuning-toml",
    );
  });

  it("classifies unknown names unknown", () => {
    expect(classifyConfigKeyForMigration("TOTALLY_MADE_UP_KEY")).toBe("unknown");
  });

  it("legacy map values are all canonical known keys", () => {
    expect(LEGACY_CONFIG_KEY_MAP.JEV_ENABLED).toBe("SYSTEMONE_ENABLED");
    expect(LEGACY_CONFIG_KEY_MAP.JEV_TIMEOUT_MS).toBe("SYSTEMONE_TIMEOUT_MS");
    expect(LEGACY_CONFIG_KEY_MAP.JEV_STRESS_HALVE_ENABLED).toBe("SYSTEMONE_STRESS_HALVE_ENABLED");
    expect(LEGACY_CONFIG_KEY_MAP.JEV_STRESS_HALVE_THRESHOLD).toBe(
      "SYSTEMONE_STRESS_HALVE_THRESHOLD",
    );
    for (const target of Object.values(LEGACY_CONFIG_KEY_MAP)) {
      expect(KNOWN_CONFIG_KEYS).toContain(target);
    }
    // Deleted v0.4.0 keys have no successor and classify unknown (quarantine).
    expect(classifyConfigKeyForMigration("TYPESAFEAI_API")).toBe("unknown");
    expect(classifyConfigKeyForMigration("JEV_BASE_URL")).toBe("unknown");
    expect(classifyConfigKeyForMigration("AGENTIC_MODE")).toBe("unknown");
  });

  it("maps legacy proposal-mode values onto canonical literals", () => {
    expect(mapLegacyConfigValue("AGENT_PROPOSAL_MODE", "veto")).toBe("autonomous");
    expect(mapLegacyConfigValue("AGENT_PROPOSAL_MODE", "suggest")).toBe("autonomous");
    expect(mapLegacyConfigValue("AGENT_PROPOSAL_MODE", "full")).toBe("supervised");
    expect(mapLegacyConfigValue("AGENT_PROPOSAL_MODE", "supervised")).toBe("supervised");
    expect(mapLegacyConfigValue("AGENT_PROPOSAL_MODE", "autonomous")).toBe("autonomous");
    expect(mapLegacyConfigValue("PAPER_TRADING", "veto")).toBe("veto");
  });

  it("intentional-empty allowlist members classify sanely", () => {
    expect(INTENTIONAL_EMPTY_KEYS.has("STABLECOIN_MINTS")).toBe(true);
    expect(INTENTIONAL_EMPTY_KEYS.has("WALLET_PRIVATE_KEY")).toBe(true);
    expect(INTENTIONAL_EMPTY_KEYS.has("AGENT_GATEWAY_TOKEN")).toBe(false);
    expect(classifyConfigKeyForMigration("WALLET_PRIVATE_KEY")).toBe("secret-env");
  });

  it("configDefaultFor returns evidenced defaults, never guesses", async () => {
    expect(configDefaultFor("ENTRY_SIZE_FLOOR_USD")).toBe("10");
    expect(configDefaultFor("ENTRY_STRATEGY_TYPE")).toBe("spot");
    expect(configDefaultFor("AUTONOMOUS_TOKEN_MODE")).toBe("off");
    expect(configDefaultFor("TOTALLY_MADE_UP_KEY")).toBeUndefined();
    await loadConfig();
    expect(configDefaultFor("SCAN_INTERVAL_MS")).toBe("600000");
    // Must mirror the loader default (armed at 2); a 0 here makes `prism config
    // migrate` drop an explicit legacy 0 and prints the wrong default.
    expect(configDefaultFor("POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES")).toBe("2");
  });
});

describe("config versioning + migration steps", () => {
  it("stamps and detects the marker (env wins over toml)", () => {
    expect(CONFIG_VERSION_MARKER(1)).toBe("# prism-config-version: 1");
    expect(CONFIG_VERSION_MARKER(2)).toBe("# prism-config-version: 2");
    expect(detectConfigVersion({ envText: "# prism-config-version: 1\nA=1" })).toBe(1);
    expect(detectConfigVersion({ tomlText: "# prism-config-version=1\n" })).toBe(1);
    expect(detectConfigVersion({ tomlText: CONFIG_VERSION_MARKER(2) })).toBe(2);
    expect(
      detectConfigVersion({
        envText: "# prism-config-version: 1",
        tomlText: "# prism-config-version: 9",
      }),
    ).toBe(1);
    expect(detectConfigVersion({ tomlText: CONFIG_VERSION_MARKER(1) })).toBe(1);
  });

  it("returns 0 for absent or garbage markers", () => {
    expect(detectConfigVersion({})).toBe(0);
    expect(detectConfigVersion({ envText: "A=1\nB=2" })).toBe(0);
    expect(detectConfigVersion({ envText: "# prism-config-version: abc" })).toBe(0);
  });

  it("ships the breaking 0→1 and 1→2 steps plus the non-breaking 2→3 prism.toml step", () => {
    expect(CURRENT_CONFIG_VERSION).toBe(3);
    expect(MIN_AUTO_MIGRATE_VERSION).toBe(2);
    expect(CONFIG_MIGRATION_STEPS).toHaveLength(3);
    const step = CONFIG_MIGRATION_STEPS[0]!;
    expect(step.from).toBe(0);
    expect(step.to).toBe(1);
    expect(step.breaking).toBe(true);
    expect(step.title).toContain("Legacy .env layout");
    expect(step.breakingChanges.join(" ")).toContain("secrets never move to config.yaml");
    const tomlStep = CONFIG_MIGRATION_STEPS[1]!;
    expect(tomlStep.from).toBe(1);
    expect(tomlStep.to).toBe(2);
    expect(tomlStep.breaking).toBe(true);
    expect(tomlStep.title).toBe("config.yaml → config.toml (TOML tuning layer)");
    expect(tomlStep.breakingChanges).toEqual([
      "config.yaml renamed to config.toml (rollback restores by extension)",
      "values re-serialized as TOML (strings quoted; pubkey lists as arrays)",
      "config show source label config.yaml → config.toml; _meta.configYamlPath → _meta.configTomlPath",
    ]);
    const prismStep = CONFIG_MIGRATION_STEPS[2]!;
    expect(prismStep.from).toBe(2);
    expect(prismStep.to).toBe(3);
    expect(prismStep.breaking).toBe(false);
    expect(prismStep.title).toContain("prism.toml");
    expect(prismStep.breakingChanges).toEqual([]);
  });

  it("isBreakingMigrationPath: 0 and 1 breaking, 2 and 3 clean, unknown future fail-safe", () => {
    expect(isBreakingMigrationPath(0)).toBe(true);
    expect(isBreakingMigrationPath(1)).toBe(true);
    expect(isBreakingMigrationPath(2)).toBe(false);
    expect(isBreakingMigrationPath(3)).toBe(false);
    expect(isBreakingMigrationPath(99)).toBe(true);
  });
});

describe("capital tier sizing (opt-in)", () => {
  it("manual is the default and leaves sizing untouched", () => {
    const cfg = defaultAppConfig({ capitalTier: "manual" });
    expect(applyCapitalTierDefaults(cfg)).toBe(cfg);
    expect(configDefaultFor("CAPITAL_TIER")).toBe("manual");
  });

  it("micro/standard/large fill conservative defaults only for unset keys", () => {
    vi.stubEnv("MIN_ENTRY_SIZE_USD", "17");
    const micro = applyCapitalTierDefaults(
      defaultAppConfig({ capitalTier: "micro", minEntrySizeUsd: 17 }),
    );
    expect(micro.maxEntrySizeUsd).toBe(25);
    expect(micro.entrySizeFloorUsd).toBe(5);
    expect(micro.maxOpenPositions).toBe(5);
    expect(micro.maxPositionsPerPool).toBe(1);
    // Explicit env wins over the tier.
    expect(micro.minEntrySizeUsd).toBe(17);

    const standard = applyCapitalTierDefaults(defaultAppConfig({ capitalTier: "standard" }));
    expect(standard.maxEntrySizeUsd).toBe(100);
    // MAX_POSITIONS_PER_POOL ships at 1 in EVERY tier (cap-10 A/B, 2026-12-22): the
    // per-pool cap is the concentration control, so the global slot count means
    // distinct pools. Raise it to 2 for deliberate stacking (ladder legs).
    expect(standard.maxPositionsPerPool).toBe(1);
    const large = applyCapitalTierDefaults(defaultAppConfig({ capitalTier: "large" }));
    expect(large.maxEntrySizeUsd).toBe(500);
    expect(large.maxPositionsPerPool).toBe(1);
  });

  it("auto derives from the paper portfolio and falls back to standard live", () => {
    expect(resolveCapitalTier("auto", true, 250)).toBe("micro");
    expect(resolveCapitalTier("auto", true, 2_000)).toBe("standard");
    expect(resolveCapitalTier("auto", true, 20_000)).toBe("large");
    expect(resolveCapitalTier("auto", false, 20_000)).toBe("standard");
    expect(resolveCapitalTier("manual", true, 250)).toBe("manual");
  });
});

describe("SIGHUP hot-reload planning", () => {
  it("applies only when every changed field is hot-reloadable", () => {
    const current = defaultAppConfig({ confidenceThreshold: 0.65 });
    const next = defaultAppConfig({ confidenceThreshold: 0.7 });
    const plan = planConfigReload(current, next);
    expect(plan.kind).toBe("apply");
    if (plan.kind !== "apply") throw new Error("expected apply");
    expect(plan.changed).toContain("confidenceThreshold");

    applyConfigReload(current, next);
    expect(current.confidenceThreshold).toBe(0.7);
  });

  it("rejects the whole reload when a restart-only field changed", () => {
    const current = defaultAppConfig({ confidenceThreshold: 0.65, solanaRpcUrl: "https://a" });
    const next = defaultAppConfig({ confidenceThreshold: 0.7, solanaRpcUrl: "https://b" });
    const plan = planConfigReload(current, next);
    expect(plan.kind).toBe("reject");
    if (plan.kind !== "reject") throw new Error("expected reject");
    expect(plan.restartOnly).toContain("solanaRpcUrl");
    expect(plan.changed).toContain("confidenceThreshold");
  });

  it("no-ops when nothing changed", () => {
    const cfg = defaultAppConfig();
    expect(planConfigReload(cfg, defaultAppConfig()).kind).toBe("noop");
  });

  it("rejects a reload whose config.toml cannot be parsed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-reload-toml-"));
    const previous = process.env.PRISM_CONFIG_DIR;
    process.env.PRISM_CONFIG_DIR = dir;
    try {
      fs.writeFileSync(path.join(dir, "config.toml"), "broken = [\n");
      const resolved = resolveHotReloadEnv();
      // Empty values would reload code defaults over every TOML override.
      expect(resolved.error).toContain("config.toml");
    } finally {
      if (previous === undefined) delete process.env.PRISM_CONFIG_DIR;
      else process.env.PRISM_CONFIG_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses .env inline comments and quoted values like the startup loader", () => {
    const parsed = parseDotEnvText('CONFIDENCE_THRESHOLD=0.9 # threshold\nNAME="a b"\n');
    expect(parsed.get("CONFIDENCE_THRESHOLD")).toBe("0.9");
    expect(parsed.get("NAME")).toBe("a b");
  });

  it("merges .env into ordinary empty process values before config.toml", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-reload-precedence-"));
    const previous = process.env.PRISM_CONFIG_DIR;
    process.env.PRISM_CONFIG_DIR = dir;
    try {
      fs.writeFileSync(
        path.join(dir, ".env"),
        "VOLUME_AUTH_THRESHOLD=0.7\nSTABLECOIN_MINTS=from-env-file\n",
      );
      fs.writeFileSync(
        path.join(dir, "config.toml"),
        'VOLUME_AUTH_THRESHOLD = 0.85\nSTABLECOIN_MINTS = "from-toml"\n',
      );
      const resolved = resolveHotReloadEnv({
        ...process.env,
        VOLUME_AUTH_THRESHOLD: "",
        STABLECOIN_MINTS: "",
      });
      expect(resolved.error).toBeNull();
      // Ordinary empty = unset: .env fills it and beats config.toml, matching
      // what `prism config show` reports for the same layers.
      expect(resolved.env.VOLUME_AUTH_THRESHOLD).toBe("0.7");
      // Intentional-empty keys keep the operator's "" in every layer.
      expect(resolved.env.STABLECOIN_MINTS).toBe("");
      expect(
        resolveConfigKeySource("VOLUME_AUTH_THRESHOLD", {
          rawEnv: { VOLUME_AUTH_THRESHOLD: "" },
          dotEnv: parseDotEnvText("VOLUME_AUTH_THRESHOLD=0.7\n"),
          toml: new Map([["VOLUME_AUTH_THRESHOLD", "0.85"]]),
        }).source,
      ).toBe(".env");
    } finally {
      if (previous === undefined) delete process.env.PRISM_CONFIG_DIR;
      else process.env.PRISM_CONFIG_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(isRoot)("rejects a reload whose .env is unreadable (EACCES, not absent)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-reload-dotenv-"));
    const previous = process.env.PRISM_CONFIG_DIR;
    process.env.PRISM_CONFIG_DIR = dir;
    try {
      fs.writeFileSync(path.join(dir, ".env"), "VOLUME_AUTH_THRESHOLD=0.7\n");
      fs.chmodSync(dir, 0o600);
      try {
        const resolved = resolveHotReloadEnv();
        expect(resolved.error).toContain(".env");
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    } finally {
      if (previous === undefined) delete process.env.PRISM_CONFIG_DIR;
      else process.env.PRISM_CONFIG_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("risk gates read the shared config object after a reload", async () => {
    const config = defaultAppConfig({ confidenceThreshold: 0.9 });
    const layer = Layer.provide(RiskLiveFromConfig, Layer.succeed(ConfigService, config));
    const evaluate = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const risk = yield* RiskService;
          return risk.evaluate(
            {
              action: "ENTER",
              poolAddress: "TestPool111111111111111111111111111111111111",
              confidence: 0.8,
              positionSizeUsd: 1_000,
              reasoning: "hot-reload consumer test",
            },
            {
              openPositions: [],
              portfolioValueUsd: 10_000,
              recentPnlUsd: 0,
              poolAddress: "TestPool111111111111111111111111111111111111",
            },
            { drawdownExceeded: false, withinAllocationCap: true, allocationHeadroomUsd: 5_000 },
            { stopLossBreached: false, exitPriorityApproved: false },
            { haltBlocksEnter: false, poolCountBlocksEnter: false },
          );
        }).pipe(Effect.provide(layer)),
      );
    expect((await evaluate()).approved).toBe(false);
    Object.assign(config, { confidenceThreshold: 0.65 });
    expect((await evaluate()).approved).toBe(true);
  });
});

describe("ENTRY_MAX_1H_PUMP_PCT (1h entry-overextension guard)", () => {
  it("defaults to 0 (completely inert) and loads/clamps env values 0..200", async () => {
    vi.stubEnv("ENTRY_MAX_1H_PUMP_PCT", undefined);
    const defaults = await loadConfig();
    expect(defaults.entryMax1hPumpPct).toBe(0);

    vi.stubEnv("ENTRY_MAX_1H_PUMP_PCT", "8");
    const enabled = await loadConfig();
    expect(enabled.entryMax1hPumpPct).toBe(8);

    vi.stubEnv("ENTRY_MAX_1H_PUMP_PCT", "250");
    const clampedHigh = await loadConfig();
    expect(clampedHigh.entryMax1hPumpPct).toBe(200);

    vi.stubEnv("ENTRY_MAX_1H_PUMP_PCT", "-5");
    const clampedLow = await loadConfig();
    expect(clampedLow.entryMax1hPumpPct).toBe(0);
  });

  it("is DB-settable with the same bounds and applies onto AppConfig", () => {
    const spec = findDbConfigSpec("ENTRY_MAX_1H_PUMP_PCT");
    expect(spec).toBeDefined();
    expect(spec).toMatchObject({ kind: "number", min: 0, max: 200, default: 0 });
    expect(parseDbConfigValue(spec!, "8")).toBe(8);
    expect(parseDbConfigValue(spec!, "250")).toBe(200);

    const applied = applyDbConfigOverrides(
      asOwner<AppConfig>(defaultAppConfig()),
      new Map([[dbConfigKey("ENTRY_MAX_1H_PUMP_PCT"), "8"]]),
    );
    expect(applied.entryMax1hPumpPct).toBe(8);
  });

  it("is hot-reloadable at a cycle boundary", () => {
    const current = defaultAppConfig();
    const next = defaultAppConfig({ entryMax1hPumpPct: 8 });
    const plan = planConfigReload(current, next);
    expect(plan.kind).toBe("apply");
    if (plan.kind !== "apply") throw new Error("expected apply");
    expect(plan.changed).toContain("entryMax1hPumpPct");

    applyConfigReload(current, next);
    expect(current.entryMax1hPumpPct).toBe(8);
  });
});

describe("SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED (OOR-above single-sided-Y profit lock)", () => {
  it("defaults false and honors an explicit env opt-in", async () => {
    vi.stubEnv("SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED", undefined);
    expect((await loadConfig()).singleSidedOorAboveExitEnabled).toBe(false);
    vi.stubEnv("SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED", "true");
    expect((await loadConfig()).singleSidedOorAboveExitEnabled).toBe(true);
  });

  it("is DB-settable as a boolean and applies onto AppConfig", () => {
    const spec = findDbConfigSpec("SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED");
    expect(spec).toBeDefined();
    expect(spec).toMatchObject({
      kind: "boolean",
      field: "singleSidedOorAboveExitEnabled",
    });
    expect(parseDbConfigValue(spec!, "true")).toBe(true);
    expect(parseDbConfigValue(spec!, "false")).toBe(false);

    const applied = applyDbConfigOverrides(
      asOwner<AppConfig>(defaultAppConfig()),
      new Map([[dbConfigKey("SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED"), "true"]]),
    );
    expect(applied.singleSidedOorAboveExitEnabled).toBe(true);
  });

  it("is hot-reloadable at a cycle boundary", () => {
    const current = defaultAppConfig();
    const next = defaultAppConfig({ singleSidedOorAboveExitEnabled: true });
    const plan = planConfigReload(current, next);
    expect(plan.kind).toBe("apply");
    if (plan.kind !== "apply") throw new Error("expected apply");
    expect(plan.changed).toContain("singleSidedOorAboveExitEnabled");

    applyConfigReload(current, next);
    expect(current.singleSidedOorAboveExitEnabled).toBe(true);
  });
});
