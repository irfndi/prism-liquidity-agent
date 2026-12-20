import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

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
    // Non-vacuous: the shipped TOML profiles actually parse entries.
    expect(profileFiles()).toHaveLength(12);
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

  it("paper-sol-bid-shallow is the single-variable shallow A/B of paper-sol-bid", () => {
    const deep = parseProfile("profiles/paper-sol-bid.toml");
    const shallow = parseProfile("profiles/paper-sol-bid-shallow.toml");
    for (const map of [deep, shallow]) {
      expect(map.get("PAPER_TRADING")).toBe("true");
      expect(map.get("SOL_BID_RESEARCH_ENABLED")).toBe("true");
    }
    expect(deep.get("SOL_BID_RESEARCH_DEPTH_PCT")).toBe("0.71");
    expect(shallow.get("SOL_BID_RESEARCH_DEPTH_PCT")).toBe("0.30");
    const keys = [...new Set([...deep.keys(), ...shallow.keys()])]
      .filter((key) => key !== "SOL_BID_RESEARCH_DEPTH_PCT")
      .sort();
    for (const key of keys) {
      expect(shallow.get(key), `A/B drift on ${key}`).toBe(deep.get(key));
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
