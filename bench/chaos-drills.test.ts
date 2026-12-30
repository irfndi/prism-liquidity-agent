/**
 * End-to-end SIGKILL crash-recovery chaos drills (Issue #895).
 *
 * Each scenario spawns a real worker process running the production scan
 * program against a file-backed SQLite DB + deterministic recorded chain
 * receipts, kills it with SIGKILL at a durable phase boundary, restarts a
 * fresh process against the same DB/chain, and verifies:
 *  - zero double-broadcast (recorded chain broadcast log),
 *  - zero orphaned on-chain positions / phantom open rows,
 *  - ledger convergence + `prism audit-pnl --json` zero drift,
 *  - a deterministic, repeatable artifact under `bench/tmp-chaos/`.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AdapterService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { sendAndConfirmWithRebroadcast } from "../engine/tx-landing.js";
import { defaultAppConfig } from "./helpers.js";
import {
  CHAOS_ENTRY_SIZE_USD,
  CHAOS_FULL_AMOUNT_ATOMIC,
  CHAOS_POOL,
  CHAOS_POSITION_PK,
  CHAOS_TOKEN_Y,
  initialChainState,
  readChainState,
} from "./chaos/chain.js";
import {
  broadcastCounts,
  chainWithOpenPosition,
  chainWithPendingFees,
  chainWithPendingSettlement,
  chainWithPriorExitBroadcast,
  duplicateBroadcastSignatures,
  readArtifactFile,
  readDbSnapshot,
  runAuditPnlCli,
  runCrashWorker,
  runWorkerProcess,
  seedClosedPositionWithPendingSettlement,
  seedOpenPosition,
  seedPendingClosePosition,
  writeChaosArtifact,
  writeInitialChain,
  type ChaosArtifactScenario,
} from "./chaos/harness.js";

const ARTIFACT_DIR = join(process.cwd(), "bench", "tmp-chaos");
const ARTIFACT_PATH = join(ARTIFACT_DIR, "chaos-report.json");
const scenarios: ChaosArtifactScenario[] = [];

interface ChaosWorkspace {
  readonly dir: string;
  readonly dbPath: string;
  readonly chainPath: string;
  readonly logsDir: string;
  readonly readyPath: string;
  readonly cleanup: () => void;
}

function makeWorkspace(): ChaosWorkspace {
  const dir = mkdtempSync(join(tmpdir(), "prism-chaos-"));
  return {
    dir,
    dbPath: join(dir, "prism.db"),
    chainPath: join(dir, "chain.json"),
    logsDir: join(dir, "logs"),
    readyPath: join(dir, "ready.json"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function auditSummary(dbPath: string) {
  const audit = runAuditPnlCli(dbPath);
  return {
    exitCode: audit.exitCode,
    closedCount: audit.closedCount,
    drift: audit.drift,
    unpriced: audit.unpriced,
    rentUnaccounted: audit.rentUnaccounted,
  };
}

function adapterLayer(overrides: Parameters<typeof defaultAppConfig>[0] = {}) {
  const config = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      solanaRpcUrl: "https://primary.example.com",
      solanaRpcFallbackUrl: "https://fallback.example.com",
      rpcMinIntervalMs: 0,
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      ...overrides,
    }),
  );
  const audit = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: All layer dependencies are supplied in the merge below.
  return Layer.provide(
    AdapterLive,
    Layer.merge(config, Layer.merge(audit, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function standardMintHeader(): Buffer {
  const data = Buffer.alloc(82);
  data.writeUInt32LE(0, 0);
  data.writeUInt32LE(0, 46);
  data.writeUInt8(9, 44);
  data.writeUInt8(1, 45);
  return data;
}

function mintHeaderResponse() {
  return [
    {
      data: standardMintHeader(),
      executable: false,
      lamports: 1,
      owner: TOKEN_PROGRAM_ID,
      rentEpoch: 0,
    },
  ];
}

function assertStaleBlockhashReplaced(chainAfter: ReturnType<typeof readChainState>): void {
  const staleEnvelope = chainAfter.faultLog?.find((entry) => entry.kind === "stale-blockhash");
  const exitBroadcast = chainAfter.broadcasts.find((broadcast) => broadcast.kind === "exit");
  expect(staleEnvelope?.blockhash).toBe("stale-blockhash");
  expect(exitBroadcast?.detail?.recentBlockhash).toMatch(/^fresh-blockhash-/);
  expect(exitBroadcast?.detail?.recentBlockhash).not.toBe(staleEnvelope?.blockhash);
}

/** Production RPC pool: a primary 429 rotates to the fallback leg immediately. */
async function assertRpcPoolFailsOverOn429(): Promise<void> {
  const endpoints: string[] = [];
  vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(function (
    this: Connection,
  ) {
    endpoints.push(this.rpcEndpoint);
    if (this.rpcEndpoint.includes("primary.example.com")) {
      return Promise.reject(Object.assign(new Error("429 rate limit"), { code: 429 }));
    }
    return Promise.resolve(mintHeaderResponse());
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const adapter = yield* AdapterService;
      yield* adapter.getMintAuthorities(Keypair.generate().publicKey.toBase58());
    }).pipe(Effect.provide(adapterLayer())),
  );
  expect(endpoints).toEqual(["https://primary.example.com", "https://fallback.example.com"]);
}

