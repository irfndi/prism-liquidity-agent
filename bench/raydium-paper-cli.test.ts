/**
 * E2E: `prism raydium-paper` read-only report subprocess against a seeded
 * paper book DB, missing DB, and a legacy DB. Artifact:
 * bench/tmp-e2e/raydium-paper-cli.json.
 */
import { afterAll, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { RaydiumPaperPositionRecord } from "../engine/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "raydium-paper-cli.json");
const tempRoot = mkdtempSync(path.join(tmpdir(), "prism-raydium-paper-cli-"));
const cases: Array<{
  readonly args: ReadonlyArray<string>;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> = [];

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  writeFileSync(ARTIFACT_PATH, JSON.stringify({ command: "prism raydium-paper", cases }, null, 2));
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
    env: {
      ...env,
      NO_COLOR: "1",
      // Keep the human renderer deterministic on machines with a Blood binary on PATH.
      PRISM_BLOOD_BIN: path.join(tempRoot, "missing-prism-blood-kernels"),
      ...extraEnv,
    },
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

function makePosition(
  overrides: Partial<RaydiumPaperPositionRecord> = {},
): RaydiumPaperPositionRecord {
  return {
    positionId: "raydium-paper-open",
    poolAddress: "PaperPool111",
    venue: "raydium-clmm",
    pairName: "RBLX/WSOL",
    tokenAMint: "RBLXmint",
    tokenASymbol: "RBLX",
    tokenADecimals: 6,
    tokenBMint: "SOLmint",
    tokenBSymbol: "WSOL",
    tokenBDecimals: 9,
    entryPriceNative: 1.2,
    entryQuotePriceUsd: 150,
    lowerPrice: 1.02,
    upperPrice: 1.38,
    depositedUsd: 100,
    currentValueUsd: 103,
    cumulativeFeesUsd: 1.5,
    entryFeeAprPct: 820,
    entryTvlUsd: 20_729,
    entryFeeRate: 0.0015,
    entryPoolAgeHours: 96,
    openedAt: Date.parse("2026-12-15T00:00:00Z"),
    lastAccruedAt: Date.parse("2026-12-15T00:05:00Z"),
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

describe("prism raydium-paper (read-only CLI report)", () => {
  it("reports a seeded paper book (JSON) with summary and open/closed rows", async () => {
    const dbPath = path.join(tempRoot, "seeded.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveRaydiumPaperPosition(makePosition());
        yield* db.saveRaydiumPaperPosition(
          makePosition({
            positionId: "raydium-paper-closed",
            poolAddress: "PaperPool222",
            pairName: "TEST/SOL",
            closedAt: Date.parse("2026-12-15T01:00:00Z"),
            closeReason: "take-profit",
            realizedPnlUsd: 2.75,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const jsonRun = runCli(["raydium-paper", "--json"], { SQLITE_DB_PATH: dbPath });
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

    const humanRun = runCli(["raydium-paper"], { SQLITE_DB_PATH: dbPath });
    expect(humanRun.exitCode).toBe(1);
    expect(humanRun.stderr).toContain("prism raydium-paper requires the Blood renderer binary");
    expect(humanRun.stderr).toContain("prism raydium-paper --json");
  });

  it("renders the human report through the Blood binary with the venue document", async () => {
    const dbPath = path.join(tempRoot, "blood.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveRaydiumPaperPosition(makePosition());
        yield* db.saveRaydiumPaperPosition(
          makePosition({
            positionId: "raydium-paper-closed",
            poolAddress: "PaperPool222",
            pairName: "TEST/SOL",
            closedAt: Date.parse("2026-12-15T05:00:00Z"),
            closeReason: "take-profit",
            realizedPnlUsd: 4.75,
          }),
        );
        yield* db.saveRaydiumPaperPosition(
          makePosition({
            positionId: "raydium-paper-closed-old",
            poolAddress: "PaperPoolOld",
            pairName: "TEST/SOL",
            closedAt: Date.parse("2026-12-15T01:00:00Z"),
            closeReason: "stop-loss",
            realizedPnlUsd: -1234.5,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const dir = path.join(tempRoot, "fake-blood");
    mkdirSync(dir, { recursive: true });
    const log = path.join(dir, "subcommand.txt");
    const inputCopy = path.join(dir, "input.json");
    const goldenPath = path.join(
      __dirname,
      "..",
      "native",
      "blood",
      "golden",
      "venue-paper",
      "frame-raydium-summary.txt",
    );
    const binary = path.join(dir, "prism-blood-kernels");
    writeFileSync(
      binary,
      `#!/bin/sh\nprintf '%s' "$1" > '${log}'\ncp "$2" '${inputCopy}'\ncat '${goldenPath}' > "$3"\n`,
    );
    chmodSync(binary, 0o755);
    const run = runCli(["raydium-paper"], { SQLITE_DB_PATH: dbPath, PRISM_BLOOD_BIN: binary });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toBe(readFileSync(goldenPath, "utf8"));
    expect(readFileSync(log, "utf8")).toBe("venue-paper");
    // SAFETY: the fake binary copied the CLI's venue-paper document to inputCopy.
    const document = JSON.parse(readFileSync(inputCopy, "utf8")) as {
      venue: string;
      kind: string;
      summary: {
        openPositions: number;
        closedPositions: number;
        openDepositedUsd: number;
        openValueUsd: number;
        openFeesUsd: number;
        openUnrealizedPnlUsd: number;
        realizedPnlUsd: number;
      };
      positions: ReadonlyArray<{ positionId: string }>;
    };
    expect(document.venue).toBe("Raydium");
    expect(document.kind).toBe("summary");
    expect(document.summary).toMatchObject({
      openPositions: 1,
      closedPositions: 2,
      openDepositedUsd: 100,
      openValueUsd: 103,
      openFeesUsd: 1.5,
      openUnrealizedPnlUsd: 4.5,
      realizedPnlUsd: -1229.75,
    });
    expect(document.positions).toHaveLength(3);
  });

  it("passes tiny price digits and closed rows to the Blood renderer document", async () => {
    const dbPath = path.join(tempRoot, "formatting.db");
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveRaydiumPaperPosition(
          makePosition({
            positionId: "raydium-paper-tiny",
            pairName: "TINY/SOL",
            entryPriceNative: 1e-8,
            lowerPrice: 8.5e-9,
            upperPrice: 1.15e-8,
          }),
        );
        // The DB reader orders by opened_at DESC, so OLDER (opened 04:00)
        // precedes LATEST (opened 01:00) before the CLI sorts by closed_at.
        yield* db.saveRaydiumPaperPosition(
          makePosition({
            positionId: "raydium-paper-older",
            poolAddress: "PaperPoolOlder",
            pairName: "OLDER/SOL",
            openedAt: Date.parse("2026-12-15T04:00:00Z"),
            closedAt: Date.parse("2026-12-15T04:30:00Z"),
            closeReason: "timebox",
            realizedPnlUsd: 1,
          }),
        );
        yield* db.saveRaydiumPaperPosition(
          makePosition({
            positionId: "raydium-paper-latest",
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
    const dir = path.join(tempRoot, "formatting-blood");
    mkdirSync(dir, { recursive: true });
    const log = path.join(dir, "subcommand.txt");
    const inputCopy = path.join(dir, "input.json");
    const framePath = path.join(dir, "frame.txt");
    writeFileSync(framePath, "BLOOD-FRAME\n");
    const binary = path.join(dir, "prism-blood-kernels");
    writeFileSync(
      binary,
      `#!/bin/sh\nprintf '%s' "$1" > '${log}'\ncp "$2" '${inputCopy}'\ncat '${framePath}' > "$3"\n`,
    );
    chmodSync(binary, 0o755);
    const run = runCli(["raydium-paper"], { SQLITE_DB_PATH: dbPath, PRISM_BLOOD_BIN: binary });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout).toBe("BLOOD-FRAME\n");
    expect(readFileSync(log, "utf8")).toBe("venue-paper");
    // SAFETY: the fake binary copied the CLI's venue-paper document to inputCopy.
    const document = JSON.parse(readFileSync(inputCopy, "utf8")) as {
      venue: string;
      kind: string;
      positions: ReadonlyArray<{
        positionId: string;
        lowerPrice: number;
        upperPrice: number;
        closedAt: number | null;
      }>;
    };
    expect(document.venue).toBe("Raydium");
    expect(document.kind).toBe("summary");
    expect(document.positions.find((row) => row.positionId === "raydium-paper-tiny")).toMatchObject(
      {
        lowerPrice: 8.5e-9,
        upperPrice: 1.15e-8,
      },
    );
    // Raw rows reach Blood unsorted; the renderer sorts closed rows newest-first.
    const latest = document.positions.find((row) => row.positionId === "raydium-paper-latest");
    const older = document.positions.find((row) => row.positionId === "raydium-paper-older");
    expect(latest?.closedAt).toBe(Date.parse("2026-12-15T05:00:00Z"));
    expect(older?.closedAt).toBe(Date.parse("2026-12-15T04:30:00Z"));
  });

  it("reports an empty book for a missing DB without creating the file", () => {
    const missingPath = path.join(tempRoot, "missing.db");
    const run = runCli(["raydium-paper", "--json"], { SQLITE_DB_PATH: missingPath });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(jsonRecord(JSON.parse(run.stdout), "payload")).toMatchObject({
      ok: true,
      summary: { openPositions: 0, closedPositions: 0 },
      positions: [],
    });
    const check = Bun.spawnSync(["test", "-e", missingPath]);
    expect(check.exitCode).not.toBe(0);
  });

  it("leaves a legacy DB without the paper table untouched (no migration/chmod/WAL)", () => {
    const legacyPath = path.join(tempRoot, "legacy.db");
    const raw = new Database(legacyPath);
    raw.run("CREATE TABLE pool_snapshots (id INTEGER PRIMARY KEY, pool_address TEXT)");
    raw.close();
    chmodSync(legacyPath, 0o644);
    const before = statSync(legacyPath);
    const run = runCli(["raydium-paper", "--json"], { SQLITE_DB_PATH: legacyPath });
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
        yield* db.saveRaydiumPaperPosition(makePosition());
        yield* db.saveRaydiumPaperPosition(
          makePosition({
            positionId: "raydium-paper-closed-reset",
            poolAddress: "PaperPoolReset",
            closedAt: Date.parse("2026-12-15T01:00:00Z"),
            closeReason: "take-profit",
            realizedPnlUsd: 2,
          }),
        );
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const jsonRun = runCli(["raydium-paper", "reset", "--json"], { SQLITE_DB_PATH: dbPath });
    expect(jsonRun.exitCode, jsonRun.stderr).toBe(0);
    expect(jsonRecord(JSON.parse(jsonRun.stdout), "payload")).toEqual({
      ok: true,
      command: "reset",
      deleted: 2,
    });
    const afterRun = runCli(["raydium-paper", "--json"], { SQLITE_DB_PATH: dbPath });
    expect(afterRun.exitCode, afterRun.stderr).toBe(0);
    expect(jsonRecord(JSON.parse(afterRun.stdout), "payload")).toMatchObject({
      ok: true,
      summary: { openPositions: 0, closedPositions: 0, realizedPnlUsd: 0 },
      positions: [],
    });
    expect(existsSync(dbPath)).toBe(true);

    const textRun = runCli(["raydium-paper", "reset"], { SQLITE_DB_PATH: dbPath });
    expect(textRun.exitCode, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain("Reset Raydium paper book (0 rows deleted)");

    const missingPath = path.join(tempRoot, "reset-missing.db");
    const missingRun = runCli(["raydium-paper", "reset", "--json"], {
      SQLITE_DB_PATH: missingPath,
    });
    expect(missingRun.exitCode, missingRun.stderr).toBe(0);
    expect(jsonRecord(JSON.parse(missingRun.stdout), "payload")).toEqual({
      ok: true,
      command: "reset",
      deleted: 0,
    });
    expect(existsSync(missingPath)).toBe(false);
  });
});
