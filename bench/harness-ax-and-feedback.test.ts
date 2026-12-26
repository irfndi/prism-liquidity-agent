/**
 * W3-AX coverage: unified harness read model, pure `--json` stdout,
 * read-only MCP tools + new tools + sourceAgent/conflict, hardened agent HTTP
 * endpoints, strict feedback redaction + draft URL, TUI last-good-frame
 * preservation, and expanded doctor checks.
 */
import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import { defaultAppConfig, makePosition } from "./helpers.js";
import { readHarnessReadModel } from "../engine/harness-read-model.js";
import { CYCLE_HEALTH_METADATA_KEY, serializeCycleHealth } from "../engine/cycle-health.js";
import { HttpStatusServer } from "../engine/http-status-server.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";
import {
  INITIAL_WATCH_STATE,
  applyWatchResult,
  formatWatchDashboard,
  parseWatchStatus,
} from "../cli/watch.js";
import {
  checkDirectory,
  checkEntryCapConfig,
  checkFilePermissions,
  checkSqliteIntegrity,
  checkStaleLockfile,
  checkTxHistoryRpcConfig,
  findUnknownProcessEnvKeys,
} from "../cli/doctor.js";
import {
  buildGithubFeedbackReport,
  collectFeedbackDiagnostics,
  sanitizeFeedbackText,
  submitGithubIssueWithFallback,
} from "../engine/github-feedback.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const POOL_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const POOL_B = "So11111111111111111111111111111111111111112";
const POOL_C = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const POOL_D = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo";
const POOL_NEW = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const NOW = Date.now();

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { readonly [key: string]: JsonValue };
type JsonRecord = { readonly [key: string]: JsonValue };

function isJsonRecord(value: JsonValue): value is JsonRecord {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function withDb<A>(dbPath: string, fn: (db: DbApi) => Effect.Effect<A, Error>): Promise<A> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      return yield* fn(db);
    }).pipe(Effect.provide(DbLive(dbPath))),
  );
}

function proposalRow(input: {
  readonly proposalId: string;
  readonly poolAddress: string;
  readonly sourceAgent?: string;
  readonly proposedAt: number;
  readonly expiresAt: number;
}) {
  const base = {
    proposalId: input.proposalId,
    source: "mcp" as const,
    action: "ENTER" as const,
    poolAddress: input.poolAddress,
    confidence: 0.8,
    positionSizeUsd: 25,
    reasoning: "bench seed",
    proposedAt: input.proposedAt,
    expiresAt: input.expiresAt,
    status: "pending" as const,
  };
  return input.sourceAgent !== undefined ? { ...base, sourceAgent: input.sourceAgent } : base;
}

function auditRow(id: string, poolAddress: string, action: string, timestamp: number) {
  return {
    id,
    timestamp,
    cycleId: "cycle-seed",
    poolAddress,
    action,
    confidence: 0.8,
    reasoning: `${action} seed`,
    metricsJson: null,
    riskResultJson: JSON.stringify({ approved: true, reason: "ok" }),
    executed: true,
    paperTrading: true,
    txSignature: null,
    error: null,
    ruleIdsJson: JSON.stringify(["seed-rule"]),
    policyVersion: "test",
    positionId: null,
  };
}

async function seedCoreData(dbPath: string, staleHeartbeat: boolean): Promise<void> {
  await withDb(dbPath, (db) =>
    Effect.gen(function* () {
      yield* db.savePosition(
        makePosition({
          positionId: "active-paper",
          poolAddress: POOL_A,
          depositedUsd: 100,
          currentValueUsd: 110,
          cumulativeFeesClaimedUsd: 5,
          timestamp: NOW - 3_600_000,
        }),
      );
      yield* db.savePosition(
        makePosition({
          positionId: "pending-paper",
          poolAddress: POOL_B,
          depositedUsd: 200,
          currentValueUsd: 180,
          timestamp: NOW - 7_200_000,
        }),
      );
      yield* db.markClosePendingVerification("pending-paper", NOW - 1_000);
      yield* db.savePosition(
        makePosition({
          positionId: "closed-paper",
          poolAddress: POOL_C,
          depositedUsd: 100,
          currentValueUsd: 0,
          cumulativeFeesClaimedUsd: 0,
          closedAt: NOW - 60_000,
          realizedPnlUsd: 42.5,
        }),
      );
      yield* db.saveSafetyPause({
        walletAddress: "paper",
        agentInstanceId: "primary",
        reason: "daily_drawdown",
        triggeredAt: NOW - 5_000,
        resolvedAt: null,
      });
      yield* db.saveSettlementJob({
        id: "settle-1",
        walletAddress: "paper",
        agentInstanceId: "primary",
        positionId: "closed-paper",
        poolAddress: POOL_C,
        tokenMint: POOL_A,
        amountAtomic: "1000",
        destinationAsset: "SOL",
        status: "retryable",
        attempts: 1,
        nextRetryAt: null,
        txSignature: null,
        confirmedOutputAtomic: null,
        outputUsd: null,
        executionCostUsd: null,
        finalizedAt: null,
        realizedPnlUsd: null,
        expiresAt: NOW + 3_600_000,
        error: null,
        createdAt: NOW - 1_000,
        updatedAt: NOW - 1_000,
      });
      yield* db.setMetadata(
        CYCLE_HEALTH_METADATA_KEY,
        serializeCycleHealth({
          timestamp: staleHeartbeat ? NOW - 3_600_000 : NOW,
          budgetSkipped: 3,
          rpc429s: 7,
          scanCount: 12,
          walletBalanceUsd: 500,
          solPriceUsd: 150,
        }),
      );
      yield* db.insertProposal(
        proposalRow({
          proposalId: "p-active",
          poolAddress: POOL_A,
          sourceAgent: "opencode",
          proposedAt: NOW,
          expiresAt: NOW + 1_800_000,
        }),
        50,
        NOW,
      );
      yield* db.insertProposal(
        proposalRow({
          proposalId: "p-expired",
          poolAddress: POOL_B,
          sourceAgent: "hermes",
          proposedAt: NOW - 3_600_000,
          expiresAt: NOW - 1_000,
        }),
        50,
        NOW,
      );
      yield* db.saveAudit(auditRow("audit-exit-a", POOL_A, "EXIT", NOW - 4_000));
      yield* db.saveAudit(auditRow("audit-hold-a", POOL_A, "HOLD", NOW - 3_000));
      yield* db.saveAudit(auditRow("audit-exit-b", POOL_B, "EXIT", NOW - 2_000));
    }),
  );
}