/** Production tx-landing: a 429 send refuses the dedicated leg and fails over once. */
async function assertLandingFailsOverOn429(): Promise<void> {
  const sends: string[] = [];
  const outcome = await sendAndConfirmWithRebroadcast({
    serialized: new Uint8Array([1, 2, 3]),
    signature: "exit-landing-sig",
    sendPort: {
      send: async () => {
        sends.push("send-port");
        throw Object.assign(new Error("HTTP 429 Too Many Requests"), { code: 429 });
      },
      signatureStatus: async () => null,
    },
    readPort: {
      send: async () => {
        sends.push("read-port");
        return "exit-landing-sig";
      },
      signatureStatus: async () => ({
        slot: 1,
        confirmations: 1,
        err: null,
        confirmationStatus: "confirmed",
      }),
      blockHeight: async () => 1,
      transaction: async () => null,
    },
    nowMs: () => 0,
    sleep: async () => {},
    maxWaitMs: 1_000,
    pollIntervalMs: 0,
    rebroadcastIntervalMs: 2_000,
  });
  expect(outcome.status).toBe("landed");
  expect(sends).toEqual(["send-port", "read-port"]);
}

/** Production tx-landing: a proven stale-blockhash expiry stops rebroadcasting. */
async function assertStaleBlockhashExpiryProvesNoExecution(): Promise<void> {
  const sends: string[] = [];
  let clock = 0;
  const outcome = await sendAndConfirmWithRebroadcast({
    serialized: new Uint8Array([1]),
    signature: "stale-landing-sig",
    sendPort: {
      send: async () => {
        sends.push("send-port");
        return "stale-landing-sig";
      },
      signatureStatus: async () => null,
    },
    readPort: {
      send: async () => {
        throw new Error("unexpected read-pool send after expiry");
      },
      signatureStatus: async () => null,
      blockHeight: async () => 500,
      transaction: async () => null,
    },
    lastValidBlockHeight: 400,
    nowMs: () => clock,
    sleep: async () => {
      clock += 10;
    },
    maxWaitMs: 1_000,
    pollIntervalMs: 0,
    rebroadcastIntervalMs: 5,
  });
  expect(outcome.status).toBe("expired");
  expect(sends).toHaveLength(1);
}

