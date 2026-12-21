/**
 * E2E: `prism orca-paper` read-only report subprocess against a seeded
 * paper book DB, missing DB, and a legacy DB. Artifact:
 * bench/tmp-e2e/orca-paper-cli.json.
 */
import { afterAll, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { OrcaPaperPositionRecord } from "../engine/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "orca-paper-cli.json");
const tempRoot = mkdtempSync(path.join(tmpdir(), "prism-orca-paper-cli-"));
const cases: Array<{
  readonly args: ReadonlyArray<string>;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> = [];

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  writeFileSync(ARTIFACT_PATH, JSON.stringify({ command: "prism orca-paper", cases }, null, 2));
});

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };

function jsonRecord(value: JsonValue | undefined, label: string): JsonRecord {
  if (
    value === null ||
    value === undefined ||
    Object.prototype.toString.call(value) !== "[object Object]"
  ) {
    throw new Error(`${label} must be a JSON object`);
  }
  // SAFETY: the runtime Object tag check above establishes a plain JSON record.
  return value as JsonRecord;
}

interface CliRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  args: ReadonlyArray<string>,
  extraEnv: Readonly<Record<string, string>> = {},
): CliRun {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  const observed = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: { ...env, NO_COLOR: "1", ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const result = {
    exitCode: observed.exitCode ?? -1,
    stdout: new TextDecoder().decode(observed.stdout),
    stderr: new TextDecoder().decode(observed.stderr),
  };
  cases.push({ args, ...result });
  return result;
}

function makePosition(overrides: Partial<OrcaPaperPositionRecord> = {}): OrcaPaperPositionRecord {
  return {
    positionId: "orca-paper-open",
    poolAddress: "OrcaPool111",
    venue: "orca-whirlpool",
    pairName: "SOL/USDC",
    tokenXMint: "SOLmint",
    tokenXSymbol: "SOL",
    tokenXDecimals: 9,
    tokenYMint: "USDCmint",
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entryQuotePriceUsd: 1,
    entryTick: 0,
    lowerTick: -100,
    upperTick: 100,
    tickSpacing: 4,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 103,
    cumulativeFeesUsd: 1.5,
    entryFeeAprPct: 820,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 400,
    entryPoolAgeHours: 96,
    openedAt: Date.parse("2026-12-15T00:00:00Z"),
    lastAccruedAt: Date.parse("2026-12-15T00:05:00Z"),
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

describe("prism orca-paper (read-only CLI report)", () => {
  // (command name verified below via spawned CLI)
  it("reports a seeded paper book (JSON + text) with summary and open/closed rows", async () => {
    const dbPath = path.join(tempRoot, "seeded.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveOrcaPaperPosition(makePosition());
        yield* db.saveOrcaPaperPosition(
          makePosition({
            positionId: "orca-paper-closed",
            poolAddress: "PaperPool222",
            pairName: "TEST/SOL",
            closedAt: Date.parse("2026-12-15T01:00:00Z"),
            closeReason: "take-profit",
            realizedPnlUsd: 2.75,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const jsonRun = runCli(["orca-paper", "--json"], { SQLITE_DB_PATH: dbPath });
    expect(jsonRun.exitCode, jsonRun.stderr).toBe(0);
    const parsed: JsonValue = JSON.parse(jsonRun.stdout);
    const payload = jsonRecord(parsed, "payload");
    expect(payload.ok).toBe(true);
    expect(jsonRecord(payload.summary, "summary")).toMatchObject({
      openPositions: 1,
      closedPositions: 1,
      openDepositedUsd: 100,
      openValueUsd: 103,
      openFeesUsd: 1.5,
      openUnrealizedPnlUsd: 4.5,
      realizedPnlUsd: 2.75,
    });
    expect(payload.positions).toHaveLength(2);

    const textRun = runCli(["orca-paper"], { SQLITE_DB_PATH: dbPath });
    expect(textRun.exitCode, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain("Orca paper book (read-only)");
    expect(textRun.stdout).toContain("SOL/USDC");
    expect(textRun.stdout).toContain("TEST/SOL");
    expect(textRun.stdout).toContain("take-profit");
  });

  it("preserves tiny price digits and sorts recent closed positions by closing time", async () => {
    const dbPath = path.join(tempRoot, "formatting.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveOrcaPaperPosition(
          makePosition({
            positionId: "orca-paper-tiny",
            pairName: "TINY/SOL",
            entryPriceNative: 1e-8,
            lowerPrice: 8.5e-9,
            upperPrice: 1.15e-8,
          }),
        );
        // The DB reader orders by opened_at DESC, so OLDER (opened 04:00)
        // precedes LATEST (opened 01:00) before the CLI sorts by closed_at.
        yield* db.saveOrcaPaperPosition(
          makePosition({
            positionId: "orca-paper-older",
            poolAddress: "PaperPoolOlder",
            pairName: "OLDER/SOL",
            openedAt: Date.parse("2026-12-15T04:00:00Z"),
            closedAt: Date.parse("2026-12-15T04:30:00Z"),
            closeReason: "timebox",
            realizedPnlUsd: 1,
          }),
        );
        yield* db.saveOrcaPaperPosition(
          makePosition({
            positionId: "orca-paper-latest",
            poolAddress: "PaperPoolLatest",
            pairName: "LATEST/SOL",
            openedAt: Date.parse("2026-12-15T01:00:00Z"),
            closedAt: Date.parse("2026-12-15T05:00:00Z"),
            closeReason: "take-profit",
            realizedPnlUsd: 5,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const run = runCli(["orca-paper"], { SQLITE_DB_PATH: dbPath });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toContain("8.500000e-9");
    expect(run.stdout).toContain("1.150000e-8");
    expect(run.stdout).not.toContain("range 0 .. 0");
    const latestIndex = run.stdout.indexOf("LATEST/SOL");
    const olderIndex = run.stdout.indexOf("OLDER/SOL");
    expect(latestIndex).toBeGreaterThanOrEqual(0);
    expect(olderIndex).toBeGreaterThan(latestIndex);
  });

  it("reports an empty book for a missing DB without creating the file", () => {
    const missingPath = path.join(tempRoot, "missing.db");
    const run = runCli(["orca-paper", "--json"], { SQLITE_DB_PATH: missingPath });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(jsonRecord(JSON.parse(run.stdout), "payload")).toMatchObject({
      ok: true,
      summary: { openPositions: 0, closedPositions: 0 },
      positions: [],
    });
    const check = Bun.spawnSync(["test", "-e", missingPath]);
    expect(check.exitCode).not.toBe(0);
  });

  it("prints a database error to stderr and exits nonzero for an invalid DB file", () => {
    const invalidPath = path.join(tempRoot, "invalid.db");
    writeFileSync(invalidPath, "this is not a sqlite database");
    const run = runCli(["orca-paper", "--json"], { SQLITE_DB_PATH: invalidPath });
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr.trim().length).toBeGreaterThan(0);
  });

  it("leaves a legacy DB without the paper table untouched (no migration/chmod/WAL)", () => {
    const legacyPath = path.join(tempRoot, "legacy.db");
    const raw = new Database(legacyPath);
    raw.run("CREATE TABLE pool_snapshots (id INTEGER PRIMARY KEY, pool_address TEXT)");
    raw.close();
    chmodSync(legacyPath, 0o644);
    const before = statSync(legacyPath);
    const run = runCli(["orca-paper", "--json"], { SQLITE_DB_PATH: legacyPath });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(jsonRecord(JSON.parse(run.stdout), "payload")).toMatchObject({
      ok: true,
      positions: [],
    });
    const after = statSync(legacyPath);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.mode & 0o777).toBe(0o644);
    const verify = new Database(legacyPath, { readonly: true });
    const tables = verify
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .all();
    verify.close();
    expect(tables.map((table) => table.name)).toEqual(["pool_snapshots"]);
  });

  it("resets only the isolated book via the reset subcommand and reports the deleted count", async () => {
    const dbPath = path.join(tempRoot, "reset.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveOrcaPaperPosition(makePosition());
        yield* db.saveOrcaPaperPosition(
          makePosition({
            positionId: "orca-paper-closed-reset",
            poolAddress: "PaperPoolReset",
            closedAt: Date.parse("2026-12-15T01:00:00Z"),
            closeReason: "take-profit",
            realizedPnlUsd: 2,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const jsonRun = runCli(["orca-paper", "reset", "--json"], { SQLITE_DB_PATH: dbPath });
    expect(jsonRun.exitCode, jsonRun.stderr).toBe(0);
    expect(jsonRecord(JSON.parse(jsonRun.stdout), "payload")).toEqual({
      ok: true,
      command: "reset",
      deleted: 2,
    });
    const afterRun = runCli(["orca-paper", "--json"], { SQLITE_DB_PATH: dbPath });
    expect(afterRun.exitCode, afterRun.stderr).toBe(0);
    expect(jsonRecord(JSON.parse(afterRun.stdout), "payload")).toMatchObject({
      ok: true,
      summary: { openPositions: 0, closedPositions: 0, realizedPnlUsd: 0 },
      positions: [],
    });
    expect(existsSync(dbPath)).toBe(true);

    const textRun = runCli(["orca-paper", "reset"], { SQLITE_DB_PATH: dbPath });
    expect(textRun.exitCode, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain("Reset Orca paper book (0 rows deleted)");

    const missingPath = path.join(tempRoot, "reset-missing.db");
    const missingRun = runCli(["orca-paper", "reset", "--json"], { SQLITE_DB_PATH: missingPath });
    expect(missingRun.exitCode, missingRun.stderr).toBe(0);
    expect(jsonRecord(JSON.parse(missingRun.stdout), "payload")).toEqual({
      ok: true,
      command: "reset",
      deleted: 0,
    });
    expect(existsSync(missingPath)).toBe(false);
  });
});
