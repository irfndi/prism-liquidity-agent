/**
 * E2E: `prism raydium` CLI over a real spun subprocess against a local
 * Raydium-v3/DexScreener fixture server, plus `--stored` reading a seeded
 * SQLite DB. Verifiable artifact: bench/tmp-e2e/raydium-cli.json.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { parseRaydiumPool, toRaydiumPoolSnapshot } from "../engine/raydium-market-service.js";
import { DbService } from "../engine/services.js";
import {
  RBLX_SOL_CLMM_POOL,
  RBLX_SOL_DEX_PAIR,
  SOL_USDC_AMM_V4_POOL,
  SOL_USDC_DEX_PAIR,
  dexPairsEnvelope,
  raydiumIdsEnvelope,
  raydiumListEnvelope,
} from "./fixtures/raydium.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "raydium-cli.json");
const FIXED_OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };

interface CliRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
const seenUrls: string[] = [];
const artifactCases: Array<{
  args: ReadonlyArray<string>;
  exitCode: number;
  stdout: string;
  stderr: string;
}> = [];
let tempRoot: string;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      seenUrls.push(url.pathname + url.search);
      if (url.pathname === "/pools/info/list") {
        return Response.json(raydiumListEnvelope([RBLX_SOL_CLMM_POOL, SOL_USDC_AMM_V4_POOL]));
      }
      if (url.pathname === "/pools/info/ids") {
        const ids = url.searchParams.get("ids") ?? "";
        if (ids === RBLX_SOL_CLMM_POOL.id) {
          return Response.json(raydiumIdsEnvelope([RBLX_SOL_CLMM_POOL]));
        }
        if (ids === SOL_USDC_AMM_V4_POOL.id) {
          return Response.json(raydiumIdsEnvelope([SOL_USDC_AMM_V4_POOL]));
        }
        return Response.json({ success: false, msg: "query ids value error" }, { status: 500 });
      }
      if (url.pathname.startsWith("/pairs/solana/")) {
        const requested = url.pathname.slice("/pairs/solana/".length).split(",");
        const pairs = [RBLX_SOL_DEX_PAIR, SOL_USDC_DEX_PAIR].filter((pair) =>
          requested.includes(pair.pairAddress),
        );
        return Response.json(dexPairsEnvelope(pairs));
      }
      return new Response("not found", { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
  tempRoot = mkdtempSync(path.join(tmpdir(), "prism-raydium-cli-"));
});

afterAll(() => {
  void server.stop(true);
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  writeFileSync(
    ARTIFACT_PATH,
    JSON.stringify(
      { fixtureServer: "local Raydium v3 + DexScreener", cases: artifactCases },
      null,
      2,
    ),
  );
});

afterEach(() => {
  seenUrls.length = 0;
});

function childEnv(extra: Readonly<Record<string, string>>) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  const home = mkdtempSync(path.join(tempRoot, "home-"));
  return {
    ...env,
    HOME: home,
    PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
    PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
    PRISM_LOGS_DIR: path.join(home, "logs"),
    NO_COLOR: "1",
    RAYDIUM_API_URL: baseUrl,
    DEXSCREENER_API_URL: baseUrl,
    ...extra,
  };
}

async function runCli(
  args: ReadonlyArray<string>,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<CliRun> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env: childEnv(extraEnv),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 30_000);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const run = { exitCode, stdout, stderr };
    artifactCases.push({ args, ...run });
    return run;
  } finally {
    clearTimeout(timer);
  }
}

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

function parseJson(stdout: string): JsonRecord {
  const parsed: JsonValue = JSON.parse(stdout);
  return jsonRecord(parsed, "CLI JSON output");
}

function jsonArray(value: JsonValue | undefined, label: string): ReadonlyArray<JsonValue> {
  if (!Array.isArray(value)) throw new Error(`${label} must be a JSON array`);
  // SAFETY: Array.isArray established an array of JSON values.
  return value as ReadonlyArray<JsonValue>;
}

/**
 * DbLive has no layer finalizer, so a seeded writer would otherwise close at an
 * arbitrary GC moment. If that happens while a `--stored` subprocess opens the
 * WAL database, SQLite deletes the -shm/-wal sidecars mid-open and a readonly
 * connection intermittently fails with SQLITE_CANTOPEN. Close the writer
 * deterministically before any child process reads the file.
 */
