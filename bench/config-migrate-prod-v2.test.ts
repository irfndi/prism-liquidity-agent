/**
 * Production-shaped v2 → v3 migration proof.
 *
 * Mirrors the live prism-agent / prism-paper-flip v2 layout (real Tier 0 pins,
 * Dec-24 guards, copy-signals, pubkey-list arrays, trailing TP, settlement
 * impact cap, DLMM Pro live switch off, secrets in .env) and proves the CLI
 * migration is equivalence-preserving:
 *  - `prism config migrate --verify-equivalent --dry-run` exits 0, reports zero
 *    effective-AppConfig drift, and leaves every file untouched.
 *  - apply writes prism.toml + an updated v3 config.toml, keeps every secret
 *    exclusively in .env (0600, zero leakage into prism.toml/config.toml), and
 *    resolves to a deep-equal AppConfig before vs after.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import { loadConfigSnapshot, type AppConfig } from "../engine/config-service.js";
import {
  INTENTIONAL_EMPTY_KEYS,
  admitConfigTomlValues,
  parseConfigTomlText,
  parseDotEnvText,
} from "../engine/config-toml.js";
import { applyPrismTomlLayer, parsePrismTomlText } from "../engine/config/prism-toml.js";
import { parseTier0TomlText } from "../engine/config/tier0.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.ts");
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const PYUSD = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo";
const EURC = "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr";
const SOL = "So11111111111111111111111111111111111111112";

const SECRETS = {
  helius: "fake-helius-key-0001",
  wallet: "fake-wallet-private-key-not-real",
  telegram: "fake-telegram-token:notreal",
  copySignals: "fake-copy-signals-token-not-real",
  jupiter: "fake-jupiter-key-0001",
};

// `# prism-config-version: 2` + secrets/env-only keys + a few Tier 0 pins.
const V2_ENV = [
  "# prism-config-version: 2",
  `HELIUS_API_KEY=${SECRETS.helius}`,
  `SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=${SECRETS.helius}`,
  "SOLANA_RPC_FALLBACK_URL=https://solana-rpc.publicnode.com",
  `WALLET_PRIVATE_KEY=${SECRETS.wallet}`,
  `TELEGRAM_BOT_TOKEN=${SECRETS.telegram}`,
  "TELEGRAM_CHAT_ID=123456789",
  `COPY_SIGNALS_TOKEN=${SECRETS.copySignals}`,
  `JUPITER_API_KEY=${SECRETS.jupiter}`,
  "PAPER_TRADING=false",
  "MAX_OPEN_POSITIONS=4",
  "MAX_ENTRY_SIZE_PCT=0.04",
  "MAX_DAILY_DRAWDOWN_PCT=8",
  "MIN_POOL_TVL_USD=75000",
  "MARKET_SCAN_ENABLED=true",
  "POOL_PNL_KILL_SWITCH_ENABLED=true",
  "",
].join("\n");

// Production-shaped tuning, including the Dec-24 guard keys, copy-signals,
// pubkey-list arrays, trailing take-profit, settlement impact cap and the
// DLMM Pro live switch left off.
const V2_TOML = [
  "# prism-config-version: 2",
  "MAX_LOSS_PCT = 0.15",
  "CONFIDENCE_THRESHOLD = 0.7",
  "MIN_FEE_IL_RATIO = 1.2",
  "MIN_BIN_UTILIZATION = 0.3",
  "MAX_REBALANCE_RANGE_BINS = 200",
  "MIN_FEE_TO_LVR_RATIO = 0.5",
  'FEE_DESTINATION = "accumulate-sol"',
  "TRAILING_TP_ACTIVATION_PCT = 5",
  "TRAILING_TP_DROP_PCT = 1",
  "EXIT_SETTLEMENT_MAX_IMPACT_BPS = 300",
  "DLMM_PRO_LIVE_ENABLED = false",
  `STABLECOIN_MINTS = [${[USDC, USDT, PYUSD, EURC].map((mint) => `"${mint}"`).join(", ")}]`,
  `ALLOWED_QUOTE_MINTS = [${[SOL, USDC, USDT, PYUSD, EURC].map((mint) => `"${mint}"`).join(", ")}]`,
  "COPY_SIGNALS_ENABLED = true",
  'COPY_SIGNALS_ENDPOINT = "http://127.0.0.1:8787/signals"',
  'COPY_SIGNAL_WALLETS = "11111111111111111111111111111111"',
  "COPY_SIGNALS_STALE_MS = 900000",
  "COPY_SIGNALS_MAX_BOOST = 0.05",
  "ENTRY_UTC_SESSION_GATE_ENABLED = true",
  "ENTRY_UTC_SESSION_START_HOUR = 0",
  "ENTRY_UTC_SESSION_END_HOUR = 23",
  "POOL_LOSS_MEMORY_GATE_ENABLED = true",
  "EXIT_LOSS_CAP_ORDER_GUARD_ENABLED = true",
  "HEAVY_LOSS_COOLDOWN_MS = 3600000",
  "HEAVY_LOSS_COOLDOWN_PCT = 0.05",
  "OOR_GRACE_PERIOD_MS = 1800000",
  "OOR_COOLDOWN_MS = 14400000",
  "REPEAT_OOR_COOLDOWN_MS = 43200000",
  "VOLATILITY_ADAPTIVE_RANGES = true",
  "ENTRY_RANGE_HALF_WIDTH_BINS = 0",
  "AUTO_COMPOUND_FEES = false",
  "MIN_COMPOUND_FEES_USD = 0.05",
  "SCAN_INTERVAL_MS = 60000",
  "TAKE_PROFIT_PCT = 0.15",
  "MAX_POSITIONS_PER_POOL = 2",
  "",
].join("\n");

interface MigrateFixture {
  readonly dir: string;
  readonly configDir: string;
  readonly envPath: string;
  readonly tomlPath: string;
  readonly prismPath: string;
  readonly yamlPath: string;
  readonly dbPath: string;
  readonly home: string;
}

interface MigrateEquivalenceJson {
  readonly equivalent: boolean;
  readonly deltaCount: number;
  readonly deltas: ReadonlyArray<{ field: string; before: string; after: string }>;
  readonly error: string | null;
}

interface MigratePlanJson {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly breaking: boolean;
  readonly prism: { preset: string; provider: string; values: Record<string, string> };
  readonly move: ReadonlyArray<{
    key: string;
    to: string;
    tomlKey?: string;
    via?: string;
  }>;
  readonly quarantine: ReadonlyArray<{ key: string }>;
}

interface MigrateJsonPayload {
  readonly plan: MigratePlanJson;
  readonly applied: boolean;
  readonly equivalence: MigrateEquivalenceJson;
}

interface ConfigShowEntry {
  readonly value: string | null;
  readonly source: string | null;
}

interface ConfigShowJson {
  readonly [key: string]: ConfigShowEntry | undefined;
}

const tempDirs: string[] = [];

function makeConfigDir(): MigrateFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-migrate-prod-"));
  tempDirs.push(dir);
  const home = path.join(dir, "home");
  const configDir = path.join(dir, "config");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const envPath = path.join(configDir, ".env");
  const tomlPath = path.join(configDir, "config.toml");
  fs.writeFileSync(envPath, V2_ENV, { mode: 0o600 });
  fs.writeFileSync(tomlPath, V2_TOML, { mode: 0o600 });
  return {
    dir,
    configDir,
    envPath,
    tomlPath,
    prismPath: path.join(configDir, "prism.toml"),
    yamlPath: path.join(configDir, "config.yaml"),
    dbPath: path.join(dir, "data", "prism.db"),
    home,
  };
}

function cliEnv(fixture: MigrateFixture) {
  return {
    PATH: process.env.PATH ?? "",
    HOME: fixture.home,
    NO_COLOR: "1",
    PRISM_CONFIG_DIR: fixture.configDir,
    PRISM_DATA_DIR: path.join(fixture.dir, "data"),
    SQLITE_DB_PATH: fixture.dbPath,
    PRISM_LOGS_DIR: path.join(fixture.dir, "logs"),
    PRISM_API_URL: "http://127.0.0.1:9",
    PRISM_TELEMETRY: "off",
  };
}

function runCli(fixture: MigrateFixture, args: readonly string[]) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: fixture.dir,
    env: cliEnv(fixture),
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

interface LayerTexts {
  readonly prismToml: string | null;
  readonly dotEnv: string | null;
  readonly configToml: string | null;
}

function fillEnvLayer(
  env: Record<string, string | undefined>,
  values: Iterable<readonly [string, string]>,
): void {
  for (const [key, value] of values) {
    if (env[key] === undefined || (env[key] === "" && !INTENTIONAL_EMPTY_KEYS.has(key))) {
      env[key] = value;
    }
  }
}

/** Runtime layer precedence (prism.toml > env > .env > config.toml) over texts. */
function envFromLayerTexts(texts: LayerTexts, configDir: string) {
  const env: Record<string, string | undefined> = {};
  if (texts.prismToml !== null) {
    const layer = parsePrismTomlText(texts.prismToml);
    expect(layer.parseError).toBeNull();
    applyPrismTomlLayer(layer.values, env, configDir);
  }
  if (texts.dotEnv !== null) fillEnvLayer(env, parseDotEnvText(texts.dotEnv));
  if (texts.configToml !== null) {
    const admitted = admitConfigTomlValues(parseConfigTomlText(texts.configToml).values);
    fillEnvLayer(env, admitted.values);
  }
  return env;
}

