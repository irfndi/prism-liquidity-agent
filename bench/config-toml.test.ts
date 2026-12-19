import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyConfigTomlLayer,
  CONFIG_TOML_FILENAME,
  CONFIG_YAML_FILENAME,
  configTomlPath,
  configValueContainsSecret,
  configYamlPath,
  flattenConfigToml,
  flattenLegacyConfigYaml,
  isSecretConfigKey,
  loadConfigTomlValues,
  loadLegacyConfigYamlValues,
  parseConfigTomlText,
  parseLegacyConfigYamlText,
  parseDotEnvText,
  redactConfigValue,
  resolveConfigKeySource,
} from "../engine/config-toml.js";

const dirs: string[] = [];
const isRoot = process.getuid?.() === 0;

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-cfg-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("filenames + paths", () => {
  it("names the TOML tuning file and keeps the legacy YAML name", () => {
    expect(CONFIG_TOML_FILENAME).toBe("config.toml");
    expect(CONFIG_YAML_FILENAME).toBe("config.yaml");
    expect(configTomlPath("/cfg")).toBe(join("/cfg", "config.toml"));
    expect(configYamlPath("/cfg")).toBe(join("/cfg", "config.yaml"));
  });
});

describe("flattenConfigToml", () => {
  it("flattens nested tables to ENV-key leaves with typed stringification", () => {
    const { values, warnings } = flattenConfigToml({
      scan: { SCAN_INTERVAL_MS: 60000, PAPER_TRADING: true },
      market: { MARKET_SCAN_MIN_FEE_APR: 100, MARKET_SCAN_UNIVERSE_SORT: "tvl" },
      TA_DIP: 0.03,
    });
    expect(warnings).toEqual([]);
    expect(values.get("SCAN_INTERVAL_MS")).toBe("60000");
    expect(values.get("PAPER_TRADING")).toBe("true");
    expect(values.get("MARKET_SCAN_MIN_FEE_APR")).toBe("100");
    expect(values.get("MARKET_SCAN_UNIVERSE_SORT")).toBe("tvl");
    expect(values.get("TA_DIP")).toBe("0.03");
  });

  it("joins string arrays with commas (pubkey-list encoding); empty array is empty string", () => {
    const { values, warnings } = flattenConfigToml({
      pools: { WATCHLIST_POOLS: ["EPjF", "Es9v"], EMPTY_LIST: [] },
    });
    expect(warnings).toEqual([]);
    expect(values.get("WATCHLIST_POOLS")).toBe("EPjF,Es9v");
    expect(values.get("EMPTY_LIST")).toBe("");
  });

  it("warn-skips non-string and heterogeneous arrays", () => {
    const { values, warnings } = flattenConfigToml({
      scan: {
        NUMERIC_LIST: [1, 2],
        MIXED_LIST: ["a", 2],
        NESTED_LIST: [["a"]],
        BOOL_LIST: [true],
        SCAN_INTERVAL_MS: 5,
      },
    });
    expect(values.size).toBe(1);
    expect(values.get("SCAN_INTERVAL_MS")).toBe("5");
    expect(warnings.length).toBe(4);
  });

  it("skips non-ENV keys and null/undefined leaves with warnings", () => {
    const { values, warnings } = flattenConfigToml({
      scan: { "not-a-key": 1, EMPTY: null, MISSING: undefined, SCAN_INTERVAL_MS: 5 },
    });
    expect(values.size).toBe(1);
    expect(values.get("SCAN_INTERVAL_MS")).toBe("5");
    expect(warnings.length).toBe(3);
  });

  it("warns on duplicate keys across tables (last wins)", () => {
    const { values, warnings } = flattenConfigToml({
      a: { SCAN_INTERVAL_MS: 1 },
      b: { SCAN_INTERVAL_MS: 2 },
    });
    expect(values.get("SCAN_INTERVAL_MS")).toBe("2");
    expect(warnings.some((w) => w.includes("duplicated"))).toBe(true);
  });

  it("rejects non-finite numbers without coercing them", () => {
    const { values, warnings } = flattenConfigToml({
      TOO_BIG: Infinity,
      NOT_A_NUMBER: NaN,
      KEEP_ME: 1,
    });
    expect(values.size).toBe(1);
    expect(values.get("KEEP_ME")).toBe("1");
    expect(warnings.length).toBe(2);
  });

  it("rejects Temporal values by tag before any mapping recursion (no bogus leaves)", () => {
    const parsed: unknown = Bun.TOML.parse(
      "WHEN = 1979-05-27T07:32:00Z\nDAY = 1979-05-27\nAT = 07:32:00\nKEEP_ME = 1\n",
    );
    const { values, warnings } = flattenConfigToml(parsed);
    expect(values.size).toBe(1);
    expect(values.get("KEEP_ME")).toBe("1");
    expect([...values.keys()].some((k) => k.includes("epoch"))).toBe(false);
    expect(warnings.length).toBe(3);
  });

  it("rejects Date leaves the same way (non-plain objects never recurse)", () => {
    const { values, warnings } = flattenConfigToml({ STAMPED_AT: new Date(0), KEEP_ME: 2 });
    expect(values.size).toBe(1);
    expect(values.get("KEEP_ME")).toBe("2");
    expect(warnings.length).toBe(1);
  });

  it("rejects a non-mapping root", () => {
    for (const root of [[1, 2, 3], "text", 42]) {
      const { values, warnings } = flattenConfigToml(root);
      expect(values.size).toBe(0);
      expect(warnings.length).toBe(1);
    }
  });

  it("caps nesting depth and skips the too-deep subtree", () => {
    let text = "LEAF_VALUE = 1";
    for (let i = 0; i < 10; i++) text = `level${i} = { ${text} }`;
    const { values, warnings } = parseConfigTomlText(`${text}\nSHALLOW_KEY = "x"\n`);
    expect(values.get("SHALLOW_KEY")).toBe("x");
    expect(values.has("LEAF_VALUE")).toBe(false);
    expect(warnings.some((w) => w.includes("too deep"))).toBe(true);
  });
});