/** Production close-verification probe: primary failure rotates to fallback absence. */
async function assertCloseVerificationFailsOverOnPrimaryError(): Promise<void> {
  const endpoints: string[] = [];
  vi.spyOn(Connection.prototype, "getAccountInfo").mockImplementation(function (this: Connection) {
    endpoints.push(this.rpcEndpoint);
    if (this.rpcEndpoint.includes("primary.example.com")) {
      return Promise.reject(
        Object.assign(new Error("primary split-brain read failed"), { code: 429 }),
      );
    }
    return Promise.resolve(null);
  });
  const positionPubKey = Keypair.generate().publicKey.toBase58();
  const exists = await Effect.runPromise(
    Effect.gen(function* () {
      const adapter = yield* AdapterService;
      return yield* adapter.getPositionAccountExists!(positionPubKey);
    }).pipe(Effect.provide(adapterLayer())),
  );
  expect(exists).toBe(false);
  expect(endpoints).toEqual(["https://primary.example.com", "https://fallback.example.com"]);
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  const artifact = {
    kind: "prism-chaos-drill-report" as const,
    version: 1 as const,
    scenarios,
  };
  const path = writeChaosArtifact(artifact);
  const firstWrite = readFileSync(path, "utf8");
  // Repeatability: a second write of the normalized report is byte-identical
  // (no timestamps, random ids or wall-clock fields).
  writeChaosArtifact(artifact);
  expect(readFileSync(path, "utf8")).toBe(firstWrite);
  const written = readArtifactFile(ARTIFACT_PATH);
  expect(written.scenarios).toHaveLength(8);
  expect(written.scenarios.map((scenario) => scenario.name)).toEqual([
    "mid-enter-pending-verification",
    "mid-exit-close-pending-verification",
    "mid-partial-settlement-chunk",
    "mid-fee-claim",
    "rpc-429-storm-failover-mid-exit",
    "stale-blockhash-reconciliation",
    "split-brain-close-verification",
    "priority-fee-spike-active-bin-drop",
  ]);
});

