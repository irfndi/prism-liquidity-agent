/**
 * Issue #888 Phase 1 (`docs/config-layers.md` PR 1–3): Tier 0 prism.toml
 * schema + strict loader + precedence + hot reload, presets + setup writes,
 * provenance in config show, profile config↔data dir pairing, and the
 * v2→v3 config migration with rollback.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigProvider, Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { loadEnvFileQuiet } from "../engine/load-env.js";
import {
  applyConfigTomlLayer,
  parseDotEnvText,
  resolveConfigKeySource,
} from "../engine/config-toml.js";
import {
  applyPrismTomlLayer,
  loadPrismTomlLayer,
  serializeTier0Toml,
} from "../engine/config/prism-toml.js";
import { expandTier0Preset, parseTier0TomlText, TIER0_ENV_KEYS } from "../engine/config/tier0.js";
import { DEFAULT_TIER0_PRESET, TIER0_PRESET_NAMES } from "../engine/config/presets.js";
import {
  ConfigService,
  ConfigLive,
  clearConfigWarnings,
  reloadConfigSnapshotStrict,
} from "../engine/config-service.js";
import {
  applyConfigReload,
  planConfigReload,
  requestConfigReload,
  reloadConfigAtCycleBoundary,
  resolveHotReloadEnv,
} from "../engine/config/hot-reload.js";
import {
  getPrismConfigDir,
  getPrismDataDir,
  getPrismDbPath,
  inspectProfileDirPairing,
  pairedDataDirForConfigDir,
  pairedDbPathForConfigDir,
  profileDbCollisionError,
} from "../engine/paths.js";
import {
  buildPrismTomlContent,
  planPrismTomlWrite,
  resolveSetupPreset,
  type SetupAnswers,
} from "../cli/setup.js";
import {
  buildShowRows,
  configMeta,
  loadFileLayerMaps,
  layerMapsOf,
  prismShadowWarnings,
} from "../cli/lib/config-layers.js";
import { runMigrate, MigrateRefusedError } from "../cli/lib/config-migrate.js";
import { runRollback, listConfigBackups } from "../cli/lib/config-rollback.js";
import {
  checkPrismShadowedConfig,
  checkPrismTomlConfig,
  checkProfileDataDirPairing,
} from "../cli/doctor.js";
import { defaultAppConfig } from "./helpers.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.ts");
const tempDirs: string[] = [];

function mkdtemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearConfigWarnings();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o600 });
}

function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

const baseAnswers: SetupAnswers = {
  heliusKey: "",
  walletKey: "",
  watchlistPools: "",
  paperTrading: true,
  rpcUrl: "",
  rpcFallbackUrl: "",
  jupiterApiKey: "",
  poolSource: "market-scan",
  autoSwapEntry: false,
};

function childEnv(home: string, overrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    PRISM_INSTALL_DIR: path.join(home, "install"),
    PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
    PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
    SQLITE_DB_PATH: path.join(home, ".local", "share", "prism", "prism.db"),
    PRISM_API_URL: "http://127.0.0.1:9",
    PRISM_TELEMETRY: "off",
    ...overrides,
  })) {
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
  }
  for (const key of [
    "MAX_ENTRY_SIZE_PCT",
    "MAX_OPEN_POSITIONS",
    "MIN_POOL_TVL_USD",
    "MIN_ENTRY_SIZE_USD",
    "MAX_DAILY_DRAWDOWN_PCT",
    "MAX_PER_POOL_ALLOCATION_PCT",
    "STOP_LOSS_PCT",
    "PAPER_TRADING",
    "MARKET_SCAN_ENABLED",
    "HELIUS_API_KEY",
    "SOLANA_RPC_URL",
  ]) {
    if (!(key in overrides)) delete env[key];
  }
  return env;
}

interface CliTextResult {
  readonly exitCode: number;
  readonly output: string;
}

function runCliText(env: Record<string, string>, args: string[]): CliTextResult {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const decoder = new TextDecoder();
  return {
    exitCode: result.exitCode ?? -1,
    output: decoder.decode(result.stdout) + decoder.decode(result.stderr),
  };
}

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

describe("Tier 0 schema + strict prism.toml loader", () => {
  it("expands every preset into the complete Tier 0 map and lets explicit keys override", () => {
    expect(DEFAULT_TIER0_PRESET).toBe("balanced");
    expect([...TIER0_PRESET_NAMES]).toEqual(["conservative", "balanced", "research"]);
    for (const preset of TIER0_PRESET_NAMES) {
      const bundle = expandTier0Preset(preset);
      expect([...bundle.keys()].sort()).toEqual([...TIER0_ENV_KEYS].sort());
      expect(bundle.get("PAPER_TRADING")).toBe("true");
      expect(bundle.get("POOL_PNL_KILL_SWITCH_ENABLED")).toBe("true");
    }
    expect(expandTier0Preset("conservative").get("MAX_ENTRY_SIZE_PCT")).toBe("0.025");
    expect(expandTier0Preset("conservative").get("MIN_POOL_TVL_USD")).toBe("100000");
    expect(expandTier0Preset("balanced").get("MAX_OPEN_POSITIONS")).toBe("5");
    expect(expandTier0Preset("balanced").get("MAX_DAILY_DRAWDOWN_PCT")).toBe("8");
    expect(expandTier0Preset("research").get("MAX_ENTRY_SIZE_PCT")).toBe("0.01");
    for (const key of [
      "LADDER_ENABLED",
      "MARKET_SCAN_RUNNER_ENABLED",
      "LAUNCH_EXECUTION_ENABLED",
      "LAUNCH_SCAN_ENABLED",
      "HOT_WINDOW_ENABLED",
      "FALLEN_ANGEL_ENABLED",
    ]) {
      expect(expandTier0Preset("research").get(key), key).toBe("true");
      expect(expandTier0Preset("balanced").get(key), key).toBe("false");
    }

    const parsed = parseTier0TomlText(
      `schema_version = 1\npreset = "conservative"\n[risk]\nmax_open_positions = 2\n[rpc]\nprovider = "helius"\n`,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.preset).toBe("conservative");
    expect(parsed.provider).toBe("helius");
    expect(parsed.explicit.get("MAX_OPEN_POSITIONS")).toBe("2");
    expect(parsed.explicit.has("MAX_ENTRY_SIZE_PCT")).toBe(false);
    expect(parsed.values.get("MAX_OPEN_POSITIONS")).toBe("2");
    expect(parsed.values.get("MAX_ENTRY_SIZE_PCT")).toBe("0.025");
    expect(parsed.tomlKeys.get("MAX_OPEN_POSITIONS")).toBe("risk.max_open_positions");
    expect(parsed.tomlKeys.get("LAUNCH_SCAN_ENABLED")).toBe("lanes.launch");
  });

  it("defaults preset to balanced when prism.toml omits it", () => {
    const parsed = parseTier0TomlText("schema_version = 1\n");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.preset).toBe("balanced");
    expect(parsed.values.get("MARKET_SCAN_ENABLED")).toBe("true");
    expect(parsed.provider).toBe("keyless");
  });

  it("strict schema rejects unknown, wrong-type, wrong-nesting, out-of-range, secret, env-only, and path keys", () => {
    const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
      [
        `schema_version = 1\n[risk]\nmax_open_position = 3\n`,
        "risk.max_open_position",
        /unknown key.*did you mean risk\.max_open_positions/,
      ],
      [
        `schema_version = 1\n[risk]\nmax_position_size_pct = 1.5\n`,
        "risk.max_position_size_pct",
        /must be <= 1/,
      ],
      [
        `schema_version = 1\n[risk]\nmax_open_positions = 1.5\n`,
        "risk.max_open_positions",
        /integer/,
      ],
      [`schema_version = 1\n[risk]\nmax_open_positions = 0\n`, "risk.max_open_positions", />= 1/],
      [
        `schema_version = 1\n[risk]\nmax_open_positions = "5"\n`,
        "risk.max_open_positions",
        /expected a finite number/,
      ],
      [`schema_version = 1\n[trading]\npaper = "yes"\n`, "trading.paper", /expected a boolean/],
      [`schema_version = 1\nrisk = 5\n`, "risk", /expected a table/],
      [`schema_version = 1\npreset = "turbo"\n`, "preset", /unknown preset/],
      [`preset = "balanced"\n`, "schema_version", /required/],
      [`schema_version = 2\n`, "schema_version", /supports 1/],
      [
        `schema_version = 1\n[rpc]\nprovider = "https://user:pass@rpc.example"\n`,
        "rpc.provider",
        /secret-shaped/,
      ],
      [
        `schema_version = 1\nHELIUS_API_KEY = "secret"\n`,
        "HELIUS_API_KEY",
        /secret\/env-only\/path/,
      ],
      [
        `schema_version = 1\n[rpc]\nHELIUS_API_KEY = "secret"\n`,
        "rpc.HELIUS_API_KEY",
        /secret\/env-only\/path/,
      ],
      [
        `schema_version = 1\nSQLITE_DB_PATH = "/tmp/prism.db"\n`,
        "SQLITE_DB_PATH",
        /secret\/env-only\/path/,
      ],
      [
        `schema_version = 1\n[risk]\nsqlite_db_path = "/tmp/prism.db"\n`,
        "risk.sqlite_db_path",
        /secret\/env-only\/path/,
      ],
      [
        `schema_version = 1\npreset = "research"\n[trading]\npaper = false\n`,
        "trading.paper",
        /research preset is paper-only/,
      ],
    ];
    for (const [text, key, reason] of cases) {
      const parsed = parseTier0TomlText(text);
      expect(parsed.ok, text).toBe(false);
      if (parsed.ok) continue;
      expect(parsed.key, text).toBe(key);
      expect(parsed.reason, text).toMatch(reason);
      expect(parsed.message).toContain(key);
      expect(parsed.message.split("\n")).toHaveLength(1);
    }

    const dir = mkdtemp("prism-tier0-reject-");
    writeFile(
      path.join(dir, "prism.toml"),
      `schema_version = 1\n[risk]\nmax_position_size_pct = 9\n`,
    );
    const layer = loadPrismTomlLayer(dir);
    expect(layer.present).toBe(true);
    expect(layer.parseError).toContain("risk.max_position_size_pct");
    expect(layer.warning).toBe(layer.parseError);
    expect(layer.values.size).toBe(0);
    // A rejected file applies none of its keys.
    const env = { MAX_ENTRY_SIZE_PCT: "0.05" };
    applyPrismTomlLayer(layer.values, env);
    expect(env.MAX_ENTRY_SIZE_PCT).toBe("0.05");
  });

  it("absent prism.toml is a silent no-op layer", () => {
    const dir = mkdtemp("prism-tier0-absent-");
    const layer = loadPrismTomlLayer(dir);
    expect(layer.present).toBe(false);
    expect(layer.parseError).toBeNull();
    expect(layer.warning).toBeNull();
    expect(layer.values.size).toBe(0);
  });
});

describe("precedence + no-prism byte-identical AppConfig", () => {
  it("with prism.toml: prism.toml > process env > .env > config.toml > DB > default", async () => {
    const dir = mkdtemp("prism-precedence-");
    writeFile(
      path.join(dir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_position_size_pct = 0.02\n`,
    );
    writeFile(
      path.join(dir, ".env"),
      "# prism-config-version: 3\nMAX_ENTRY_SIZE_PCT=0.03\nSCAN_INTERVAL_MS=400000\nPAPER_TRADING=false\n",
    );
    writeFile(
      path.join(dir, "config.toml"),
      "# prism-config-version: 3\nMAX_ENTRY_SIZE_PCT = 0.04\nSCAN_INTERVAL_MS = 500000\n",
    );

    const env = {
      MAX_ENTRY_SIZE_PCT: "0.05",
      SCAN_INTERVAL_MS: "300000",
      PAPER_TRADING: "false",
    };
    const prismLayer = loadPrismTomlLayer(dir);
    expect(prismLayer.parseError).toBeNull();
    // Tier 0 mapped keys overwrite process env BEFORE .env/config.toml fill.
    applyPrismTomlLayer(prismLayer.values, env);
    loadEnvFileQuiet(path.join(dir, ".env"), env);
    applyConfigTomlLayer(path.join(dir, "config.toml"), env);

    // Explicit prism.toml key wins over env/.env/config.toml.
    expect(env.MAX_ENTRY_SIZE_PCT).toBe("0.02");
    // Preset-expanded Tier 0 value (paper=true from balanced) also wins over env.
    expect(env.PAPER_TRADING).toBe("true");
    // Non-Tier0 key keeps legacy precedence: env > .env > config.toml.
    expect(env.SCAN_INTERVAL_MS).toBe("300000");

    const config = await loadStrictConfig(env);
    expect(config.maxEntrySizePct).toBe(0.02);
    expect(config.paperTrading).toBe(true);
    expect(config.scanIntervalMs).toBe(300_000);
    expect(config.maxOpenPositions).toBe(5);

    // Layer resolution order incl. DB (and explicit/preset labels).
    const layers = {
      prismToml: prismLayer.explicit,
      preset: prismLayer.preset,
      rawEnv: { MAX_ENTRY_SIZE_PCT: "0.05", SCAN_INTERVAL_MS: "300000" },
      dotEnv: parseDotEnvText(fs.readFileSync(path.join(dir, ".env"), "utf8")),
      toml: new Map([["SCAN_INTERVAL_MS", "500000"]]),
      db: new Map([["SCAN_INTERVAL_MS", "700000"]]),
    };
    expect(resolveConfigKeySource("MAX_ENTRY_SIZE_PCT", layers).source).toBe("toml");
    expect(resolveConfigKeySource("MAX_OPEN_POSITIONS", layers).source).toBe("preset");
    expect(resolveConfigKeySource("SCAN_INTERVAL_MS", layers).source).toBe("env");
    expect(
      resolveConfigKeySource("SCAN_INTERVAL_MS", {
        ...layers,
        rawEnv: {},
      }).source,
    ).toBe(".env");
    expect(
      resolveConfigKeySource("CONFIDENCE_THRESHOLD", {
        rawEnv: {},
        dotEnv: new Map(),
        toml: new Map(),
        db: new Map([["CONFIDENCE_THRESHOLD", "0.9"]]),
      }).source,
    ).toBe("db");
  });

  it("no prism.toml produces a byte-identical AppConfig for the same legacy layers", async () => {
    const envBase = {
      MAX_ENTRY_SIZE_PCT: "0.07",
      MIN_POOL_TVL_USD: "60000",
      SCAN_INTERVAL_MS: "120000",
      CONFIDENCE_THRESHOLD: "0.7",
      PAPER_TRADING: "true",
    };
    const configA = await loadStrictConfig({ ...envBase });
    // Simulate the loader with an absent prism.toml layer (empty map no-op).
    const dir = mkdtemp("prism-absent-noop-");
    const layer = loadPrismTomlLayer(dir);
    const envB = { ...envBase };
    applyPrismTomlLayer(layer.values, envB);
    const configB = await loadStrictConfig(envB);
    expect(JSON.stringify(configB)).toBe(JSON.stringify(configA));
    expect(configB.maxEntrySizePct).toBe(0.07);
    expect(configB.minPoolTvlUsd).toBe(60_000);
    expect(configB.scanIntervalMs).toBe(120_000);
    expect(configB.paperTrading).toBe(true);
  });

  it("ConfigLive honors an injected prism.toml layer with no extra wiring", async () => {
    const dir = mkdtemp("prism-live-config-");
    writeFile(path.join(dir, "prism.toml"), `schema_version = 1\npreset = "conservative"\n`);
    const layer = loadPrismTomlLayer(dir);
    const env = { ...process.env };
    applyPrismTomlLayer(layer.values, env);
    vi.stubEnv("MAX_ENTRY_SIZE_PCT", env.MAX_ENTRY_SIZE_PCT ?? "");
    vi.stubEnv("MIN_POOL_TVL_USD", env.MIN_POOL_TVL_USD ?? "");
    vi.stubEnv("MAX_OPEN_POSITIONS", env.MAX_OPEN_POSITIONS ?? "");
    const config = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* ConfigService;
        }),
        ConfigLive,
        { local: true },
      ),
    );
    expect(config.maxEntrySizePct).toBe(0.025);
    expect(config.minPoolTvlUsd).toBe(100_000);
    expect(config.maxOpenPositions).toBe(3);
  });
});

describe("shadow warnings + config show provenance", () => {
  // oxlint-disable-next-line complexity -- end-to-end provenance assertions (optional chains count as branches).
  it("records shadowed env/.env/config.toml pins with the prism.toml alias", () => {
    const dir = mkdtemp("prism-shadow-");
    writeFile(
      path.join(dir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_open_positions = 7\n`,
    );
    writeFile(
      path.join(dir, ".env"),
      "# prism-config-version: 3\nMAX_OPEN_POSITIONS=9\nMAX_ENTRY_SIZE_PCT=0.2\n",
    );
    writeFile(
      path.join(dir, "config.toml"),
      "# prism-config-version: 3\nMIN_POOL_TVL_USD = 12345\n",
    );
    vi.stubEnv("PRISM_CONFIG_DIR", dir);
    const files = loadFileLayerMaps();
    const layers = layerMapsOf({
      dotEnv: files.dotEnv,
      toml: files.toml,
      db: new Map(),
      prismToml: files.prismToml,
      preset: files.preset,
    });
    const warnings = prismShadowWarnings(layers);
    expect(warnings).toContainEqual(
      expect.stringContaining("MAX_OPEN_POSITIONS is set in .env but shadowed by prism.toml"),
    );
    expect(warnings).toContainEqual(
      expect.stringContaining("MAX_ENTRY_SIZE_PCT is set in .env but shadowed by prism.toml"),
    );
    expect(warnings).toContainEqual(
      expect.stringContaining("MIN_POOL_TVL_USD is set in config.toml but shadowed by prism.toml"),
    );
    const rows = buildShowRows(
      {
        dotEnv: files.dotEnv,
        toml: files.toml,
        db: new Map(),
        prismToml: files.prismToml,
        preset: files.preset,
        presetName: files.presetName,
      },
      undefined,
      true,
    );
    const row = rows.find((r) => r.key === "MAX_OPEN_POSITIONS");
    expect(row?.source).toBe("toml");
    expect(row?.shadowed).toContain(".env");
    expect(row?.display).toBe("7");
    expect(row?.tomlKey).toBe("risk.max_open_positions");
    expect(row?.provenance?.resolved).toBe("toml");
    expect(row?.provenance?.prismToml).toBe("7");
    expect(row?.provenance?.preset).toBe("5");
    const presetRow = rows.find((r) => r.key === "MIN_ENTRY_SIZE_USD");
    expect(presetRow?.source).toBe("preset");
    expect(presetRow?.presetName).toBe("balanced");
    expect(presetRow?.provenance?.resolved).toBe("preset");
    expect(presetRow?.provenance?.pack).toBeNull();
    expect(presetRow?.provenance?.derived).toBeNull();
  });

  it("CLI config show human + JSON expose header, provenance, alias --key, and shadow warnings", () => {
    const home = mkdtemp("prism-show-cli-");
    const configDir = path.join(home, ".config", "prism");
    const dataDir = path.join(home, ".local", "share", "prism");
    writeFile(
      path.join(configDir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_open_positions = 7\n`,
    );
    writeFile(
      path.join(configDir, ".env"),
      "# prism-config-version: 3\nMAX_OPEN_POSITIONS=9\nHELIUS_API_KEY=show-secret-123\n",
    );
    const env = childEnv(home, {
      PRISM_CONFIG_DIR: configDir,
      PRISM_DATA_DIR: dataDir,
      SQLITE_DB_PATH: path.join(dataDir, "prism.db"),
    });

    const human = runCliText(env, ["config", "show", "--sources"]);
    expect(human.exitCode).toBe(0);
    expect(human.output).toContain(`prism.toml:  ${path.join(configDir, "prism.toml")}`);
    expect(human.output).toContain("(preset: balanced)");
    expect(human.output).toContain(
      "Precedence:  prism.toml > env > .env > config.toml > db > derived > default",
    );
    expect(human.output).toContain("MAX_OPEN_POSITIONS = 7  (from toml)");
    expect(human.output).toContain("[prism.toml: risk.max_open_positions]");
    expect(human.output).toContain("[shadows: preset, .env]");
    expect(human.output).toContain("MIN_ENTRY_SIZE_USD = 10  (from preset)");
    expect(human.output).toContain("[preset: balanced]");
    expect(human.output).toContain("shadowed by prism.toml");
    expect(human.output).not.toContain("show-secret-123");

    const json = runCliText(env, ["config", "show", "--json", "--key", "risk.max_open_positions"]);
    expect(json.exitCode).toBe(0);
    // SAFETY: `config show --json` emits one JSON object on stdout; fields are asserted below.
    const parsed = JSON.parse(json.output.slice(json.output.indexOf("{"))) as {
      _meta: {
        preset: string;
        prismTomlPath: string;
        precedence: string[];
        warnings: string[];
      };
      MAX_OPEN_POSITIONS: {
        value: string;
        source: string;
        shadowed: string[];
        provenance: {
          resolved: string;
          prismToml: string | null;
          preset: string | null;
          presetName: string | null;
          tomlKey: string;
          pack: string | null;
          derived: unknown;
        };
      };
    };
    expect(parsed._meta.preset).toBe("balanced");
    expect(parsed._meta.prismTomlPath).toBe(path.join(configDir, "prism.toml"));
    expect(parsed._meta.precedence[0]).toBe("prism.toml");
    expect(parsed._meta.warnings.join("\n")).toContain("shadowed by prism.toml");
    expect(parsed.MAX_OPEN_POSITIONS.value).toBe("7");
    expect(parsed.MAX_OPEN_POSITIONS.source).toBe("toml");
    expect(parsed.MAX_OPEN_POSITIONS.shadowed).toEqual(["preset", ".env"]);
    expect(parsed.MAX_OPEN_POSITIONS.provenance).toMatchObject({
      resolved: "toml",
      prismToml: "7",
      preset: "5",
      presetName: "balanced",
      tomlKey: "risk.max_open_positions",
      pack: null,
      derived: null,
    });
    expect(json.output).not.toContain("show-secret-123");

    const presetJson = runCliText(env, ["config", "show", "--json", "--key", "MIN_ENTRY_SIZE_USD"]);
    // SAFETY: `config show --json` emits one JSON object on stdout; fields are asserted below.
    const presetParsed = JSON.parse(presetJson.output.slice(presetJson.output.indexOf("{"))) as {
      MIN_ENTRY_SIZE_USD: {
        source: string;
        provenance: { resolved: string; preset: string | null };
      };
    };
    expect(presetParsed.MIN_ENTRY_SIZE_USD.source).toBe("preset");
    expect(presetParsed.MIN_ENTRY_SIZE_USD.provenance.resolved).toBe("preset");
    expect(presetParsed.MIN_ENTRY_SIZE_USD.provenance.preset).toBe("10");
  });

  it("configMeta reports prism.toml path/preset/precedence", () => {
    const home = mkdtemp("prism-meta-");
    const configDir = path.join(home, ".config", "prism");
    writeFile(path.join(configDir, "prism.toml"), `schema_version = 1\npreset = "research"\n`);
    vi.stubEnv("HOME", home);
    vi.stubEnv("PRISM_CONFIG_DIR", configDir);
    const meta = configMeta();
    expect(meta.prismTomlPath).toBe(path.join(configDir, "prism.toml"));
    expect(meta.prismTomlPresent).toBe(true);
    expect(meta.preset).toBe("research");
    expect(meta.precedence).toEqual([
      "prism.toml",
      "env",
      ".env",
      "config.toml",
      "db",
      "derived",
      "default",
    ]);
  });
});

describe("SIGHUP hot reload with prism.toml", () => {
  it("rebuilds env from prism.toml > env > .env > config.toml and rejects invalid prism.toml", () => {
    const dir = mkdtemp("prism-reload-");
    vi.stubEnv("PRISM_CONFIG_DIR", dir);
    writeFile(
      path.join(dir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_open_positions = 7\n`,
    );
    writeFile(
      path.join(dir, ".env"),
      "MAX_OPEN_POSITIONS=9\nCONFIDENCE_THRESHOLD=0.7\nVOLUME_AUTH_THRESHOLD=0.8\n",
    );
    writeFile(
      path.join(dir, "config.toml"),
      "MAX_OPEN_POSITIONS = 11\nSCAN_INTERVAL_MS = 120000\n",
    );
    const resolved = resolveHotReloadEnv({ MAX_OPEN_POSITIONS: "3", CONFIDENCE_THRESHOLD: "0.5" });
    expect(resolved.error).toBeNull();
    expect(resolved.env.MAX_OPEN_POSITIONS).toBe("7");
    // Non-Tier0 keys keep env > .env precedence.
    expect(resolved.env.CONFIDENCE_THRESHOLD).toBe("0.5");
    expect(resolved.env.VOLUME_AUTH_THRESHOLD).toBe("0.8");
    expect(resolved.env.SCAN_INTERVAL_MS).toBe("120000");
    expect(resolved.env.MARKET_SCAN_ENABLED).toBe("true");

    // Invalid prism.toml rejects the whole reload resolution.
    writeFile(
      path.join(dir, "prism.toml"),
      `schema_version = 1\n[risk]\nmax_position_size_pct = 9\n`,
    );
    const invalid = resolveHotReloadEnv({});
    expect(invalid.error).toContain("prism.toml");
    expect(invalid.error).toContain("risk.max_position_size_pct");
  });

  it("keeps last-known-good on invalid reload and rejects restart-only Tier 0 changes", async () => {
    const dir = mkdtemp("prism-reload-keep-");
    vi.stubEnv("PRISM_CONFIG_DIR", dir);
    writeFile(path.join(dir, "config.toml"), "CONFIG_HOT_RELOAD_ENABLED = true\n");
    writeFile(
      path.join(dir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_open_positions = 7\n`,
    );
    const initial = resolveHotReloadEnv();
    expect(initial.error).toBeNull();
    const config = await loadStrictConfig(initial.env);
    expect(config.configHotReloadEnabled).toBe(true);
    expect(config.maxOpenPositions).toBe(7);
    expect(config.paperTrading).toBe(true);

    // Invalid file -> reload rejected, last-known-good config untouched.
    writeFile(path.join(dir, "prism.toml"), `schema_version = 1\n[risk]\nmax_open_positions = 0\n`);
    requestConfigReload();
    await Effect.runPromise(reloadConfigAtCycleBoundary(config));
    expect(config.maxOpenPositions).toBe(7);

    // Restart-only key change (trading.paper) rejects the whole reload.
    writeFile(
      path.join(dir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_open_positions = 8\n[trading]\npaper = false\n`,
    );
    requestConfigReload();
    await Effect.runPromise(reloadConfigAtCycleBoundary(config));
    expect(config.maxOpenPositions).toBe(7);
    expect(config.paperTrading).toBe(true);

    // Hot-reloadable-only change still applies after the rejection.
    writeFile(
      path.join(dir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_open_positions = 8\n`,
    );
    requestConfigReload();
    await Effect.runPromise(reloadConfigAtCycleBoundary(config));
    expect(config.maxOpenPositions).toBe(8);
  });

  it("planConfigReload classifies Tier 0 fields with the existing hot-reloadable set", () => {
    const current = defaultAppConfig({ maxOpenPositions: 3, paperTrading: true });
    const next = defaultAppConfig({ maxOpenPositions: 5, paperTrading: false });
    const plan = planConfigReload(current, next);
    expect(plan.kind).toBe("reject");
    if (plan.kind === "reject") {
      expect(plan.restartOnly).toContain("paperTrading");
      expect(plan.changed).toContain("maxOpenPositions");
    }
    applyConfigReload(current, defaultAppConfig({ maxOpenPositions: 5, paperTrading: true }));
    expect(current.maxOpenPositions).toBe(5);
  });
});

describe("profile config↔data dir pairing", () => {
  it("derives the paired data dir from the profile basename", () => {
    const home = mkdtemp("prism-pair-");
    vi.stubEnv("HOME", home);
    expect(pairedDataDirForConfigDir(path.join(home, ".config", "prism-alpha"))).toBe(
      path.join(home, ".local", "share", "prism-alpha"),
    );
    expect(pairedDataDirForConfigDir(path.join(home, ".config", "prism"))).toBe(
      path.join(home, ".local", "share", "prism"),
    );
    expect(pairedDataDirForConfigDir(path.join(home, ".config", "custom"))).toBe(
      path.join(home, ".local", "share", "prism-custom"),
    );
    expect(pairedDbPathForConfigDir(path.join(home, ".config", "prism-alpha"))).toBe(
      path.join(home, ".local", "share", "prism-alpha", "prism.db"),
    );

    // New profile: paired data dir is derived when no legacy data dir exists.
    vi.stubEnv("PRISM_CONFIG_DIR", path.join(home, ".config", "prism-alpha"));
    vi.stubEnv("PRISM_DATA_DIR", undefined);
    vi.stubEnv("SQLITE_DB_PATH", undefined);
    expect(getPrismConfigDir()).toBe(path.join(home, ".config", "prism-alpha"));
    expect(getPrismDataDir()).toBe(path.join(home, ".local", "share", "prism-alpha"));
    expect(getPrismDbPath()).toBe(path.join(home, ".local", "share", "prism-alpha", "prism.db"));

    // Explicit PRISM_DATA_DIR wins for its side; SQLITE_DB_PATH wins for DB only.
    vi.stubEnv("PRISM_DATA_DIR", path.join(home, "custom-data"));
    expect(getPrismDataDir()).toBe(path.join(home, "custom-data"));
    vi.stubEnv("SQLITE_DB_PATH", path.join(home, "custom.db"));
    expect(getPrismDbPath()).toBe(path.join(home, "custom.db"));

    // Default profile unchanged when PRISM_CONFIG_DIR is unset (non-source install).
    vi.stubEnv("PRISM_INSTALL_DIR", home);
    vi.stubEnv("PRISM_CONFIG_DIR", undefined);
    vi.stubEnv("PRISM_DATA_DIR", undefined);
    vi.stubEnv("SQLITE_DB_PATH", undefined);
    expect(getPrismDataDir()).toBe(path.join(home, ".local", "share", "prism"));
  });

  it("never silently moves an existing box; doctor warns with a one-line fix", () => {
    const home = mkdtemp("prism-pair-existing-");
    vi.stubEnv("HOME", home);
    const configDir = path.join(home, ".config", "prism-alpha");
    const legacyData = path.join(home, ".local", "share", "prism");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(legacyData, { recursive: true });
    fs.writeFileSync(path.join(legacyData, "prism.db"), "");
    vi.stubEnv("PRISM_CONFIG_DIR", configDir);
    vi.stubEnv("PRISM_DATA_DIR", undefined);
    vi.stubEnv("SQLITE_DB_PATH", undefined);

    // Legacy data dir exists -> keep opening it (no silent move).
    expect(getPrismDataDir()).toBe(legacyData);
    expect(getPrismDbPath()).toBe(path.join(legacyData, "prism.db"));
    const pairing = inspectProfileDirPairing();
    expect(pairing.mismatch).toContain(configDir);
    expect(pairing.fix).toContain(
      `PRISM_DATA_DIR=${path.join(home, ".local", "share", "prism-alpha")}`,
    );
    const doctorCheck = checkProfileDataDirPairing();
    expect(doctorCheck.status).toBe("warn");
    expect(doctorCheck.message).toContain("PRISM_DATA_DIR=");

    // Once the paired data dir exists (migrated/opted in), it is used.
    fs.mkdirSync(path.join(home, ".local", "share", "prism-alpha"), { recursive: true });
    expect(getPrismDataDir()).toBe(path.join(home, ".local", "share", "prism-alpha"));
    expect(inspectProfileDirPairing().mismatch).toBeNull();
  });

  it("detects DB collisions across distinct profile config dirs and refuses new profile creation", () => {
    const home = mkdtemp("prism-pair-collision-");
    vi.stubEnv("HOME", home);
    const defaultConfig = path.join(home, ".config", "prism");
    const profileConfig = path.join(home, ".config", "prism-alpha");
    const legacyData = path.join(home, ".local", "share", "prism");
    fs.mkdirSync(defaultConfig, { recursive: true });
    fs.mkdirSync(profileConfig, { recursive: true });
    fs.mkdirSync(legacyData, { recursive: true });
    fs.writeFileSync(path.join(legacyData, "prism.db"), "");
    vi.stubEnv("PRISM_CONFIG_DIR", profileConfig);
    vi.stubEnv("PRISM_DATA_DIR", undefined);
    vi.stubEnv("SQLITE_DB_PATH", undefined);

    const pairing = inspectProfileDirPairing();
    expect(pairing.collision).toContain("shares DB");
    expect(pairing.collision).toContain(defaultConfig);
    const check = checkProfileDataDirPairing();
    expect(check.status).toBe("warn");
    expect(check.message).toContain("shares DB");
    expect(check.message).toContain("PRISM_DATA_DIR=");
    expect(profileDbCollisionError(profileConfig)).toContain("would share DB");
    // A non-profile config dir is never treated as a profile collision.
    expect(profileDbCollisionError(path.join(home, ".config", "custom"))).toBeNull();
    // An existing paired data dir clears the collision.
    fs.mkdirSync(path.join(home, ".local", "share", "prism-alpha"), { recursive: true });
    expect(profileDbCollisionError(profileConfig)).toBeNull();
  });

  it("warns when an explicit SQLITE_DB_PATH sits outside the profile data dir", () => {
    const home = mkdtemp("prism-pair-db-");
    vi.stubEnv("HOME", home);
    const configDir = path.join(home, ".config", "prism-alpha");
    const dataDir = path.join(home, ".local", "share", "prism-alpha");
    vi.stubEnv("PRISM_CONFIG_DIR", configDir);
    vi.stubEnv("PRISM_DATA_DIR", dataDir);
    vi.stubEnv("SQLITE_DB_PATH", path.join(home, "elsewhere.db"));
    const pairing = inspectProfileDirPairing();
    expect(pairing.mismatch).toContain("outside the profile data dir");
    expect(checkProfileDataDirPairing().status).toBe("warn");
  });
});

describe("prism setup writes/merges prism.toml + --preset", () => {
  it("builds canonical Tier 0 content without secrets and maps pool source/rpc provider", () => {
    const answers: SetupAnswers = {
      ...baseAnswers,
      heliusKey: "helius-secret-key",
      paperTrading: true,
      poolSource: "market-scan",
    };
    const content = buildPrismTomlContent(answers, "balanced");
    expect(content).toContain("schema_version = 1");
    expect(content).toContain('preset = "balanced"');
    expect(content).toContain("paper = true");
    expect(content).toContain("market_scan = true");
    expect(content).toContain('provider = "helius"');
    expect(content).toContain("max_open_positions = 5");
    expect(content).not.toContain("helius-secret-key");
    const parsed = parseTier0TomlText(content);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.values.get("MARKET_SCAN_ENABLED")).toBe("true");
      expect(parsed.values.get("PAPER_TRADING")).toBe("true");
      expect(parsed.provider).toBe("helius");
    }

    const watchlist = buildPrismTomlContent(
      {
        ...answers,
        poolSource: "watchlist",
        watchlistPools: "So11111111111111111111111111111111111111112",
      },
      "balanced",
    );
    expect(watchlist).toContain("market_scan = false");
    const discovery = buildPrismTomlContent({ ...answers, poolSource: "discovery" }, "research");
    expect(discovery).toContain('preset = "research"');
    expect(discovery).toContain("market_scan = false");
    expect(discovery).toContain("ladder = true");
    expect(discovery).toContain("fallen_angel = true");
    expect(discovery).not.toContain("helius-secret-key");
  });

  it("merges unknown user keys and computes shadow warnings before writing", () => {
    const home = mkdtemp("prism-setup-plan-");
    const configDir = path.join(home, ".config", "prism");
    writeFile(
      path.join(configDir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\nnote = "keep me"\n\n[risk]\nmax_open_positions = 9\ncustom_risk_note = "keep"\n`,
    );
    writeFile(path.join(configDir, ".env"), "MAX_OPEN_POSITIONS=11\nHELIUS_API_KEY=secret\n");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PRISM_CONFIG_DIR", configDir);
    vi.stubEnv("PRISM_DATA_DIR", path.join(home, ".local", "share", "prism"));
    vi.stubEnv("MAX_OPEN_POSITIONS", "12");

    const plan = planPrismTomlWrite({ ...baseAnswers, heliusKey: "helius-key" }, "conservative");
    expect(plan.path).toBe(path.join(configDir, "prism.toml"));
    expect(plan.schemaVersion).toBe(1);
    expect(plan.content).toContain('note = "keep me"');
    expect(plan.content).toContain('custom_risk_note = "keep"');
    expect(plan.content).toContain('preset = "conservative"');
    expect(plan.content).toContain("max_open_positions = 3");
    expect(plan.content).not.toContain("helius-key");
    expect(plan.shadowedWarnings).toContainEqual(
      expect.stringContaining("prism.toml shadows env: MAX_OPEN_POSITIONS"),
    );
    expect(plan.shadowedWarnings).toContainEqual(
      expect.stringContaining("prism.toml shadows .env: MAX_OPEN_POSITIONS"),
    );
  });

  it("setup --non-interactive writes prism.toml + .env with backup, preserves unknown keys, and warns on shadows", () => {
    const home = mkdtemp("prism-setup-cli-");
    const configDir = path.join(home, ".config", "prism");
    const prismPath = path.join(configDir, "prism.toml");
    const envPath = path.join(configDir, ".env");
    writeFile(prismPath, `schema_version = 1\npreset = "balanced"\nnote = "keep me"\n`);
    const env = childEnv(home, {
      MAX_OPEN_POSITIONS: "99",
      PRISM_CONFIG_DIR: configDir,
      PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
      SQLITE_DB_PATH: path.join(home, ".local", "share", "prism", "prism.db"),
    });
    const result = runCliText(env, [
      "setup",
      "--non-interactive",
      "--preset",
      "conservative",
      "--rpc-url",
      "https://rpc.example.com",
      "--pool-source",
      "market-scan",
    ]);
    expect(result.exitCode, result.output).toBe(0);
    const prismContent = fs.readFileSync(prismPath, "utf8");
    expect(prismContent).toContain('preset = "conservative"');
    expect(prismContent).toContain('note = "keep me"');
    expect(prismContent).toContain("max_position_size_pct = 0.025");
    expect(prismContent).toContain("min_pool_tvl_usd = 100000");
    expect(prismContent).toContain("paper = true");
    expect(prismContent).toContain("market_scan = true");
    expect(prismContent).toContain('provider = "custom"');
    expect(prismContent).not.toContain("rpc.example.com");
    expect(modeOf(prismPath)).toBe(0o600);
    const backups = fs.readdirSync(configDir).filter((f) => f.startsWith("prism.toml.backup."));
    expect(backups).toHaveLength(1);
    expect(modeOf(path.join(configDir, backups[0]!))).toBe(0o600);
    expect(fs.readFileSync(path.join(configDir, backups[0]!), "utf8")).toContain(
      'preset = "balanced"',
    );
    expect(result.output).toContain("prism.toml shadows env: MAX_OPEN_POSITIONS");

    const envContent = fs.readFileSync(envPath, "utf8");
    expect(envContent.split("\n")[0]).toBe("# prism-config-version: 3");
    expect(envContent).toContain("SOLANA_RPC_URL=https://rpc.example.com");
    expect(envContent).toContain(`PRISM_DATA_DIR=${path.join(home, ".local", "share", "prism")}`);
    expect(envContent).toContain(
      `SQLITE_DB_PATH=${path.join(home, ".local", "share", "prism", "prism.db")}`,
    );
    expect(envContent).not.toMatch(/^PAPER_TRADING=/m);
    expect(envContent).not.toMatch(/^MARKET_SCAN_ENABLED=/m);
    expect(modeOf(envPath)).toBe(0o600);
  });

  it("setup --dry-run writes nothing; research preset refuses live; profile collision refuses", () => {
    const home = mkdtemp("prism-setup-guards-");
    const configDir = path.join(home, ".config", "prism");
    const env = childEnv(home, {
      PRISM_CONFIG_DIR: configDir,
      PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
      SQLITE_DB_PATH: path.join(home, ".local", "share", "prism", "prism.db"),
    });
    const dry = runCliText(env, [
      "setup",
      "--non-interactive",
      "--dry-run",
      "--preset",
      "balanced",
      "--pool-source",
      "market-scan",
    ]);
    expect(dry.exitCode, dry.output).toBe(0);
    expect(fs.existsSync(path.join(configDir, "prism.toml"))).toBe(false);
    expect(fs.existsSync(path.join(configDir, ".env"))).toBe(false);

    const researchLive = runCliText(env, [
      "setup",
      "--non-interactive",
      "--preset",
      "research",
      "--no-paper-trading",
      "--rpc-url",
      "https://rpc.example.com",
      "--pool-source",
      "market-scan",
    ]);
    expect(researchLive.exitCode).toBe(1);
    expect(researchLive.output).toContain("research preset is paper-only");
    expect(fs.existsSync(path.join(configDir, "prism.toml"))).toBe(false);

    // Existing legacy data dir + new prism-alpha profile -> collision refusal.
    const legacyData = path.join(home, ".local", "share", "prism");
    fs.mkdirSync(legacyData, { recursive: true });
    fs.writeFileSync(path.join(legacyData, "prism.db"), "");
    const profileDir = path.join(home, ".config", "prism-alpha");
    const collisionEnv = childEnv(home, {
      PRISM_CONFIG_DIR: profileDir,
      PRISM_DATA_DIR: undefined,
      SQLITE_DB_PATH: undefined,
    });
    const collision = runCliText(collisionEnv, [
      "setup",
      "--non-interactive",
      "--preset",
      "balanced",
      "--pool-source",
      "market-scan",
    ]);
    expect(collision.exitCode).toBe(1);
    expect(collision.output).toContain("would share DB");
    expect(collision.output).toContain("PRISM_DATA_DIR=");
  });

  it("resolveSetupPreset rejects unknown values and accepts the three presets", () => {
    expect(resolveSetupPreset(undefined)).toBeUndefined();
    expect(resolveSetupPreset("balanced")).toBe("balanced");
    expect(resolveSetupPreset("conservative")).toBe("conservative");
    expect(resolveSetupPreset("research")).toBe("research");
    expect(resolveSetupPreset("bogus")).toBeNull();
  });
});

describe("prism config migrate v2→v3 + rollback", () => {
  function v2Fixture(configDir: string) {
    const envPath = path.join(configDir, ".env");
    const tomlPath = path.join(configDir, "config.toml");
    const prismPath = path.join(configDir, "prism.toml");
    const yamlPath = path.join(configDir, "config.yaml");
    writeFile(
      envPath,
      [
        "# prism-config-version: 2",
        "HELIUS_API_KEY=secret-env-value",
        "MAX_OPEN_POSITIONS=4",
        "MIN_POOL_TVL_USD=75000",
        "STOP_LOSS_PCT=0.15",
        "",
      ].join("\n"),
    );
    writeFile(
      tomlPath,
      [
        "# prism-config-version: 2",
        "MIN_POOL_TVL_USD = 90000",
        "CONFIDENCE_THRESHOLD = 0.7",
        "MARKET_SCAN_ENABLED = true",
        "MIN_FEE_IL_RATIO = 1.5",
        "",
      ].join("\n"),
    );
    return { envPath, tomlPath, prismPath, yamlPath };
  }

  it("dry-run plans Tier 0 moves/conflicts/comments without writing; apply migrates non-breaking; rollback restores", () => {
    const configDir = path.join(mkdtemp("prism-migrate-"), "cfg");
    fs.mkdirSync(configDir, { recursive: true });
    const { envPath, tomlPath, prismPath, yamlPath } = v2Fixture(configDir);
    const envBefore = fs.readFileSync(envPath, "utf8");
    const tomlBefore = fs.readFileSync(tomlPath, "utf8");

    const dry = runMigrate({ dryRun: true, configDir, envPath, tomlPath, yamlPath });
    expect(dry.applied).toBe(false);
    expect(dry.alreadyMigrated).toBe(false);
    expect(dry.plan.fromVersion).toBe(2);
    expect(dry.plan.toVersion).toBe(3);
    expect(dry.plan.breaking).toBe(false);
    expect(dry.plan.requiresManualAcknowledge).toBe(false);
    expect(fs.readFileSync(envPath, "utf8")).toBe(envBefore);
    expect(fs.readFileSync(tomlPath, "utf8")).toBe(tomlBefore);
    expect(fs.existsSync(prismPath)).toBe(false);
    expect(dry.plan.conflicts).toEqual([
      {
        key: "MIN_POOL_TVL_USD",
        tomlKey: "risk.min_pool_tvl_usd",
        envValue: "75000",
        tomlValue: "90000",
        resolved: "75000",
      },
    ]);
    expect(dry.plan.prism?.preset).toBe("balanced");
    expect(dry.plan.prism?.values).toMatchObject({
      "risk.min_pool_tvl_usd": "75000",
      "risk.max_open_positions": "4",
      "lanes.market_scan": "true",
    });
    expect(dry.plan.prism?.values["risk.stop_loss_pct"]).toBeUndefined();
    expect(dry.plan.drop).toContainEqual(
      expect.objectContaining({ key: "STOP_LOSS_PCT", reason: expect.stringContaining("default") }),
    );
    expect(dry.plan.move).toContainEqual(
      expect.objectContaining({
        key: "MIN_POOL_TVL_USD",
        from: ".env",
        to: "prism.toml",
        tomlKey: "risk.min_pool_tvl_usd",
        via: "tier0",
      }),
    );
    expect(dry.plan.move).toContainEqual(
      expect.objectContaining({ key: "CONFIDENCE_THRESHOLD", to: "config.toml" }),
    );
    expect(dry.plan.warnings.join("\n")).toContain(
      "conflict between .env (75000) and config.toml (90000)",
    );

    const applied = runMigrate({ configDir, envPath, tomlPath, yamlPath });
    expect(applied.applied).toBe(true);
    expect(applied.alreadyMigrated).toBe(false);
    expect(applied.backups.length).toBeGreaterThan(0);
    for (const b of applied.backups) expect(modeOf(b)).toBe(0o600);

    const envText = fs.readFileSync(envPath, "utf8");
    const tomlText = fs.readFileSync(tomlPath, "utf8");
    const prismText = fs.readFileSync(prismPath, "utf8");
    expect(envText.split("\n")[0]).toBe("# prism-config-version: 3");
    expect(tomlText.split("\n")[0]).toBe("# prism-config-version: 3");
    expect(envText).toContain("HELIUS_API_KEY=secret-env-value");
    expect(envText).not.toMatch(/^MAX_OPEN_POSITIONS=/m);
    expect(envText).not.toMatch(/^MIN_POOL_TVL_USD=/m);
    expect(envText).not.toMatch(/^STOP_LOSS_PCT=/m);
    expect(envText).toContain("# STOP_LOSS_PCT=0.15");
    expect(tomlText).toContain("CONFIDENCE_THRESHOLD = 0.7");
    expect(tomlText).toContain("MIN_FEE_IL_RATIO = 1.5");
    expect(tomlText).not.toContain("MIN_POOL_TVL_USD");
    expect(tomlText).not.toContain("MAX_OPEN_POSITIONS");
    expect(tomlText).not.toContain("MARKET_SCAN_ENABLED");
    expect(prismText).toContain("schema_version = 1");
    expect(prismText).toContain('preset = "balanced"');
    expect(prismText).toContain("min_pool_tvl_usd = 75000");
    expect(prismText).toContain("max_open_positions = 4");
    expect(prismText).toContain("market_scan = true");
    expect(prismText).not.toContain("stop_loss_pct");
    expect(prismText).not.toContain("secret-env-value");
    expect(modeOf(envPath)).toBe(0o600);
    expect(modeOf(tomlPath)).toBe(0o600);
    expect(modeOf(prismPath)).toBe(0o600);
    // Tier 0 values parse through the strict loader.
    const layer = loadPrismTomlLayer(configDir);
    expect(layer.parseError).toBeNull();
    expect(layer.values.get("MIN_POOL_TVL_USD")).toBe("75000");
    expect(layer.values.get("MAX_OPEN_POSITIONS")).toBe("4");
    expect(layer.values.get("MARKET_SCAN_ENABLED")).toBe("true");

    // Idempotent rerun.
    const envHash = fs.readFileSync(envPath, "utf8");
    const prismHash = fs.readFileSync(prismPath, "utf8");
    const rerun = runMigrate({ configDir, envPath, tomlPath, yamlPath });
    expect(rerun.alreadyMigrated).toBe(true);
    expect(rerun.applied).toBe(false);
    expect(fs.readFileSync(envPath, "utf8")).toBe(envHash);
    expect(fs.readFileSync(prismPath, "utf8")).toBe(prismHash);

    // Rollback restores the pre-migration group and removes the created prism.toml.
    const groups = listConfigBackups({ configDir, envPath, tomlPath, yamlPath });
    expect(groups.length).toBeGreaterThan(0);
    const rollback = runRollback({ configDir, envPath, tomlPath, yamlPath });
    expect(rollback.restored.map((r) => r.to)).toEqual(expect.arrayContaining([envPath, tomlPath]));
    expect(rollback.safetyBackups.length).toBeGreaterThan(0);
    expect(fs.readFileSync(envPath, "utf8")).toBe(envBefore);
    expect(fs.readFileSync(tomlPath, "utf8")).toBe(tomlBefore);
    expect(fs.existsSync(prismPath)).toBe(false);
    expect(rollback.version).toBe(2);
  });

  it("rollback restores an incumbent prism.toml backup as part of the group", () => {
    const configDir = path.join(mkdtemp("prism-migrate-prism-"), "cfg");
    fs.mkdirSync(configDir, { recursive: true });
    const { envPath, tomlPath, prismPath, yamlPath } = v2Fixture(configDir);
    const oldPrism = `schema_version = 1\npreset = "balanced"\nnote = "old prism"\n`;
    writeFile(prismPath, oldPrism);
    const applied = runMigrate({ configDir, envPath, tomlPath, yamlPath });
    expect(applied.applied).toBe(true);
    expect(fs.readFileSync(prismPath, "utf8")).toContain("min_pool_tvl_usd = 75000");
    expect(applied.backups.some((b) => b.includes("prism.toml.bak."))).toBe(true);
    const rollback = runRollback({ configDir, envPath, tomlPath, yamlPath });
    expect(rollback.restored.some((r) => r.to === prismPath)).toBe(true);
    expect(fs.readFileSync(prismPath, "utf8")).toBe(oldPrism);
  });

  it("adds explicit PRISM_DATA_DIR/SQLITE_DB_PATH for prism-<name> profiles", () => {
    const home = mkdtemp("prism-migrate-profile-");
    vi.stubEnv("HOME", home);
    const configDir = path.join(home, ".config", "prism-alpha");
    fs.mkdirSync(configDir, { recursive: true });
    const { envPath, tomlPath, prismPath, yamlPath } = v2Fixture(configDir);
    const dry = runMigrate({ dryRun: true, configDir, envPath, tomlPath, yamlPath });
    expect(dry.plan.move).toContainEqual(
      expect.objectContaining({ key: "PRISM_DATA_DIR", to: ".env", via: "profile-pairing" }),
    );
    expect(dry.plan.move).toContainEqual(
      expect.objectContaining({ key: "SQLITE_DB_PATH", to: ".env", via: "profile-pairing" }),
    );
    const applied = runMigrate({ configDir, envPath, tomlPath, yamlPath });
    expect(applied.applied).toBe(true);
    const envText = fs.readFileSync(envPath, "utf8");
    expect(envText).toContain(
      `PRISM_DATA_DIR=${path.join(home, ".local", "share", "prism-alpha")}`,
    );
    expect(envText).toContain(
      `SQLITE_DB_PATH=${path.join(home, ".local", "share", "prism-alpha", "prism.db")}`,
    );
    expect(fs.existsSync(prismPath)).toBe(true);
  });

  it("v3 fixture is already migrated and no-op; v0 without acknowledgement still refuses", () => {
    const configDir = path.join(mkdtemp("prism-migrate-v3-"), "cfg");
    fs.mkdirSync(configDir, { recursive: true });
    const envPath = path.join(configDir, ".env");
    const tomlPath = path.join(configDir, "config.toml");
    const prismPath = path.join(configDir, "prism.toml");
    const yamlPath = path.join(configDir, "config.yaml");
    writeFile(envPath, "# prism-config-version: 3\nHELIUS_API_KEY=abc\n");
    writeFile(prismPath, `schema_version = 1\npreset = "balanced"\n`);
    const before = fs.readFileSync(envPath, "utf8");
    const report = runMigrate({ configDir, envPath, tomlPath, yamlPath });
    expect(report.alreadyMigrated).toBe(true);
    expect(report.applied).toBe(false);
    expect(fs.readFileSync(envPath, "utf8")).toBe(before);

    const legacyDir = path.join(mkdtemp("prism-migrate-v0-"), "cfg");
    fs.mkdirSync(legacyDir, { recursive: true });
    writeFile(path.join(legacyDir, ".env"), "HELIUS_API_KEY=abc\n");
    expect(() =>
      runMigrate({
        configDir: legacyDir,
        envPath: path.join(legacyDir, ".env"),
        tomlPath: path.join(legacyDir, "config.toml"),
        yamlPath: path.join(legacyDir, "config.yaml"),
      }),
    ).toThrow(MigrateRefusedError);
  });
});

describe("doctor prism.toml + pairing checks", () => {
  it("warns on invalid prism.toml and on env pins shadowed by prism.toml", () => {
    const home = mkdtemp("prism-doctor-");
    const configDir = path.join(home, ".config", "prism");
    writeFile(
      path.join(configDir, "prism.toml"),
      `schema_version = 1\n[risk]\nmax_open_positions = 0\n`,
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("PRISM_CONFIG_DIR", configDir);
    const invalid = checkPrismTomlConfig();
    expect(invalid.status).toBe("warn");
    expect(invalid.message).toContain("risk.max_open_positions");
    expect(invalid.manual).toBe(true);

    writeFile(
      path.join(configDir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_open_positions = 7\n`,
    );
    writeFile(path.join(configDir, ".env"), "# prism-config-version: 3\nMAX_OPEN_POSITIONS=9\n");
    const valid = checkPrismTomlConfig();
    expect(valid.status).toBe("pass");
    expect(valid.message).toContain("preset: balanced");
    const shadowed = checkPrismShadowedConfig();
    expect(shadowed.status).toBe("warn");
    expect(shadowed.message).toContain("MAX_OPEN_POSITIONS");
    expect(shadowed.message).toContain("shadowed by prism.toml");
  });

  it("doctor --skip-network --json surfaces profile-pairing/prism-toml/config-shadowed checks", () => {
    const home = mkdtemp("prism-doctor-cli-");
    const configDir = path.join(home, ".config", "prism-alpha");
    const legacyData = path.join(home, ".local", "share", "prism");
    writeFile(
      path.join(configDir, "prism.toml"),
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_open_positions = 7\n`,
    );
    writeFile(path.join(configDir, ".env"), "# prism-config-version: 3\nMAX_OPEN_POSITIONS=9\n");
    fs.mkdirSync(legacyData, { recursive: true });
    fs.writeFileSync(path.join(legacyData, "prism.db"), "");
    const env = childEnv(home, {
      PRISM_CONFIG_DIR: configDir,
      PRISM_DATA_DIR: undefined,
      SQLITE_DB_PATH: undefined,
    });
    const result = runCliText(env, ["doctor", "--skip-network", "--json"]);
    // SAFETY: `doctor --json` emits one JSON report object on stdout; checks are asserted below.
    const parsed = JSON.parse(result.output.slice(result.output.indexOf("{"))) as {
      checks: Array<{ name: string; status: string; message: string }>;
    };
    const byName = new Map(parsed.checks.map((c) => [c.name, c]));
    expect(byName.get("profile-pairing")?.status).toBe("warn");
    expect(byName.get("profile-pairing")?.message).toContain("PRISM_DATA_DIR=");
    expect(byName.get("prism-toml")?.status).toBe("pass");
    expect(byName.get("config-shadowed")?.status).toBe("warn");
  });
});

describe("canonical Tier 0 serializer", () => {
  it("is deterministic and round-trips through the strict parser", () => {
    const values = new Map(expandTier0Preset("research"));
    values.set("MAX_OPEN_POSITIONS", "7");
    const a = serializeTier0Toml({ preset: "research", provider: "custom", values });
    const b = serializeTier0Toml({ preset: "research", provider: "custom", values });
    expect(a).toBe(b);
    expect(a.indexOf("[risk]")).toBeLessThan(a.indexOf("[trading]"));
    expect(a.indexOf("[trading]")).toBeLessThan(a.indexOf("[lanes]"));
    const parsed = parseTier0TomlText(a);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.preset).toBe("research");
    expect(parsed.provider).toBe("custom");
    expect(parsed.values.get("MAX_OPEN_POSITIONS")).toBe("7");
    expect(parsed.values.get("LANES.LAUNCH")).toBeUndefined();
    expect(parsed.values.get("LAUNCH_EXECUTION_ENABLED")).toBe("true");
  });
});
