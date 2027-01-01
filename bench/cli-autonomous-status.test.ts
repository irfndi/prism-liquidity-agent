import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY } from "../engine/pnl-halt.js";
import { makePosition } from "./helpers.js";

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

function createChildEnvironment(overrides: Readonly<Record<string, string>>) {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) environment[key] = value;
  }
  return { ...environment, ...overrides };
}

function runCli(args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>) {
  return Bun.spawnSync([process.execPath, CLI, ...args], {
    env: createChildEnvironment(environment),
    stdout: "pipe",
    stderr: "pipe",
  });
}

function decode(output: Uint8Array): string {
  return new TextDecoder().decode(output);
}

function isJsonRecord(value: JsonValue): value is JsonRecord {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function decodeJsonObject(output: Uint8Array): JsonRecord {
  const parsed: JsonValue = JSON.parse(decode(output));
  if (!isJsonRecord(parsed)) {
    throw new Error("CLI JSON output must be an object");
  }
  return parsed;
}

async function seedAutonomousState(
  dbPath: string,
  walletAddress: string,
  agentInstanceId: string,
  options: {
    readonly recovered?: boolean;
    readonly recurring?: boolean;
    readonly finalizedExpired?: boolean;
  } = {},
): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.saveTokenCandidate({
        id: "candidate-1",
        walletAddress,
        agentInstanceId,
        poolAddress: "pool-1",
        tokenMint: "mint-1",
        state: "eligible",
        healthyScanCount: 6,
        firstSeenAt: 1_000,
        lastSeenAt: 2_000,
        eligibleAt: 2_000,
        enteredAt: null,
        cooldownUntil: null,
        rejectionReason: null,
        createdAt: 1_000,
        updatedAt: 2_000,
      });
      yield* db.saveExecutionOperation({
        id: "operation-1",
        walletAddress,
        agentInstanceId,
        candidateId: "candidate-1",
        positionId: null,
        poolAddress: "pool-1",
        tokenMint: "mint-1",
        operationType: "entry",
        status: "prepared",
        amountAtomic: "100",
        txSignature: null,
        error: null,
        createdAt: 3_000,
        updatedAt: 3_000,
      });
      // Settlement jobs are foreign-keyed to their position row (v72).
      for (const positionId of [
        "position-1",
        "position-2",
        "position-settlement-5",
        "position-settlement-6",
      ]) {
        yield* db.savePosition(
          makePosition({ positionId, poolAddress: "pool-1", positionPubKey: positionId }),
        );
      }
      yield* db.saveSettlementJob({
        id: "settlement-1",
        walletAddress,
        agentInstanceId,
        positionId: "position-1",
        poolAddress: "pool-1",
        tokenMint: "mint-1",
        amountAtomic: "99",
        destinationAsset: "SOL",
        status: "retryable",
        attempts: 2,
        nextRetryAt: 4_000,
        txSignature: null,
        confirmedOutputAtomic: null,
        outputUsd: null,
        executionCostUsd: null,
        finalizedAt: null,
        realizedPnlUsd: null,
        expiresAt: 5_000,
        error: "rpc unavailable",
        createdAt: 3_000,
        updatedAt: 3_000,
      });
      // Issue #166: a terminal settlement with no recovered output is the
      // stranded-token case the sweep re-queues; status must surface it.
      yield* db.saveSettlementJob({
        id: "settlement-2",
        walletAddress,
        agentInstanceId,
        positionId: "position-2",
        poolAddress: "",
        tokenMint: "mint-2",
        amountAtomic: "15413",
        destinationAsset: "SOL",
        status: "terminal",
        attempts: 6,
        nextRetryAt: null,
        txSignature: null,
        confirmedOutputAtomic: null,
        outputUsd: null,
        executionCostUsd: null,
        finalizedAt: null,
        realizedPnlUsd: null,
        expiresAt: 5_000,
        error: "Jupiter quote failed: 429",
        createdAt: 3_000,
        updatedAt: 3_000,
      });
      if (options.recovered) {
        // The orphan sweep sold the stranded mint — the terminal record above
        // is now historical and must not be reported as stranded.
        yield* db.saveSettlementJob({
          id: "settlement-3",
          walletAddress,
          agentInstanceId,
          positionId: "orphan:recovered",
          poolAddress: "",
          tokenMint: "mint-2",
          amountAtomic: "15413",
          destinationAsset: "SOL",
          status: "confirmed",
          attempts: 1,
          nextRetryAt: null,
          txSignature: "recovered-sig",
          confirmedOutputAtomic: "1000000",
          outputUsd: 10,
          executionCostUsd: 0.1,
          finalizedAt: null,
          realizedPnlUsd: null,
          expiresAt: 5_000,
          error: null,
          createdAt: 4_000,
          updatedAt: 4_000,
        });
      }
      if (options.recurring) {
        // A PREVIOUS recovery (confirmed, older than the terminal row) — the
        // terminal record is a NEW stranding and must stay visible.
        yield* db.saveSettlementJob({
          id: "settlement-4",
          walletAddress,
          agentInstanceId,
          positionId: "orphan:previous",
          poolAddress: "",
          tokenMint: "mint-2",
          amountAtomic: "15413",
          destinationAsset: "SOL",
          status: "confirmed",
          attempts: 1,
          nextRetryAt: null,
          txSignature: "previous-sig",
          confirmedOutputAtomic: "1000000",
          outputUsd: 10,
          executionCostUsd: 0.1,
          finalizedAt: null,
          realizedPnlUsd: null,
          expiresAt: 5_000,
          error: null,
          createdAt: 2_000,
          updatedAt: 2_000,
        });
      }
      if (options.finalizedExpired) {
        // Broadcast terminal jobs with no priced output: one already finalized
        // (reconciled — must not be listed) and one still unresolved (listed).
        for (const [id, mint, finalizedAt] of [
          ["settlement-5", "mint-3", 6_000],
          ["settlement-6", "mint-4", null],
        ] as const) {
          yield* db.saveSettlementJob({
            id,
            walletAddress,
            agentInstanceId,
            positionId: `position-${id}`,
            poolAddress: "pool-1",
            tokenMint: mint,
            amountAtomic: "15413",
            destinationAsset: "SOL",
            status: "terminal",
            attempts: 6,
            nextRetryAt: null,
            txSignature: `${id}-sig`,
            confirmedOutputAtomic: null,
            outputUsd: null,
            executionCostUsd: null,
            finalizedAt,
            realizedPnlUsd: null,
            expiresAt: 5_000,
            error: "broadcast expired unresolved",
            createdAt: 3_000,
            updatedAt: 3_000,
          });
        }
      }
      yield* db.saveSafetyPause({
        walletAddress,
        agentInstanceId,
        reason: "settlement_overdue",
        triggeredAt: 3_000,
        resolvedAt: null,
      });
    }).pipe(Effect.provide(DbLive(dbPath))),
  );
}

