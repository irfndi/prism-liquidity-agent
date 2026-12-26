import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readLiveWalletSnapshot } from "../cli/status.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { CYCLE_HEALTH_METADATA_KEY, serializeCycleHealth } from "../engine/cycle-health.js";

const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "cli", "index.ts");

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };

let testDirectory: string | null = null;

afterEach(() => {
  if (testDirectory !== null) {
    rmSync(testDirectory, { recursive: true, force: true });
    testDirectory = null;
  }
});

function childEnvironment(overrides: Readonly<Record<string, string>>) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...overrides };
}

function decode(output: Uint8Array): string {
  return new TextDecoder().decode(output);
}

function isJsonRecord(value: JsonValue): value is JsonRecord {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function decodeJsonObject(output: Uint8Array): JsonRecord {
  const parsed: JsonValue = JSON.parse(decode(output));
  if (!isJsonRecord(parsed)) throw new Error("CLI JSON output must be an object");
  return parsed;
}

function nestedRecord(record: JsonRecord, key: string): JsonRecord {
  const value = record[key];
  if (value === undefined || !isJsonRecord(value)) {
    throw new Error(`missing object field ${key}`);
  }
  return value;
}

describe("status online JSON live reads", () => {
  it("runs wallet and SOL reads concurrently under one bounded timeout", async () => {
    const startedAt = performance.now();
    const ok = await Effect.runPromise(
      readLiveWalletSnapshot(
        Effect.sleep(10).pipe(Effect.as(123.5)),
        Effect.sleep(10).pipe(Effect.as(45.25)),
      ),
    );
    expect(ok).toEqual({ walletBalanceUsd: 123.5, solPriceUsd: 45.25 });
    expect(performance.now() - startedAt).toBeLessThan(1_000);

    const timedOut = await Effect.runPromise(
      readLiveWalletSnapshot(
        Effect.sleep(5_000).pipe(Effect.as(1)),
        Effect.sleep(5_000).pipe(Effect.as(2)),
        25,
      ),
    );
    expect(timedOut).toEqual({ walletBalanceUsd: null, solPriceUsd: null });
  });

  it("online --json runs live reads (null on failure) while --offline keeps stored values", async () => {
    testDirectory = mkdtempSync(join(tmpdir(), "prism-status-live-json-"));
    const dbPath = join(testDirectory, "prism.db");
    const runtime = ManagedRuntime.make(DbLive(dbPath));
    try {
      await runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.setMetadata(
            CYCLE_HEALTH_METADATA_KEY,
            serializeCycleHealth({
              timestamp: Date.now(),
              budgetSkipped: 0,
              rpc429s: 0,
              walletBalanceUsd: 777,
              solPriceUsd: 150,
            }),
          );
        }),
      );
    } finally {
      await runtime.dispose();
    }

    const keypair = Keypair.generate();
    const env = childEnvironment({
      SQLITE_DB_PATH: dbPath,
      PRISM_CONFIG_DIR: testDirectory,
      WALLET_PRIVATE_KEY: bs58.encode(keypair.secretKey),
      SOLANA_RPC_URL: "http://127.0.0.1:1",
      PAPER_TRADING: "false",
      AUTO_UPDATE: "false",
      HELIUS_API_KEY: "",
    });

    const online = Bun.spawnSync([process.execPath, CLI, "status", "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(online.exitCode).toBe(0);
    const onlineJson = decodeJsonObject(online.stdout);
    const onlinePortfolio = nestedRecord(onlineJson, "portfolio");
    expect(onlinePortfolio["walletKnown"]).toBe(false);
    expect(onlinePortfolio["walletBalanceUsd"]).toBeNull();

    const offline = Bun.spawnSync([process.execPath, CLI, "status", "--json", "--offline"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(offline.exitCode).toBe(0);
    const offlineJson = decodeJsonObject(offline.stdout);
    const offlinePortfolio = nestedRecord(offlineJson, "portfolio");
    expect(offlinePortfolio["walletKnown"]).toBe(true);
    expect(offlinePortfolio["walletBalanceUsd"]).toBe(777);
  }, 30_000);
});
