import { describe, expect, it, afterEach } from "vitest";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import {
  loadConfigSnapshot,
  clearConfigWarnings,
  configWarnings,
} from "../engine/config-service.js";
import { enforcePaperOnlyStartupGuard } from "../engine/config/paper-only-guard.js";
import { RESEARCH_FLAG_REGISTRY } from "../engine/config/research-registry.js";
import {
  admitConfigTomlValues,
  parseConfigTomlText,
  parseDotEnvText,
} from "../engine/config-toml.js";
import type { AppConfig } from "../engine/config/types.js";
import { asOwner } from "./helpers.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-paper-only-"));
  tempDirs.push(dir);
  return dir;
}

function absentDbPath(): string {
  return path.join(tempDir(), "prism.db");
}

function baseEnvItems() {
  return { PAPER_TRADING: "false", SQLITE_DB_PATH: absentDbPath() };
}

function loadFromEnv(env: Record<string, string>) {
  return Effect.runPromise(loadConfigSnapshot(env));
}

afterEach(() => {
  clearConfigWarnings();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("paper-only research registry switches", () => {
  it("enforces every paperOnly activation switch from the Tier 2 registry on live", async () => {
    const paperOnlySwitches = RESEARCH_FLAG_REGISTRY.filter(
      (entry) =>
        entry.paperOnly &&
        entry.key.endsWith("_ENABLED") &&
        entry.key !== "SYSTEMONE_MODELS_DEV_ENABLED",
    ).map((entry) => entry.key);
    expect(paperOnlySwitches.length).toBeGreaterThan(0);
    for (const key of paperOnlySwitches) {
      clearConfigWarnings();
      let rejected = false;
      try {
        await loadFromEnv({ ...baseEnvItems(), [key]: "true" });
      } catch {
        rejected = true;
      }
      if (rejected) continue;
      expect(
        configWarnings.some((w) => w.name === key && w.applied.includes("[paper-only-guard]")),
        key,
      ).toBe(true);
    }
  });

  it("disables armed explicit switches on live and leaves paper untouched", () => {
    const base = asOwner<AppConfig>({
      paperTrading: false,
      taGateEnabled: true,
      binCrowdingEnabled: true,
    });
    const live = enforcePaperOnlyStartupGuard({
      config: base,
      explicitKeys: new Set(["BIN_CROWDING_ENABLED"]),
    });
    expect(live.disabled).toEqual([{ key: "BIN_CROWDING_ENABLED", raw: "true", applied: "false" }]);
    expect(live.config.binCrowdingEnabled).toBe(false);
    // Default-true TA gate is not explicit, so the guard leaves it alone.
    expect(live.config.taGateEnabled).toBe(true);

    const paper = enforcePaperOnlyStartupGuard({
      config: { ...base, paperTrading: true },
      explicitKeys: new Set(["BIN_CROWDING_ENABLED"]),
    });
    expect(paper.disabled).toEqual([]);
    expect(paper.config.binCrowdingEnabled).toBe(true);
  });
});

describe("runtime paper-only startup guard (loadConfig)", () => {
  it("disables an armed paper-only switch from the env layer and records a structured warning", async () => {
    clearConfigWarnings();
    const cfg = await loadFromEnv({ ...baseEnvItems(), BIN_CROWDING_ENABLED: "true" });
    expect(cfg.binCrowdingEnabled).toBe(false);
    const warning = configWarnings.find(
      (w) => w.name === "BIN_CROWDING_ENABLED" && w.applied.includes("[paper-only-guard]"),
    );
    expect(warning?.raw).toBe("true");
    expect(warning?.applied).toBe(
      "false [paper-only-guard] (paper-only research flag cannot arm while PAPER_TRADING=false)",
    );
  });

  it("reports a numeric paper-only floor with its actual value (`7 -> 0`, never `true -> false`)", async () => {
    clearConfigWarnings();
    const cfg = await loadFromEnv({
      ...baseEnvItems(),
      SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD: "7",
    });
    expect(cfg.singleSidedOorAboveMinNetUsd).toBe(0);
    const warning = configWarnings.find(
      (w) =>
        w.name === "SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD" && w.applied.includes("[paper-only-guard]"),
    );
    expect(warning?.raw).toBe("7");
    expect(warning?.applied).toBe(
      "0 [paper-only-guard] (paper-only research flag cannot arm while PAPER_TRADING=false)",
    );
  });

  it("disables an armed paper-only switch supplied through a .env layer", async () => {
    const dotEnv = parseDotEnvText("BIN_CROWDING_ENABLED=true\n");
    const env = { ...baseEnvItems(), ...Object.fromEntries(dotEnv) };
    const cfg = await loadFromEnv(env);
    expect(cfg.binCrowdingEnabled).toBe(false);
  });

  it("disables an armed paper-only switch supplied through a config.toml layer", async () => {
    const parsed = parseConfigTomlText("BIN_CROWDING_ENABLED = true\n");
    const admitted = admitConfigTomlValues(parsed.values);
    const env = { ...baseEnvItems(), ...Object.fromEntries(admitted.values) };
    const cfg = await loadFromEnv(env);
    expect(cfg.binCrowdingEnabled).toBe(false);
  });

  it("disables an armed switch from the DB sidecar on live", async () => {
    const dbPath = path.join(tempDir(), "prism.db");
    const db = new Database(dbPath);
    db.run("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)");
    db.run("INSERT INTO metadata (key, value) VALUES (?, ?)", [
      "config.BIN_CROWDING_ENABLED",
      "true",
    ]);
    db.close();
    const cfg = await loadFromEnv({
      PAPER_TRADING: "false",
      SQLITE_DB_PATH: dbPath,
    });
    expect(cfg.binCrowdingEnabled).toBe(false);
    expect(
      configWarnings.find(
        (w) => w.name === "BIN_CROWDING_ENABLED" && w.applied.includes("[paper-only-guard]"),
      ),
    ).toBeDefined();
  });

  it("leaves default-true paper-only switches untouched when no operator layer sets them", async () => {
    clearConfigWarnings();
    const cfg = await loadFromEnv(baseEnvItems());
    expect(cfg.taGateEnabled).toBe(true);
    expect(cfg.taExhaustionEnabled).toBe(true);
    expect(cfg.taLimitProxyEnabled).toBe(true);
    expect(configWarnings.some((w) => w.applied.includes("[paper-only-guard]"))).toBe(false);
  });

  it("disables an explicitly armed default-true switch on live", async () => {
    const cfg = await loadFromEnv({ ...baseEnvItems(), TA_GATE_ENABLED: "true" });
    expect(cfg.taGateEnabled).toBe(false);
  });

  it("keeps armed paper-only switches on paper trading", async () => {
    clearConfigWarnings();
    const cfg = await loadFromEnv({
      PAPER_TRADING: "true",
      SQLITE_DB_PATH: absentDbPath(),
      BIN_CROWDING_ENABLED: "true",
    });
    expect(cfg.binCrowdingEnabled).toBe(true);
    expect(configWarnings.some((w) => w.applied.includes("[paper-only-guard]"))).toBe(false);
  });

  it("leaves explicitly disabled switches alone on live", async () => {
    clearConfigWarnings();
    const cfg = await loadFromEnv({ ...baseEnvItems(), BIN_CROWDING_ENABLED: "false" });
    expect(cfg.binCrowdingEnabled).toBe(false);
    expect(configWarnings.some((w) => w.applied.includes("[paper-only-guard]"))).toBe(false);
  });
});