describe("autonomous CLI operator surface", () => {
  it("surfaces the min-ticket × allocation config conflict in status JSON and fails honestly without the Blood renderer", () => {
    testDirectory = mkdtempSync(join(tmpdir(), "prism-cli-entry-cap-status-"));
    const dbPath = join(testDirectory, "prism.db");
    const env = {
      SQLITE_DB_PATH: dbPath,
      PRISM_CONFIG_DIR: testDirectory,
      PAPER_TRADING: "true",
      PAPER_PORTFOLIO_USD: "61.09",
      MIN_ENTRY_SIZE_USD: "25",
      MAX_ENTRY_SIZE_USD: "25",
      // Pinned off so the conflict under test is the STATIC cap one; the
      // percentage ceiling has a non-zero default and would otherwise bind
      // first on a $61 book.
      MAX_ENTRY_SIZE_PCT: "0",
      MAX_PER_POOL_ALLOCATION_PCT: "0.4",
      PRISM_BLOOD_BIN: join(testDirectory, "missing-prism-blood-kernels"),
    };

    const human = runCli(["status"], env);
    expect(human.exitCode).toBe(1);
    expect(decode(human.stderr)).toContain("prism status requires the Blood renderer binary");

    const json = runCli(["status", "--json"], env);
    expect(json.exitCode).toBe(0);
    const output = decodeJsonObject(json.stdout);
    expect(output["diagnostics"]).toMatchObject([
      {
        code: "min-ticket-unreachable",
      },
      {
        code: "min-ticket-open-positions",
      },
    ]);
  });

  it("shows current-wallet candidate, operation, settlement, and active pause state in JSON", async () => {
    // Given
    testDirectory = mkdtempSync(join(tmpdir(), "prism-cli-autonomous-status-"));
    const dbPath = join(testDirectory, "prism.db");
    const walletKeypair = Keypair.generate();
    const wallet = walletKeypair.publicKey.toBase58();
    const agentInstanceId = "operator-test";
    await seedAutonomousState(dbPath, wallet, agentInstanceId);

    // When
    const result = runCli(["status", "--json"], {
      SQLITE_DB_PATH: dbPath,
      AGENT_INSTANCE_ID: agentInstanceId,
      WALLET_PRIVATE_KEY: bs58.encode(walletKeypair.secretKey),
    });

    // Then
    expect(result.exitCode).toBe(0);
    const output = decodeJsonObject(result.stdout);
    expect(output["autonomous"]).toMatchObject({
      walletAddress: wallet,
      agentInstanceId,
      candidates: [{ id: "candidate-1", state: "eligible" }],
      operations: [{ id: "operation-1", status: "prepared" }],
      settlements: [
        { id: "settlement-1", status: "retryable" },
        {
          id: "settlement-2",
          status: "terminal",
          tokenMint: "mint-2",
          amountAtomic: "15413",
          confirmedOutputAtomic: null,
          error: "Jupiter quote failed: 429",
        },
      ],
      safetyPause: { active: true, reason: "settlement_overdue" },
    });
  });

  // Spawns two real CLI subprocesses (resume + status), each booting the
  // Effect layer and SQLite. Under the full 161-file suite this exceeds the
  // 30s default on a loaded machine, so it carries its own budget.
  it(
    "marks the current wallet's active safety pause resolved without live execution",
    { timeout: 120_000 },
    async () => {
      // Given
      testDirectory = mkdtempSync(join(tmpdir(), "prism-cli-autonomous-resume-"));
      const dbPath = join(testDirectory, "prism.db");
      const walletKeypair = Keypair.generate();
      const wallet = walletKeypair.publicKey.toBase58();
      const agentInstanceId = "operator-test";
      await seedAutonomousState(dbPath, wallet, agentInstanceId);
      const environment = {
        SQLITE_DB_PATH: dbPath,
        AGENT_INSTANCE_ID: agentInstanceId,
        WALLET_PRIVATE_KEY: bs58.encode(walletKeypair.secretKey),
      };

      // When
      const resume = runCli(["resume"], environment);
      const status = runCli(["status", "--json"], environment);

      // Then
      expect(resume.exitCode).toBe(0);
      const output = decodeJsonObject(status.stdout);
      expect(output["autonomous"]).toMatchObject({ safetyPause: { active: false } });
    },
  );

  it(
    "resume --pnl-halt records the override baseline; plain resume does not",
    { timeout: 120_000 },
    async () => {
      // Given
      testDirectory = mkdtempSync(join(tmpdir(), "prism-cli-autonomous-pnl-halt-"));
      const dbPath = join(testDirectory, "prism.db");
      const walletKeypair = Keypair.generate();
      const wallet = walletKeypair.publicKey.toBase58();
      const agentInstanceId = "operator-test";
      await seedAutonomousState(dbPath, wallet, agentInstanceId);
      const environment = {
        SQLITE_DB_PATH: dbPath,
        AGENT_INSTANCE_ID: agentInstanceId,
        WALLET_PRIVATE_KEY: bs58.encode(walletKeypair.secretKey),
      };
      const readOverride = () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const db = yield* DbService;
            return yield* db.getMetadata(REALIZED_PNL_HALT_OVERRIDE_METADATA_KEY);
          }).pipe(Effect.provide(DbLive(dbPath))),
        );

      // When: plain resume first (legacy behavior), then the flagged form.
      const plain = runCli(["resume"], environment);
      const overrideAfterPlain = await readOverride();
      const before = Date.now();
      const flagged = runCli(["resume", "--pnl-halt"], environment);
      const overrideAfterFlag = await readOverride();

      // Then
      expect(plain.exitCode).toBe(0);
      expect(overrideAfterPlain).toBeNull();
      expect(flagged.exitCode).toBe(0);
      const text = decode(flagged.stdout);
      expect(text).toContain("Realized-PnL halt override recorded at");
      expect(text).toContain("no known realized closes in the last 100");
      expect(Number(overrideAfterFlag)).toBeGreaterThanOrEqual(before);
    },
  );
});
