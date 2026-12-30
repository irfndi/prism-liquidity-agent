/**
 * Config CLI surface tests: setup hygiene, dev preflight booleans/gate,
 * doctor downgrades/warnings, profile install guards, and the versioned
 * `prism config migrate` (breaking gate + rollback). Temp dirs ONLY —
 * never the operator's real .env/config.toml.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

import {
  buildEnvContent,
  cliRpcUrlSecretError,
  resolvePoolSource,
  looksLikePlaceholderKey,
  maskedRpcHost,
  resolveSetupPreset,
  setupSummaryLines,
  setupCommand,
  type SetupAnswers,
} from "../cli/setup.js";
import { isLiveMode, evaluateFirstRunGate } from "../cli/dev-preflight.js";
import { isTelemetryOptedIn, reportDevStartTelemetry } from "../cli/dev-telemetry.js";
import { enableTelemetryCategory } from "../engine/fleet-telemetry.js";
import {
  isPaperTrading,
  fallenAngelPrereqCheck,
  checkConfigWarnings,
  checkEntryCapConfig,
  findRetiredConfigKeys,
  findUnknownConfigKeys,
  checkHeliusApiKey,
  FALLEN_ANGEL_PREREQ_MESSAGE,
} from "../cli/doctor.js";
import { checkRpc } from "../cli/lib/doctor-rpc.js";
import {
  runMigrate,
  runRollback,
  listConfigBackups,
  formatMigrateReport,
  MigrateRefusedError,
  clampMessage,
  nearestKnownKey,
  runProfileInstall,
  resolveProfilePath,
  diffProfileValues,
  entryCapShowWarning,
} from "../cli/config.js";
import { findDbConfigSpec, parseDbConfigValue } from "../engine/db-config.js";

let tmp = "";

function mkTmp(): string {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prism-config-cli-"));
  return tmp;
}

function sha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

async function withEnv(
  updates: Record<string, string | undefined>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(updates)) {
    saved.set(key, process.env[key]);
    const value = updates[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

beforeEach(() => {
  mkTmp();
});

afterEach(() => {
  if (tmp && fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ── setup ───────────────────────────────────────────────────────────────────

const baseAnswers: SetupAnswers = {
  heliusKey: "realkey123456789",
  walletKey: "",
  watchlistPools: "",
  paperTrading: true,
  rpcUrl: "",
  rpcFallbackUrl: "",
  jupiterApiKey: "",
  poolSource: "market-scan",
  autoSwapEntry: false,
};

describe("setup buildEnvContent hygiene", () => {
  it("refuses credential-bearing RPC URLs passed via argv flags while allowing keyless URLs", () => {
    expect(cliRpcUrlSecretError("--rpc-url", "https://rpc.example.com")).toBeNull();
    expect(cliRpcUrlSecretError("--rpc-url", undefined)).toBeNull();
    expect(
      cliRpcUrlSecretError("--rpc-url", "https://mainnet.helius-rpc.com/?api-key=secret-key"),
    ).toContain("SOLANA_RPC_URL");
    expect(cliRpcUrlSecretError("--rpc-url", "https://user:pass@rpc.example.com")).toContain(
      "SOLANA_RPC_URL",
    );
    expect(
      cliRpcUrlSecretError(
        "--rpc-url",
        "https://rpc.example.com,https://user:pass@other.example.com",
      ),
    ).toContain("SOLANA_RPC_URL");
    expect(
      cliRpcUrlSecretError(
        "--rpc-fallback-url",
        "https://rpc.example.com,https://mainnet.helius-rpc.com/?api-key=secret-key",
      ),
    ).toContain("SOLANA_RPC_FALLBACK_URL");
    expect(
      cliRpcUrlSecretError("--rpc-fallback-url", "https://rpc.example.com,https://x.example.com"),
    ).toBeNull();
    expect(
      cliRpcUrlSecretError(
        "--rpc-fallback-url",
        "https://rpc.example.com,https://x.example/?token=abc",
      ),
    ).toContain("SOLANA_RPC_FALLBACK_URL");
    const optionNames = setupCommand.options.map((option) => option.long);
    expect(optionNames).not.toContain("--helius-key");
    expect(optionNames).not.toContain("--jupiter-api-key");
  });

  it("writes only HELIUS_API_KEY (no derived SOLANA_RPC_URL) and no active strategy pins", () => {
    const content = buildEnvContent(baseAnswers);
    expect(content.split("\n")[0]).toBe("# prism-config-version: 3");
    expect(content).toContain("HELIUS_API_KEY=realkey123456789");
    expect(content).not.toMatch(/^SOLANA_RPC_URL=/m);
    for (const key of [
      "SCAN_INTERVAL_MS",
      "MIN_POOL_TVL_USD",
      "MIN_FEE_IL_RATIO",
      "TVL_DROP_EXIT_PCT",
      "VOLUME_AUTH_THRESHOLD",
      "MAX_OPEN_POSITIONS",
      "CONFIDENCE_THRESHOLD",
      "TRAILING_STOP_PCT",
    ]) {
      expect(content).not.toMatch(new RegExp(`^${key}=`, "m"));
      expect(content).toContain(`# ${key}=`);
    }
    expect(content).not.toContain("SOLANA_RPC_FALLBACK_URL=");
    expect(content).not.toContain("JUPITER_API_KEY=");
    expect(content).not.toContain("WALLET_PRIVATE_KEY=");
    // Tier 0 policy lives in prism.toml; .env keeps secrets/RPC + explicit paths.
    expect(content).not.toMatch(/^MARKET_SCAN_ENABLED=/m);
    expect(content).not.toContain("ENABLE_POOL_DISCOVERY=true");
    expect(content).toMatch(/^PRISM_DATA_DIR=/m);
    expect(content).toMatch(/^SQLITE_DB_PATH=/m);
  });

  it("writes an explicit custom RPC URL when given", () => {
    const content = buildEnvContent({ ...baseAnswers, rpcUrl: "https://rpc.example.com" });
    expect(content).toContain("SOLANA_RPC_URL=https://rpc.example.com");
  });

  it("discovery source writes ENABLE_POOL_DISCOVERY only when explicitly chosen", () => {
    const content = buildEnvContent({ ...baseAnswers, poolSource: "discovery" });
    expect(content).toContain("ENABLE_POOL_DISCOVERY=true");
    expect(content).not.toMatch(/^MARKET_SCAN_ENABLED=/m);
  });

  it("watchlist source writes the watchlist pools", () => {
    const pool = "So11111111111111111111111111111111111111112";
    const content = buildEnvContent({
      ...baseAnswers,
      poolSource: "watchlist",
      watchlistPools: pool,
    });
    expect(content).toContain(`WATCHLIST_POOLS=${pool}`);
  });

  it("--auto-swap-entry writes its key and appears in the summary", () => {
    const answers: SetupAnswers = { ...baseAnswers, autoSwapEntry: true };
    const content = buildEnvContent(answers);
    expect(content).toContain("AUTO_SWAP_ENTRY=true");
    const summary = setupSummaryLines(answers).join("\n");
    expect(summary).toContain("AUTO_SWAP_ENTRY=true");
    expect(summary).toContain("Pool source: market-scan");
    expect(summary).toContain("prism doctor");
  });

  it("resolvePoolSource: flag wins, watchlist implies watchlist, blank defaults to market-scan, invalid is null", () => {
    expect(resolvePoolSource(undefined, "")).toBe("market-scan");
    expect(resolvePoolSource(undefined, "pool1")).toBe("watchlist");
    expect(resolvePoolSource("discovery", "")).toBe("discovery");
    expect(resolvePoolSource("market-scan", "pool1")).toBe("market-scan");
    expect(resolvePoolSource(undefined, "", "discovery")).toBe("discovery");
    expect(resolvePoolSource("bogus", "")).toBeNull();
  });

  it("placeholder Helius keys are detected; masked host never leaks the key", () => {
    expect(looksLikePlaceholderKey("your-key-here")).toBe(true);
    expect(looksLikePlaceholderKey("test123")).toBe(true);
    expect(looksLikePlaceholderKey("a1b2c3d4e5f6g7h8")).toBe(false);
    const host = maskedRpcHost(baseAnswers);
    expect(host).toContain("helius-rpc.com");
    expect(host).not.toContain("realkey123456789");
  });

  it("--preset: accepts the three bundled presets, refuses anything else, absent defaults to balanced", () => {
    expect(resolveSetupPreset(undefined)).toBeUndefined();
    expect(resolveSetupPreset("balanced")).toBe("balanced");
    expect(resolveSetupPreset(" conservative ")).toBe("conservative");
    expect(resolveSetupPreset("research")).toBe("research");
    expect(resolveSetupPreset("bogus")).toBeNull();
    expect(resolveSetupPreset("")).toBeNull();
    expect(setupCommand.options.map((option) => option.long)).toContain("--preset");
    expect(setupCommand.options.map((option) => option.long)).toContain("--dry-run");
    // Absent preset uses the balanced default in prism.toml.
    expect(setupSummaryLines(baseAnswers).join("\n")).toContain("balanced preset in prism.toml");
    expect(setupSummaryLines(baseAnswers, "balanced").join("\n")).toContain(
      "balanced preset in prism.toml",
    );
    expect(setupSummaryLines(baseAnswers, "balanced").join("\n")).toContain("prism.toml");
  });
});

// ── dev preflight / telemetry ───────────────────────────────────────────────

describe("dev preflight boolean unification", () => {
  it("isLiveMode: off/n/false/0 (any case) count as live; everything else is paper", () => {
    for (const raw of ["false", "0", "no", "off", "n", "OFF", "False", "NO"]) {
      expect(isLiveMode(raw), raw).toBe(true);
    }
    for (const raw of ["true", "yes", "on", "1", "y", "", "garbage", undefined]) {
      expect(isLiveMode(raw), String(raw)).toBe(false);
    }
  });

  it("first-run gate refuses no-pool-source with exact setup commands, unless allowed", () => {
    const empty = { watchlistPools: [], enablePoolDiscovery: false };
    const refused = evaluateFirstRunGate(empty, false);
    expect(refused.allowed).toBe(false);
    expect(refused.message).toContain("prism setup --non-interactive --pool-source=market-scan");
    expect(refused.message).toContain("--allow-empty-scan");
    expect(evaluateFirstRunGate(empty, true).allowed).toBe(true);
    expect(
      evaluateFirstRunGate({ watchlistPools: ["abc"], enablePoolDiscovery: false }, false).allowed,
    ).toBe(true);
    expect(
      evaluateFirstRunGate(
        { watchlistPools: [], marketScanEnabled: true, enablePoolDiscovery: false },
        false,
      ).allowed,
    ).toBe(true);
    expect(
      evaluateFirstRunGate({ watchlistPools: [], enablePoolDiscovery: true }, false).allowed,
    ).toBe(true);
  });
});

describe("dev telemetry opt-in", () => {
  it("requires BOTH PRISM_TELEMETRY and the usage consent category (strict default OFF)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-dev-telemetry-"));
    try {
      expect(isTelemetryOptedIn({ PRISM_TELEMETRY: "true" }, dir)).toBe(false);
      expect(isTelemetryOptedIn({ PRISM_TELEMETRY: "1" }, dir)).toBe(false);
      expect(isTelemetryOptedIn({ PRISM_TELEMETRY: "off" }, dir)).toBe(false);
      expect(isTelemetryOptedIn({}, dir)).toBe(false);

      enableTelemetryCategory(dir, "usage");
      expect(isTelemetryOptedIn({ PRISM_TELEMETRY: "true" }, dir)).toBe(true);
      expect(isTelemetryOptedIn({ PRISM_TELEMETRY: "1" }, dir)).toBe(true);
      expect(isTelemetryOptedIn({ PRISM_TELEMETRY: "off" }, dir)).toBe(false);
      expect(isTelemetryOptedIn({}, dir)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reportDevStartTelemetry is silent (no ping, no warn) when not opted in", async () => {
    const ping = vi.fn(async () => true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await withEnv({ PRISM_TELEMETRY: undefined }, async () => {
      await reportDevStartTelemetry("u1", ping);
    });
    expect(ping).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("reportDevStartTelemetry warns on ping failure when opted in", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-dev-telemetry-"));
    enableTelemetryCategory(dir, "usage");
    const ping = vi.fn(async () => false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await withEnv({ PRISM_TELEMETRY: "true", PRISM_CONFIG_DIR: dir }, async () => {
        await reportDevStartTelemetry("u1", ping);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(ping).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });
});

// ── doctor ──────────────────────────────────────────────────────────────────

describe("doctor checks", () => {
  it("isPaperTrading: off/n/OFF are live", async () => {
    for (const raw of ["off", "n", "OFF", "false", "0", "no"]) {
      await withEnv({ PAPER_TRADING: raw }, () => {
        expect(isPaperTrading(), raw).toBe(false);
      });
    }
    for (const raw of ["true", "yes", "on", "1", "y", ""]) {
      await withEnv({ PAPER_TRADING: raw }, () => {
        expect(isPaperTrading(), raw).toBe(true);
      });
    }
    await withEnv({ PAPER_TRADING: undefined }, () => {
      expect(isPaperTrading()).toBe(true);
    });
  });

  it("fallen-angel prereq: warns when lane on without discovery, passes when satisfied", () => {
    const warn = fallenAngelPrereqCheck({
      fallenAngelEnabled: true,
      enablePoolDiscovery: false,
      paperTrading: true,
      autonomousTokenMode: "off",
    });
    expect(warn.status).toBe("warn");
    expect(warn.message).toBe(FALLEN_ANGEL_PREREQ_MESSAGE);
    const withDiscovery = fallenAngelPrereqCheck({
      fallenAngelEnabled: true,
      enablePoolDiscovery: true,
      paperTrading: true,
      autonomousTokenMode: "off",
    });
    expect(withDiscovery.status).toBe("pass");
    const withAutonomous = fallenAngelPrereqCheck({
      fallenAngelEnabled: true,
      enablePoolDiscovery: false,
      paperTrading: true,
      autonomousTokenMode: "canary",
    });
    expect(withAutonomous.status).toBe("pass");
    const laneOff = fallenAngelPrereqCheck({
      fallenAngelEnabled: false,
      enablePoolDiscovery: false,
      paperTrading: true,
      autonomousTokenMode: "off",
    });
    expect(laneOff.status).toBe("pass");
  });

  it("entry-cap check warns when paper equity × allocation is below MIN_ENTRY_SIZE_USD", () => {
    const result = checkEntryCapConfig({
      paperTrading: true,
      paperPortfolioUsd: 61.09,
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 25,
      maxPerPoolAllocationPct: 0.4,
    });
    expect(result.status).toBe("warn");
    expect(result.message).toContain("$24.44");
    expect(result.message).toContain("$62.50");
    expect(result.message).toContain("needs user approval");
  });

  it("entry-cap check passes when min-ticket is disabled, reachable, or live-cost checks are deferred to status", () => {
    expect(
      checkEntryCapConfig({
        paperTrading: true,
        paperPortfolioUsd: 61.09,
        minEntrySizeUsd: 0,
        maxEntrySizeUsd: 25,
        maxPerPoolAllocationPct: 0.4,
      }).status,
    ).toBe("pass");
    expect(
      checkEntryCapConfig({
        paperTrading: true,
        paperPortfolioUsd: 300,
        minEntrySizeUsd: 25,
        maxEntrySizeUsd: 25,
        maxPerPoolAllocationPct: 0.4,
      }).status,
    ).toBe("pass");
    const live = checkEntryCapConfig({
      paperTrading: false,
      paperPortfolioUsd: 10_000,
      minEntrySizeUsd: 25,
      maxEntrySizeUsd: 25,
      maxPerPoolAllocationPct: 0.4,
    });
    expect(live.status).toBe("pass");
    expect(live.message).toContain("$62.50");
    expect(live.message).toContain("prism status");
  });

  it("entry-cap show warning uses the CAPITAL_TIER ceiling the runtime will apply", () => {
    // CAPITAL_TIER=large sets MAX_ENTRY_SIZE_USD to $500 at parse time, so a
    // $600 minimum ticket cannot be funded — the warning must compare against
    // $500, not the loader default the operator's tier overrides.
    const layers = {
      rawEnv: {
        CAPITAL_TIER: "large",
        MIN_ENTRY_SIZE_USD: "600",
        MAX_ENTRY_SIZE_PCT: "0",
        PAPER_PORTFOLIO_USD: "10000",
      },
      dotEnv: new Map<string, string>(),
      toml: new Map<string, string>(),
      db: new Map<string, string>(),
    };
    expect(entryCapShowWarning(layers)).toContain("MAX_ENTRY_SIZE_USD $500.00");
  });

  it("entry-cap show warning names the percentage ceiling when it is what binds", () => {
    // MAX_ENTRY_SIZE_PCT has a non-zero default (0.05), so on a $60 book the
    // percentage ceiling is $3 and THAT is the constraint an operator has to
    // resolve — the warning must say so rather than blame the static cap.
    const warning = entryCapShowWarning({
      rawEnv: {
        MIN_ENTRY_SIZE_USD: "25",
        MAX_ENTRY_SIZE_USD: "25",
        MAX_PER_POOL_ALLOCATION_PCT: "0.4",
        PAPER_PORTFOLIO_USD: "60",
      },
      dotEnv: new Map<string, string>(),
      toml: new Map<string, string>(),
      db: new Map<string, string>(),
    });
    expect(warning).toContain("MAX_ENTRY_SIZE_PCT 5.0% ($3.00)");
    expect(warning).toContain("raise MAX_ENTRY_SIZE_PCT");
    expect(warning).toContain("needs user approval");
  });

  it("entry-cap show warning flags paper config and static lane cap conflicts", () => {
    const layers = {
      rawEnv: {
        MIN_ENTRY_SIZE_USD: "25",
        MAX_ENTRY_SIZE_USD: "25",
        // Pinned off so the conflict under test is the STATIC lane cap one;
        // the percentage ceiling has a non-zero default and would bind first.
        MAX_ENTRY_SIZE_PCT: "0",
        MAX_PER_POOL_ALLOCATION_PCT: "0.4",
        PAPER_PORTFOLIO_USD: "60",
      },
      dotEnv: new Map<string, string>(),
      toml: new Map<string, string>(),
      db: new Map<string, string>(),
    };
    const warning = entryCapShowWarning(layers);
    expect(warning).toContain("$24.00");
    expect(warning).toContain("needs user approval");

    const hotConflict = entryCapShowWarning({
      rawEnv: {
        MIN_ENTRY_SIZE_USD: "50",
        HOT_WINDOW_ENABLED: "true",
        HOT_WINDOW_ENTRY_SIZE_USD: "30",
      },
      dotEnv: new Map<string, string>(),
      toml: new Map<string, string>(),
      db: new Map<string, string>(),
    });
    expect(hotConflict).toContain("HOT_WINDOW_ENTRY_SIZE_USD $30.00");

    expect(
      entryCapShowWarning({
        rawEnv: { MIN_ENTRY_SIZE_USD: "0" },
        dotEnv: new Map<string, string>(),
        toml: new Map<string, string>(),
        db: new Map<string, string>(),
      }),
    ).toBeNull();
  });

  it("entry-cap show warning flags an impossible MIN_RANGE_HALF_WIDTH_PCT with the implied binStep", () => {
    const warning = entryCapShowWarning({
      rawEnv: {
        MIN_ENTRY_SIZE_USD: "0",
        MIN_RANGE_HALF_WIDTH_PCT: "25",
      },
      dotEnv: new Map<string, string>(),
      toml: new Map<string, string>(),
      db: new Map<string, string>(),
    });
    expect(warning).toContain("MIN_RANGE_HALF_WIDTH_PCT 25%");
    expect(warning).toContain("binStep >= 66");
    expect(warning).toContain("needs user approval");
    // The default 5% floor (binStep 15) is satisfiable on standard pools.
    expect(
      entryCapShowWarning({
        rawEnv: { MIN_ENTRY_SIZE_USD: "0", MIN_RANGE_HALF_WIDTH_PCT: "5" },
        dotEnv: new Map<string, string>(),
        toml: new Map<string, string>(),
        db: new Map<string, string>(),
      }),
    ).toBeNull();
    // Runtime clamps MIN_RANGE_HALF_WIDTH_PCT to [0, 50]: 60 behaves as 50
    // (binStep >= 120), matching startup/doctor instead of reporting 60/140.
    const clamped = entryCapShowWarning({
      rawEnv: { MIN_ENTRY_SIZE_USD: "0", MIN_RANGE_HALF_WIDTH_PCT: "60" },
      dotEnv: new Map<string, string>(),
      toml: new Map<string, string>(),
      db: new Map<string, string>(),
    });
    expect(clamped).toContain("MIN_RANGE_HALF_WIDTH_PCT 50%");
    expect(clamped).toContain("binStep >= 120");
    expect(clamped).not.toContain("binStep >= 140");
    // Negative clamps to 0 (floor disabled) — no conflict.
    expect(
      entryCapShowWarning({
        rawEnv: { MIN_ENTRY_SIZE_USD: "0", MIN_RANGE_HALF_WIDTH_PCT: "-3" },
        dotEnv: new Map<string, string>(),
        toml: new Map<string, string>(),
        db: new Map<string, string>(),
      }),
    ).toBeNull();
  });

  it("config-warnings check surfaces collector entries", () => {
    expect(checkConfigWarnings([]).status).toBe("pass");
    const warn = checkConfigWarnings([
      { name: "SCAN_INTERVAL_MS", raw: "soon", applied: "600000" },
    ]);
    expect(warn.status).toBe("warn");
    expect(warn.message).toContain("SCAN_INTERVAL_MS");
    expect(warn.message).toContain("600000");
  });

  it("findUnknownConfigKeys lists unknown keys per layer", () => {
    const known = new Set(["MIN_POOL_TVL_USD", "SCAN_INTERVAL_MS"]);
    const found = findUnknownConfigKeys(
      { ".env": ["MIN_POOL_TVL_USD", "NOPE_KEY"], "config.toml": ["SCAN_INTERVAL_MS"] },
      known,
    );
    expect(found).toEqual([{ layer: ".env", keys: ["NOPE_KEY"] }]);
  });

  it("reports a retired key as retired instead of unknown", () => {
    const known = new Set(["MIN_POOL_TVL_USD"]);
    const found = findUnknownConfigKeys(
      { ".env": ["MIN_POOL_TVL_USD", "IDLE_REDEPLOY_ENABLED", "NOPE_KEY"] },
      known,
    );
    // A retired key is not a typo: an upgrade must not read as a manual error.
    expect(found).toEqual([{ layer: ".env", keys: ["NOPE_KEY"] }]);
    expect(
      findRetiredConfigKeys({ ".env": ["MIN_POOL_TVL_USD", "IDLE_REDEPLOY_MAX_SIZE_USD"] }),
    ).toEqual([{ layer: ".env", keys: ["IDLE_REDEPLOY_MAX_SIZE_USD"] }]);
  });

  it("fails live on any keyless public primary and hints at an unused Helius key", async () => {
    await withEnv(
      {
        PAPER_TRADING: "false",
        HELIUS_API_KEY: "key123456789",
        SOLANA_RPC_URL: "https://solana-rpc.publicnode.com",
        SOLANA_RPC_FALLBACK_URL: "https://api.mainnet-beta.solana.com",
      },
      () => {
        const result = checkRpc();
        expect(result.status).toBe("fail");
        expect(result.message).toContain("Public Solana RPC is configured");
        expect(result.message).toContain("HELIUS_API_KEY is set");
        expect(result.message).not.toContain("key123456789");
      },
    );
  });

  it("Helius key failure downgrades to WARN when primary RPC is non-Helius", async () => {
    const failingProbe = async () => ({ ok: false, status: 401, error: "HTTP 401" });
    await withEnv(
      { HELIUS_API_KEY: "key123456789", SOLANA_RPC_URL: "https://rpc.example.com" },
      async () => {
        const result = await checkHeliusApiKey(failingProbe);
        expect(result.status).toBe("warn");
        expect(result.message).toContain("non-Helius");
      },
    );
    await withEnv(
      {
        HELIUS_API_KEY: "key123456789",
        SOLANA_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=zzz",
      },
      async () => {
        const result = await checkHeliusApiKey(failingProbe);
        expect(result.status).toBe("fail");
      },
    );
  });
});

// ── config set clamp / suggestions ──────────────────────────────────────────

describe("config set clamp reporting", () => {
  it("reports clamped-from values against spec bounds", () => {
    const maxSpec = findDbConfigSpec("TVL_DROP_EXIT_PCT")!;
    expect(clampMessage(maxSpec, "5", parseDbConfigValue(maxSpec, "5")!)).toBe(
      "Clamped TVL_DROP_EXIT_PCT from 5 to max 1.",
    );
    const minSpec = findDbConfigSpec("SCAN_INTERVAL_MS")!;
    expect(clampMessage(minSpec, "5", parseDbConfigValue(minSpec, "5")!)).toBe(
      "Clamped SCAN_INTERVAL_MS from 5 to min 10000.",
    );
    expect(clampMessage(maxSpec, "0.5", parseDbConfigValue(maxSpec, "0.5")!)).toBeNull();
  });

  it("nearestKnownKey suggests typos and stays silent when far off", () => {
    expect(nearestKnownKey("MIN_POOL_TVL_US")).toBe("MIN_POOL_TVL_USD");
    expect(nearestKnownKey("ABC_DE", ["ABC_DEF", "XYZ"])).toBe("ABC_DEF");
    expect(nearestKnownKey("ZZZZZZ", ["ABC_DEF"])).toBeUndefined();
  });
});

// ── profile install ─────────────────────────────────────────────────────────

describe("profile install", () => {
  function profileSetup() {
    const configDir = path.join(tmp, "cfg");
    fs.mkdirSync(configDir, { recursive: true });
    const envPath = path.join(configDir, ".env");
    fs.writeFileSync(envPath, "MIN_POOL_TVL_USD=60000\nPAPER_TRADING=true\n", { mode: 0o600 });
    const dest = path.join(configDir, "config.toml");
    fs.writeFileSync(dest, "MAX_OPEN_POSITIONS = 9\n", { mode: 0o644 });
    fs.chmodSync(dest, 0o644);
    return { configDir, envPath, dest };
  }

  it("shadow report + backup + chmod 0600 on install", () => {
    const { configDir, envPath, dest } = profileSetup();
    const src = path.join(tmp, "mine.toml");
    fs.writeFileSync(src, "MIN_POOL_TVL_USD = 75000\nSCAN_INTERVAL_MS = 120000\n");
    const result = runProfileInstall(src, { configDir, envPath });
    expect(result.ok).toBe(true);
    expect(result.messages.join("\n")).toContain("shadowed by .env: MIN_POOL_TVL_USD");
    expect(result.backupPath).toBeDefined();
    expect(fs.existsSync(result.backupPath!)).toBe(true);
    expect(modeOf(result.backupPath!)).toBe(0o600);
    expect(modeOf(dest)).toBe(0o600);
    expect(fs.readFileSync(dest, "utf8")).toContain("MIN_POOL_TVL_USD = 75000");
  });

  it("refuses unknown keys with a nearest-match suggestion and writes nothing", () => {
    const { configDir, envPath, dest } = profileSetup();
    const before = sha256(dest);
    const src = path.join(tmp, "typo.toml");
    fs.writeFileSync(src, "MIN_POOL_TVL_US = 5\n");
    const result = runProfileInstall(src, { configDir, envPath });
    expect(result.ok).toBe(false);
    expect(result.messages.join("\n")).toContain("did you mean MIN_POOL_TVL_USD");
    expect(sha256(dest)).toBe(before);
  });

  it("--dry-run writes nothing and creates no backup", () => {
    const { configDir, envPath, dest } = profileSetup();
    const before = sha256(dest);
    const src = path.join(tmp, "dry.toml");
    fs.writeFileSync(src, "SCAN_INTERVAL_MS = 99999\n");
    const result = runProfileInstall(src, { configDir, envPath, dryRun: true });
    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(sha256(dest)).toBe(before);
    expect(fs.readdirSync(configDir).some((f) => f.includes(".bak."))).toBe(false);
  });

  it("diffProfileValues reports added/changed keys only", () => {
    const incumbent = new Map([
      ["A", "1"],
      ["B", "2"],
    ]);
    const incoming = new Map([
      ["A", "1"],
      ["B", "3"],
      ["C", "4"],
    ]);
    expect(diffProfileValues(incumbent, incoming)).toEqual(["~ B: 2 -> 3", "+ C=4"]);
  });

  it("paper guard refuses paper-* profiles on a live box", async () => {
    const { configDir, envPath, dest } = profileSetup();
    fs.writeFileSync(envPath, "PAPER_TRADING=false\n", { mode: 0o600 });
    const before = sha256(dest);
    const src = path.join(tmp, "paper-test.toml");
    fs.writeFileSync(src, "SCAN_INTERVAL_MS = 120000\n");
    await withEnv({ PAPER_TRADING: undefined }, () => {
      const result = runProfileInstall(src, { configDir, envPath });
      expect(result.ok).toBe(false);
      expect(result.messages.join("\n")).toContain("PAPER_TRADING=false");
    });
    expect(sha256(dest)).toBe(before);
  });

  it("DRAFT profiles require --force", () => {
    const { configDir, envPath } = profileSetup();
    const src = path.join(tmp, "draft.toml");
    fs.writeFileSync(src, "# DRAFT — NOT installed\nMIN_POOL_TVL_USD = 75000\n");
    const refused = runProfileInstall(src, { configDir, envPath });
    expect(refused.ok).toBe(false);
    expect(refused.messages.join("\n")).toContain("--force");
    const forced = runProfileInstall(src, { configDir, envPath, force: true });
    expect(forced.ok).toBe(true);
  });

  it("bare names resolve via ./profiles/<name>", () => {
    const { configDir, envPath } = profileSetup();
    const cwd = path.join(tmp, "cwd");
    fs.mkdirSync(path.join(cwd, "profiles"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "profiles", "bundled.toml"), "SCAN_INTERVAL_MS = 120000\n");
    const result = runProfileInstall("bundled", { configDir, envPath, cwd });
    expect(result.ok).toBe(true);
    expect(result.resolvedPath).toContain(path.join("profiles", "bundled.toml"));
  });

  it("bundled starting-point presets install by bare name onto a fresh profile", () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
    for (const name of ["conservative", "balanced", "research"]) {
      const { configDir, envPath } = profileSetup();
      const result = runProfileInstall(name, { configDir, envPath, cwd: repoRoot });
      expect(result.ok, `${name}: ${result.messages.join("\n")}`).toBe(true);
      expect(result.resolvedPath).toContain(path.join("profiles", `${name}.toml`));
    }
  });

  it("user-owned local profiles install by ~/ path from outside the repo", async () => {
    const { configDir, envPath } = profileSetup();
    const home = path.join(tmp, "home");
    fs.mkdirSync(path.join(home, "my-profiles"), { recursive: true });
    fs.writeFileSync(path.join(home, "my-profiles", "mine.toml"), "SCAN_INTERVAL_MS = 120000\n");
    await withEnv({ HOME: home }, () => {
      expect(resolveProfilePath("~/my-profiles/mine.toml")).toBe(
        path.join(home, "my-profiles", "mine.toml"),
      );
      const result = runProfileInstall("~/my-profiles/mine.toml", { configDir, envPath });
      expect(result.ok).toBe(true);
      expect(result.resolvedPath).toBe(path.join(home, "my-profiles", "mine.toml"));
    });
  });

  it("a directory arg is refused by name instead of crashing the install", () => {
    const { configDir, envPath, dest } = profileSetup();
    const before = sha256(dest);
    const dir = path.join(tmp, "profile-dir");
    fs.mkdirSync(dir, { recursive: true });
    const result = runProfileInstall(dir, { configDir, envPath });
    expect(result.ok).toBe(false);
    expect(result.messages.join("\n")).toContain("not a regular file");
    expect(sha256(dest)).toBe(before);
  });

  it("malformed TOML is refused as a parse failure and writes nothing", () => {
    const { configDir, envPath, dest } = profileSetup();
    const before = sha256(dest);
    const src = path.join(tmp, "broken.toml");
    fs.writeFileSync(src, 'SCAN_INTERVAL_MS = "unterminated\n');
    const result = runProfileInstall(src, { configDir, envPath });
    expect(result.ok).toBe(false);
    expect(result.messages.join("\n")).toContain("Profile TOML parse failed");
    expect(sha256(dest)).toBe(before);
  });

  it("a non-.toml extension is refused by name and writes nothing", () => {
    const { configDir, envPath, dest } = profileSetup();
    const before = sha256(dest);
    const src = path.join(tmp, "mine.json");
    fs.writeFileSync(src, "SCAN_INTERVAL_MS = 120000\n");
    const result = runProfileInstall(src, { configDir, envPath });
    expect(result.ok).toBe(false);
    expect(result.messages.join("\n")).toContain("must be a .toml file");
    expect(sha256(dest)).toBe(before);
  });

  it("paper-only lane keys refuse to install on a live box whatever the filename", async () => {
    const { configDir, envPath, dest } = profileSetup();
    fs.writeFileSync(envPath, "PAPER_TRADING=false\n", { mode: 0o600 });
    const before = sha256(dest);
    const src = path.join(tmp, "mine.toml");
    fs.writeFileSync(src, "SCAN_INTERVAL_MS = 120000\nSOL_BID_RESEARCH_ENABLED = true\n");
    await withEnv({ PAPER_TRADING: undefined }, () => {
      const result = runProfileInstall(src, { configDir, envPath });
      expect(result.ok).toBe(false);
      expect(result.messages.join("\n")).toContain("SOL_BID_RESEARCH_ENABLED");
      expect(result.messages.join("\n")).toContain("paper-only");
    });
    expect(sha256(dest)).toBe(before);
  });

  it("refuses .yaml profiles with the TOML conversion message and writes nothing", () => {
    const { configDir, envPath, dest } = profileSetup();
    const before = sha256(dest);
    const src = path.join(tmp, "old.yaml");
    fs.writeFileSync(src, "SCAN_INTERVAL_MS: 120000\n");
    const result = runProfileInstall(src, { configDir, envPath });
    expect(result.ok).toBe(false);
    expect(result.messages.join("\n")).toContain(
      "config v2 uses TOML profiles; run prism config migrate --acknowledge-breaking to convert, or pass a .toml profile",
    );
    expect(sha256(dest)).toBe(before);
  });

  it("refuses TX-history RPC URL keys and credential-bearing URL values in profiles", () => {
    const { configDir, envPath, dest } = profileSetup();
    const before = sha256(dest);
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['TX_HISTORY_RPC_URL = "https://rpc.example"', "TX_HISTORY_RPC_URL"],
      [
        'TX_HISTORY_RPC_FALLBACK_URL = "https://rpc.example/fallback"',
        "TX_HISTORY_RPC_FALLBACK_URL",
      ],
      ['GECKO_TERMINAL_API_URL = "https://api.example/?token=secret"', "GECKO_TERMINAL_API_URL"],
      ['COPY_SIGNALS_ENDPOINT = "https://api.example/?%74oken=demo"', "COPY_SIGNALS_ENDPOINT"],
      ['COPY_SIGNALS_ENDPOINT = "https://user:pass@api.example/v1"', "COPY_SIGNALS_ENDPOINT"],
    ];
    for (const [line, key] of cases) {
      const src = path.join(tmp, `secret-url-${key}.toml`);
      fs.writeFileSync(src, `${line}\n`);
      const result = runProfileInstall(src, { configDir, envPath });
      expect(result.ok).toBe(false);
      expect(result.messages.join("\n")).toContain("Refusing profile");
      expect(result.messages.join("\n")).toContain(key);
      expect(sha256(dest)).toBe(before);
    }
  });
});

// ── migrate ─────────────────────────────────────────────────────────────────

const OLD_ENV = [
  "HELIUS_API_KEY=supersecretvalue123",
  "WALLET_PRIVATE_KEY=walletsecretvalue456",
  "ENTRY_SIZE_FLOOR_USD=10",
  "MIN_POOL_TVL_USD=75000",
  "SOLANA_RPC_FALLBACK_URL=",
  "STABLECOIN_MINTS=",
  "FEE_IL_RATIO=9.9",
  "ENABLE_POOL_DISCOVERY=true",
  "FALLEN_ANGEL_MIN_TVL_USD=12345",
  "",
].join("\n");

function migratePaths() {
  const configDir = path.join(tmp, "cfg");
  fs.mkdirSync(configDir, { recursive: true });
  return {
    configDir,
    envPath: path.join(configDir, ".env"),
    tomlPath: path.join(configDir, "config.toml"),
    yamlPath: path.join(configDir, "config.yaml"),
  };
}

describe("prism config migrate", () => {
  it("dry-run: zero writes, correct classification, JSON carries no secret values", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    fs.writeFileSync(envPath, OLD_ENV, { mode: 0o600 });
    fs.writeFileSync(yamlPath, "MAX_OPEN_POSITIONS: 7\n");
    const envBefore = sha256(envPath);
    const yamlBefore = sha256(yamlPath);

    const report = runMigrate({ dryRun: true, configDir, envPath, tomlPath, yamlPath });
    expect(report.applied).toBe(false);
    expect(sha256(envPath)).toBe(envBefore);
    expect(sha256(yamlPath)).toBe(yamlBefore);
    expect(fs.existsSync(tomlPath)).toBe(false);
    expect(report.plan.fromVersion).toBe(0);
    expect(report.plan.toVersion).toBe(3);
    expect(report.plan.breaking).toBe(true);
    expect(report.plan.breakingChanges.length).toBeGreaterThan(0);
    expect(report.plan.requiresManualAcknowledge).toBe(true);
    expect(report.plan.acknowledged).toBe(false);

    const parent = report.plan;
    expect(parent.quarantine.map((q) => q.key)).toContain("FEE_IL_RATIO");
    expect(parent.drop.map((d) => d.key)).toContain("ENTRY_SIZE_FLOOR_USD");
    expect(parent.drop.map((d) => d.key)).toContain("SOLANA_RPC_FALLBACK_URL");
    expect(parent.move).toContainEqual(
      expect.objectContaining({
        key: "MARKET_SCAN_ENABLED",
        renamedFrom: "ENABLE_POOL_DISCOVERY",
        to: "prism.toml",
        tomlKey: "lanes.market_scan",
      }),
    );
    expect(parent.move).toContainEqual(
      expect.objectContaining({
        key: "MIN_POOL_TVL_USD",
        to: "prism.toml",
        tomlKey: "risk.min_pool_tvl_usd",
        via: "tier0",
      }),
    );
    expect(parent.warnings.join("\n")).toContain("has no effect until FALLEN_ANGEL_ENABLED=true");

    const json = formatMigrateReport(report, { json: true });
    expect(json).not.toContain("supersecretvalue123");
    expect(json).not.toContain("walletsecretvalue456");
    interface MigrateJsonReport {
      plan: { fromVersion: number };
      applied: boolean;
    }
    // SAFETY: The JSON under test is produced by formatMigrateReport above in this same test, so its shape is established locally.
    const parsed = JSON.parse(json) as MigrateJsonReport;
    expect(parsed.plan.fromVersion).toBe(0);
    expect(parsed.applied).toBe(false);
  });

  it("apply without acknowledgement refuses (exit-2 error) before any backup/write", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    fs.writeFileSync(envPath, OLD_ENV, { mode: 0o600 });
    const before = sha256(envPath);
    let caught: unknown;
    try {
      runMigrate({ configDir, envPath, tomlPath, yamlPath });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MigrateRefusedError);
    if (caught instanceof Error) {
      expect(caught.message).toContain("prism config migrate --acknowledge-breaking");
    }
    expect(sha256(envPath)).toBe(before);
    expect(fs.readdirSync(configDir).some((f) => f.includes(".bak."))).toBe(false);
    expect(fs.existsSync(yamlPath)).toBe(false);
    expect(fs.existsSync(tomlPath)).toBe(false);
  });

  it("apply with acknowledgement migrates a v1 yaml box to v3 (prism.toml), backs up 0600; rerun is a no-op", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    const prismPath = path.join(configDir, "prism.toml");
    fs.writeFileSync(envPath, OLD_ENV, { mode: 0o600 });
    fs.writeFileSync(yamlPath, "MAX_OPEN_POSITIONS: 7\n");

    const report = runMigrate({
      acknowledgeBreaking: true,
      configDir,
      envPath,
      tomlPath,
      yamlPath,
    });
    expect(report.applied).toBe(true);
    expect(report.plan.acknowledged).toBe(true);
    expect(report.backups.length).toBeGreaterThan(0);
    for (const b of report.backups) expect(modeOf(b)).toBe(0o600);
    // The legacy yaml incumbent was backed up before being unlinked.
    expect(report.backups.some((b) => b.includes("config.yaml.bak."))).toBe(true);
    expect(fs.existsSync(yamlPath)).toBe(false);

    const envContent = fs.readFileSync(envPath, "utf8");
    const tomlContent = fs.readFileSync(tomlPath, "utf8");
    const prismContent = fs.readFileSync(prismPath, "utf8");
    expect(envContent.split("\n")[0]).toBe("# prism-config-version: 3");
    expect(tomlContent.split("\n")[0]).toBe("# prism-config-version: 3");
    expect(envContent).toContain("HELIUS_API_KEY=supersecretvalue123");
    expect(envContent).toContain("WALLET_PRIVATE_KEY=walletsecretvalue456");
    expect(envContent).toMatch(/^STABLECOIN_MINTS=$/m);
    expect(envContent).not.toMatch(/^ENTRY_SIZE_FLOOR_USD=/m);
    expect(envContent).toContain("# ENTRY_SIZE_FLOOR_USD=10");
    expect(envContent).not.toContain("SOLANA_RPC_FALLBACK_URL");
    expect(envContent).not.toMatch(/^ENABLE_POOL_DISCOVERY=/m);
    expect(prismContent).toContain("schema_version = 1");
    expect(prismContent).toContain("min_pool_tvl_usd = 75000");
    expect(prismContent).toContain("max_open_positions = 7");
    expect(prismContent).toContain("market_scan = true");
    expect(tomlContent).toContain("FALLEN_ANGEL_MIN_TVL_USD = 12345");
    expect(tomlContent).not.toContain("MIN_POOL_TVL_USD");
    expect(tomlContent).not.toContain("MARKET_SCAN_ENABLED");
    expect(tomlContent).not.toContain("MAX_OPEN_POSITIONS");
    expect(envContent + tomlContent + prismContent).not.toContain("FEE_IL_RATIO");
    expect(modeOf(envPath)).toBe(0o600);
    expect(modeOf(tomlPath)).toBe(0o600);
    expect(modeOf(prismPath)).toBe(0o600);

    // Idempotent rerun.
    const envHash = sha256(envPath);
    const tomlHash = sha256(tomlPath);
    const prismHash = sha256(prismPath);
    const rerun = runMigrate({ configDir, envPath, tomlPath, yamlPath });
    expect(rerun.alreadyMigrated).toBe(true);
    expect(rerun.applied).toBe(false);
    expect(sha256(envPath)).toBe(envHash);
    expect(sha256(tomlPath)).toBe(tomlHash);
    expect(sha256(prismPath)).toBe(prismHash);
  });

  it("rollback cross-format restores the yaml fixture, removes config.toml and prism.toml, keeps safety backups", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    const prismPath = path.join(configDir, "prism.toml");
    fs.writeFileSync(envPath, OLD_ENV, { mode: 0o600 });
    fs.writeFileSync(yamlPath, "MAX_OPEN_POSITIONS: 7\n");
    runMigrate({ acknowledgeBreaking: true, configDir, envPath, tomlPath, yamlPath });
    expect(fs.existsSync(tomlPath)).toBe(true);
    expect(fs.existsSync(prismPath)).toBe(true);
    expect(fs.existsSync(yamlPath)).toBe(false);

    // Dry-run rollback writes nothing (toml still live, yaml still absent).
    const migratedHash = sha256(envPath);
    const dry = runRollback({ dryRun: true, configDir, envPath, tomlPath, yamlPath });
    expect(dry.dryRun).toBe(true);
    expect(sha256(envPath)).toBe(migratedHash);
    expect(fs.existsSync(tomlPath)).toBe(true);
    expect(fs.existsSync(yamlPath)).toBe(false);

    const groups = listConfigBackups({ configDir, envPath, tomlPath, yamlPath });
    expect(groups.length).toBeGreaterThan(0);

    const report = runRollback({ configDir, envPath, tomlPath, yamlPath });
    expect(report.safetyBackups.length).toBeGreaterThan(0);
    expect(fs.readFileSync(envPath, "utf8")).toBe(OLD_ENV);
    expect(fs.readFileSync(yamlPath, "utf8")).toBe("MAX_OPEN_POSITIONS: 7\n");
    expect(fs.existsSync(tomlPath)).toBe(false);
    expect(fs.existsSync(prismPath)).toBe(false);
    expect(report.version).toBe(0);
  });

  it("rollback with no backups refuses with exit-2 error", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    expect(() => runRollback({ configDir, envPath, tomlPath, yamlPath })).toThrow(
      MigrateRefusedError,
    );
  });

  it("v2 fixture migrates to v3 (prism.toml) and rerun is a no-op", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    const prismPath = path.join(configDir, "prism.toml");
    const content = "# prism-config-version: 2\nHELIUS_API_KEY=abc123\n";
    fs.writeFileSync(envPath, content, { mode: 0o600 });
    const report = runMigrate({ configDir, envPath, tomlPath, yamlPath });
    expect(report.alreadyMigrated).toBe(false);
    expect(report.applied).toBe(true);
    expect(fs.readFileSync(envPath, "utf8").split("\n")[0]).toBe("# prism-config-version: 3");
    expect(fs.existsSync(prismPath)).toBe(true);
    expect(fs.readFileSync(prismPath, "utf8")).toContain("schema_version = 1");
    expect(report.backups.length).toBeGreaterThan(0);
    const envHash = sha256(envPath);
    const prismHash = sha256(prismPath);
    const rerun = runMigrate({ configDir, envPath, tomlPath, yamlPath });
    expect(rerun.alreadyMigrated).toBe(true);
    expect(rerun.applied).toBe(false);
    expect(sha256(envPath)).toBe(envHash);
    expect(sha256(prismPath)).toBe(prismHash);
  });

  it("v1-stamped env with an orphan config.yaml applies (ack), converting yaml to prism.toml", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    const prismPath = path.join(configDir, "prism.toml");
    fs.writeFileSync(envPath, "# prism-config-version: 1\nHELIUS_API_KEY=abc123\n", {
      mode: 0o600,
    });
    fs.writeFileSync(yamlPath, "MAX_OPEN_POSITIONS: 7\n");
    const report = runMigrate({
      acknowledgeBreaking: true,
      configDir,
      envPath,
      tomlPath,
      yamlPath,
    });
    expect(report.applied).toBe(true);
    expect(fs.existsSync(yamlPath)).toBe(false);
    expect(fs.readFileSync(prismPath, "utf8")).toContain("max_open_positions = 7");
    expect(report.backups.some((b) => b.includes("config.yaml.bak."))).toBe(true);
  });

  it("orphan config.yaml forces apply even when the .env marker already says v2", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    const prismPath = path.join(configDir, "prism.toml");
    fs.writeFileSync(envPath, "# prism-config-version: 2\nHELIUS_API_KEY=abc123\n", {
      mode: 0o600,
    });
    fs.writeFileSync(yamlPath, "MAX_OPEN_POSITIONS: 7\n");
    const report = runMigrate({ configDir, envPath, tomlPath, yamlPath });
    expect(report.alreadyMigrated).toBe(false);
    expect(report.applied).toBe(true);
    expect(fs.existsSync(yamlPath)).toBe(false);
    expect(fs.readFileSync(prismPath, "utf8")).toContain("max_open_positions = 7");
  });

  it("--from inventories an external file without touching active files on dry-run", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    const from = path.join(tmp, "old.env");
    fs.writeFileSync(from, OLD_ENV);
    const report = runMigrate({ from, dryRun: true, configDir, envPath, tomlPath, yamlPath });
    expect(report.plan.quarantine.map((q) => q.key)).toContain("FEE_IL_RATIO");
    expect(fs.existsSync(envPath)).toBe(false);
    expect(fs.existsSync(tomlPath)).toBe(false);
    expect(fs.existsSync(yamlPath)).toBe(false);
  });

  it("--from inventories a legacy .yaml file and a .toml file by suffix", () => {
    const { configDir, envPath, tomlPath, yamlPath } = migratePaths();
    const fromYaml = path.join(tmp, "legacy.yaml");
    fs.writeFileSync(fromYaml, "MAX_OPEN_POSITIONS: 7\nFEE_IL_RATIO: 9.9\n");
    const yamlReport = runMigrate({
      from: fromYaml,
      dryRun: true,
      configDir,
      envPath,
      tomlPath,
      yamlPath,
    });
    expect(yamlReport.plan.quarantine.map((q) => q.key)).toContain("FEE_IL_RATIO");
    expect(yamlReport.plan.move).toContainEqual(
      expect.objectContaining({
        key: "MAX_OPEN_POSITIONS",
        from: "config.yaml",
        to: "prism.toml",
        tomlKey: "risk.max_open_positions",
      }),
    );

    const fromToml = path.join(tmp, "current.toml");
    fs.writeFileSync(fromToml, "MAX_OPEN_POSITIONS = 7\n");
    const tomlReport = runMigrate({
      from: fromToml,
      dryRun: true,
      configDir,
      envPath,
      tomlPath,
      yamlPath,
    });
    expect(tomlReport.plan.move).toContainEqual(
      expect.objectContaining({
        key: "MAX_OPEN_POSITIONS",
        from: "config.toml",
        to: "prism.toml",
        tomlKey: "risk.max_open_positions",
      }),
    );
    expect(fs.existsSync(envPath)).toBe(false);
    expect(fs.existsSync(tomlPath)).toBe(false);
  });
});

// ── postinstall ─────────────────────────────────────────────────────────────

describe("scripts/postinstall.js", () => {
  it("writes a minimal stamped .env (0600, 0700 dir) and prints next steps", () => {
    const script = fileURLToPath(new URL("../scripts/postinstall.js", import.meta.url));
    const configDir = path.join(tmp, "postinstall-cfg");
    const env: Record<string, string | undefined> =
      process.platform === "win32"
        ? { ...process.env, PRISM_CONFIG_DIR: configDir }
        : {
            ...process.env,
            PRISM_CONFIG_DIR: configDir,
            PRISM_ENV_PATH: path.join(configDir, ".env"),
          };
    delete env.PRISM_TELEMETRY;
    env.PRISM_API_URL = "http://127.0.0.1:9";
    const result = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const envPath = path.join(configDir, ".env");
    expect(fs.existsSync(envPath)).toBe(true);
    expect(modeOf(envPath)).toBe(0o600);
    if (process.platform !== "win32") expect(modeOf(configDir)).toBe(0o700);
    const content = fs.readFileSync(envPath, "utf8");
    expect(content.split("\n")[0]).toBe("# prism-config-version: 3");
    expect(content).toContain("PAPER_TRADING=true");
    expect(content).not.toMatch(/^SCAN_INTERVAL_MS=/m);
    expect(content).toContain("# SCAN_INTERVAL_MS=600000");
    expect(result.stdout).toContain("prism setup");
    expect(result.stdout).toContain(envPath);
  });
});