describe("SIGKILL crash-recovery chaos drills", () => {
  it("mid-ENTER pending verification → restart adopts the on-chain position without re-broadcast", async () => {
    const ws = makeWorkspace();
    try {
      const chain = initialChainState();
      chain.positionValuesUsd = { [CHAOS_POSITION_PK]: CHAOS_ENTRY_SIZE_USD };
      writeInitialChain(ws.chainPath, chain);
      const killed = await runCrashWorker({
        scenario: "enter",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 1,
        logsDir: ws.logsDir,
        chaosPhase: "enter-pending",
        readyPath: ws.readyPath,
      });
      expect(killed.killedBy).toBe("SIGKILL");

      const afterCrash = readDbSnapshot(ws.dbPath);
      expect(afterCrash.positions).toHaveLength(0);
      expect(afterCrash.pendingEnterContexts).toHaveLength(1);
      expect(afterCrash.operations.map((op) => op.status)).toEqual(["submitted"]);
      const chainAfterCrash = readChainState(ws.chainPath);
      expect(chainAfterCrash.positions).toHaveLength(1);
      expect(broadcastCounts(ws.chainPath)).toEqual({ entry: 1 });

      await runWorkerProcess({
        scenario: "enter",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 1,
        clockOffsetMs: 60_000,
        logsDir: ws.logsDir,
      });

      const after = readDbSnapshot(ws.dbPath);
      const chainAfter = readChainState(ws.chainPath);
      expect(after.positions).toHaveLength(1);
      const opened = after.positions[0]!;
      expect(opened.positionId).toBe(CHAOS_POSITION_PK);
      expect(opened.poolAddress).toBe(CHAOS_POOL);
      expect(opened.depositedUsd).toBeCloseTo(CHAOS_ENTRY_SIZE_USD, 6);
      expect(opened.closedAt).toBeNull();
      expect(opened.closePendingVerificationAt).toBeNull();
      expect(after.pendingEnterContexts).toHaveLength(0);
      expect(after.operations).toHaveLength(1);
      expect(after.operations[0]?.status).toBe("submitted");
      expect(chainAfter.positions).toHaveLength(1);
      expect(broadcastCounts(ws.chainPath)).toEqual({ entry: 1 });
      expect(duplicateBroadcastSignatures(ws.chainPath)).toBe(0);

      const audit = auditSummary(ws.dbPath);
      expect(audit).toMatchObject({
        exitCode: 0,
        closedCount: 0,
        drift: 0,
        unpriced: 0,
        rentUnaccounted: 0,
      });
      scenarios.push({
        name: "mid-enter-pending-verification",
        phase: "enter-pending",
        killedBy: killed.killedBy ?? "none",
        broadcasts: broadcastCounts(ws.chainPath),
        duplicateBroadcastSignatures: duplicateBroadcastSignatures(ws.chainPath),
        chainPositions: chainAfter.positions.length,
        openPositions: after.positions.filter((p) => p.closedAt === null).length,
        closedPositions: after.positions.filter((p) => p.closedAt !== null).length,
        pendingCloseRows: after.positions.filter((p) => p.closePendingVerificationAt !== null)
          .length,
        pendingEnterContexts: after.pendingEnterContexts.length,
        auditPnl: audit,
        converged: true,
      });
    } finally {
      ws.cleanup();
    }
  }, 60_000);

  it("mid-EXIT close pending verification → restart resolves the absent chain position honestly", async () => {
    const ws = makeWorkspace();
    try {
      writeInitialChain(ws.chainPath, chainWithOpenPosition({ markUsd: 6, pendingFeesUsd: 0 }));
      await seedOpenPosition(ws.dbPath, { markUsd: 6 });
      const killed = await runCrashWorker({
        scenario: "exit",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 1,
        logsDir: ws.logsDir,
        chaosPhase: "exit-pending",
        readyPath: ws.readyPath,
      });
      expect(killed.killedBy).toBe("SIGKILL");

      const afterCrash = readDbSnapshot(ws.dbPath);
      expect(afterCrash.positions).toHaveLength(1);
      expect(afterCrash.positions[0]?.closePendingVerificationAt).not.toBeNull();
      expect(afterCrash.positions[0]?.closedAt).toBeNull();
      expect(readChainState(ws.chainPath).positions).toHaveLength(0);
      expect(broadcastCounts(ws.chainPath)).toEqual({ exit: 1 });

      await runWorkerProcess({
        scenario: "exit",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 1,
        clockOffsetMs: 60_000,
        emptyWatchlist: true,
        logsDir: ws.logsDir,
      });

      const after = readDbSnapshot(ws.dbPath);
      const chainAfter = readChainState(ws.chainPath);
      expect(chainAfter.positions).toHaveLength(0);
      expect(after.positions).toHaveLength(1);
      const closed = after.positions[0]!;
      expect(closed.positionId).toBe(CHAOS_POSITION_PK);
      expect(closed.closedAt).not.toBeNull();
      expect(closed.realizedPnlUsd).toBeNull();
      expect(closed.realizedPnlSol).toBeNull();
      expect(closed.closePendingVerificationAt).toBeNull();
      expect(
        after.events.filter(
          (event) => event.event === "EXIT_ATTEMPT" && event.positionId === CHAOS_POSITION_PK,
        ),
      ).toHaveLength(1);
      expect(broadcastCounts(ws.chainPath)).toEqual({ exit: 1 });
      expect(duplicateBroadcastSignatures(ws.chainPath)).toBe(0);

      const audit = auditSummary(ws.dbPath);
      expect(audit).toMatchObject({
        exitCode: 0,
        closedCount: 1,
        drift: 0,
        unpriced: 1,
        rentUnaccounted: 0,
      });
      scenarios.push({
        name: "mid-exit-close-pending-verification",
        phase: "exit-pending",
        killedBy: killed.killedBy ?? "none",
        broadcasts: broadcastCounts(ws.chainPath),
        duplicateBroadcastSignatures: duplicateBroadcastSignatures(ws.chainPath),
        chainPositions: chainAfter.positions.length,
        openPositions: after.positions.filter((p) => p.closedAt === null).length,
        closedPositions: after.positions.filter((p) => p.closedAt !== null).length,
        pendingCloseRows: after.positions.filter((p) => p.closePendingVerificationAt !== null)
          .length,
        pendingEnterContexts: after.pendingEnterContexts.length,
        auditPnl: audit,
        converged: true,
      });
    } finally {
      ws.cleanup();
    }
  }, 60_000);

  it("mid-partial-settlement chunk → restart resolves the broadcast chunk and sells the queued remainder once", async () => {
    const ws = makeWorkspace();
    try {
      writeInitialChain(ws.chainPath, chainWithPendingSettlement());
      await seedClosedPositionWithPendingSettlement(ws.dbPath);
      const killed = await runCrashWorker({
        scenario: "settlement",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 1,
        logsDir: ws.logsDir,
        chaosPhase: "settlement-chunk",
        readyPath: ws.readyPath,
      });
      expect(killed.killedBy).toBe("SIGKILL");

      const afterCrash = readDbSnapshot(ws.dbPath);
      expect(afterCrash.jobs).toHaveLength(2);
      expect(afterCrash.jobs.some((job) => job.status === "submitted")).toBe(true);
      expect(afterCrash.jobs.some((job) => job.status === "pending")).toBe(true);
      const chainAfterCrash = readChainState(ws.chainPath);
      expect(chainAfterCrash.tokenBalances[CHAOS_TOKEN_Y]).toBe(
        (CHAOS_FULL_AMOUNT_ATOMIC / 2n).toString(),
      );
      expect(broadcastCounts(ws.chainPath)).toEqual({ "settlement-swap": 1 });

      await runWorkerProcess({
        scenario: "settlement",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 1,
        // The crashed worker's settlement claim lease is 5 minutes; a real
        // restart reclaims the job after lease expiry.
        clockOffsetMs: 600_000,
        emptyWatchlist: true,
        logsDir: ws.logsDir,
      });

      const after = readDbSnapshot(ws.dbPath);
      const chainAfter = readChainState(ws.chainPath);
      expect(after.jobs).toHaveLength(2);
      for (const job of after.jobs) {
        expect(job.status).toBe("confirmed");
        expect(job.finalizedAt).not.toBeNull();
        expect(job.outputUsd).not.toBeNull();
        expect(job.executionCostUsd).not.toBeNull();
      }
      const signatures = after.jobs.map((job) => job.txSignature);
      expect(signatures.every((signature) => signature !== null)).toBe(true);
      expect(new Set(signatures).size).toBe(2);
      expect(broadcastCounts(ws.chainPath)).toEqual({ "settlement-swap": 2 });
      expect(duplicateBroadcastSignatures(ws.chainPath)).toBe(0);
      expect(chainAfter.tokenBalances[CHAOS_TOKEN_Y]).toBe("0");
      expect(chainAfter.positions).toHaveLength(0);

      const position = after.positions.find((p) => p.positionId === CHAOS_POSITION_PK)!;
      expect(position.closedAt).not.toBeNull();
      expect(position.realizedPnlUsd).not.toBeNull();
      expect(position.closePendingVerificationAt).toBeNull();
      expect(position.settlementDirectLegProceedsUsd).toBe(5);
      const exitEvents = after.events.filter(
        (event) => event.event === "EXIT" && event.positionId === CHAOS_POSITION_PK,
      );
      expect(exitEvents).toHaveLength(1);
      expect(after.jobs.reduce((sum, job) => sum + (job.outputUsd ?? 0), 0)).toBeCloseTo(9.8, 2);
      expect(after.jobs.every((job) => job.realizedPnlUsd === position.realizedPnlUsd)).toBe(true);

      const audit = auditSummary(ws.dbPath);
      expect(audit).toMatchObject({
        exitCode: 0,
        closedCount: 1,
        drift: 0,
        unpriced: 0,
        rentUnaccounted: 0,
      });
      expect(audit.drift).toBe(0);
      scenarios.push({
        name: "mid-partial-settlement-chunk",
        phase: "settlement-chunk",
        killedBy: killed.killedBy ?? "none",
        broadcasts: broadcastCounts(ws.chainPath),
        duplicateBroadcastSignatures: duplicateBroadcastSignatures(ws.chainPath),
        chainPositions: chainAfter.positions.length,
        openPositions: after.positions.filter((p) => p.closedAt === null).length,
        closedPositions: after.positions.filter((p) => p.closedAt !== null).length,
        pendingCloseRows: after.positions.filter((p) => p.closePendingVerificationAt !== null)
          .length,
        pendingEnterContexts: after.pendingEnterContexts.length,
        auditPnl: audit,
        converged: true,
      });
    } finally {
      ws.cleanup();
    }
  }, 60_000);

  it("mid-fee-claim after booking → restart never re-broadcasts or double-books the claim", async () => {
    const ws = makeWorkspace();
    try {
      writeInitialChain(ws.chainPath, chainWithPendingFees(5));
      await seedOpenPosition(ws.dbPath, { markUsd: CHAOS_ENTRY_SIZE_USD });
      const killed = await runCrashWorker({
        scenario: "claim",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 2,
        logsDir: ws.logsDir,
        chaosPhase: "fee-claim",
        readyPath: ws.readyPath,
      });
      expect(killed.killedBy).toBe("SIGKILL");

      const afterCrash = readDbSnapshot(ws.dbPath);
      expect(afterCrash.positions).toHaveLength(1);
      expect(afterCrash.positions[0]?.cumulativeFeesClaimedUsd).toBeCloseTo(5, 6);
      expect(afterCrash.feeClaimCount).toBe(1);
      expect(afterCrash.events.filter((event) => event.event === "CLAIM")).toHaveLength(1);
      expect(readChainState(ws.chainPath).pendingFees[CHAOS_POSITION_PK]?.pendingUsd).toBe(0);
      expect(broadcastCounts(ws.chainPath)).toEqual({ claim: 1 });

      await runWorkerProcess({
        scenario: "claim",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 2,
        clockOffsetMs: 60_000,
        logsDir: ws.logsDir,
      });

      const after = readDbSnapshot(ws.dbPath);
      const chainAfter = readChainState(ws.chainPath);
      expect(after.positions).toHaveLength(1);
      expect(after.positions[0]?.cumulativeFeesClaimedUsd).toBeCloseTo(5, 6);
      expect(after.positions[0]?.closePendingVerificationAt).toBeNull();
      expect(after.feeClaimCount).toBe(1);
      expect(after.events.filter((event) => event.event === "CLAIM")).toHaveLength(1);
      expect(chainAfter.positions).toHaveLength(1);
      expect(broadcastCounts(ws.chainPath)).toEqual({ claim: 1 });
      expect(duplicateBroadcastSignatures(ws.chainPath)).toBe(0);

      const audit = auditSummary(ws.dbPath);
      expect(audit).toMatchObject({
        exitCode: 0,
        closedCount: 0,
        drift: 0,
        unpriced: 0,
        rentUnaccounted: 0,
      });
      scenarios.push({
        name: "mid-fee-claim",
        phase: "fee-claim",
        killedBy: killed.killedBy ?? "none",
        broadcasts: broadcastCounts(ws.chainPath),
        duplicateBroadcastSignatures: duplicateBroadcastSignatures(ws.chainPath),
        chainPositions: chainAfter.positions.length,
        openPositions: after.positions.filter((p) => p.closedAt === null).length,
        closedPositions: after.positions.filter((p) => p.closedAt !== null).length,
        pendingCloseRows: after.positions.filter((p) => p.closePendingVerificationAt !== null)
          .length,
        pendingEnterContexts: after.pendingEnterContexts.length,
        auditPnl: audit,
        converged: true,
      });
    } finally {
      ws.cleanup();
    }
  }, 60_000);
});