function isolatedEnv(home: string, overrides: Readonly<Record<string, string>> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    // Subprocess fixtures assume paper mode regardless of the developer's
    // shell; a caller that wants live mode still overrides it below.
    PAPER_TRADING: "true",
    PRISM_INSTALL_DIR: path.join(home, "install"),
    PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
    PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
    PRISM_LOGS_DIR: path.join(home, ".local", "share", "prism", "logs"),
    SQLITE_DB_PATH: path.join(home, "prism.db"),
    AGENT_PROPOSAL_MODE: "supervised",
    ...overrides,
  })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function runCliText(env: Record<string, string>, args: ReadonlyArray<string>) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
  };
}

function parseJsonObject(text: string): JsonRecord {
  // SAFETY: tests parse our own CLI JSON stdout; isJsonRecord validates the object shape.
  const parsed = JSON.parse(text) as JsonValue;
  if (!isJsonRecord(parsed)) throw new Error("expected a JSON object");
  return parsed;
}

function recordOf(value: JsonValue | undefined): JsonRecord {
  if (value === undefined || !isJsonRecord(value)) throw new Error("expected record");
  return value;
}

function arrayOf(value: JsonValue | undefined): ReadonlyArray<JsonValue> {
  if (!Array.isArray(value)) throw new Error("expected array");
  return value;
}

function stringOf(value: JsonValue | undefined): string {
  if (Object.prototype.toString.call(value) !== "[object String]") {
    throw new Error("expected string");
  }
  // SAFETY: the [object String] tag check above establishes a string primitive.
  return value as string;
}

function mockSnapshot(): PrismStateSnapshot {
  return {
    programStartTime: Date.now(),
    scanCount: 0,
    lastCycleAt: null,
    portfolio: {
      totalValueUsd: 0,
      unrealizedPnlUsd: 0,
      realizedPnlUsd: 0,
      openPositions: 0,
      maxPositions: 3,
      walletBalanceUsd: 0,
    },
    positions: [],
    recentDecisions: [],
    agentPolicy: {
      mode: "supervised",
      proposalsQueued: 0,
      lastProposalAt: null,
      hardCaps: {
        maxPositionSizePct: 0.4,
        maxRebalanceRangeBins: 50,
        minProposalConfidence: 0.65,
        proposalStaleMs: 1_800_000,
      },
    },
    pendingProposals: [],
  };
}

describe("unified harness read model", () => {
  it("projects pending closes, realized PnL, safety pause, active proposals, settlements, stale heartbeat without writes", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-read-model-"));
    const dbPath = path.join(home, "prism.db");
    await seedCoreData(dbPath, true);
    const config = defaultAppConfig({ agentInstanceId: "primary", paperTrading: true });
    const model = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* readHarnessReadModel({
          db,
          config,
          dbPath,
          now: NOW,
          decisionLimit: 10,
        });
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    expect(model.instanceId.startsWith("paper:primary:")).toBe(true);
    expect(model.paperTrading).toBe(true);
    expect(model.positions).toHaveLength(2);
    expect(model.positions.find((p) => p.positionId === "pending-paper")?.pendingClose).toBe(true);
    expect(model.realizedPnlUsd).toBe(42.5);
    expect(model.portfolio.realizedPnlUsd).toBe(42.5);
    expect(model.netIfClosedUsd).toBe(model.realizedPnlUsd + model.portfolio.totalUnrealizedPnlUsd);
    expect(model.safetyPause).toMatchObject({ active: true, reason: "daily_drawdown" });
    expect(model.proposals.pending).toBe(1);
    expect(model.proposals.pendingSummary.map((p) => p.proposalId)).toEqual(["p-active"]);
    expect(model.proposals.pendingSummary[0]?.sourceAgent).toBe("opencode");
    expect(model.settlements).toMatchObject({ pendingCount: 1, totalCount: 1 });
    expect(model.settlements.pendingNotionalUsd).toBeNull();
    expect(model.settlements.pendingUnpricedCount).toBe(1);
    expect(model.lastCycle.stale).toBe(true);
    expect(model.lastCycle).toMatchObject({ budgetSkipped: 3, rpc429s: 7, scanCount: 12 });
    expect(model.diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining(["cycle-stale", "safety-pause-active"]),
    );
    // Read-only: expired pending row must still exist in SQLite after the read.
    const db = new Database(dbPath);
    try {
      const expired = db
        .query<{ proposal_id: string }, []>(
          "SELECT proposal_id FROM proposals WHERE proposal_id = 'p-expired'",
        )
        .get();
      expect(expired?.proposal_id).toBe("p-expired");
    } finally {
      db.close();
    }
  });

  it("prism status --json --offline is pure bounded JSON with logger noise on stderr", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-status-json-"));
    const dbPath = path.join(home, "prism.db");
    await seedCoreData(dbPath, false);
    const env = isolatedEnv(home, {
      SCAN_INTERVAL_MS: "not-a-number",
      WALLET_PRIVATE_KEY: "",
      HELIUS_API_KEY: "",
    });
    const result = runCliText(env, ["status", "--json", "--offline", "--limit", "2"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trimStart().startsWith("{")).toBe(true);
    const payload = parseJsonObject(result.stdout);
    expect(payload["ok"]).toBe(true);
    expect(payload["instanceId"]).toBeTypeOf("string");
    expect(payload["paperTrading"]).toBe(true);
    expect(arrayOf(payload["recentDecisions"])).toHaveLength(2);
    // The projected audit read must preserve the harness decision fields.
    const firstDecision = recordOf(arrayOf(payload["recentDecisions"])[0]);
    expect(firstDecision["paperTrading"]).toBe(true);
    expect(firstDecision["ruleIds"]).toEqual(["seed-rule"]);
    expect(arrayOf(payload["positions"])).toHaveLength(2);
    expect(result.stdout).not.toContain("[WARN ]");
    expect(result.stderr).toContain("Config value overridden");
  });
});

