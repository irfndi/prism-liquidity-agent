import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

function readText(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function configServiceEnvNames(): Set<string> {
  const text = readText("engine/config-service.ts");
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
    // Non-vacuous: the eight shipped TOML profiles actually parse entries.
    expect(profileFiles()).toHaveLength(8);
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

  it("no profile pins RPC_MIN_INTERVAL_MS below the 250 public-safe default", () => {
    for (const rel of profileFiles()) {
      const raw = parseProfile(rel).get("RPC_MIN_INTERVAL_MS");
      if (raw === undefined) continue;
      expect(Number(raw), `${rel}: RPC_MIN_INTERVAL_MS=${raw}`).toBeGreaterThanOrEqual(250);
    }
  });

  it("fallen-angel profile selects the lane and its discovery prerequisite", () => {
    const entries = parseProfile("profiles/paper-fallen-angel.toml");
    expect(entries.get("FALLEN_ANGEL_ENABLED")).toBe("true");
    // shouldDiscoverPools: discovery+paper OR autonomous!=off — paper lane uses discovery.
    expect(entries.get("ENABLE_POOL_DISCOVERY")).toBe("true");
  });

  it("rotation profile selects net-fee rotation", () => {
    const entries = parseProfile("profiles/paper-rotation.toml");
    expect(entries.get("MARKET_SCAN_ROTATION_ENABLED")).toBe("true");
  });

  it("autonomous-shadow profile pins shadow mode explicitly", () => {
    const entries = parseProfile("profiles/paper-autonomous-shadow.toml");
    expect(entries.get("AUTONOMOUS_TOKEN_MODE")).toBe("shadow");
  });
});

describe(".gitignore root-anchored secret files", () => {
  it("contains the seven root anchors", () => {
    const lines = readText(".gitignore")
      .split("\n")
      .map((l) => l.trim());
    for (const anchor of [
      "/config.toml",
      "/credentials.json",
      "/wallet.json",
      "/install-id",
      "/agent-id",
      "/opencode.json",
      "/.dev.vars",
    ]) {
      expect(lines, anchor).toContain(anchor);
    }
  });
});

describe("docs/environment.md placeholder defaults", () => {
  it("no `code` placeholder defaults remain for FALLEN_ANGEL/HOT_WINDOW/LAUNCH/TA rows", () => {
    expect(existsSync(join(root, "docs/environment.md"))).toBe(true);
    const text = readText("docs/environment.md");
    const offenders: string[] = [];
    for (const match of text.matchAll(/\| `([A-Z][A-Z0-9_]*)` \| `(?:code|existing)` \|/g)) {
      const name = match[1] ?? "";
      if (/^(FALLEN_ANGEL|HOT_WINDOW|LAUNCH|TA)_/.test(name) || name === "TA_GATE_ENABLED") {
        offenders.push(name);
      }
    }
    expect(offenders).toEqual([]);
  });
});
