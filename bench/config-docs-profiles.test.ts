import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfigTomlText } from "../engine/config-toml.js";
import { TIER0_PRESET_NAMES } from "../engine/config/presets.js";
import { expandTier0Preset } from "../engine/config/tier0.js";

const root = join(import.meta.dirname, "..");

function readText(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function configServiceEnvNames(): Set<string> {
  const text = [
    readText("engine/config-service.ts"),
    ...readdirSync(join(root, "engine/config/sections"))
      .filter((file) => file.endsWith(".ts"))
      .sort()
      .map((file) => readText(`engine/config/sections/${file}`)),
  ].join("\n");
  const names = new Set<string>();
  const loader =
    /(?:validatedNumber|validatedBoolean|validatedEnum|Config\.(?:Boolean|String|Number))\(\s*"([A-Z][A-Z0-9_]*)"/g;
  for (const match of text.matchAll(loader)) names.add(match[1] ?? "");
  return names;
}

function tomlValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Object.prototype.toString.call(parsed) === "[object String]") return String(parsed);
    } catch {
      // fall through to naive quote stripping
    }
  }
  return trimmed.replace(/^["']|["']$/g, "");
}

function parseProfile(rel: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of readText(rel).split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line.trim());
    if (!match) continue;
    entries.set(match[1] ?? "", tomlValue(match[2] ?? ""));
  }
  return entries;
}

function profileFiles(): string[] {
  return readdirSync(join(root, "profiles"))
    .filter((f) => f.endsWith(".toml"))
    .sort()
    .map((f) => `profiles/${f}`);
}

describe("shipped profiles vs config-service", () => {
  it("every profile key is read by config-service (no dead knobs)", () => {
    const envNames = configServiceEnvNames();
    expect(envNames.size).toBeGreaterThan(100);
    // Non-vacuous: the shipped TOML profile actually parses entries.
    // Public/private boundary: only the generic bundled set ships (the
    // baseline plus the three presets from docs/config-layers.md §8);
    // tuned/user-owned profiles live outside the repo and install by path.
    expect(profileFiles()).toEqual([
      "profiles/balanced.toml",
      "profiles/conservative.toml",
      "profiles/default.toml",
      "profiles/paper-rwa.toml",
      "profiles/research.toml",
    ]);
    for (const rel of profileFiles()) {
      expect(parseProfile(rel).size, rel).toBeGreaterThan(0);
    }
    for (const rel of profileFiles()) {
      for (const key of parseProfile(rel).keys()) {
        expect(envNames.has(key), `${rel}: ${key}`).toBe(true);
      }
    }
  });

  it("threshold keys co-occur with their *_ENABLED=true switch in the same profile", () => {
    const envNames = configServiceEnvNames();
    for (const rel of profileFiles()) {
      const entries = parseProfile(rel);
      for (const key of entries.keys()) {
        const at = key.indexOf("_THRESHOLD");
        if (at < 0) continue;
        const base = key.slice(0, at);
        const bases = base.endsWith("_SOL") ? [base, base.slice(0, -"_SOL".length)] : [base];
        const switches = bases
          .map((p) => `${p}_ENABLED`)
          .filter((candidate) => envNames.has(candidate));
        if (switches.length === 0) continue;
        const enabled = switches.some((s) => entries.get(s) === "true");
        expect(enabled, `${rel}: ${key} needs ${switches.join("/")}=true`).toBe(true);
      }
    }
  });

  it("default profile is a conservative paper baseline with no speculative lane enabled", () => {
    const entries = parseProfile("profiles/default.toml");
    expect(entries.get("PAPER_TRADING")).toBe("true");
    // Opt-in lanes stay off in the one bundled profile; enabling any of them
    // is a deliberate choice in a user-owned profile outside the repo.
    for (const key of [
      "HOT_WINDOW_ENABLED",
      "LAUNCH_SCAN_ENABLED",
      "LAUNCH_EXECUTION_ENABLED",
      "MARKET_SCAN_RUNNER_ENABLED",
      "MARKET_SCAN_ROTATION_ENABLED",
      "FALLEN_ANGEL_ENABLED",
      "SOL_BID_RESEARCH_ENABLED",
      "SUPPORT_RANGE_ENABLED",
      "BIDASK_FLIP_ENABLED",
      "BONUS_STAGE_ENABLED",
      "TP_REARM_ENABLED",
      "MARKET_SCAN_ENABLED",
      "ENABLE_POOL_DISCOVERY",
    ]) {
      expect(entries.get(key), `${key} must not be enabled by default`).not.toBe("true");
    }
  });

  it("each starting-point preset matches the docs/config-layers.md §8 lane bundle", () => {
    const lanesOff = [
      "LADDER_ENABLED",
      "MARKET_SCAN_RUNNER_ENABLED",
      "LAUNCH_EXECUTION_ENABLED",
      "LAUNCH_SCAN_ENABLED",
      "HOT_WINDOW_ENABLED",
      "FALLEN_ANGEL_ENABLED",
    ];
    for (const name of ["conservative", "balanced"]) {
      const entries = parseProfile(`profiles/${name}.toml`);
      expect(entries.get("PAPER_TRADING"), `${name}: paper only`).toBe("true");
      expect(entries.get("MARKET_SCAN_ENABLED"), `${name}: market scan on`).toBe("true");
      expect(entries.get("MIN_ENTRY_SIZE_USD"), `${name}: min ticket`).toBe("10");
      expect(entries.get("POOL_PNL_KILL_SWITCH_ENABLED"), `${name}: breaker`).toBe("true");
      for (const key of lanesOff) {
        expect(entries.get(key), `${name}: ${key} must stay off`).not.toBe("true");
      }
    }
    const research = parseProfile("profiles/research.toml");
    expect(research.get("PAPER_TRADING"), "research is paper only").toBe("true");
    for (const key of lanesOff) {
      expect(research.get(key), `research: ${key} must be on`).toBe("true");
    }
    expect(research.get("ENABLE_POOL_DISCOVERY"), "fallen-angel prerequisite").toBe("true");
    expect(parseProfile("profiles/conservative.toml").get("MIN_POOL_TVL_USD")).toBe("100000");
    expect(parseProfile("profiles/balanced.toml").get("MIN_POOL_TVL_USD")).toBe("50000");
  });

  it("every bundled profile parses through the engine TOML loader, not just default", () => {
    for (const rel of profileFiles()) {
      const layer = parseConfigTomlText(readText(rel));
      expect(layer.parseError, rel).toBeNull();
      const expected = parseProfile(rel);
      expect(layer.values.size, rel).toBe(expected.size);
      for (const [key, value] of expected) {
        expect(layer.values.get(key), `${rel}: ${key}`).toBe(value);
      }
    }
  });

  it("each bundled preset profile carries every Tier 0 preset key with the preset value", () => {
    for (const name of TIER0_PRESET_NAMES) {
      const entries = parseProfile(`profiles/${name}.toml`);
      for (const [key, value] of expandTier0Preset(name)) {
        expect(entries.get(key), `profiles/${name}.toml: ${key}`).toBe(value);
      }
    }
  });

  it("no profile pins RPC_MIN_INTERVAL_MS below the 250 public-safe default", () => {
    for (const rel of profileFiles()) {
      const raw = parseProfile(rel).get("RPC_MIN_INTERVAL_MS");
      if (raw === undefined) continue;
      expect(Number(raw), `${rel}: RPC_MIN_INTERVAL_MS=${raw}`).toBeGreaterThanOrEqual(250);
    }
  });
});