interface McpResponse {
  readonly id?: number;
  readonly result?: {
    readonly tools?: ReadonlyArray<{
      readonly name: string;
      readonly annotations?: { readonly readOnlyHint?: boolean };
    }>;
    readonly content?: ReadonlyArray<{ readonly text?: string }>;
    readonly isError?: boolean;
    readonly structuredContent?: JsonValue;
  };
  readonly error?: { readonly message?: string };
}

interface McpRequestMessage {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: JsonRecord;
}

interface McpClient {
  readonly call: (id: number, method: string, params?: JsonRecord) => Promise<McpResponse>;
  readonly notify: (method: string) => Promise<void>;
  readonly transcript: string[];
  readonly kill: () => Promise<void>;
}

function startMcpClient(env: Record<string, string>): McpClient {
  const proc = Bun.spawn([process.execPath, CLI, "mcp"], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const transcript: string[] = [];
  const queued: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let buffer = "";
  const readerDone = (async () => {
    const reader = proc.stdout.getReader();
    const textDecoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += textDecoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length > 0) {
          transcript.push(line);
          const waiter = waiters.shift();
          if (waiter !== undefined) waiter(line);
          else queued.push(line);
        }
        index = buffer.indexOf("\n");
      }
    }
  })();
  const nextLine = (timeoutMs = 90_000): Promise<string> => {
    const existing = queued.shift();
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("MCP response timeout")), timeoutMs);
      waiters.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
  };
  const write = async (message: McpRequestMessage) => {
    void proc.stdin.write(`${JSON.stringify(message)}\n`);
    await proc.stdin.flush();
  };
  return {
    transcript,
    call: async (id, method, params) => {
      const message: McpRequestMessage = { jsonrpc: "2.0", id, method };
      if (params !== undefined) message.params = params;
      await write(message);
      // SAFETY: responses come from our own prism mcp subprocess; callers assert shapes.
      return JSON.parse(await nextLine()) as McpResponse;
    },
    notify: async (method) => {
      await write({ jsonrpc: "2.0", method });
    },
    kill: async () => {
      proc.kill();
      await readerDone.catch(() => undefined);
    },
  };
}

function toolPayload(response: McpResponse): JsonRecord {
  const text = response.result?.content?.[0]?.text ?? "{}";
  return parseJsonObject(text);
}

async function initMcp(client: McpClient): Promise<void> {
  await client.call(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "harness-ax-test", version: "0" },
  });
  await client.notify("notifications/initialized");
}

async function seedMcpData(dbPath: string): Promise<void> {
  await withDb(dbPath, (db) =>
    Effect.gen(function* () {
      yield* db.insertProposal(
        proposalRow({
          proposalId: "p-approved",
          poolAddress: POOL_D,
          sourceAgent: "hermes",
          proposedAt: NOW,
          expiresAt: NOW + 1_800_000,
        }),
        50,
        NOW,
      );
      yield* db.setProposalStatus("p-approved", "approved");
    }),
  );
  await seedCoreData(dbPath, false);
}

async function exerciseMcpReadTools(client: McpClient, dbPath: string): Promise<void> {
  const listed = await client.call(2, "tools/list");
  const tools = listed.result?.tools ?? [];
  const names = tools.map((tool) => tool.name);
  expect(names).toEqual(
    expect.arrayContaining([
      "prism_status",
      "prism_pending_proposals",
      "prism_diagnostics",
      "prism_health",
      "prism_settlements",
      "prism_managed_pools",
      "prism_feedback",
    ]),
  );
  for (const readOnly of [
    "prism_diagnostics",
    "prism_health",
    "prism_settlements",
    "prism_managed_pools",
    "prism_feedback",
  ]) {
    expect(tools.find((tool) => tool.name === readOnly)?.annotations?.readOnlyHint).toBe(true);
  }
  const pending = toolPayload(
    await client.call(3, "tools/call", { name: "prism_pending_proposals", arguments: {} }),
  );
  const pendingIds = arrayOf(pending["proposals"]).map((item) => recordOf(item)["proposalId"]);
  expect(pendingIds).toContain("p-active");
  expect(pendingIds).not.toContain("p-expired");
  const status = toolPayload(
    await client.call(4, "tools/call", { name: "prism_status", arguments: {} }),
  );
  expect(status).toMatchObject({ ok: true, paperTrading: true, proposalMode: "supervised" });
  const diagnostics = toolPayload(
    await client.call(5, "tools/call", { name: "prism_diagnostics", arguments: {} }),
  );
  expect(arrayOf(diagnostics["diagnostics"]).length).toBeGreaterThan(0);
  const health = toolPayload(
    await client.call(6, "tools/call", { name: "prism_health", arguments: {} }),
  );
  expect(health).toMatchObject({ healthy: true, dbReadable: true });
  const settlements = toolPayload(
    await client.call(7, "tools/call", { name: "prism_settlements", arguments: {} }),
  );
  expect(recordOf(settlements["summary"]).pendingCount).toBe(1);
  const managed = toolPayload(
    await client.call(8, "tools/call", { name: "prism_managed_pools", arguments: {} }),
  );
  expect(arrayOf(managed["pools"]).length).toBeGreaterThan(0);
  const decisions = toolPayload(
    await client.call(9, "tools/call", {
      name: "prism_decisions",
      arguments: { action: "EXIT", poolAddress: POOL_A, limit: 5 },
    }),
  );
  const decisionRows = arrayOf(decisions["decisions"]).map(recordOf);
  expect(decisionRows).toHaveLength(1);
  expect(decisionRows[0]?.["action"]).toBe("EXIT");
  expect(decisionRows[0]).not.toHaveProperty("metricsJson");
  expect(decisionRows[0]).not.toHaveProperty("riskResultJson");
  const db = new Database(dbPath);
  try {
    const expired = db
      .query<{ proposal_id: string }, []>(
        "SELECT proposal_id FROM proposals WHERE proposal_id = 'p-expired'",
      )
      .get();
    expect(expired?.proposal_id).toBe("p-expired");
  } finally {
    db.close();
  }
}

