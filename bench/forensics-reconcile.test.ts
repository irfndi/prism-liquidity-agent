import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runForensicsReconcile, withHeliusApiKeyForRpc } from "../cli/forensics.js";
import type { EnhancedTransaction } from "../engine/helius-transactions.js";
import type { ReconciliationChain } from "../engine/pnl-reconcile.js";
import { PYTH_FEED_IDS } from "../engine/pyth-price-service.js";

const NOW = 1_800_000_000_000;
const WALLET = "wallet";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-reconcile-"));
  tempDirs.push(dir);
  return dir;
}

function seedDatabase(path: string, realizedUsd = 100): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY,
      closed_at INTEGER,
      position_pubkey TEXT,
      deposited_usd REAL,
      realized_pnl_usd REAL,
      entry_overhead_usd REAL,
      cumulative_fees_claimed_usd REAL,
      cumulative_rewards_claimed_usd REAL
    );
    CREATE TABLE position_events (
      id TEXT PRIMARY KEY,
      position_id TEXT,
      event TEXT,
      value_usd REAL,
      fees_usd REAL,
      metadata TEXT,
      created_at INTEGER
    );
  `);
  db.query("INSERT INTO positions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    "position-1",
    NOW - 1_000,
    "position-pubkey",
    1_000,
    realizedUsd,
    1,
    0,
    0,
  );
  db.query("INSERT INTO position_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "enter",
    "position-1",
    "ENTER",
    null,
    null,
    JSON.stringify({ txSignature: "entry-sig" }),
    NOW - 3_000,
  );
  db.query("INSERT INTO position_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "exit",
    "position-1",
    "EXIT",
    realizedUsd + 1_000,
    null,
    JSON.stringify({ txSignature: "exit-sig", txSignatures: ["exit-sig"] }),
    NOW - 1_000,
  );
  db.close();
}

function transaction(signature: string, amountLamports: bigint): EnhancedTransaction {
  return {
    signature,
    timestampMs: NOW - 2_000,
    feeLamports: 0n,
    feePayer: WALLET,
    source: "METEORA",
    type: "UNKNOWN",
    nativeTransfers: [
      amountLamports >= 0n
        ? { fromUserAccount: "vault", toUserAccount: WALLET, amountLamports }
        : { fromUserAccount: WALLET, toUserAccount: "vault", amountLamports: -amountLamports },
    ],
    tokenTransfers: [],
  };
}

function chain(priceUsd: number | null = 100): ReconciliationChain {
  return {
    fetchTransactions: async () => [
      transaction("entry-sig", -1_000_000_000n),
      transaction("exit-sig", 2_000_000_000n),
    ],
    getPriceUsd: async (mint, timestampMs) =>
      priceUsd === null
        ? null
        : {
            mint,
            feedId: PYTH_FEED_IDS.SOL,
            priceUsd,
            requestedPublishTimeSec: Math.floor(timestampMs / 1000),
            publishTimeMs: timestampMs,
          },
  };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("forensics --reconcile", () => {
  it("writes a repeatable artifact and leaves the database byte-identical", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "prism.db");
    const outPath = join(dir, "reconcile.json");
    seedDatabase(dbPath);
    const before = sha256(dbPath);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const code = await runForensicsReconcile(
      { dbPath, all: true, windowDays: 30, outPath },
      { chain: chain(), walletAddress: WALLET, now: NOW },
    );

    expect(code).toBe(0);
    expect(sha256(dbPath)).toBe(before);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    // SAFETY: runForensicsReconcile writes the ReconciliationArtifact JSON shape.
    const artifact = JSON.parse(readFileSync(outPath, "utf8")) as {
      comparison: { status: string };
      artifactSha256: string;
    };
    expect(artifact.comparison.status).toBe("matched");
    expect(artifact.artifactSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("returns 1 for measured drift", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "prism.db");
    seedDatabase(dbPath, 90);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await runForensicsReconcile(
      { dbPath, all: true, windowDays: 30 },
      { chain: chain(), walletAddress: WALLET, now: NOW },
    );
    expect(code).toBe(1);
  });

  it("returns 3 when historical evidence is incomplete", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "prism.db");
    seedDatabase(dbPath);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await runForensicsReconcile(
      { dbPath, all: true, windowDays: 30 },
      { chain: chain(null), walletAddress: WALLET, now: NOW },
    );
    expect(code).toBe(3);
  });

  it("rejects a missing database without creating it", async () => {
    const dir = tempDir();
    const missing = join(dir, "missing.db");
    await expect(
      runForensicsReconcile(
        { dbPath: missing, all: true, windowDays: 30 },
        { chain: chain(), walletAddress: WALLET, now: NOW },
      ),
    ).rejects.toThrow("Database not found");
    expect(() => readFileSync(missing)).toThrow();
  });
});

describe("withHeliusApiKeyForRpc (credential scoping)", () => {
  it("appends the key to a bare Helius RPC URL", () => {
    const out = new URL(withHeliusApiKeyForRpc("https://mainnet.helius-rpc.com", "secret-key"));
    expect(out.searchParams.get("api-key")).toBe("secret-key");
  });

  it("never sends the key to a non-Helius provider URL", () => {
    for (const url of [
      "https://api.pocket.network/lcd/graphql",
      "https://solana.publicnode.com",
      "https://rpc.example.com/?x=1",
    ]) {
      expect(withHeliusApiKeyForRpc(url, "secret-key")).toBe(url);
    }
  });

  it("never sends the key over plaintext http, even to a Helius host", () => {
    const url = "http://mainnet.helius-rpc.com";
    expect(withHeliusApiKeyForRpc(url, "secret-key")).toBe(url);
  });

  it("rejects credential-bearing plaintext http Helius URLs instead of forwarding them", () => {
    expect(() =>
      withHeliusApiKeyForRpc("http://mainnet.helius-rpc.com/?api-key=old", "secret-key"),
    ).toThrow(/https:\/\//);
    expect(() =>
      withHeliusApiKeyForRpc("http://mainnet.helius-rpc.com/?apiKey=old", "secret-key"),
    ).toThrow(/https:\/\//);
  });

  it("preserves existing query parameters on Helius URLs", () => {
    const out = new URL(
      withHeliusApiKeyForRpc("https://mainnet.helius-rpc.com/?foo=bar", "secret-key"),
    );
    expect(out.searchParams.get("foo")).toBe("bar");
    expect(out.searchParams.get("api-key")).toBe("secret-key");
  });

  it("passes unparseable URLs through unchanged", () => {
    expect(withHeliusApiKeyForRpc("not a url", "secret-key")).toBe("not a url");
  });
});