function closeSeedWriter(db: { readonly db: unknown }): void {
  const handle = db.db;
  if (!(handle instanceof Database)) {
    throw new Error("DbLive did not expose a bun:sqlite Database handle");
  }
  handle.close();
}

async function seedStoredSnapshot(dbPath: string): Promise<void> {
  const observation = parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!;
  const snapshot = toRaydiumPoolSnapshot(observation);
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.saveRaydiumSnapshot(snapshot);
      closeSeedWriter(db);
    }).pipe(Effect.provide(DbLive(dbPath))),
  );
}

describe("prism raydium (read-only CLI E2E)", () => {
  it("lists top pools as JSON with normalized venue/metrics/token/age fields", async () => {
    const run = await runCli([
      "raydium",
      "--top",
      "2",
      "--pool-type",
      "all",
      "--sort",
      "liquidity",
      "--json",
    ]);
    expect(run.exitCode, run.stderr).toBe(0);
    const payload = parseJson(run.stdout);
    expect(payload.ok).toBe(true);
    expect(payload.stored).toBe(false);
    expect(payload.poolType).toBe("all");
    expect(payload.sort).toBe("liquidity");
    expect(payload.count).toBe(2);
    const pools = jsonArray(payload.pools, "pools").map((entry, index) =>
      jsonRecord(entry, `pools[${index}]`),
    );
    expect(pools).toHaveLength(2);
    expect(pools[0]).toMatchObject({
      poolAddress: RBLX_SOL_CLMM_POOL.id,
      protocol: "raydium",
      venue: "raydium-clmm",
      pairName: "RBLX/WSOL",
      tvlUsd: 20831.87,
      volume24hUsd: 213202.05033261311,
      fees24hUsd: 503.3241920564201,
      feeAprPct: 881.89,
      feeRate: 0.0015,
      tickSpacing: 10,
      poolAgeSource: "dexscreener-pair-created-at",
      statsSource: "raydium-api-v3",
    });
    expect(pools[1]).toMatchObject({
      poolAddress: SOL_USDC_AMM_V4_POOL.id,
      venue: "raydium-amm-v4",
      pairName: "WSOL/USDC",
    });
    expect(
      seenUrls.some((url) =>
        url.startsWith("/pools/info/list?poolType=all&poolSortField=liquidity"),
      ),
    ).toBe(true);
  });

  it("inspects one pool in detail (JSON + human text)", async () => {
    const jsonRun = await runCli(["raydium", RBLX_SOL_CLMM_POOL.id, "--json"]);
    expect(jsonRun.exitCode, jsonRun.stderr).toBe(0);
    const payload = parseJson(jsonRun.stdout);
    expect(payload.ok).toBe(true);
    const pool = jsonRecord(payload.pool, "pool");
    expect(pool).toMatchObject({
      poolAddress: RBLX_SOL_CLMM_POOL.id,
      venue: "raydium-clmm",
      poolType: "Concentrated",
      programId: RBLX_SOL_CLMM_POOL.programId,
      tokenAPriceUsd: 69.91,
      poolCreatedAtMs: 1788982442000,
    });
    expect(jsonRecord(pool.tokenA, "tokenA").decimals).toBe(6);
    expect(jsonRecord(pool.tokenB, "tokenB").decimals).toBe(9);
    expect(pool.poolAgeHours).toEqual(expect.any(Number));

    const textRun = await runCli(["raydium", RBLX_SOL_CLMM_POOL.id]);
    expect(textRun.exitCode, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain("Raydium pool (read-only)");
    expect(textRun.stdout).toContain("raydium-clmm");
    expect(textRun.stdout).toContain("RBLX");
    expect(textRun.stdout).toContain("hasFreeze");
    expect(textRun.stdout).toContain("881.89%");
  });

  it("fails closed with a machine-readable error for an unknown pool and bad flags", async () => {
    const missing = await runCli(["raydium", "NotARealPool", "--json"]);
    expect(missing.exitCode).toBe(1);
    expect(parseJson(missing.stdout)).toMatchObject({ ok: false });

    const badType = await runCli(["raydium", "--pool-type", "bogus", "--json"]);
    expect(badType.exitCode).toBe(1);
    expect(parseJson(badType.stdout)).toMatchObject({ ok: false });
  });

  it("reads persisted radar snapshots via --stored without creating a missing DB", async () => {
    const dbPath = path.join(tempRoot, "seeded.db");
    await seedStoredSnapshot(dbPath);
    const stored = await runCli(["raydium", "--stored", "--json"], { SQLITE_DB_PATH: dbPath });
    expect(stored.exitCode, stored.stderr).toBe(0);
    const payload = parseJson(stored.stdout);
    expect(payload).toMatchObject({ ok: true, stored: true, count: 1 });
    expect(jsonRecord(payload.pool, "pool").poolAddress).toBe(RBLX_SOL_CLMM_POOL.id);

    const storedDetail = await runCli(["raydium", RBLX_SOL_CLMM_POOL.id, "--stored"], {
      SQLITE_DB_PATH: dbPath,
    });
    expect(storedDetail.exitCode, storedDetail.stderr).toBe(0);
    expect(storedDetail.stdout).toContain("Raydium pool (read-only)");
    expect(storedDetail.stdout).toContain("RBLX/WSOL");

    const missingDbPath = path.join(tempRoot, "missing.db");
    const empty = await runCli(["raydium", "--stored", "--json"], {
      SQLITE_DB_PATH: missingDbPath,
    });
    expect(empty.exitCode, empty.stderr).toBe(0);
    expect(parseJson(empty.stdout)).toMatchObject({ ok: true, stored: true, count: 0, pools: [] });
  });

  it("reads --stored without migrating, switching WAL, or chmodding an existing legacy DB", async () => {
    const legacyPath = path.join(tempRoot, "legacy.db");
    const raw = new Database(legacyPath);
    raw.run("CREATE TABLE pool_snapshots (id INTEGER PRIMARY KEY, pool_address TEXT)");
    raw.close();
    chmodSync(legacyPath, 0o644);
    const before = statSync(legacyPath);
    const run = await runCli(["raydium", "--stored", "--json"], { SQLITE_DB_PATH: legacyPath });
    expect(run.exitCode, run.stderr).toBe(0);
    expect(parseJson(run.stdout)).toMatchObject({ ok: true, stored: true, count: 0, pools: [] });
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

  it("looks up a stored pool by address even when more than 100 newer snapshots exist", async () => {
    const dbPath = path.join(tempRoot, "many-pools.db");
    const baseSnapshot = toRaydiumPoolSnapshot(
      parseRaydiumPool(RBLX_SOL_CLMM_POOL, FIXED_OBSERVED_AT)!,
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.saveRaydiumSnapshot({ ...baseSnapshot, timestamp: FIXED_OBSERVED_AT });
        for (let index = 0; index < 105; index += 1) {
          yield* db.saveRaydiumSnapshot({
            ...baseSnapshot,
            poolAddress: `OtherPool${index}`,
            timestamp: FIXED_OBSERVED_AT + 1_000 + index,
          });
        }
        closeSeedWriter(db);
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const run = await runCli(["raydium", RBLX_SOL_CLMM_POOL.id, "--stored", "--json"], {
      SQLITE_DB_PATH: dbPath,
    });
    expect(run.exitCode, run.stderr).toBe(0);
    const payload = parseJson(run.stdout);
    expect(payload).toMatchObject({ ok: true, stored: true, count: 1 });
    expect(jsonRecord(payload.pool, "pool").poolAddress).toBe(RBLX_SOL_CLMM_POOL.id);
  });
});