async function exerciseMcpWrites(client: McpClient): Promise<void> {
  const conflict = await client.call(10, "tools/call", {
    name: "prism_propose",
    arguments: {
      action: "ENTER",
      poolAddress: POOL_D,
      confidence: 0.85,
      positionSizeUsd: 25,
      proposalId: "mcp-conflict-1",
      sourceAgent: "t3-code",
    },
  });
  expect(conflict.result?.isError).toBe(true);
  const conflictPayload = toolPayload(conflict);
  expect(conflictPayload).toMatchObject({
    ok: false,
    code: "approved_exists",
  });
  expect(recordOf(conflictPayload["conflict"])).toMatchObject({
    existingProposalId: "p-approved",
    existingSourceAgent: "hermes",
    requestedSourceAgent: "t3-code",
  });
  expect(conflictPayload["instanceId"]).toBeTypeOf("string");
  expect(conflictPayload["paperTrading"]).toBe(true);
  const happy = await client.call(11, "tools/call", {
    name: "prism_propose",
    arguments: {
      action: "ENTER",
      poolAddress: POOL_NEW,
      confidence: 0.85,
      positionSizeUsd: 25,
      proposalId: "mcp-new-1",
      sourceAgent: "muse",
    },
  });
  expect(happy.result?.isError).toBeUndefined();
  expect(toolPayload(happy)).toMatchObject({
    ok: true,
    proposalId: "mcp-new-1",
    sourceAgent: "muse",
    status: "enqueued",
  });
}

async function exerciseMcpFeedback(client: McpClient, home: string, secret: string): Promise<void> {
  const response = await client.call(12, "tools/call", {
    name: "prism_feedback",
    arguments: {
      category: "bug",
      title: `Leak ${secret} $1234.56`,
      body: `see ${POOL_A} and https://user:pass@rpc.example.com/?api-key=${secret} at ${home}/secret`,
      // Even a stale caller passing the removed `submit` flag must stay draft-only.
      submit: true,
    },
  });
  const payload = toolPayload(response);
  expect(payload).toMatchObject({ ok: true, submitted: false, mode: "draft" });
  const text = JSON.stringify(payload);
  expect(text).not.toContain(secret);
  expect(text).not.toContain(POOL_A);
  expect(text).not.toContain("1234.56");
  expect(text).not.toContain(`${home}/secret`);
  expect(stringOf(payload["prefilledUrl"])).toContain("github.com/irfndi/prism-liquidity-agent");
}

describe("harness read model ledger truth", () => {
  it("reads realized USD+SOL from the closed ledger and drops a just-closed pending row", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-read-model-"));
    const dbPath = path.join(home, "prism.db");
    await withDb(dbPath, (db) =>
      Effect.gen(function* () {
        yield* db.savePosition(
          makePosition({
            positionId: "pending-open",
            poolAddress: POOL_A,
            timestamp: NOW - 3_600_000,
          }),
        );
        yield* db.markClosePendingVerification("pending-open", NOW - 500);
        yield* db.savePosition(
          makePosition({
            positionId: "pending-closed",
            poolAddress: POOL_B,
            timestamp: NOW - 3_600_000,
          }),
        );
        yield* db.markClosePendingVerification("pending-closed", NOW - 500);
        // Committed close AFTER the pending list was written: the read model
        // must not report it as open exposure again.
        yield* db.closePosition("pending-closed", 7.5, 0.05);
        yield* db.savePosition(
          makePosition({
            positionId: "closed-usd-only",
            poolAddress: POOL_C,
            closedAt: NOW - 1_000,
            realizedPnlUsd: 42.5,
            realizedPnlSol: null,
          }),
        );
        // An orphan sweep: pending, nonzero amount, and no positions row. Its
        // notional is UNKNOWN, not $0.00.
        yield* db.saveSettlementJob({
          id: "settle-orphan",
          walletAddress: "paper",
          agentInstanceId: "primary",
          positionId: "ghost-position",
          poolAddress: POOL_D,
          tokenMint: POOL_NEW,
          amountAtomic: "5000",
          destinationAsset: "SOL",
          status: "retryable",
          attempts: 1,
          nextRetryAt: null,
          txSignature: null,
          confirmedOutputAtomic: null,
          outputUsd: null,
          executionCostUsd: null,
          finalizedAt: null,
          realizedPnlUsd: null,
          expiresAt: NOW + 3_600_000,
          error: null,
          createdAt: NOW - 1_000,
          updatedAt: NOW - 1_000,
        });
      }),
    );
    const model = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* readHarnessReadModel({
          db,
          config: defaultAppConfig({ paperTrading: true, sqliteDbPath: dbPath }),
          dbPath,
          now: NOW,
        });
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const ids = model.positions.map((row) => row.positionId);
    expect(ids).toContain("pending-open");
    expect(ids).not.toContain("pending-closed");
    // USD realized includes both closes; SOL aggregates ONLY the closed
    // ledger's known figure (0.05), never the open rows (which have none).
    expect(model.portfolio.realizedPnlUsd).toBeCloseTo(50, 5);
    expect(model.portfolio.totalRealizedPnlSol).toBeCloseTo(0.05, 8);
    expect(model.settlements.pendingNotionalUsd).toBeNull();
    expect(model.settlements.pendingUnpricedCount).toBe(1);
  });
});