describe("parseConfigTomlText (Bun.TOML)", () => {
  it("parses real TOML text with tables, bools, numbers, strings, string arrays", () => {
    const { values, warnings } = parseConfigTomlText(
      '[scan]\nSCAN_INTERVAL_MS = 60000\nPAPER_TRADING = false\n[market]\nMARKET_SCAN_UNIVERSE_SORT = "tvl"\nWATCHLIST_POOLS = ["EPjF", "Es9v"]\n',
    );
    expect(warnings).toEqual([]);
    expect(values.get("SCAN_INTERVAL_MS")).toBe("60000");
    expect(values.get("PAPER_TRADING")).toBe("false");
    expect(values.get("MARKET_SCAN_UNIVERSE_SORT")).toBe("tvl");
    expect(values.get("WATCHLIST_POOLS")).toBe("EPjF,Es9v");
  });

  it("fails open to a whole-parse warning + empty on a duplicate key", () => {
    const { values, warnings } = parseConfigTomlText(
      "[scan]\nSCAN_INTERVAL_MS = 1\nSCAN_INTERVAL_MS = 2\n",
    );
    expect(values.size).toBe(0);
    expect(warnings[0]).toContain("parse failed");
  });

  it("fails open on an unquoted string value", () => {
    const { values, warnings } = parseConfigTomlText("MARKET_SCAN_UNIVERSE_SORT = tvl\n");
    expect(values.size).toBe(0);
    expect(warnings[0]).toContain("parse failed");
  });

  it("parses inf/nan at the TOML level but warn-skips them at flatten", () => {
    const { values, warnings } = parseConfigTomlText(
      "TOO_BIG = inf\nNOT_A_NUMBER = nan\nKEEP_ME = 1\n",
    );
    expect(values.size).toBe(1);
    expect(values.get("KEEP_ME")).toBe("1");
    expect(warnings.length).toBe(2);
  });

  it("warn-skips TOML datetimes (Temporal) while keeping sibling leaves", () => {
    const { values, warnings } = parseConfigTomlText("WHEN = 1979-05-27\nKEEP_ME = 1\n");
    expect(values.size).toBe(1);
    expect(values.get("KEEP_ME")).toBe("1");
    expect(warnings.length).toBe(1);
  });
});