describe("deterministic fault-injection drills", () => {
  it("RPC 429 storm + failover mid-EXIT → one exit broadcast and zero audit drift", async () => {
    const ws = makeWorkspace();
    try {
      const chain = chainWithOpenPosition({ markUsd: 6, pendingFeesUsd: 0 });
      chain.faults = { exitFailures: ["rpc-429", "rpc-429"] };
      writeInitialChain(ws.chainPath, chain);
      await seedOpenPosition(ws.dbPath, { markUsd: 6 });
      await assertRpcPoolFailsOverOn429();
      await assertLandingFailsOverOn429();

      await runWorkerProcess({
        scenario: "exit",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 4,
        logsDir: ws.logsDir,
      });

      const chainAfter = readChainState(ws.chainPath);
      expect(chainAfter.faultLog?.map((entry) => entry.kind)).toEqual(["rpc-429", "rpc-429"]);
      expect(chainAfter.positions).toHaveLength(0);
      expect(broadcastCounts(ws.chainPath)).toEqual({ exit: 1 });
      expect(duplicateBroadcastSignatures(ws.chainPath)).toBe(0);

      const after = readDbSnapshot(ws.dbPath);
      expect(after.positions).toHaveLength(1);
      expect(after.positions[0]?.closedAt).not.toBeNull();
      expect(after.positions[0]?.closePendingVerificationAt).toBeNull();

      const audit = auditSummary(ws.dbPath);
      expect(audit).toMatchObject({
        exitCode: 0,
        closedCount: 1,
        drift: 0,
        rentUnaccounted: 0,
      });
      scenarios.push({
        name: "rpc-429-storm-failover-mid-exit",
        phase: "fault-injection",
        killedBy: "none",
        broadcasts: broadcastCounts(ws.chainPath),
        duplicateBroadcastSignatures: duplicateBroadcastSignatures(ws.chainPath),
        chainPositions: chainAfter.positions.length,
        openPositions: after.positions.filter((p) => p.closedAt === null).length,
        closedPositions: after.positions.filter((p) => p.closedAt !== null).length,
        pendingCloseRows: after.positions.filter((p) => p.closePendingVerificationAt !== null)
          .length,
        pendingEnterContexts: after.pendingEnterContexts.length,
        auditPnl: audit,
        converged: true,
      });
    } finally {
      ws.cleanup();
    }
  }, 60_000);

  it("stale blockhash expiry reconciles → replacement exit broadcast once", async () => {
    const ws = makeWorkspace();
    try {
      const chain = chainWithOpenPosition({ markUsd: 6, pendingFeesUsd: 0 });
      chain.faults = { exitFailures: ["stale-blockhash"] };
      writeInitialChain(ws.chainPath, chain);
      await seedOpenPosition(ws.dbPath, { markUsd: 6 });
      await assertStaleBlockhashExpiryProvesNoExecution();

      await runWorkerProcess({
        scenario: "exit",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 3,
        logsDir: ws.logsDir,
      });

      const chainAfter = readChainState(ws.chainPath);
      assertStaleBlockhashReplaced(chainAfter);
      expect(chainAfter.faultLog?.map((entry) => entry.kind)).toEqual(["stale-blockhash"]);
      expect(chainAfter.positions).toHaveLength(0);
      expect(broadcastCounts(ws.chainPath)).toEqual({ exit: 1 });
      expect(duplicateBroadcastSignatures(ws.chainPath)).toBe(0);

      const after = readDbSnapshot(ws.dbPath);
      expect(after.positions).toHaveLength(1);
      expect(after.positions[0]?.closedAt).not.toBeNull();
      expect(after.positions[0]?.closePendingVerificationAt).toBeNull();

      const audit = auditSummary(ws.dbPath);
      expect(audit).toMatchObject({
        exitCode: 0,
        closedCount: 1,
        drift: 0,
        rentUnaccounted: 0,
      });
      scenarios.push({
        name: "stale-blockhash-reconciliation",
        phase: "fault-injection",
        killedBy: "none",
        broadcasts: broadcastCounts(ws.chainPath),
        duplicateBroadcastSignatures: duplicateBroadcastSignatures(ws.chainPath),
        chainPositions: chainAfter.positions.length,
        openPositions: after.positions.filter((p) => p.closedAt === null).length,
        closedPositions: after.positions.filter((p) => p.closedAt !== null).length,
        pendingCloseRows: after.positions.filter((p) => p.closePendingVerificationAt !== null)
          .length,
        pendingEnterContexts: after.pendingEnterContexts.length,
        auditPnl: audit,
        converged: true,
      });
    } finally {
      ws.cleanup();
    }
  }, 60_000);

  it("split-brain primary/fallback RPC close verification → resolves absent without re-broadcast", async () => {
    const ws = makeWorkspace();
    try {
      const chain = chainWithPriorExitBroadcast();
      chain.faults = {
        walletPositionReadFailures: 10,
        presenceProbes: ["rpc-429", false],
      };
      writeInitialChain(ws.chainPath, chain);
      await seedPendingClosePosition(ws.dbPath);
      await assertCloseVerificationFailsOverOnPrimaryError();

      await runWorkerProcess({
        scenario: "exit",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 4,
        emptyWatchlist: true,
        logsDir: ws.logsDir,
      });

      const chainAfter = readChainState(ws.chainPath);
      expect(chainAfter.faultLog?.map((entry) => entry.kind)).toContain("presence-rpc-429");
      expect(chainAfter.faultLog?.map((entry) => entry.kind)).toContain(
        "wallet-positions-read-failure",
      );
      expect(broadcastCounts(ws.chainPath)).toEqual({ exit: 1 });
      expect(duplicateBroadcastSignatures(ws.chainPath)).toBe(0);

      const after = readDbSnapshot(ws.dbPath);
      expect(after.positions).toHaveLength(1);
      expect(after.positions[0]?.closedAt).not.toBeNull();
      expect(after.positions[0]?.closePendingVerificationAt).toBeNull();
      expect(after.positions[0]?.realizedPnlUsd).toBeNull();

      const audit = auditSummary(ws.dbPath);
      expect(audit).toMatchObject({
        exitCode: 0,
        closedCount: 1,
        drift: 0,
        unpriced: 1,
        rentUnaccounted: 0,
      });
      scenarios.push({
        name: "split-brain-close-verification",
        phase: "fault-injection",
        killedBy: "none",
        broadcasts: broadcastCounts(ws.chainPath),
        duplicateBroadcastSignatures: duplicateBroadcastSignatures(ws.chainPath),
        chainPositions: chainAfter.positions.length,
        openPositions: after.positions.filter((p) => p.closedAt === null).length,
        closedPositions: after.positions.filter((p) => p.closedAt !== null).length,
        pendingCloseRows: after.positions.filter((p) => p.closePendingVerificationAt !== null)
          .length,
        pendingEnterContexts: after.pendingEnterContexts.length,
        auditPnl: audit,
        converged: true,
      });
    } finally {
      ws.cleanup();
    }
  }, 60_000);

  it("priority-fee spike during an active-bin drop → capped exit fee, one broadcast, zero drift", async () => {
    const ws = makeWorkspace();
    try {
      const chain = chainWithOpenPosition({ markUsd: 6, pendingFeesUsd: 0 });
      chain.activeBinId = 4910;
      chain.faults = { priorityFeeMicroLamports: 5_000_000 };
      writeInitialChain(ws.chainPath, chain);
      await seedOpenPosition(ws.dbPath, { markUsd: 6 });

      await runWorkerProcess({
        scenario: "exit",
        dbPath: ws.dbPath,
        chainPath: ws.chainPath,
        cycles: 3,
        logsDir: ws.logsDir,
      });

      const chainAfter = readChainState(ws.chainPath);
      expect(chainAfter.positions).toHaveLength(0);
      expect(broadcastCounts(ws.chainPath)).toEqual({ exit: 1 });
      expect(duplicateBroadcastSignatures(ws.chainPath)).toBe(0);
      const exitBroadcast = chainAfter.broadcasts.find((broadcast) => broadcast.kind === "exit");
      expect(exitBroadcast?.detail?.activeBinId).toBe("4910");
      expect(Number(exitBroadcast?.detail?.priorityFeeSpikeMicroLamports)).toBe(5_000_000);
      const effectivePrice = Number(exitBroadcast?.detail?.priorityFeeMicroLamports);
      expect(effectivePrice).toBeGreaterThan(0);
      expect(effectivePrice).toBeLessThanOrEqual(5_000_000);
      expect((200_000 * effectivePrice) / 1_000_000).toBeLessThanOrEqual(100_000);

      const after = readDbSnapshot(ws.dbPath);
      expect(after.positions).toHaveLength(1);
      expect(after.positions[0]?.closedAt).not.toBeNull();
      expect(after.positions[0]?.closePendingVerificationAt).toBeNull();

      const audit = auditSummary(ws.dbPath);
      expect(audit).toMatchObject({
        exitCode: 0,
        closedCount: 1,
        drift: 0,
        rentUnaccounted: 0,
      });
      scenarios.push({
        name: "priority-fee-spike-active-bin-drop",
        phase: "fault-injection",
        killedBy: "none",
        broadcasts: broadcastCounts(ws.chainPath),
        duplicateBroadcastSignatures: duplicateBroadcastSignatures(ws.chainPath),
        chainPositions: chainAfter.positions.length,
        openPositions: after.positions.filter((p) => p.closedAt === null).length,
        closedPositions: after.positions.filter((p) => p.closedAt !== null).length,
        pendingCloseRows: after.positions.filter((p) => p.closePendingVerificationAt !== null)
          .length,
        pendingEnterContexts: after.pendingEnterContexts.length,
        auditPnl: audit,
        converged: true,
      });
    } finally {
      ws.cleanup();
    }
  }, 60_000);
});
