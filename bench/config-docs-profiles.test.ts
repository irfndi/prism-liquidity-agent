import { readdirSync, readFileSync } from "node:fs";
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
    // Non-vacuous: the shipped TOML profiles actually parse entries.
    expect(profileFiles()).toHaveLength(11);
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

  it("live-bidask profile selects the bid-ask + flip + bonus-stage + short-volume lanes", () => {
    const entries = parseProfile("profiles/live-bidask.toml");
    expect(entries.get("ENTRY_STRATEGY_TYPE")).toBe("bidask");
    expect(entries.get("HOT_WINDOW_ENTRY_STRATEGY_TYPE")).toBe("spot");
    expect(entries.get("BIDASK_FLIP_ENABLED")).toBe("true");
    expect(entries.get("BONUS_STAGE_ENABLED")).toBe("true");
    expect(entries.get("TP_REARM_ENABLED")).toBe("true");
    expect(entries.get("HOT_WINDOW_ENABLED")).toBe("true");
    expect(Number(entries.get("HOT_WINDOW_MIN_VOLUME_1M_USD"))).toBe(50_000);
    expect(Number(entries.get("HOT_WINDOW_MIN_VOLUME_5M_USD"))).toBe(200_000);
    expect(entries.get("LAUNCH_RUNNER_SCALE_IN_ENABLED")).toBe("false");
    expect(entries.get("LAUNCH_WINNER_SCALE_IN_ENABLED")).toBe("false");
    expect(entries.get("ENABLE_SNAPSHOT_CAPTURE")).toBe("true");
    expect(entries.get("PAPER_TRADING")).toBeUndefined();
  });

  it("sol-bid research profile is paper-only and selects the deep-bid lane", () => {
    const entries = parseProfile("profiles/paper-sol-bid.toml");
    expect(entries.get("PAPER_TRADING")).toBe("true");
    expect(entries.get("SOL_BID_RESEARCH_ENABLED")).toBe("true");
    expect(entries.get("LAUNCH_RUNNER_MODE_ENABLED")).toBe("true");
    expect(entries.get("LAUNCH_SCAN_ENABLED")).toBe("true");
    expect(entries.get("LAUNCH_EXECUTION_ENABLED")).toBe("true");
    expect(entries.get("MARKET_SCAN_RUNNER_ENABLED")).toBe("true");
    expect(entries.get("RUNNER_CHASE_UP_ENABLED")).toBe("true");
    expect(entries.get("RUNNER_RELIST_ABOVE_ENABLED")).toBe("false");
    expect(entries.get("LAUNCH_RUNNER_SCALE_IN_ENABLED")).toBe("false");
    expect(entries.get("LAUNCH_WINNER_SCALE_IN_ENABLED")).toBe("false");
    expect(entries.get("HOT_WINDOW_ENABLED")).toBe("false");
    expect(entries.get("FALLEN_ANGEL_ENABLED")).toBe("false");
    expect(entries.get("MARKET_SCAN_ROTATION_ENABLED")).toBe("false");
    expect(entries.get("IDLE_REDEPLOY_ENABLED")).toBe("false");
    expect(entries.get("ENTRY_STRATEGY_TYPE")).toBe("spot");
    expect(entries.get("LAUNCH_ENTRY_STRATEGY_TYPE")).toBe("spot");
    expect(entries.get("ENABLE_SNAPSHOT_CAPTURE")).toBe("true");
    expect(Number(entries.get("SOL_BID_RESEARCH_DEPTH_PCT"))).toBeGreaterThan(0);
  });

  it("paper-support-range profile is paper-only, $300-capital and selects support-range settings", () => {
    const entries = parseProfile("profiles/paper-support-range.toml");
    expect(entries.get("PAPER_TRADING")).toBe("true");
    expect(entries.get("PAPER_PORTFOLIO_USD")).toBe("300");
    expect(entries.get("SUPPORT_RANGE_ENABLED")).toBe("true");
    expect(Number(entries.get("SUPPORT_RANGE_DEFAULT_LOWER_PCT"))).toBe(0.5);
    expect(Number(entries.get("SUPPORT_RANGE_EXTENDED_LOWER_PCT"))).toBe(0.7);
    expect(Number(entries.get("SUPPORT_RANGE_UPPER_PCT"))).toBe(0.05);
    expect(Number(entries.get("SUPPORT_RANGE_ATH_EXTREME_PROXIMITY"))).toBe(0.95);
    expect(Number(entries.get("SUPPORT_RANGE_INVALIDATION_STOP_PCT"))).toBe(0.08);
    expect(entries.get("SUPPORT_RANGE_MAX_HOLD_MS")).toBe("259200000");
    expect(entries.get("ENTRY_STRATEGY_TYPE")).toBe("spot");
    expect(entries.get("TA_GATE_ENABLED")).toBe("true");
    expect(entries.get("TA_LIMIT_PROXY_ENABLED")).toBe("false");
    expect(entries.get("IL_PROTECTION_ENABLED")).toBe("true");
    expect(entries.get("EXIT_IMPACT_ENABLED")).toBe("true");
    expect(entries.get("MARKET_SCAN_RUNNER_ENABLED")).toBe("false");
    expect(entries.get("LAUNCH_SCAN_ENABLED")).toBe("false");
    expect(entries.get("LAUNCH_EXECUTION_ENABLED")).toBe("false");
    expect(entries.get("HOT_WINDOW_ENABLED")).toBe("false");
    expect(entries.get("FALLEN_ANGEL_ENABLED")).toBe("false");
    expect(entries.get("MARKET_SCAN_ROTATION_ENABLED")).toBe("false");
    expect(entries.get("IDLE_REDEPLOY_ENABLED")).toBe("false");
    expect(entries.get("BONUS_STAGE_ENABLED")).toBe("false");
    expect(entries.get("BIDASK_FLIP_ENABLED")).toBe("false");
    expect(entries.get("TP_REARM_ENABLED")).toBe("false");
    expect(entries.get("ENABLE_POOL_DISCOVERY")).toBe("false");
    expect(entries.get("ENABLE_SNAPSHOT_CAPTURE")).toBe("true");
  });
});
