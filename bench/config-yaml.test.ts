import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyConfigYamlLayer,
  configYamlPath,
  flattenConfigYaml,
  isSecretConfigKey,
  loadConfigYamlValues,
  parseConfigYamlText,
  parseDotEnvText,
  redactConfigValue,
  resolveConfigKeySource,
} from "../engine/config-yaml.js";

describe("flattenConfigYaml", () => {
  it("flattens nested sections to ENV-key leaves with typed stringification", () => {
    const { values, warnings } = flattenConfigYaml({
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

  it("skips non-ENV keys, arrays, and nulls with warnings", () => {
    const { values, warnings } = flattenConfigYaml({
      scan: { "not-a-key": 1, WATCHLIST_POOLS: ["a", "b"], EMPTY: null, SCAN_INTERVAL_MS: 5 },
    });
    expect(values.size).toBe(1);
    expect(values.get("SCAN_INTERVAL_MS")).toBe("5");
    expect(warnings.length).toBe(3);
  });

  it("warns on duplicate keys across sections (last wins)", () => {
    const { values, warnings } = flattenConfigYaml({
      a: { SCAN_INTERVAL_MS: 1 },
      b: { SCAN_INTERVAL_MS: 2 },
    });
    expect(values.get("SCAN_INTERVAL_MS")).toBe("2");
    expect(warnings.some((w) => w.includes("duplicated"))).toBe(true);
  });

  it("rejects a non-mapping root", () => {
    const { values, warnings } = flattenConfigYaml([1, 2, 3]);
    expect(values.size).toBe(0);
    expect(warnings.length).toBe(1);
  });
});

describe("parseConfigYamlText (Bun.YAML)", () => {
  it("parses real YAML text with sections, bools, numbers, strings", () => {
    const { values, warnings } = parseConfigYamlText(
      'scan:\n  SCAN_INTERVAL_MS: 60000\n  PAPER_TRADING: false\nmarket:\n  MARKET_SCAN_UNIVERSE_SORT: "tvl"\n',
    );
    expect(warnings).toEqual([]);
    expect(values.get("SCAN_INTERVAL_MS")).toBe("60000");
    expect(values.get("PAPER_TRADING")).toBe("false");
    expect(values.get("MARKET_SCAN_UNIVERSE_SORT")).toBe("tvl");
  });

  it("fails open on malformed YAML (warnings, no values)", () => {
    const { values, warnings } = parseConfigYamlText("scan: [unclosed\n  bad: : :");
    expect(values.size).toBe(0);
    expect(warnings[0]).toContain("parse failed");
  });
});

describe("applyConfigYamlLayer", () => {
  it("fills only unset keys (env wins) and returns applied keys sorted", () => {
    const prevScan = process.env.SCAN_INTERVAL_MS;
    const prevPaper = process.env.PAPER_TRADING;
    process.env.SCAN_INTERVAL_MS = "111";
    delete process.env.PAPER_TRADING;
    try {
      const applied = applyConfigYamlLayer(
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
});

describe("resolveConfigKeySource", () => {
  const layers = {
    rawEnv: { SHARED: "from-env", ONLY_ENV: "e" },
    dotEnv: new Map([["SHARED", "from-dotenv"]]),
    yaml: new Map([
      ["SHARED", "from-yaml"],
      ["YAML_AND_DB", "from-yaml"],
    ]),
    db: new Map([
      ["SHARED", "from-db"],
      ["YAML_AND_DB", "from-db"],
      ["ONLY_DB", "from-db"],
    ]),
  };

  it("resolves env > .env > config.yaml > DB with shadow reporting", () => {
    expect(resolveConfigKeySource("SHARED", layers)).toEqual({
      source: "env",
      value: "from-env",
      shadowed: [".env", "config.yaml", "db"],
    });
    expect(resolveConfigKeySource("YAML_AND_DB", layers)).toEqual({
      source: "config.yaml",
      value: "from-yaml",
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
});

describe("loadConfigYamlValues (file)", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("loads <dir>/config.yaml and returns empty layer when absent", () => {
    dir = mkdtempSync(join(tmpdir(), "prism-cfg-"));
    expect(loadConfigYamlValues(dir).values.size).toBe(0);
    writeFileSync(configYamlPath(dir), "scan:\n  SCAN_INTERVAL_MS: 424242\n", "utf8");
    const loaded = loadConfigYamlValues(dir);
    expect(loaded.values.get("SCAN_INTERVAL_MS")).toBe("424242");
    expect(loaded.warnings).toEqual([]);
  });
});