describe("MCP + agent HTTP hardening", () => {
  it("prism_health is NOT healthy on a fresh DB without cycle evidence", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-mcp-fresh-"));
    fs.mkdirSync(path.join(home, "install"), { recursive: true });
    const client = startMcpClient(isolatedEnv(home));
    try {
      await initMcp(client);
      const health = toolPayload(
        await client.call(2, "tools/call", { name: "prism_health", arguments: {} }),
      );
      expect(health).toMatchObject({
        healthy: false,
        ok: false,
        dbReadable: true,
        running: false,
      });
      expect(recordOf(health["lastCycle"]).source).toBe("none");
    } finally {
      await client.kill();
    }
  });

  it("prism_feedback is draft-only over MCP and never invokes gh even when submit is passed", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-mcp-feedback-draft-"));
    fs.mkdirSync(path.join(home, "bin"), { recursive: true });
    const marker = path.join(home, "gh-was-invoked");
    const fakeGh = path.join(home, "bin", "gh");
    fs.writeFileSync(fakeGh, `#!/bin/sh\necho "$@" >> "${marker}"\nexit 0\n`, { mode: 0o755 });
    const dbPath = path.join(home, "prism.db");
    await seedMcpData(dbPath);
    const client = startMcpClient(
      isolatedEnv(home, { PATH: `${path.join(home, "bin")}:${process.env.PATH ?? ""}` }),
    );
    try {
      await initMcp(client);
      const response = await client.call(30, "tools/call", {
        name: "prism_feedback",
        arguments: {
          category: "bug",
          title: "draft only",
          body: "must not run gh",
          submit: true,
          dryRun: false,
        },
      });
      const payload = toolPayload(response);
      expect(payload).toMatchObject({ ok: true, submitted: false, mode: "draft", issueUrl: null });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      await client.kill();
    }
  }, 120_000);

  it("MCP read tools never prune, new tools work, sourceAgent/conflict + sanitized prism_feedback", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-mcp-ax-"));
    fs.mkdirSync(path.join(home, "install"), { recursive: true });
    const dbPath = path.join(home, "prism.db");
    await seedMcpData(dbPath);
    const secret = "helius-secret-1234567890";
    const fakeBin = path.join(home, "bin");
    const ghMarker = path.join(home, "gh-was-called");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, "gh"),
      `#!/bin/sh\necho called > "${ghMarker.replaceAll('"', '\\"')}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const client = startMcpClient(
      isolatedEnv(home, {
        HELIUS_API_KEY: secret,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      }),
    );
    try {
      await initMcp(client);
      await exerciseMcpReadTools(client, dbPath);
      await exerciseMcpWrites(client);
      await exerciseMcpFeedback(client, home, secret);
      expect(fs.existsSync(ghMarker)).toBe(false);
      for (const line of client.transcript) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    } finally {
      await client.kill();
    }
  }, 120_000);

  it("HTTP /health, /status, /proposals, /diagnostics, /settlements use the shared DB read model", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-http-ax-"));
    const dbPath = path.join(home, "prism.db");
    await seedCoreData(dbPath, true);
    const config = defaultAppConfig({ agentInstanceId: "primary", paperTrading: true });
    const port = await probePort();
    const runtime = ManagedRuntime.make(DbLive(dbPath));
    const db = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* DbService;
      }),
    );
    const state = {
      getSnapshot: () => Effect.succeed(mockSnapshot()),
      updateSnapshot: () => Effect.void,
      setAgentPolicy: () => Effect.void,
    };
    const server = new HttpStatusServer({ ...config, agentHttpPort: port }, state, { db });
    await Effect.runPromise(server.start());
    try {
      const base = `http://127.0.0.1:${port}`;
      const staleHealth = recordOf(await (await fetch(`${base}/health`)).json());
      expect(staleHealth).toMatchObject({ ok: false, stale: true, dbReadable: true });
      const status = recordOf(await (await fetch(`${base}/status`)).json());
      expect(status["realizedPnlUsd"]).toBe(42.5);
      expect(recordOf(status["portfolio"])["realizedPnlUsd"]).toBe(42.5);
      expect(arrayOf(status["positions"])).toHaveLength(2);
      const proposals = recordOf(await (await fetch(`${base}/proposals`)).json());
      expect(proposals["pending"]).toBe(1);
      expect(arrayOf(proposals["pendingSummary"]).map((p) => recordOf(p)["proposalId"])).toEqual([
        "p-active",
      ]);
      const diagnostics = recordOf(await (await fetch(`${base}/diagnostics`)).json());
      expect(diagnostics["stale"]).toBe(true);
      expect(recordOf(diagnostics["safetyPause"])["reason"]).toBe("daily_drawdown");
      const settlements = recordOf(await (await fetch(`${base}/settlements`)).json());
      expect(recordOf(settlements["summary"])).toMatchObject({ pendingCount: 1, totalCount: 1 });
      await runtime.runPromise(
        db.setMetadata(
          CYCLE_HEALTH_METADATA_KEY,
          serializeCycleHealth({
            timestamp: Date.now(),
            budgetSkipped: 0,
            rpc429s: 0,
            scanCount: 13,
            walletBalanceUsd: 500,
            solPriceUsd: 150,
          }),
        ),
      );
      const freshHealth = recordOf(await (await fetch(`${base}/health`)).json());
      expect(freshHealth).toMatchObject({ ok: true, stale: false, dbReadable: true });
    } finally {
      await Effect.runPromise(server.stop());
      await runtime.dispose();
    }
  });

  it("watch/TUI helper preserves last good frame + shows stale/safety/proposal banners without ANSI in plain mode", () => {
    const status = parseWatchStatus({
      running: true,
      dbPath: "/tmp/prism.db",
      instanceId: "paper:primary:abc",
      paperTrading: true,
      portfolio: { totalUnrealizedPnlUsd: 12.5, totalUnrealizedPnlPct: 3.1 },
      realizedPnlUsd: 42.5,
      netIfClosedUsd: 55,
      proposals: { pending: 2, approved: 1 },
      settlements: { pendingCount: 1 },
      stale: true,
      autonomous: { safetyPause: { active: true, reason: "daily_drawdown" } },
      lastCycle: { timestamp: "2026-12-18T00:00:00.000Z", stale: true },
      positions: [
        {
          poolName: "SOL/USDC",
          currentValueUsd: 412.5,
          unrealizedPnlUsd: 12.5,
          unrealizedPnlPct: 3.1,
          age: "2h",
          outOfRangeSince: null,
          pendingClose: true,
        },
      ],
      recentDecisions: [{ action: "ENTER", pool: "abc", confidence: 0.85, executed: true }],
    });
    expect(status).not.toBeNull();
    if (status === null) return;
    const fresh = applyWatchResult(INITIAL_WATCH_STATE, status, 1_000);
    expect(fresh.staleSince).toBeNull();
    expect(fresh.status).toBe(status);
    const failed = applyWatchResult(fresh, null, 2_000);
    expect(failed.status).toBe(status);
    expect(failed.staleSince).toBe(2_000);
    expect(failed.lastErrorAt).toBe(2_000);
    const recovered = applyWatchResult(failed, status, 4_000);
    expect(recovered.staleSince).toBeNull();
    const frame = formatWatchDashboard(status, {
      color: false,
      intervalSec: 10,
      now: new Date("2026-12-18T00:00:00.000Z"),
      stale: true,
      errorAgeSec: 3,
    });
    expect(frame).toContain("SAFETY PAUSE ACTIVE: daily_drawdown");
    expect(frame).toContain("Pending proposals: 2 pending / 1 approved");
    expect(frame).toContain("STALE: poll failing for 3s");
    expect(frame).toContain("PENDING CLOSE");
    expect(frame).not.toContain("\x1b[2J");
    expect(frame).not.toContain("$0.00");
    const unavailable = formatWatchDashboard(null, {
      color: false,
      intervalSec: 10,
      now: new Date("2026-12-18T00:00:00.000Z"),
    });
    expect(unavailable).not.toContain("Engine: stopped");
    expect(unavailable).not.toContain("$0.00");
  });
});