describe("applyConfigTomlLayer (values form)", () => {
  it("fills only unset keys (env wins) and returns applied keys sorted", () => {
    const env = { SCAN_INTERVAL_MS: "111", PAPER_TRADING: undefined } satisfies Record<
      string,
      string | undefined
    >;
    const applied = applyConfigTomlLayer(
      new Map([
        ["SCAN_INTERVAL_MS", "60000"],
        ["PAPER_TRADING", "true"],
      ]),
      env,
    );
    expect(applied).toEqual(["PAPER_TRADING"]);
    expect(env.SCAN_INTERVAL_MS).toBe("111");
    expect(env.PAPER_TRADING).toBe("true");
  });

  it("defaults to process.env when no env record is passed", () => {
    const prevScan = process.env.SCAN_INTERVAL_MS;
    const prevPaper = process.env.PAPER_TRADING;
    process.env.SCAN_INTERVAL_MS = "111";
    delete process.env.PAPER_TRADING;
    try {
      const applied = applyConfigTomlLayer(
        new Map([
          ["SCAN_INTERVAL_MS", "60000"],
          ["PAPER_TRADING", "true"],
        ]),
      );
      expect(applied).toEqual(["PAPER_TRADING"]);
      expect(process.env.SCAN_INTERVAL_MS).toBe("111");
      expect(process.env.PAPER_TRADING).toBe("true");
    } finally {
      if (prevScan === undefined) delete process.env.SCAN_INTERVAL_MS;
      else process.env.SCAN_INTERVAL_MS = prevScan;
      if (prevPaper === undefined) delete process.env.PAPER_TRADING;
      else process.env.PAPER_TRADING = prevPaper;
    }
  });

  it("treats empty-string as unset for ordinary keys", () => {
    const env: Record<string, string | undefined> = {};
    expect(applyConfigTomlLayer(new Map([["SCAN_INTERVAL_MS", ""]]), env)).toEqual([]);
    expect(env.SCAN_INTERVAL_MS).toBeUndefined();
    const env2 = { SCAN_INTERVAL_MS: "" } satisfies Record<string, string | undefined>;
    expect(applyConfigTomlLayer(new Map([["SCAN_INTERVAL_MS", "60000"]]), env2)).toEqual([
      "SCAN_INTERVAL_MS",
    ]);
    expect(env2.SCAN_INTERVAL_MS).toBe("60000");
  });

  it("keeps intentional-empty keys meaningful in both directions", () => {
    const env = { STABLECOIN_MINTS: "" } satisfies Record<string, string | undefined>;
    // env "" is the operator's value: TOML must not overwrite it.
    expect(applyConfigTomlLayer(new Map([["STABLECOIN_MINTS", "EPjF"]]), env)).toEqual([]);
    expect(env.STABLECOIN_MINTS).toBe("");
    // and an empty TOML value for an intentional key still applies.
    const env2 = { STABLECOIN_MINTS: undefined } satisfies Record<string, string | undefined>;
    expect(applyConfigTomlLayer(new Map([["STABLECOIN_MINTS", ""]]), env2)).toEqual([
      "STABLECOIN_MINTS",
    ]);
    expect(env2.STABLECOIN_MINTS).toBe("");
  });
});