async function loadConfigForTexts(
  texts: LayerTexts,
  configDir: string,
  dbPath: string,
): Promise<AppConfig> {
  const env = {
    ...envFromLayerTexts(texts, configDir),
    SQLITE_DB_PATH: dbPath,
    NODE_ENV: "test",
  };
  return Effect.runPromise(loadConfigSnapshot(env));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("prism config migrate production-shaped v2 → v3", () => {
  it("dry-run --verify-equivalent reports zero drift and writes nothing", () => {
    const fixture = makeConfigDir();
    const envBefore = fs.readFileSync(fixture.envPath, "utf8");
    const tomlBefore = fs.readFileSync(fixture.tomlPath, "utf8");

    const dry = runCli(fixture, [
      "config",
      "migrate",
      "--verify-equivalent",
      "--dry-run",
      "--json",
    ]);
    expect(dry.stderr).not.toContain("Equivalence check: FAILED");
    expect(dry.status, `dry-run failed:\n${dry.stdout}\n${dry.stderr}`).toBe(0);

    const start = dry.stdout.indexOf("{");
    const end = dry.stdout.lastIndexOf("}");
    expect(start, `no JSON in output:\n${dry.stdout}`).toBeGreaterThanOrEqual(0);
    // SAFETY: `config migrate --dry-run --json` emits one documented JSON payload on stdout.
    const payload = JSON.parse(dry.stdout.slice(start, end + 1)) as MigrateJsonPayload;
    expect(payload.equivalence).toMatchObject({
      equivalent: true,
      deltaCount: 0,
      deltas: [],
      error: null,
    });
    expect(payload.applied).toBe(false);

    // The plan moves every Tier 0 pin into prism.toml and preserves the v2
    // Tier 1 derivations as explicit config.toml pins.
    const plan = payload.plan;
    expect(plan.fromVersion).toBe(2);
    expect(plan.toVersion).toBe(3);
    expect(plan.breaking).toBe(false);
    expect(plan.prism.preset).toBe("balanced");
    expect(plan.prism.provider).toBe("custom");
    expect(plan.prism.values).toMatchObject({
      "risk.max_open_positions": "4",
      "risk.max_position_size_pct": "0.04",
      "risk.max_daily_drawdown_pct": "8",
      "risk.min_pool_tvl_usd": "75000",
      "trading.paper": "false",
      "lanes.market_scan": "true",
      "kill_switches.pool_loss_breaker": "true",
    });
    expect(plan.move).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "MAX_OPEN_POSITIONS", to: "prism.toml", via: "tier0" }),
        expect.objectContaining({ key: "MIN_POOL_TVL_USD", to: "prism.toml", via: "tier0" }),
        expect.objectContaining({
          key: "MARKET_SCAN_TOP_K",
          to: "config.toml",
          via: "tier1-preserve",
        }),
      ]),
    );
    expect(plan.quarantine).toEqual([]);

    // Dry-run must touch nothing: no prism.toml, no backups, identical bytes.
    expect(fs.existsSync(fixture.prismPath)).toBe(false);
    expect(fs.readFileSync(fixture.envPath, "utf8")).toBe(envBefore);
    expect(fs.readFileSync(fixture.tomlPath, "utf8")).toBe(tomlBefore);
    expect(fs.readdirSync(fixture.configDir).filter((name) => name.includes(".bak."))).toEqual([]);
  });

  it("apply --verify-equivalent migrates files, keeps secrets in .env, and is AppConfig-equivalent", async () => {
    const fixture = makeConfigDir();
    const applied = runCli(fixture, ["config", "migrate", "--verify-equivalent"]);
    expect(applied.status, `apply failed:\n${applied.stdout}\n${applied.stderr}`).toBe(0);
    expect(applied.stdout).toContain(
      "Equivalence check: OK — effective AppConfig is identical before and after migration.",
    );
    expect(applied.stdout).toContain("Applied.");

    expect(fs.existsSync(fixture.prismPath)).toBe(true);
    expect(fs.existsSync(fixture.yamlPath)).toBe(false);
    expect(modeOf(fixture.envPath)).toBe(0o600);
    expect(modeOf(fixture.tomlPath)).toBe(0o600);
    expect(modeOf(fixture.prismPath)).toBe(0o600);

    const envAfter = fs.readFileSync(fixture.envPath, "utf8");
    const tomlAfter = fs.readFileSync(fixture.tomlPath, "utf8");
    const prismAfter = fs.readFileSync(fixture.prismPath, "utf8");

    // Version markers.
    expect(envAfter.split("\n")[0]).toBe("# prism-config-version: 3");
    expect(tomlAfter.split("\n")[0]).toBe("# prism-config-version: 3");

    // Every secret lives exclusively in .env — zero leakage into the tuning files.
    for (const secret of Object.values(SECRETS)) {
      expect(envAfter).toContain(secret);
      expect(tomlAfter).not.toContain(secret);
      expect(prismAfter).not.toContain(secret);
    }
    const envKeys = [...parseDotEnvText(envAfter).keys()];
    expect(new Set(envKeys)).toEqual(
      new Set([
        "HELIUS_API_KEY",
        "SOLANA_RPC_URL",
        "SOLANA_RPC_FALLBACK_URL",
        "WALLET_PRIVATE_KEY",
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_CHAT_ID",
        "COPY_SIGNALS_TOKEN",
        "JUPITER_API_KEY",
      ]),
    );

    // Tier 0 keys leave .env/config.toml and land in prism.toml.
    expect(envAfter).not.toMatch(/^MAX_OPEN_POSITIONS=/m);
    expect(envAfter).not.toMatch(/^MIN_POOL_TVL_USD=/m);
    expect(envAfter).not.toMatch(/^MARKET_SCAN_ENABLED=/m);
    expect(tomlAfter).not.toMatch(/^MAX_OPEN_POSITIONS\s*=/m);
    expect(tomlAfter).not.toMatch(/^MIN_POOL_TVL_USD\s*=/m);
    expect(tomlAfter).not.toMatch(/^MARKET_SCAN_ENABLED\s*=/m);

    const prismLayer = parseTier0TomlText(prismAfter);
    expect(prismLayer.ok).toBe(true);
    if (prismLayer.ok) {
      expect(prismLayer.preset).toBe("balanced");
      expect(prismLayer.provider).toBe("custom");
      expect(prismLayer.values.get("MAX_OPEN_POSITIONS")).toBe("4");
      expect(prismLayer.values.get("MAX_ENTRY_SIZE_PCT")).toBe("0.04");
      expect(prismLayer.values.get("MAX_DAILY_DRAWDOWN_PCT")).toBe("8");
      expect(prismLayer.values.get("MIN_POOL_TVL_USD")).toBe("75000");
      expect(prismLayer.values.get("PAPER_TRADING")).toBe("false");
      expect(prismLayer.values.get("MARKET_SCAN_ENABLED")).toBe("true");
      expect(prismLayer.values.get("POOL_PNL_KILL_SWITCH_ENABLED")).toBe("true");
    }

    // Tuning keys survive in config.toml; secrets never appear there.
    for (const expected of [
      'FEE_DESTINATION = "accumulate-sol"',
      "TRAILING_TP_ACTIVATION_PCT = 5",
      "TRAILING_TP_DROP_PCT = 1",
      "EXIT_SETTLEMENT_MAX_IMPACT_BPS = 300",
      "DLMM_PRO_LIVE_ENABLED = false",
      "COPY_SIGNALS_ENABLED = true",
      'COPY_SIGNALS_ENDPOINT = "http://127.0.0.1:8787/signals"',
      "COPY_SIGNALS_STALE_MS = 900000",
      "COPY_SIGNALS_MAX_BOOST = 0.05",
      "ENTRY_UTC_SESSION_GATE_ENABLED = true",
      "ENTRY_UTC_SESSION_START_HOUR = 0",
      "ENTRY_UTC_SESSION_END_HOUR = 23",
      "POOL_LOSS_MEMORY_GATE_ENABLED = true",
      "EXIT_LOSS_CAP_ORDER_GUARD_ENABLED = true",
      "HEAVY_LOSS_COOLDOWN_MS = 3600000",
      "HEAVY_LOSS_COOLDOWN_PCT = 0.05",
      "MIN_FEE_IL_RATIO = 1.2",
      "CONFIDENCE_THRESHOLD = 0.7",
      "MAX_POSITIONS_PER_POOL = 2",
    ]) {
      expect(tomlAfter).toContain(expected);
    }

    // Pubkey lists stay TOML string arrays (never comma-collapsed strings).
    expect(tomlAfter).toContain(
      `STABLECOIN_MINTS = [${[USDC, USDT, PYUSD, EURC].map((mint) => `"${mint}"`).join(", ")}]`,
    );
    expect(tomlAfter).toContain(
      `ALLOWED_QUOTE_MINTS = [${[SOL, USDC, USDT, PYUSD, EURC].map((mint) => `"${mint}"`).join(", ")}]`,
    );

    // Tier 1 derivations that prism.toml activation would shift are pinned to
    // their v2 effective values in config.toml. The runtime-policy outputs
    // (T1-14 trailing stop, T1-13 exit-impact cap) are pinned too so the
    // explicit branches keep the v2 policy instead of activating derivation.
    for (const pin of [
      "MIN_ENTRY_SIZE_PCT = 0",
      "MARKET_SCAN_TOP_K = 30",
      "MARKET_SCAN_UNIVERSE_PAGE_SIZE = 0",
      "MIN_REBALANCE_NET_BENEFIT_USD = 10",
      "HARVEST_MIN_NET_USD = 0.02",
      "EXPECTED_PROFIT_MIN_NET_USD = 0",
      "TRAILING_STOP_PCT = 0.1",
      "EXIT_IMPACT_MAX_PCT = 0.05",
    ]) {
      expect(tomlAfter).toContain(pin);
    }

    // Deep-equal effective AppConfig before vs after (runtime derivation
    // markers normalized: the pinned policy outputs keep their behavior).
    const beforeTexts: LayerTexts = {
      prismToml: null,
      dotEnv: V2_ENV,
      configToml: V2_TOML,
    };
    const afterTexts: LayerTexts = {
      prismToml: prismAfter,
      dotEnv: envAfter,
      configToml: tomlAfter,
    };
    const before = await loadConfigForTexts(beforeTexts, fixture.configDir, fixture.dbPath);
    const after = await loadConfigForTexts(afterTexts, fixture.configDir, fixture.dbPath);
    expect(before.tier0Active).toBeUndefined();
    expect(after.tier0Active).toBe(true);
    expect(after.trailingStopPctExplicit).toBe(true);
    expect(after.trailingStopPct).toBe(before.trailingStopPct);
    expect(after.exitImpactMaxPctExplicit).toBe(true);
    expect(after.exitImpactMaxPct).toBe(before.exitImpactMaxPct);
    expect({
      ...after,
      tier0Active: before.tier0Active,
      trailingStopPctExplicit: before.trailingStopPctExplicit,
      exitImpactMaxPctExplicit: before.exitImpactMaxPctExplicit,
    }).toEqual(before);

    // Persisted sets/arrays survived the migration intact.
    expect(after.stablecoinMints).toEqual(before.stablecoinMints);
    expect(after.allowedQuoteMints).toEqual(before.allowedQuoteMints);
    expect(after.feeDestination).toBe("accumulate-sol");
    expect(after.trailingTpActivationPct).toBe(5);
    expect(after.trailingTpDropPct).toBe(1);
    expect(after.exitSettlementMaxImpactBps).toBe(300);
    expect(after.dlmmProLiveEnabled).toBe(false);

    // `config show` provenance reports the pinned tuning key honestly (not
    // as a derived value) and resolves its Tier 0 alias from prism.toml.
    const shownTopK = runCli(fixture, ["config", "show", "--json", "--key", "MARKET_SCAN_TOP_K"]);
    expect(shownTopK.status).toBe(0);
    const topKStart = shownTopK.stdout.indexOf("{");
    const topKEnd = shownTopK.stdout.lastIndexOf("}");
    expect(topKStart).toBeGreaterThanOrEqual(0);
    // SAFETY: `config show --json --key <key>` emits one keyed JSON object on stdout.
    const topKJson = JSON.parse(shownTopK.stdout.slice(topKStart, topKEnd + 1)) as ConfigShowJson;
    expect(topKJson.MARKET_SCAN_TOP_K).toMatchObject({ value: "30", source: "config.toml" });

    const shownTier0 = runCli(fixture, [
      "config",
      "show",
      "--json",
      "--key",
      "risk.max_open_positions",
    ]);
    expect(shownTier0.status).toBe(0);
    const tier0Start = shownTier0.stdout.indexOf("{");
    const tier0End = shownTier0.stdout.lastIndexOf("}");
    expect(tier0Start).toBeGreaterThanOrEqual(0);
    // SAFETY: `config show --json --key <alias>` emits one keyed JSON object on stdout.
    const tier0Json = JSON.parse(
      shownTier0.stdout.slice(tier0Start, tier0End + 1),
    ) as ConfigShowJson;
    expect(tier0Json.MAX_OPEN_POSITIONS).toMatchObject({ value: "4", source: "toml" });
  });
});