function probePort(): Promise<number> {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  void probe.stop(true);
  if (port === undefined) throw new Error("ephemeral port probe failed");
  return Promise.resolve(port);
}

function withEnvValue<T>(key: string, value: string | undefined, run: () => T): T {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

function fakeGhRunner(input: {
  readonly authOk: boolean;
  readonly createOk: boolean;
  readonly calls: string[][];
}) {
  return (args: ReadonlyArray<string>) => {
    input.calls.push([...args]);
    if (args[0] === "auth")
      return input.authOk ? { ok: true, stdout: "" } : { ok: false, error: "not logged in" };
    return input.createOk
      ? { ok: true, stdout: "https://github.com/irfndi/prism-liquidity-agent/issues/42\n" }
      : { ok: false, error: "create failed" };
  };
}

describe("feedback sanitization + GitHub reporting", () => {
  it("strictly redacts secrets, URL query/userinfo/paths, quoted JSON keys, addresses, USD balances, home paths", () => {
    const secret = "helius-api-secret-0123456789";
    const geminiSecret = "gemini-provider-secret-0123456789";
    const copyToken = "copy-signal-token-0123456789";
    const wallet = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const userInfo = ["alice", "hunter2"].join(":");
    const sendTxKey = "8f2e1c00-1234-4567-890a-abcdef012345";
    const sample = [
      `key ${secret}`,
      `url https://${userInfo}@mainnet.helius-rpc.com/?api-key=${secret}&x=1`,
      `send-tx https://rpc.example/${sendTxKey}/`,
      `body {"apiKey":"${secret}"}`,
      `gemini ${geminiSecret}`,
      `copy ${copyToken}`,
      `wallet ${wallet} private ${"5".repeat(88)}`,
      `arr [${Array.from({ length: 64 }, (_, i) => i).join(",")}]`,
      "balance $1,234.56 and 42.5 USDC, equity: 999.99",
      "path /Users/alice/secret/file.txt user alice",
    ].join("\n");
    const sanitized = withEnvValue("HELIUS_API_KEY", secret, () =>
      withEnvValue("GEMINI_API_KEY", geminiSecret, () =>
        withEnvValue("COPY_SIGNALS_TOKEN", copyToken, () =>
          withEnvValue("USER", "alice", () =>
            sanitizeFeedbackText(sample, { homeDir: "/Users/alice" }),
          ),
        ),
      ),
    );
    for (const leak of [
      secret,
      geminiSecret,
      copyToken,
      "hunter2",
      "alice",
      "/Users/",
      wallet,
      "1234.56",
      "42.5",
      "999.99",
      "5".repeat(88),
      sendTxKey,
    ]) {
      expect(sanitized).not.toContain(leak);
    }
    // URL paths are not assumed non-secret: the host survives, the path does not.
    expect(sanitized).toContain("rpc.example");
    expect(sanitized).not.toContain("/8f2e");
    expect(sanitized).toContain('"apiKey":[REDACTED]');
    expect(sanitized).toContain("~");
    expect(sanitized).toContain("[REDACTED");
    const report = withEnvValue("HELIUS_API_KEY", secret, () =>
      buildGithubFeedbackReport({
        category: "bug",
        title: `Issue ${secret} ${wallet}`,
        body: sample,
        diagnostics: collectFeedbackDiagnostics({
          config: defaultAppConfig({ paperTrading: true }),
          includeConfig: true,
        }),
      }),
    );
    expect(report.markdown).not.toContain(secret);
    expect(decodeURIComponent(report.url)).not.toContain(secret);
    expect(decodeURIComponent(report.url)).not.toContain(wallet);
    expect(report.diagnostics.config?.paperTrading).toBe(true);
    expect(report.prefilledUrl).toBe(report.url);
  });

  it("sanitizes diagnostics VALUES before serialization (escaped quotes stay valid JSON)", () => {
    const report = buildGithubFeedbackReport({
      category: "bug",
      title: "quote escape",
      body: 'pasted body token=abc"def',
      diagnostics: {
        prismVersion: "0.7.3",
        installMethod: "source",
        platform: "darwin-arm64",
        runtime: "bun test",
        mode: "paper",
        instanceId: 'token=abc"def',
        cycle: {
          lastCycleAt: null,
          stale: false,
          budgetSkipped: 0,
          rpc429s: 0,
          rpcFailovers: 0,
          rpcBudgetExhausted: 0,
        },
        safetyPause: null,
        diagnostics: [{ code: "x", message: 'boom "quoted" token=abc"def' }],
      },
    });
    expect(report.diagnostics.instanceId).toContain("[REDACTED]");
    const jsonBlock = report.markdown.split("```json\n")[1]?.split("\n```")[0] ?? "";
    const parsed = JSON.parse(jsonBlock);
    expect(parsed.instanceId).toBe(report.diagnostics.instanceId);
    expect(parsed.instanceId).not.toContain('abc"def');
  });

  it("submits via gh argv array only when authenticated, otherwise returns draft", async () => {
    const calls: string[][] = [];
    const ok = await submitGithubIssueWithFallback(
      { title: "t", markdown: "body" },
      {
        runner: fakeGhRunner({ authOk: true, createOk: true, calls }),
        env: { GITHUB_TOKEN: "", GH_TOKEN: "" },
      },
    );
    expect(ok).toMatchObject({
      submitted: true,
      mode: "submitted",
      issueUrl: "https://github.com/irfndi/prism-liquidity-agent/issues/42",
    });
    expect(calls[1]).toEqual([
      "issue",
      "create",
      "--repo",
      "irfndi/prism-liquidity-agent",
      "--title",
      "t",
      "--body",
      "body",
    ]);
    const unauthCalls: string[][] = [];
    const draft = await submitGithubIssueWithFallback(
      { title: "t", markdown: "body" },
      {
        runner: fakeGhRunner({ authOk: false, createOk: false, calls: unauthCalls }),
        env: { GITHUB_TOKEN: "", GH_TOKEN: "" },
      },
    );
    expect(draft).toMatchObject({ submitted: false, mode: "gh_unavailable", issueUrl: null });
    expect(unauthCalls).toHaveLength(1);
  });

  it("prism feedback --github --dry-run --json previews sanitized markdown + prefilled URL", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-feedback-cli-"));
    dbEnsureDirs(home);
    const secret = "helius-secret-cli-123456";
    const env = isolatedEnv(home, { HELIUS_API_KEY: secret });
    const body = `balance $1,234.56 wallet ${POOL_A} url https://user:pass@rpc.example.com/?api-key=${secret}`;
    const result = runCliText(env, [
      "feedback",
      "--github",
      "--category",
      "bug",
      "--title",
      `Broken ${secret}`,
      "--body",
      body,
      "--dry-run",
      "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trimStart().startsWith("{")).toBe(true);
    const payload = parseJsonObject(result.stdout);
    expect(payload).toMatchObject({ ok: true, submitted: false, mode: "draft" });
    expect(payload["prefilledUrl"]).toBe(payload["url"]);
    const text = JSON.stringify(payload);
    for (const leak of [secret, POOL_A, "1234.56", "user:pass"]) {
      expect(text).not.toContain(leak);
    }
    expect(stringOf(payload["url"])).toContain(
      "github.com/irfndi/prism-liquidity-agent/issues/new",
    );
    expect(payload["instanceId"]).toBeTypeOf("string");
    expect(payload["paperTrading"]).toBe(true);
    expect(recordOf(payload["diagnostics"])["mode"]).toBe("paper");
  });
});

function dbEnsureDirs(home: string): void {
  fs.mkdirSync(path.join(home, ".config", "prism"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local", "share", "prism", "logs"), { recursive: true });
  fs.mkdirSync(path.join(home, "install"), { recursive: true });
}

describe("expanded prism doctor diagnostics", () => {
  it("checks sqlite integrity, stale lock, permissions, tx-history public RPC, env typos, entry floor/hot-window", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-doctor-ax-"));
    const dbPath = path.join(home, "prism.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);");
    db.close();
    expect(checkSqliteIntegrity(dbPath).status).toBe("pass");
    const corrupt = path.join(home, "corrupt.db");
    fs.writeFileSync(corrupt, "not a sqlite database");
    expect(checkSqliteIntegrity(corrupt).status).toBe("fail");
    const configDir = path.join(home, "config");
    fs.mkdirSync(configDir, { recursive: true });
    expect(checkStaleLockfile(configDir).status).toBe("pass");
    fs.writeFileSync(
      path.join(configDir, "dev.lock"),
      JSON.stringify({ pid: 999_999, timestamp: NOW }),
    );
    const stale = checkStaleLockfile(configDir);
    expect(stale.status).toBe("warn");
    expect(stale.message).toContain("Stale dev.lock");
    expect(stale.manual).toBe(true);
    fs.writeFileSync(
      path.join(configDir, "dev.lock"),
      JSON.stringify({ pid: process.pid, timestamp: NOW }),
    );
    expect(checkStaleLockfile(configDir).status).toBe("pass");
    // PID reuse: a live pid whose recorded start time does not match is NOT
    // the daemon that wrote the lock.
    fs.writeFileSync(
      path.join(configDir, "dev.lock"),
      JSON.stringify({
        pid: process.pid,
        timestamp: NOW,
        processStartTime: "ps:not-the-owner",
      }),
    );
    expect(checkStaleLockfile(configDir).status).toBe("warn");
    const txPublic = checkTxHistoryRpcConfig({
      txHistoryReconcileEnabled: true,
      txHistoryRpcUrl: "https://api.mainnet-beta.solana.com",
    });
    expect(txPublic.status).toBe("warn");
    expect(txPublic.message).toContain("public RPC");
    // Comma-separated pools are classified per URL, not as one string.
    expect(
      checkTxHistoryRpcConfig({
        txHistoryReconcileEnabled: true,
        txHistoryRpcUrl: "https://rpc.private.example,https://api.mainnet-beta.solana.com",
        txHistoryRpcFallbackUrl: "https://fallback.private.example",
      }).status,
    ).toBe("warn");
    expect(
      checkTxHistoryRpcConfig({
        txHistoryReconcileEnabled: true,
        txHistoryRpcUrl: "https://rpc.private.example.com",
      }).status,
    ).toBe("pass");
    expect(checkTxHistoryRpcConfig({ txHistoryReconcileEnabled: false }).status).toBe("pass");
    expect(
      findUnknownProcessEnvKeys(
        { PRISM_TYPO_KEY: "1", PRISM_CONFIG_DIR: "/tmp", SCAN_INTERVAL_MS: "1" },
        new Set(["SCAN_INTERVAL_MS"]),
      ),
    ).toEqual(["PRISM_TYPO_KEY"]);
    const floor = checkEntryCapConfig({
      paperTrading: true,
      paperPortfolioUsd: 1_000,
      minEntrySizeUsd: 0,
      entrySizeFloorUsd: 50,
      maxEntrySizeUsd: 25,
      maxPerPoolAllocationPct: 0.4,
    });
    expect(floor.status).toBe("warn");
    expect(floor.message).toContain("ENTRY_SIZE_FLOOR_USD");
    const hot = checkEntryCapConfig({
      paperTrading: true,
      paperPortfolioUsd: 1_000,
      minEntrySizeUsd: 25,
      entrySizeFloorUsd: 10,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.4,
      hotWindowEnabled: true,
      hotWindowEntrySizeUsd: 5,
      hotWindowMinSharePct: 0.005,
      hotWindowMaxSharePct: 0.05,
      hotWindowMinPoolTvlUsd: 500,
      hotWindowMaxPoolTvlUsd: 25_000,
    });
    expect(hot.status).toBe("warn");
    expect(hot.message).toContain("HOT_WINDOW_ENTRY_SIZE_USD");
  });

  it("repairs a directory that lost owner permissions (0500), not just group/other bits", () => {
    if (process.platform === "win32") return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-doctor-dir-"));
    fs.chmodSync(dir, 0o500);
    expect(checkDirectory("config-dir", dir, false).status).toBe("fail");
    const repaired = checkDirectory("config-dir", dir, true);
    expect(repaired.status).toBe("pass");
    expect(repaired.fixed).toBe(true);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("warns on loose file permissions and repairs only with --fix (honest fixed flag)", () => {
    if (process.platform === "win32") return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-doctor-perm-"));
    const file = path.join(dir, "prism.db");
    fs.writeFileSync(file, "x");
    fs.chmodSync(file, 0o644);
    const warn = checkFilePermissions({ paths: [file] });
    expect(warn.status).toBe("warn");
    expect(warn.message).toContain("looser than 0600");
    expect(warn.fixed).toBeUndefined();
    const fixed = checkFilePermissions({ paths: [file], fix: true });
    expect(fixed.status).toBe("pass");
    expect(fixed.fixed).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("doctor --skip-network --json emits pure JSON with new checks and manual flags", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-doctor-cli-"));
    dbEnsureDirs(home);
    fs.writeFileSync(path.join(home, ".config", "prism", ".env"), "PAPER_TRADING=true\n");
    const env = isolatedEnv(home, { PRISM_TYPO_KEY: "1" });
    const result = runCliText(env, ["doctor", "--skip-network", "--json"]);
    expect(result.stdout.trimStart().startsWith("{")).toBe(true);
    const report = parseJsonObject(result.stdout);
    const checks = arrayOf(report["checks"]).map(recordOf);
    const names = checks.map((check) => check["name"]);
    expect(names).toEqual(
      expect.arrayContaining([
        "sqlite-integrity",
        "dev-lockfile",
        "file-permissions",
        "tx-history-rpc",
        "config-unknown-keys",
      ]),
    );
    const unknown = checks.find((check) => check["name"] === "config-unknown-keys");
    expect(unknown?.["status"]).toBe("warn");
    expect(stringOf(unknown?.["message"])).toContain("PRISM_TYPO_KEY");
    expect(unknown?.["manual"]).toBe(true);
    expect(unknown?.["fixed"]).toBeUndefined();
  });
});