describe("applyConfigTomlLayer (configDir form)", () => {
  it("loads <dir>/config.toml unset-only into the given env record", () => {
    const dir = makeDir();
    writeFileSync(configTomlPath(dir), "[scan]\nSCAN_INTERVAL_MS = 424242\n", "utf8");
    const env: Record<string, string | undefined> = {};
    expect(applyConfigTomlLayer(dir, env)).toEqual(["SCAN_INTERVAL_MS"]);
    expect(env.SCAN_INTERVAL_MS).toBe("424242");
    const env2 = { SCAN_INTERVAL_MS: "111" } satisfies Record<string, string | undefined>;
    expect(applyConfigTomlLayer(dir, env2)).toEqual([]);
    expect(env2.SCAN_INTERVAL_MS).toBe("111");
  });

  it("is a no-op for a missing config.toml", () => {
    const dir = makeDir();
    const env: Record<string, string | undefined> = {};
    expect(applyConfigTomlLayer(dir, env)).toEqual([]);
    expect(env).toEqual({});
  });

  it("warns once per process when config.yaml exists without config.toml", async () => {
    const dir = makeDir();
    writeFileSync(configYamlPath(dir), "scan:\n  SCAN_INTERVAL_MS: 424242\n", "utf8");
    vi.resetModules();
    const fresh = await import("../engine/config-toml.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const env: Record<string, string | undefined> = {};
      fresh.applyConfigTomlLayer(dir, env);
      fresh.applyConfigTomlLayer(dir, env);
      expect(env.SCAN_INTERVAL_MS).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]?.[0] ?? "");
      expect(message).toContain("config.yaml");
      expect(message).toContain("prism config migrate --acknowledge-breaking");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not nag when config.toml sits beside config.yaml", async () => {
    const dir = makeDir();
    writeFileSync(configYamlPath(dir), "scan:\n  SCAN_INTERVAL_MS: 1\n", "utf8");
    writeFileSync(configTomlPath(dir), "[scan]\nSCAN_INTERVAL_MS = 424242\n", "utf8");
    vi.resetModules();
    const fresh = await import("../engine/config-toml.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const env: Record<string, string | undefined> = {};
      fresh.applyConfigTomlLayer(dir, env);
      expect(env.SCAN_INTERVAL_MS).toBe("424242");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("resolveConfigKeySource", () => {
  const layers = {
    rawEnv: { SHARED: "from-env", ONLY_ENV: "e" },
    dotEnv: new Map([["SHARED", "from-dotenv"]]),
    toml: new Map([
      ["SHARED", "from-toml"],
      ["TOML_AND_DB", "from-toml"],
    ]),
    db: new Map([
      ["SHARED", "from-db"],
      ["TOML_AND_DB", "from-db"],
      ["ONLY_DB", "from-db"],
    ]),
  };

  it("resolves env > .env > config.toml > DB with shadow reporting", () => {
    expect(resolveConfigKeySource("SHARED", layers)).toEqual({
      source: "env",
      value: "from-env",
      shadowed: [".env", "config.toml", "db"],
    });
    expect(resolveConfigKeySource("TOML_AND_DB", layers)).toEqual({
      source: "config.toml",
      value: "from-toml",
      shadowed: ["db"],
    });
    expect(resolveConfigKeySource("ONLY_DB", layers)).toEqual({
      source: "db",
      value: "from-db",
      shadowed: [],
    });
    expect(resolveConfigKeySource("MISSING", layers)).toEqual({
      source: null,
      value: null,
      shadowed: [],
    });
  });

  it("treats an empty non-intentional layer as unset and falls through", () => {
    const emptyEnv = {
      rawEnv: { VOLUME_AUTH_THRESHOLD: "" },
      dotEnv: new Map([["VOLUME_AUTH_THRESHOLD", ""]]),
      toml: new Map([["VOLUME_AUTH_THRESHOLD", "0.85"]]),
      db: new Map([["VOLUME_AUTH_THRESHOLD", "0.8"]]),
    };
    // The loader fills an empty env/dotenv value from config.toml, so `config
    // show` must attribute the TOML value — not report the default/tier.
    expect(resolveConfigKeySource("VOLUME_AUTH_THRESHOLD", emptyEnv)).toEqual({
      source: "config.toml",
      value: "0.85",
      shadowed: ["db"],
    });
  });

  it("keeps an intentional empty value as the winning layer", () => {
    const layersWithEmptyStablecoins = {
      rawEnv: { STABLECOIN_MINTS: "" },
      toml: new Map([["STABLECOIN_MINTS", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]]),
    };
    expect(resolveConfigKeySource("STABLECOIN_MINTS", layersWithEmptyStablecoins)).toEqual({
      source: "env",
      value: "",
      shadowed: ["config.toml"],
    });
  });
});

describe("parseDotEnvText", () => {
  it("parses KEY=VAL, quotes, export prefix, and comments", () => {
    const map = parseDotEnvText(
      "# comment\nKEY1=plain\nexport KEY2=\"quoted val\"\nKEY3='single'\nBADLINE\n#KEY4=nope\nEMPTY=\n",
    );
    expect(map.get("KEY1")).toBe("plain");
    expect(map.get("KEY2")).toBe("quoted val");
    expect(map.get("KEY3")).toBe("single");
    expect(map.has("BADLINE")).toBe(false);
    expect(map.has("KEY4")).toBe(false);
    expect(map.get("EMPTY")).toBe("");
  });
});

describe("redaction", () => {
  it("redacts secret keys whole-value", () => {
    expect(isSecretConfigKey("HELIUS_API_KEY")).toBe(true);
    expect(isSecretConfigKey("TYPESAFEAI_API")).toBe(true);
    expect(isSecretConfigKey("WALLET_PRIVATE_KEY")).toBe(true);
    expect(isSecretConfigKey("BOT_API_SECRET")).toBe(true);
    expect(isSecretConfigKey("SCAN_INTERVAL_MS")).toBe(false);
    expect(isSecretConfigKey("MONKEY")).toBe(false);
    // Not secrets despite the substring: TOKEN as in token market-cap.
    expect(isSecretConfigKey("MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD")).toBe(false);
    expect(isSecretConfigKey("COPY_SIGNALS_TOKEN")).toBe(true);
    expect(redactConfigValue("HELIUS_API_KEY", "abc123")).toBe("***");
    expect(redactConfigValue("TYPESAFEAI_API", "short-api-token")).toBe("***");
  });

  it("scrubs keyed RPC URLs without hiding the endpoint", () => {
    const url = "https://mainnet.helius-rpc.com/?api-key=supersecret&cluster=mainnet";
    const redacted = redactConfigValue("SOLANA_RPC_URL", url);
    expect(redacted).not.toContain("supersecret");
    expect(redacted).toContain("helius-rpc.com");
    const pathKeyUrl = "https://rpc.example/api-key/path-secret/v1";
    const pathRedacted = redactConfigValue("SOLANA_RPC_URL", pathKeyUrl);
    expect(pathRedacted).not.toContain("path-secret");
    expect(pathRedacted).toContain("/api-key/***/v1");
    const slashQueryUrl = "https://rpc.example/?api-key=first/second&cluster=mainnet";
    const slashQueryRedacted = redactConfigValue("SOLANA_RPC_URL", slashQueryUrl);
    expect(slashQueryRedacted).not.toContain("first/second");
    expect(redactConfigValue("PAPER_TRADING", "true")).toBe("true");
  });

  it("scrubs token/key/apikey/secret query params and embedded URL userinfo", () => {
    const url =
      "https://alice:hunter2@rpc.example/v1?token=tok-secret&key=key-secret&apikey=api-secret&secret=sec-secret&cluster=mainnet";
    const redacted = redactConfigValue("TX_HISTORY_RPC_URL", url);
    expect(redacted).toBe(
      "https://***@rpc.example/v1?token=***&key=***&apikey=***&secret=***&cluster=mainnet",
    );
    expect(redacted).not.toContain("alice");
    expect(redacted).not.toContain("hunter2");
    expect(redacted).not.toContain("tok-secret");
    expect(redacted).not.toContain("key-secret");
    expect(redacted).not.toContain("api-secret");
    expect(redacted).not.toContain("sec-secret");
    // Case-insensitive variants, including underscore spellings.
    const variant = redactConfigValue(
      "TX_HISTORY_RPC_FALLBACK_URL",
      "https://rpc.example/?API_KEY=upper&api_key=lower&Token=mixed",
    );
    expect(variant).toBe("https://rpc.example/?API_KEY=***&api_key=***&Token=***");
  });

  it("detects and masks percent-encoded secret query parameter names", () => {
    const url = "https://api.example/?%74oken=demo&cluster=mainnet";
    expect(configValueContainsSecret(url)).toBe(true);
    expect(redactConfigValue("COPY_SIGNALS_ENDPOINT", url)).toBe(
      "https://api.example/?%74oken=***&cluster=mainnet",
    );
    expect(configValueContainsSecret("https://api.example/?cluster=mainnet")).toBe(false);
    expect(configValueContainsSecret("https://api.example/?%74oken=")).toBe(true);
    expect(redactConfigValue("COPY_SIGNALS_ENDPOINT", "https://api.example/?bad%ZZ=keep")).toBe(
      "https://api.example/?bad%ZZ=keep",
    );
  });

  it("masks complete sensitive query values including quotes and apostrophes", () => {
    expect(
      redactConfigValue("SOLANA_RPC_URL", "https://rpc.example/?password='s3cret'&cluster=mainnet"),
    ).toBe("https://rpc.example/?password=***&cluster=mainnet");
    expect(
      redactConfigValue("SOLANA_RPC_URL", "https://rpc.example/?password=pa'ss&cluster=mainnet"),
    ).toBe("https://rpc.example/?password=***&cluster=mainnet");
    expect(
      configValueContainsSecret("https://rpc.example/?password='s3cret'&cluster=mainnet"),
    ).toBe(true);
  });

  it("masks the second comma-separated URL's quoted password instead of swallowing it", () => {
    const raw =
      'https://one.example/?cluster=mainnet,https://two.example/?password="hunter2"&cluster=mainnet';
    expect(redactConfigValue("SOLANA_RPC_FALLBACK_URLS", raw)).toBe(
      "https://one.example/?cluster=mainnet,https://two.example/?password=***&cluster=mainnet",
    );
    // Userinfo is masked before the query-like pre-mask so a `;token=...@`
    // segment inside the userinfo cannot delete the authority `@`.
    expect(
      redactConfigValue("COPY_SIGNALS_ENDPOINT", "https://alice:demo;token=tail@rpc.example/"),
    ).toBe("https://***@rpc.example/");
  });

  it("masks URL userinfo through the last authority @ separator", () => {
    const url = "https://alice:p@ss@rpc.example/v1?cluster=mainnet";
    expect(configValueContainsSecret(url)).toBe(true);
    expect(redactConfigValue("SOLANA_RPC_URL", url)).toBe(
      "https://***@rpc.example/v1?cluster=mainnet",
    );
    expect(redactConfigValue("SOLANA_RPC_URL", "https://example.com/path@segment")).toBe(
      "https://example.com/path@segment",
    );
    expect(redactConfigValue("SOLANA_RPC_URL", "https://example.com/?email=a@b")).toBe(
      "https://example.com/?email=a@b",
    );
  });
});

describe("loadConfigTomlValues (file)", () => {
  it("loads <dir>/config.toml and returns a silent empty layer when absent", () => {
    const dir = makeDir();
    expect(loadConfigTomlValues(dir).values.size).toBe(0);
    expect(loadConfigTomlValues(dir).warnings).toEqual([]);
    writeFileSync(configTomlPath(dir), "[scan]\nSCAN_INTERVAL_MS = 424242\n", "utf8");
    const loaded = loadConfigTomlValues(dir);
    expect(loaded.values.get("SCAN_INTERVAL_MS")).toBe("424242");
    expect(loaded.warnings).toEqual([]);
  });

  it("ignores a legacy config.yaml at runtime (migration-only layer)", () => {
    const dir = makeDir();
    writeFileSync(configYamlPath(dir), "scan:\n  SCAN_INTERVAL_MS: 424242\n", "utf8");
    const loaded = loadConfigTomlValues(dir);
    expect(loaded.values.size).toBe(0);
    expect(loaded.warnings).toEqual([]);
  });

  it.skipIf(isRoot)("reports an unreadable file as parseError instead of absent", () => {
    const dir = makeDir();
    writeFileSync(configTomlPath(dir), "SCAN_INTERVAL_MS = 1\n", "utf8");
    // No search permission: existsSync(path) returns false, but reading raises
    // EACCES. A reload must keep last-known-good, not drop the TOML layer.
    chmodSync(dir, 0o600);
    try {
      const toml = loadConfigTomlValues(dir);
      expect(toml.values.size).toBe(0);
      expect(toml.parseError).toContain("config.toml");
      const yaml = loadLegacyConfigYamlValues(dir);
      expect(yaml.values.size).toBe(0);
      expect(yaml.parseError).toContain("config.yaml");
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe("legacy YAML readers (migration inventory only)", () => {
  it("parseLegacyConfigYamlText parses nested YAML with typed stringification", () => {
    const { values, warnings } = parseLegacyConfigYamlText(
      'scan:\n  SCAN_INTERVAL_MS: 60000\n  PAPER_TRADING: false\nmarket:\n  MARKET_SCAN_UNIVERSE_SORT: "tvl"\n',
    );
    expect(warnings).toEqual([]);
    expect(values.get("SCAN_INTERVAL_MS")).toBe("60000");
    expect(values.get("PAPER_TRADING")).toBe("false");
    expect(values.get("MARKET_SCAN_UNIVERSE_SORT")).toBe("tvl");
  });

  it("flattenLegacyConfigYaml keeps the old array warn-skip semantics", () => {
    const { values, warnings } = flattenLegacyConfigYaml({
      scan: { WATCHLIST_POOLS: ["a", "b"], EMPTY: null, SCAN_INTERVAL_MS: 5 },
    });
    expect(values.size).toBe(1);
    expect(values.get("SCAN_INTERVAL_MS")).toBe("5");
    expect(warnings.length).toBe(2);
    expect(warnings.some((w) => w.includes("arrays/null not allowed"))).toBe(true);
  });

  it("flattenLegacyConfigYaml rejects a non-mapping root", () => {
    const { values, warnings } = flattenLegacyConfigYaml([1, 2, 3]);
    expect(values.size).toBe(0);
    expect(warnings.length).toBe(1);
  });

  it("fails open on malformed YAML (warnings, no values)", () => {
    const { values, warnings } = parseLegacyConfigYamlText("scan: [unclosed\n  bad: : :");
    expect(values.size).toBe(0);
    expect(warnings[0]).toContain("parse failed");
  });

  it("loadLegacyConfigYamlValues loads <dir>/config.yaml, empty when absent", () => {
    const dir = makeDir();
    expect(loadLegacyConfigYamlValues(dir).values.size).toBe(0);
    writeFileSync(configYamlPath(dir), "scan:\n  SCAN_INTERVAL_MS: 424242\n", "utf8");
    const loaded = loadLegacyConfigYamlValues(dir);
    expect(loaded.values.get("SCAN_INTERVAL_MS")).toBe("424242");
    expect(loaded.warnings).toEqual([]);
  });
});
