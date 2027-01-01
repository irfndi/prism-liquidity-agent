/**
 * Wave 9B Worker 2 — EVM micro-canary config surface, isolated canary ledger
 * (schema v67), and the read-only `prism forensics --evm-shadow` drift report.
 *
 * Failure inventory this suite pins:
 *  - a config layer that lets `EVM_LIVE_*` exceed the $20 / 1-slot guardrail
 *    ceilings (env load AND DB config set must clamp to the imported constants)
 *  - a migration that touches the Solana `positions` ledger or is not
 *    idempotent on reopen
 *  - a shadow report that fabricates $0 for unmeasured legs, crashes on a
 *    pre-v67 database, or opens the ledger writable
 *  - CLI flag combinations that silently ignore `--chain`/`--evm-shadow`
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { clearConfigWarnings, ConfigLive, ConfigService } from "../engine/config-service.js";
import { findDbConfigSpec, parseDbConfigValue } from "../engine/db-config.js";
import { createDatabase } from "../engine/db.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";
import {
  buildEvmShadowReportFromDb,
  formatEvmShadowReportText,
} from "../engine/evm-shadow-ledger.js";
import {
  EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
  EVM_LIVE_HARD_MAX_SIZE_USD,
} from "../engine/venues/evm-live-guardrails.js";

const CLI = join(import.meta.dirname, "..", "cli", "index.ts");
const FIXED_NOW = Date.UTC(2027, 0, 1, 12, 0, 0);

const EVM_CONFIG_KEYS = [
  "EVM_LIVE_ENABLED",
  "EVM_LIVE_CHAIN",
  "EVM_LIVE_MAX_SIZE_USD",
  "EVM_LIVE_MAX_OPEN_POSITIONS",
  "EVM_LIVE_MAX_GAS_USD",
  "EVM_SHADOW_PAPER_ENABLED",
] as const;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-evm-canary-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  clearConfigWarnings();
  for (const key of EVM_CONFIG_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const key of EVM_CONFIG_KEYS) delete process.env[key];
  vi.unstubAllEnvs();
});

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

function columnNames(db: Database, table: string): string[] {
  // SAFETY: PRAGMA table_info returns one row per column with a TEXT `name` column.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function indexNames(db: Database, table: string): string[] {
  // SAFETY: PRAGMA index_list returns one row per index with a TEXT `name` column.
  const rows = db.query(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

interface SeedTrade {
  readonly tradeId: string;
  readonly chain: "base" | "bsc";
  readonly status: "open" | "closed" | "failed";
  readonly openedAt?: number;
  readonly closedAt?: number | null;
  readonly depositedUsd?: number;
  readonly liveFill?: number | null;
  readonly liveGas?: number | null;
  readonly liveFees?: number | null;
  readonly liveNet?: number | null;
  readonly paperFill?: number | null;
  readonly paperGas?: number | null;
  readonly paperFees?: number | null;
  readonly paperNet?: number | null;
}

// oxlint-disable-next-line complexity -- test fixture row defaults (NULL for every unmeasured leg).
function seedTrade(db: Database, trade: SeedTrade): void {
  db.query(
    `INSERT INTO evm_canary_trades (
      trade_id, chain, chain_id, protocol, pool_address, token_id, settlement_symbol,
      status, opened_at, closed_at, deposited_usd,
      live_fill_price_usd, live_gas_usd, live_fees_usd, live_net_pnl_usd,
      paper_fill_price_usd, paper_gas_usd, paper_fees_usd, paper_net_pnl_usd,
      open_tx_hash, close_tx_hash, notes
    ) VALUES (
      ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      NULL, NULL, NULL
    )`,
  ).run(
    trade.tradeId,
    trade.chain,
    trade.chain === "base" ? 8453 : 56,
    trade.chain === "base" ? "uniswap-v3" : "pancake-swap-v3",
    `0x${trade.tradeId
      .replace(/[^a-f0-9]/gi, "")
      .padEnd(40, "0")
      .slice(0, 40)}`,
    trade.chain === "base" ? "USDC" : "USDT",
    trade.status,
    trade.openedAt ?? FIXED_NOW - 3_600_000,
    trade.closedAt ?? null,
    trade.depositedUsd ?? 20,
    trade.liveFill ?? null,
    trade.liveGas ?? null,
    trade.liveFees ?? null,
    trade.liveNet ?? null,
    trade.paperFill ?? null,
    trade.paperGas ?? null,
    trade.paperFees ?? null,
    trade.paperNet ?? null,
  );
}

function seedShadowDb() {
  const dir = makeTempDir();
  const dbPath = join(dir, "prism.db");
  const db = createDatabase(dbPath);
  seedTrade(db, {
    tradeId: "trade-open-base",
    chain: "base",
    status: "open",
    paperFill: 1,
    paperGas: 0.001,
    paperNet: 0,
  });
  seedTrade(db, {
    tradeId: "trade-closed-base-ok",
    chain: "base",
    status: "closed",
    closedAt: FIXED_NOW - 1_800_000,
    liveFill: 1,
    liveGas: 0.2,
    liveFees: 0.5,
    liveNet: 0.3,
    paperFill: 1,
    paperGas: 0.1,
    paperFees: 0.5,
    paperNet: 0.4,
  });
  seedTrade(db, {
    tradeId: "trade-closed-base-alert",
    chain: "base",
    status: "closed",
    closedAt: FIXED_NOW - 900_000,
    liveFill: 1.01,
    liveGas: 0.3,
    liveFees: 0.6,
    liveNet: 2,
    paperFill: 1,
    paperGas: 0.1,
    paperFees: 0.5,
    paperNet: 0.2,
  });
  seedTrade(db, {
    tradeId: "trade-closed-bsc-incomplete",
    chain: "bsc",
    status: "closed",
    closedAt: FIXED_NOW - 600_000,
    liveFill: 1,
    liveGas: 0.4,
    liveFees: 0.5,
    liveNet: 1.5,
    paperFill: 1,
    paperGas: null,
    paperFees: 0.5,
    paperNet: null,
  });
  seedTrade(db, { tradeId: "trade-failed-bsc", chain: "bsc", status: "failed" });
  db.close();
  return { dir, dbPath };
}

describe("EVM micro-canary config knobs", () => {
  it("defaults to the off, $20 / 1-slot, Base, shadow-on micro-canary", async () => {
    const cfg = await loadConfig();
    expect(cfg.evmLiveEnabled).toBe(false);
    expect(cfg.evmLiveChain).toBe("base");
    expect(cfg.evmLiveMaxSizeUsd).toBe(EVM_LIVE_HARD_MAX_SIZE_USD);
    expect(cfg.evmLiveMaxOpenPositions).toBe(EVM_LIVE_HARD_MAX_OPEN_POSITIONS);
    expect(cfg.evmLiveMaxGasUsd).toBe(0.5);
    expect(cfg.evmShadowPaperEnabled).toBe(true);
  });

  it("clamps every knob to the guardrail ceilings at config load", async () => {
    process.env.EVM_LIVE_ENABLED = "true";
    process.env.EVM_LIVE_CHAIN = "bsc";
    process.env.EVM_LIVE_MAX_SIZE_USD = "900";
    process.env.EVM_LIVE_MAX_OPEN_POSITIONS = "9";
    process.env.EVM_LIVE_MAX_GAS_USD = "99";
    process.env.EVM_SHADOW_PAPER_ENABLED = "false";

    const cfg = await loadConfig();
    expect(cfg.evmLiveEnabled).toBe(true);
    expect(cfg.evmLiveChain).toBe("bsc");
    expect(cfg.evmLiveMaxSizeUsd).toBe(EVM_LIVE_HARD_MAX_SIZE_USD);
    expect(cfg.evmLiveMaxOpenPositions).toBe(EVM_LIVE_HARD_MAX_OPEN_POSITIONS);
    expect(cfg.evmLiveMaxGasUsd).toBe(5);
    expect(cfg.evmShadowPaperEnabled).toBe(false);
  });

  it("clamps undersized tickets up to the $1 floor and falls back on an unknown chain", async () => {
    process.env.EVM_LIVE_MAX_SIZE_USD = "0";
    process.env.EVM_LIVE_CHAIN = "solana";

    const cfg = await loadConfig();
    expect(cfg.evmLiveMaxSizeUsd).toBe(1);
    expect(cfg.evmLiveChain).toBe("base");
  });

  it("enforces the same hard ceilings through the DB config sidecar", () => {
    const sizeSpec = findDbConfigSpec("EVM_LIVE_MAX_SIZE_USD");
    const slotSpec = findDbConfigSpec("EVM_LIVE_MAX_OPEN_POSITIONS");
    const gasSpec = findDbConfigSpec("EVM_LIVE_MAX_GAS_USD");
    if (sizeSpec === undefined || slotSpec === undefined || gasSpec === undefined) {
      throw new Error("EVM_LIVE_* DB config specs must exist");
    }
    expect(parseDbConfigValue(sizeSpec, "900")).toBe(EVM_LIVE_HARD_MAX_SIZE_USD);
    expect(parseDbConfigValue(sizeSpec, "0")).toBe(1);
    expect(parseDbConfigValue(sizeSpec, "20")).toBe(20);
    expect(parseDbConfigValue(slotSpec, "9")).toBe(EVM_LIVE_HARD_MAX_OPEN_POSITIONS);
    expect(parseDbConfigValue(slotSpec, "0")).toBe(1);
    expect(parseDbConfigValue(gasSpec, "99")).toBe(5);
    expect(parseDbConfigValue(gasSpec, "0")).toBe(0.01);
  });
});

describe("migration v67 evm_canary_trades", () => {
  it("creates the isolated ledger, its index, and leaves the Solana ledger alone", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "prism.db");
    const db = createDatabase(dbPath);
    try {
      expect(columnNames(db, "evm_canary_trades")).toEqual([
        "trade_id",
        "chain",
        "chain_id",
        "protocol",
        "pool_address",
        "token_id",
        "settlement_symbol",
        "status",
        "opened_at",
        "closed_at",
        "deposited_usd",
        "live_fill_price_usd",
        "live_gas_usd",
        "live_fees_usd",
        "live_net_pnl_usd",
        "paper_fill_price_usd",
        "paper_gas_usd",
        "paper_fees_usd",
        "paper_net_pnl_usd",
        "open_tx_hash",
        "close_tx_hash",
        "notes",
        "pre_mint_gas_usd",
        "entry_gas_usd",
        "close_gas_usd",
        "last_close_attempt_at",
      ]);
      expect(indexNames(db, "evm_canary_trades")).toContain("idx_evm_canary_trades_chain_status");
      expect(db.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      expect(db.query("SELECT version, name FROM _migrations WHERE version = 67").get()).toEqual({
        version: 67,
        name: "evm_canary_trades",
      });

      // The canary ledger is isolated: writing it never creates a Solana
      // position row, and the Solana table keeps its own schema.
      seedTrade(db, { tradeId: "trade-isolation", chain: "base", status: "open" });
      expect(db.query("SELECT COUNT(*) AS count FROM evm_canary_trades").get()).toEqual({
        count: 1,
      });
      expect(db.query("SELECT COUNT(*) AS count FROM positions").get()).toEqual({ count: 0 });
      expect(columnNames(db, "positions")).not.toContain("trade_id");
    } finally {
      db.close();
    }

    const reopened = createDatabase(dbPath);
    try {
      expect(reopened.query("SELECT MAX(version) AS version FROM _migrations").get()).toEqual({
        version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      expect(reopened.query("SELECT COUNT(*) AS count FROM evm_canary_trades").get()).toEqual({
        count: 1,
      });
    } finally {
      reopened.close();
    }
  });
});

describe("buildEvmShadowReportFromDb", () => {
  it("sums measured live/paper legs and never fabricates a zero for unmeasured ones", () => {
    const { dbPath } = seedShadowDb();
    const report = buildEvmShadowReportFromDb(dbPath, { generatedAtMs: FIXED_NOW });

    expect(report.generatedAtMs).toBe(FIXED_NOW);
    expect(report.tablePresent).toBe(true);
    expect(report.chainFilter).toBeNull();
    expect(report.chains.map((summary) => summary.chain)).toEqual(["base", "bsc"]);

    const base = report.chains.find((summary) => summary.chain === "base");
    const bsc = report.chains.find((summary) => summary.chain === "bsc");
    if (base === undefined || bsc === undefined) throw new Error("missing chain summary");
    expect(base.openCount).toBe(1);
    expect(base.closedCount).toBe(2);
    expect(base.failedCount).toBe(0);
    expect(base.liveNetPnlUsd).toBeCloseTo(2.3, 10);
    expect(base.paperNetPnlUsd).toBeCloseTo(0.6, 10);
    expect(base.liveGasUsd).toBeCloseTo(0.5, 10);
    expect(base.paperGasUsd).toBeCloseTo(0.2, 10);
    expect(base.driftAlertCount).toBe(1);
    expect(base.incompleteCount).toBe(0);
    expect(base.maxAbsNetPnlDriftUsd).toBeCloseTo(1.8, 10);
    expect(base.maxAbsGasDriftUsd).toBeCloseTo(0.2, 10);

    expect(bsc.openCount).toBe(0);
    expect(bsc.closedCount).toBe(1);
    expect(bsc.failedCount).toBe(1);
    expect(bsc.liveNetPnlUsd).toBeCloseTo(1.5, 10);
    expect(bsc.paperNetPnlUsd).toBeNull();
    expect(bsc.paperGasUsd).toBeNull();
    expect(bsc.driftAlertCount).toBe(0);
    expect(bsc.incompleteCount).toBe(1);
    expect(bsc.maxAbsNetPnlDriftUsd).toBeNull();
    expect(bsc.maxAbsGasDriftUsd).toBeNull();

    expect(report.overall.openCount).toBe(1);
    expect(report.overall.closedCount).toBe(3);
    expect(report.overall.failedCount).toBe(1);
    expect(report.overall.liveNetPnlUsd).toBeCloseTo(3.8, 10);
    expect(report.overall.paperNetPnlUsd).toBeNull();
    expect(report.overall.liveGasUsd).toBeCloseTo(0.9, 10);
    expect(report.overall.paperGasUsd).toBeNull();
    expect(report.overall.driftAlertCount).toBe(1);
    expect(report.overall.incompleteCount).toBe(1);
    expect(report.overall.maxAbsNetPnlDriftUsd).toBeCloseTo(1.8, 10);
    expect(report.overall.maxAbsGasDriftUsd).toBeCloseTo(0.2, 10);

    expect(report.trades).toHaveLength(3);
    const alertTrade = report.trades.find((trade) => trade.tradeId === "trade-closed-base-alert");
    const incompleteTrade = report.trades.find(
      (trade) => trade.tradeId === "trade-closed-bsc-incomplete",
    );
    if (alertTrade === undefined || incompleteTrade === undefined) {
      throw new Error("missing drift trade rows");
    }
    expect(alertTrade.driftAlert).toBe(true);
    expect(alertTrade.incomplete).toBe(false);
    expect(alertTrade.netPnlDriftUsd).toBeCloseTo(1.8, 10);
    expect(alertTrade.fillPriceDriftBps).toBeCloseTo(100, 10);
    expect(incompleteTrade.driftAlert).toBe(false);
    expect(incompleteTrade.incomplete).toBe(true);
    expect(incompleteTrade.netPnlDriftUsd).toBeNull();
    expect(incompleteTrade.gasDriftUsd).toBeNull();
  });

  it("scopes the whole report to one settlement chain with the --chain filter", () => {
    const { dbPath } = seedShadowDb();
    const bsc = buildEvmShadowReportFromDb(dbPath, { chain: "bsc", generatedAtMs: FIXED_NOW });
    expect(bsc.chainFilter).toBe("bsc");
    expect(bsc.chains.map((summary) => summary.chain)).toEqual(["bsc"]);
    expect(bsc.overall).toMatchObject({ openCount: 0, closedCount: 1, failedCount: 1 });
    expect(bsc.overall.paperNetPnlUsd).toBeNull();
    expect(bsc.trades.map((trade) => trade.tradeId)).toEqual(["trade-closed-bsc-incomplete"]);

    const base = buildEvmShadowReportFromDb(dbPath, { chain: "base", generatedAtMs: FIXED_NOW });
    expect(base.chains.map((summary) => summary.chain)).toEqual(["base"]);
    expect(base.overall.closedCount).toBe(2);
    expect(base.overall.liveNetPnlUsd).toBeCloseTo(2.3, 10);
  });

  it("returns a clean empty report for a database that predates migration v67", () => {
    const dir = makeTempDir();
    const legacyPath = join(dir, "legacy.db");
    const legacy = new Database(legacyPath);
    legacy.exec("CREATE TABLE positions (position_id TEXT PRIMARY KEY)");
    legacy.close();

    const report = buildEvmShadowReportFromDb(legacyPath, { generatedAtMs: FIXED_NOW });
    expect(report.tablePresent).toBe(false);
    expect(report.note).toContain("predates migration v67");
    expect(report.chains.map((summary) => summary.chain)).toEqual(["base", "bsc"]);
    expect(report.overall).toMatchObject({
      openCount: 0,
      closedCount: 0,
      failedCount: 0,
      liveNetPnlUsd: null,
      paperNetPnlUsd: null,
      liveGasUsd: null,
      paperGasUsd: null,
      driftAlertCount: 0,
      incompleteCount: 0,
      maxAbsNetPnlDriftUsd: null,
      maxAbsGasDriftUsd: null,
    });
    expect(report.trades).toEqual([]);
    expect(formatEvmShadowReportText(report)).toContain("closed trades: none");
  });

  it("fails with actionable errors for missing, directory, and corrupt databases", () => {
    const dir = makeTempDir();
    expect(() => buildEvmShadowReportFromDb(join(dir, "missing.db"))).toThrow(/not found/);
    expect(() => buildEvmShadowReportFromDb(dir)).toThrow(/not a regular file/);

    const corruptPath = join(dir, "not-sqlite.db");
    writeFileSync(corruptPath, "not a sqlite database");
    expect(() => buildEvmShadowReportFromDb(corruptPath)).toThrow(/unreadable/);
  });

  it("renders a deterministic text report with alert and incomplete markers", () => {
    const { dbPath } = seedShadowDb();
    const report = buildEvmShadowReportFromDb(dbPath, { generatedAtMs: FIXED_NOW });
    const text = formatEvmShadowReportText(report);
    expect(text).toContain("EVM micro-canary shadow drift");
    expect(text).toContain("2027-01-01T12:00:00.000Z");
    expect(text).toContain("table present");
    expect(text).toContain("chain scope: base, bsc");
    expect(text).toContain("overall: open 1 | closed 3 | failed 1");
    expect(text).toContain("net PnL live $3.80 / paper n/a");
    expect(text).toContain("drift alerts 1 | incomplete 1");
    expect(text).toContain("trade-closed-base-alert");
    expect(text).toContain("ALERT");
    expect(text).toContain("trade-closed-bsc-incomplete");
    expect(text).toContain("incomplete");
    expect(text).not.toContain("trade-open-base");
  });
});

describe("prism forensics --evm-shadow CLI", () => {
  function cliEnv(dir: string) {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      NO_COLOR: "1",
      HOME: dir,
      PRISM_CONFIG_DIR: join(dir, "config"),
      PRISM_DATA_DIR: join(dir, "data"),
      PRISM_LOGS_DIR: join(dir, "logs"),
      PRISM_INSTALL_DIR: join(dir, "install"),
      PRISM_VEC0_PATH: join(dir, "missing-vec0.so"),
    })) {
      if (value !== undefined) env[key] = value;
    }
    return env;
  }

  function runCli(args: string[], env: Readonly<Record<string, string>>) {
    return Bun.spawnSync([process.execPath, "--no-env-file", CLI, ...args], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
  }

  it("emits text/JSON, supports --chain, and rejects conflicting flags", () => {
    const { dir, dbPath } = seedShadowDb();
    const env = cliEnv(dir);

    const textResult = runCli(["forensics", "--evm-shadow", "--db", dbPath], env);
    const textStdout = new TextDecoder().decode(textResult.stdout);
    const textStderr = new TextDecoder().decode(textResult.stderr);
    expect(textResult.exitCode, textStderr).toBe(0);
    expect(textStdout).toContain("EVM micro-canary shadow drift");
    expect(textStdout).toContain("trade-closed-base-alert");

    const jsonResult = runCli(["forensics", "--evm-shadow", "--json", "--db", dbPath], env);
    const jsonStderr = new TextDecoder().decode(jsonResult.stderr);
    expect(jsonResult.exitCode, jsonStderr).toBe(0);
    // SAFETY: stdout is the CLI's own JSON report document; fields are asserted below.
    const document = JSON.parse(new TextDecoder().decode(jsonResult.stdout)) as {
      tablePresent: boolean;
      overall: {
        closedCount: number;
        liveNetPnlUsd: number | null;
        paperNetPnlUsd: number | null;
      };
      chains: Array<{ chain: string }>;
    };
    expect(document.tablePresent).toBe(true);
    expect(document.overall.closedCount).toBe(3);
    expect(document.overall.liveNetPnlUsd).toBeCloseTo(3.8, 10);
    expect(document.overall.paperNetPnlUsd).toBeNull();
    expect(document.chains.map((chain) => chain.chain)).toEqual(["base", "bsc"]);

    const bscResult = runCli(
      ["forensics", "--evm-shadow", "--chain", "bsc", "--json", "--db", dbPath],
      env,
    );
    const bscStderr = new TextDecoder().decode(bscResult.stderr);
    expect(bscResult.exitCode, bscStderr).toBe(0);
    // SAFETY: stdout is the CLI's own JSON report document; fields are asserted below.
    const bscDocument = JSON.parse(new TextDecoder().decode(bscResult.stdout)) as {
      chainFilter: string | null;
      overall: { closedCount: number };
    };
    expect(bscDocument.chainFilter).toBe("bsc");
    expect(bscDocument.overall.closedCount).toBe(1);

    const conflicts = [
      ["forensics", "--evm-shadow", "--reconcile", "--db", dbPath],
      ["forensics", "--evm-shadow", "--rwa-readiness", "--db", dbPath],
      ["forensics", "--evm-shadow", "--paper-drift", "--db", dbPath],
      ["forensics", "--evm-shadow", "--venue-scorecard", "--db", dbPath],
      ["forensics", "--evm-shadow", "--window", "7", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--evm-shadow", "--db", dbPath],
      ["forensics", "--rwa-readiness", "--chain", "base", "--db", dbPath],
    ];
    for (const args of conflicts) {
      const result = runCli(args, env);
      const stderr = new TextDecoder().decode(result.stderr);
      expect(result.exitCode, args.join(" ")).toBe(1);
      expect(stderr).toContain("forensics failed:");
      expect(stderr).toContain("cannot be combined");
    }

    const chainWithoutShadow = runCli(["forensics", "--chain", "base", "--db", dbPath], env);
    expect(chainWithoutShadow.exitCode).toBe(1);
    expect(new TextDecoder().decode(chainWithoutShadow.stderr)).toContain(
      "--chain requires --evm-shadow",
    );

    const invalidChain = runCli(
      ["forensics", "--evm-shadow", "--chain", "solana", "--db", dbPath],
      env,
    );
    expect(invalidChain.exitCode).toBe(1);
    expect(new TextDecoder().decode(invalidChain.stderr)).toContain("--chain must be base or bsc");
  }, 120_000);

  it("reports a pre-v67 database cleanly instead of crashing", () => {
    const dir = makeTempDir();
    const legacyPath = join(dir, "legacy.db");
    const legacy = new Database(legacyPath);
    legacy.exec("CREATE TABLE positions (position_id TEXT PRIMARY KEY)");
    legacy.close();

    const result = runCli(["forensics", "--evm-shadow", "--json", "--db", legacyPath], cliEnv(dir));
    const stderr = new TextDecoder().decode(result.stderr);
    expect(result.exitCode, stderr).toBe(0);
    // SAFETY: stdout is the CLI's own JSON report document; fields are asserted below.
    const document = JSON.parse(new TextDecoder().decode(result.stdout)) as {
      tablePresent: boolean;
      note: string;
    };
    expect(document.tablePresent).toBe(false);
    expect(document.note).toContain("predates migration v67");
  }, 120_000);
});
