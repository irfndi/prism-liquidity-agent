import { afterEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkMinViableBookForConfig } from "../cli/lib/doctor-book.js";
import { CYCLE_HEALTH_METADATA_KEY, serializeCycleHealth } from "../engine/cycle-health.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.ts");

const LIVE_CONFIG = {
  paperTrading: false,
  paperPortfolioUsd: 10_000,
  entrySizeFloorUsd: 10,
  minEntrySizeUsd: 10,
  minEntrySizePct: 0.1,
  maxEntrySizeUsd: 10_000,
  maxEntrySizePct: 0.4,
  maxPerPoolAllocationPct: 0.4,
  entrySizeWalletFraction: 0.8,
} as const;

const tempDirs: string[] = [];

function mkdtemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createDoctorDb(input: {
  readonly walletBalanceUsd: number | null;
  readonly openPositionValueUsd?: number;
  readonly overheadsUsd?: ReadonlyArray<number>;
  readonly paperOverheadsUsd?: ReadonlyArray<number>;
}): string {
  const dir = mkdtemp("prism-doctor-book-");
  const dbPath = path.join(dir, "prism.db");
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY,
        position_pubkey TEXT,
        deposited_usd REAL,
        current_value_usd REAL,
        timestamp INTEGER,
        closed_at INTEGER,
        paper_exited_at INTEGER,
        close_pending_verification_at INTEGER,
        entry_overhead_usd REAL
      );
    `);
    if (input.walletBalanceUsd !== null) {
      db.query("INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)").run(
        CYCLE_HEALTH_METADATA_KEY,
        serializeCycleHealth({
          timestamp: Date.now(),
          budgetSkipped: 0,
          rpc429s: 0,
          walletBalanceUsd: input.walletBalanceUsd,
          solPriceUsd: 60,
        }),
        Date.now(),
      );
    }
    if (input.openPositionValueUsd !== undefined) {
      db.query(
        "INSERT INTO positions (position_id, position_pubkey, deposited_usd, current_value_usd, timestamp, closed_at, entry_overhead_usd) VALUES (?, ?, ?, ?, ?, NULL, NULL)",
      ).run("open-1", "open-1", input.openPositionValueUsd, input.openPositionValueUsd, Date.now());
    }
    for (const [index, overhead] of (input.overheadsUsd ?? []).entries()) {
      db.query(
        "INSERT INTO positions (position_id, position_pubkey, deposited_usd, current_value_usd, timestamp, closed_at, entry_overhead_usd) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        `closed-${index}`,
        `live-${index}`,
        25,
        25,
        Date.now() - 3_600_000,
        Date.now() - 1_800_000,
        overhead,
      );
    }
    // Paper closes set BOTH closed_at and paper_exited_at (the paper executor
    // calls closePosition then markPaperExited), so a paper row with a modeled
    // entry overhead is exactly the row this average must ignore.
    for (const [index, overhead] of (input.paperOverheadsUsd ?? []).entries()) {
      db.query(
        "INSERT INTO positions (position_id, position_pubkey, deposited_usd, current_value_usd, timestamp, closed_at, paper_exited_at, entry_overhead_usd) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)",
      ).run(
        `paper-${index}`,
        100,
        100,
        Date.now() - 3_600_000,
        Date.now() - 1_800_000,
        Date.now() - 1_800_000,
        overhead,
      );
    }
  } finally {
    db.close();
  }
  return dbPath;
}

describe("min-viable-book doctor check", () => {
  it("passes a $127 live book above the conservative floor derived from $1.27 overhead and 40% caps", () => {
    const result = checkMinViableBookForConfig(LIVE_CONFIG, {
      stored: { equityUsd: 127, avgEntryOverheadUsd: 1.27, solPriceUsd: 60 },
    });
    expect(result.name).toBe("min-viable-book");
    expect(result.status).toBe("pass");
    expect(result.message).toContain("clears the conservative min viable floor $63.50");
    expect(result.message).toContain("binding: overhead-drag");
    expect(result.message).toContain("effective min ticket $12.70");
  });

  it("warns (never fails) when live equity is below the floor", () => {
    const result = checkMinViableBookForConfig(LIVE_CONFIG, {
      stored: { equityUsd: 50, avgEntryOverheadUsd: 1.27, solPriceUsd: 60 },
    });
    expect(result.name).toBe("min-viable-book");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("below the conservative min viable floor $63.50");
    expect(result.message).toContain("Warning only — trading gates unchanged");
  });

  it("derives the floor from measured overhead when the local ledger has one", () => {
    // $0.50 overhead -> overhead-viable ticket $10, which ties the $10 dust
    // floor; min viable book = $10 / 0.4 = $25.
    const result = checkMinViableBookForConfig(LIVE_CONFIG, {
      stored: { equityUsd: 30, avgEntryOverheadUsd: 0.5, solPriceUsd: 60 },
    });
    expect(result.status).toBe("pass");
    expect(result.message).toContain("$25.00");
    expect(result.message).toContain("binding: ticket-floor");
  });

  it("fails open when config or live equity is unknown", () => {
    const noConfig = checkMinViableBookForConfig(null, {});
    expect(noConfig.status).toBe("pass");
    expect(noConfig.message).toContain("Config unavailable");
    const noEquity = checkMinViableBookForConfig(LIVE_CONFIG, {
      stored: { equityUsd: null, avgEntryOverheadUsd: null, solPriceUsd: null },
    });
    expect(noEquity.status).toBe("pass");
    expect(noEquity.message).toContain("equity unknown");
    expect(noEquity.message).toContain("fail-open");
  });

  it("evaluates paper mode against PAPER_PORTFOLIO_USD", () => {
    const config = { ...LIVE_CONFIG, paperTrading: true, paperPortfolioUsd: 10_000 };
    const pass = checkMinViableBookForConfig(config, {
      stored: { equityUsd: null, avgEntryOverheadUsd: 1.27, solPriceUsd: null },
    });
    expect(pass.status).toBe("pass");
    const warn = checkMinViableBookForConfig(
      { ...config, paperPortfolioUsd: 40 },
      { stored: { equityUsd: null, avgEntryOverheadUsd: 1.27, solPriceUsd: null } },
    );
    expect(warn.status).toBe("warn");
  });

  it("warns when configured bounds can never reach the required ticket", () => {
    const staticCap = checkMinViableBookForConfig(
      { ...LIVE_CONFIG, maxEntrySizeUsd: 20 },
      { stored: { equityUsd: 1_000, avgEntryOverheadUsd: 1.27, solPriceUsd: 60 } },
    );
    expect(staticCap.status).toBe("warn");
    expect(staticCap.message).toContain("cannot reach the conservative min viable ticket $25.40");
    const pctConflict = checkMinViableBookForConfig(
      { ...LIVE_CONFIG, minEntrySizePct: 0.6 },
      { stored: { equityUsd: 1_000, avgEntryOverheadUsd: 1.27, solPriceUsd: 60 } },
    );
    expect(pctConflict.status).toBe("warn");
    expect(pctConflict.message).toContain("exceeds the effective equity cap 40.0%");
  });

  it("reads stored equity (heartbeat wallet + open marks) and measured overhead from the local DB", () => {
    const passingDb = createDoctorDb({
      walletBalanceUsd: 100,
      openPositionValueUsd: 27,
      overheadsUsd: [1.2, 1.4],
    });
    const passing = checkMinViableBookForConfig(LIVE_CONFIG, { dbPath: passingDb });
    expect(passing.status).toBe("pass");
    expect(passing.message).toContain("Book equity $127.00");

    const warningDb = createDoctorDb({ walletBalanceUsd: 30, openPositionValueUsd: 0 });
    const warning = checkMinViableBookForConfig(LIVE_CONFIG, { dbPath: warningDb });
    expect(warning.status).toBe("warn");
    expect(warning.message).toContain("Book equity $30.00");

    const missingDb = path.join(mkdtemp("prism-doctor-missing-"), "missing.db");
    const unknown = checkMinViableBookForConfig(LIVE_CONFIG, { dbPath: missingDb });
    expect(unknown.status).toBe("pass");
    expect(unknown.message).toContain("equity unknown");
  });

  it("averages measured overhead over LIVE rows only (modeled paper rows never dilute the floor)", () => {
    // Mixed ledger: live 7d overheads $1.20 + $1.40 average $1.30 (floor
    // $1.30 / 5% / 40% = $65); the two $0.003 paper stamps must not pull the
    // average down ($0.6515 would floor at $32.58).
    const mixed = createDoctorDb({
      walletBalanceUsd: 127,
      openPositionValueUsd: 0,
      overheadsUsd: [1.2, 1.4],
      paperOverheadsUsd: [0.003, 0.003],
    });
    const mixedResult = checkMinViableBookForConfig(LIVE_CONFIG, { dbPath: mixed });
    expect(mixedResult.status).toBe("pass");
    expect(mixedResult.message).toContain("fixed entry overhead $1.30");
    expect(mixedResult.message).toContain("clears the conservative min viable floor $65.00");

    // No live sample at all: the reader returns null and the check keeps its
    // conservative $1.27 default (floor $63.50), never the paper estimate
    // ($0.003 would floor at $25.00).
    const paperOnly = createDoctorDb({
      walletBalanceUsd: 127,
      openPositionValueUsd: 0,
      paperOverheadsUsd: [0.003, 0.003],
    });
    const paperOnlyResult = checkMinViableBookForConfig(LIVE_CONFIG, { dbPath: paperOnly });
    expect(paperOnlyResult.status).toBe("pass");
    expect(paperOnlyResult.message).toContain("fixed entry overhead $1.27");
    expect(paperOnlyResult.message).toContain("clears the conservative min viable floor $63.50");
  });

  it("is registered in prism doctor --json (warn, never fail)", () => {
    const home = mkdtemp("prism-doctor-book-cli-");
    const configDir = path.join(home, ".config", "prism");
    const dataDir = path.join(home, ".local", "share", "prism");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = createDoctorDb({ walletBalanceUsd: 50, openPositionValueUsd: 0 });
    fs.writeFileSync(path.join(configDir, ".env"), "PAPER_TRADING=false\n");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      NO_COLOR: "1",
      HOME: home,
      PAPER_TRADING: "false",
      PRISM_CONFIG_DIR: configDir,
      PRISM_DATA_DIR: dataDir,
      PRISM_LOGS_DIR: path.join(dataDir, "logs"),
      PRISM_INSTALL_DIR: path.join(home, "install"),
      PRISM_API_URL: "http://127.0.0.1:9",
      PRISM_TELEMETRY: "off",
      SQLITE_DB_PATH: dbPath,
      MIN_ENTRY_SIZE_USD: "10",
      MIN_ENTRY_SIZE_PCT: "0.1",
      MAX_ENTRY_SIZE_PCT: "0.4",
      MAX_PER_POOL_ALLOCATION_PCT: "0.4",
      ENTRY_SIZE_WALLET_FRACTION: "0.8",
    })) {
      if (value !== undefined) env[key] = value;
    }
    const run = Bun.spawnSync([process.execPath, CLI, "doctor", "--skip-network", "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const output = new TextDecoder().decode(run.stdout) + new TextDecoder().decode(run.stderr);
    const jsonStart = output.indexOf("{");
    expect(jsonStart).toBeGreaterThanOrEqual(0);
    // SAFETY: `doctor --json` emits one JSON report object; checks are asserted below.
    const parsed = JSON.parse(output.slice(jsonStart)) as {
      ok: boolean;
      checks: Array<{ name: string; status: string; message: string }>;
    };
    const bookCheck = parsed.checks.find((item) => item.name === "min-viable-book");
    expect(bookCheck?.status).toBe("warn");
    expect(bookCheck?.message).toContain("below the conservative min viable floor");
    expect(bookCheck?.status).not.toBe("fail");
  });
});
