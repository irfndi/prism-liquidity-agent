/**
 * Frozen multi-harness envelope golden contracts (M2 prep) + DB schema guard.
 *
 * Failure modes these tests exist for:
 * - a CLI JSON envelope silently drops, renames, or retypes a required field;
 * - `schemaVersion` drifts or disappears from `prism report --json`;
 * - an MCP tool is added/removed/renamed, an input schema drifts, a read-only
 *   tool loses `readOnlyHint`, or a self-approval/execution tool is exposed;
 * - an HTTP GET endpoint changes its required fields, leaks secrets in
 *   `/config`, or starts accepting write methods (must stay 405);
 * - wallet private keys, API keys, or RPC URL secrets leak across surfaces;
 * - an older binary opens a database migrated by a newer binary (must fail
 *   with `SchemaVersionMismatchError` and an actionable upgrade message).
 *
 * Verifiable artifacts are written under `bench/tmp-e2e/`:
 * `harness-envelopes-cli.json`, `harness-envelopes-mcp.json`,
 * `harness-envelopes-http.json`, and `harness-envelopes-schema-guard.json`.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Database } from "bun:sqlite";
import {
  CLI_ENVELOPE_CONTRACTS,
  HARNESS_ENVELOPE_SCHEMA_VERSION,
  HTTP_DISALLOWED_WRITE_METHODS,
  HTTP_ENVELOPE_CONTRACTS,
  HTTP_ERROR_ENVELOPE_CONTRACT,
  HTTP_FORBIDDEN_SECRET_FIELDS,
  HTTP_STATUS_ENDPOINTS,
  MAX_SUPPORTED_DB_MIGRATION_VERSION,
  MCP_NEVER_EXPOSED_TOOL_NAMES,
  MCP_TOOL_CONTRACTS,
  MCP_TOOL_NAMES,
  SchemaVersionMismatchError,
  assertCompatibleDbSchemaVersion,
  validateCliEnvelope,
  validateHarnessEnvelope,
  validateHttpStatusEnvelope,
  validateMcpResponseEnvelope,
  validateMcpToolCatalog,
} from "../engine/harness-contracts.js";
import { assertCompatibleDatabaseSchema } from "../engine/db/context.js";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService, type DbApi } from "../engine/services.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { HttpStatusServer } from "../engine/http-status-server.js";
import { initialSnapshot } from "../engine/state-service.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";
import type { JsonValue, PoolSnapshot } from "../engine/types.js";
import { defaultAppConfig, makeBinArray, makePosition } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const POOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// Relative to the real clock: the CLI report computes month-to-date from
// `Date.now()`, so a fixed fixture date falls outside the period after a month
// boundary and the LP-score coverage assertions go to zero.
const NOW = Date.now();
const NOW_MONTH_START = Date.UTC(new Date(NOW).getUTCFullYear(), new Date(NOW).getUTCMonth(), 1);

/** Keep a seeded close inside the current UTC month (the report's LP period). */
function closedAtWithinMonth(offsetMs: number): number {
  return Math.max(NOW_MONTH_START, NOW - offsetMs);
}

const HELIUS_SECRET = ["example", "helius", "secret", "placeholder"].join("-");
const RPC_SECRET = ["example", "rpc", "secret", "placeholder"].join("-");
const RPC_URL = ["https://", "rpc.", "example.", "com", "/?", "api-key=", RPC_SECRET].join("");
const GITHUB_SECRET = ["example", "github", "token", "placeholder"].join("-");
const CLI_COMMANDS = ["status", "portfolio", "proposals", "audit-pnl", "report"] as const;

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function makeEnv(isolatedHome: string, extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: path.join(isolatedHome, "install"),
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
    SQLITE_DB_PATH: path.join(isolatedHome, "prism.db"),
    AGENT_PROPOSAL_MODE: "supervised",
    ...extra,
  })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function newIsolatedHome(prefix: string): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(home, "install"), { recursive: true });
  return home;
}

function stripAnsi(text: string): string {
  // oxlint-disable-next-line no-control-regex -- ANSI CSI sequences start with ESC (0x1b); stripping color codes is the point.
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function runCli(env: Record<string, string>, args: ReadonlyArray<string>, cwd?: string) {
  const command = [process.execPath, CLI, ...args];
  const spawnOptions = {
    env,
    stdout: "pipe" as const,
    stderr: "pipe" as const,
    timeout: 60_000,
  };
  const result =
    cwd === undefined
      ? Bun.spawnSync(command, spawnOptions)
      : Bun.spawnSync(command, { ...spawnOptions, cwd });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: stripAnsi(decode(result.stdout)),
    stderr: stripAnsi(decode(result.stderr)),
  };
}

function parseCliJson(
  result: {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
  },
  label: string,
): JsonValue {
  if (result.exitCode !== 0) {
    throw new Error(
      `${label} failed (exit ${result.exitCode}):\n${result.stdout.slice(-1500)}\nSTDERR:\n${result.stderr.slice(-1500)}`,
    );
  }
  try {
    // SAFETY: our own CLI emits one JSON document on stdout; a parse failure is a test failure.
    return JSON.parse(result.stdout.trim()) as JsonValue;
  } catch (error) {
    throw new Error(
      `${label} stdout was not one JSON document: ${error instanceof Error ? error.message : String(error)}\n${result.stdout.slice(-1500)}`,
    );
  }
}

function parseJsonValue(text: string): JsonValue {
  // SAFETY: callers parse their own loopback API / MCP subprocess JSON; a parse failure is a test failure.
  return JSON.parse(text) as JsonValue;
}

function snapshot(atMs: number, binStep: number): PoolSnapshot {
  return {
    poolAddress: POOL,
    timestamp: atMs,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 50_000,
    fees24hUsd: 500,
    apr: 100,
    currentPrice: 150,
    binStep,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
    statsSource: "datapi",
    binArray: makeBinArray(),
  };
}

async function withDb<T>(dbPath: string, fn: (db: DbApi) => Effect.Effect<T, Error>): Promise<T> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      return yield* fn(db);
    }).pipe(Effect.provide(DbLive(dbPath))),
  );
}

async function seedGoldenLedger(dbPath: string): Promise<void> {
  await withDb(dbPath, (db) =>
    Effect.gen(function* () {
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionId: "golden-open",
          depositedUsd: 100,
          currentValueUsd: 101,
          entryPriceUsd: 150,
          timestamp: NOW - 3_600_000,
          lowerBinId: 4990,
          upperBinId: 5010,
        }),
      );
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionId: "golden-win",
          positionPubKey: "golden-win",
          depositedUsd: 100,
          currentValueUsd: 100,
          entryPriceUsd: 150,
          timestamp: NOW - 8 * 3_600_000,
          closedAt: closedAtWithinMonth(4 * 3_600_000),
          realizedPnlUsd: 30,
          realizedPnlSol: 0.1,
          entrySolPriceUsd: 100,
          cumulativeFeesClaimedUsd: 5,
          cumulativeRewardsClaimedUsd: 1,
          positionMode: "launch",
        }),
      );
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionId: "golden-loss",
          positionPubKey: "golden-loss",
          depositedUsd: 100,
          currentValueUsd: 100,
          entryPriceUsd: 150,
          timestamp: NOW - 7 * 3_600_000,
          closedAt: closedAtWithinMonth(3 * 3_600_000),
          realizedPnlUsd: -10,
          realizedPnlSol: -0.04,
          entrySolPriceUsd: 100,
          cumulativeFeesClaimedUsd: 2,
          cumulativeRewardsClaimedUsd: 0,
          positionMode: "normal",
        }),
      );
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionId: "golden-win-2",
          positionPubKey: "golden-win-2",
          depositedUsd: 100,
          currentValueUsd: 100,
          entryPriceUsd: 150,
          timestamp: NOW - 6 * 3_600_000,
          closedAt: closedAtWithinMonth(2 * 3_600_000),
          realizedPnlUsd: 20,
          realizedPnlSol: 0.07,
          entrySolPriceUsd: 100,
          cumulativeFeesClaimedUsd: 3,
          cumulativeRewardsClaimedUsd: 0,
          positionMode: "launch",
        }),
      );
      yield* db.saveSnapshot(snapshot(NOW - 60_000, 100));
      yield* db.saveAudit({
        id: "golden-audit-1",
        timestamp: NOW - 60_000,
        cycleId: "golden-cycle",
        poolAddress: POOL,
        action: "HOLD",
        confidence: 0.7,
        reasoning: "golden audit seed",
        metricsJson: null,
        riskResultJson: JSON.stringify({ approved: true, reason: "ok" }),
        executed: false,
        paperTrading: true,
        txSignature: null,
        error: null,
        ruleIdsJson: JSON.stringify(["golden-rule"]),
        policyVersion: "golden",
        positionId: null,
      });
    }),
  );
}

function assertNoLeak(text: string, secrets: ReadonlyArray<string>, label: string): void {
  for (const secret of secrets) {
    expect(text, `${label} leaked a secret sentinel`).not.toContain(secret);
  }
}

function createAuditFixtureDb(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY,
        closed_at INTEGER,
        position_pubkey TEXT,
        deposited_usd REAL,
        realized_pnl_usd REAL,
        cumulative_fees_claimed_usd REAL,
        cumulative_rewards_claimed_usd REAL
      );
      CREATE TABLE position_events (
        position_id TEXT,
        value_usd REAL,
        metadata TEXT,
        event TEXT,
        fees_usd REAL,
        created_at INTEGER
      );
      INSERT INTO positions (position_id, closed_at, position_pubkey, deposited_usd, realized_pnl_usd, cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd)
      VALUES ('audit-ok', ${NOW - 3_600_000}, NULL, 10, 0, 0, 0);
      INSERT INTO position_events (position_id, value_usd, metadata, event, fees_usd, created_at)
      VALUES ('audit-ok', 10, '{"grossWithdrawnUsd":10,"modeledCostsUsd":0}', 'EXIT', NULL, ${NOW - 3_600_000});
    `);
  } finally {
    db.close();
  }
}

function writeArtifact(name: string, value: JsonValue): void {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  const file = path.join(ARTIFACT_DIR, name);
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

interface JsonRpcResponse {
  readonly id?: number;
  readonly result?: {
    readonly tools?: ReadonlyArray<JsonValue>;
    readonly content?: ReadonlyArray<{ readonly text?: string }>;
    readonly structuredContent?: JsonValue;
    readonly isError?: boolean;
  };
  readonly error?: { readonly message?: string; readonly code?: number };
}

interface McpClient {
  readonly call: (
    id: number,
    method: string,
    params?: { readonly [key: string]: JsonValue },
  ) => Promise<JsonRpcResponse>;
  readonly notify: (method: string) => Promise<void>;
  readonly transcript: string[];
  readonly kill: () => Promise<void>;
}

function startMcpClient(env: Record<string, string>, cwd: string): McpClient {
  const proc = Bun.spawn([process.execPath, CLI, "mcp"], {
    env,
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const transcript: string[] = [];
  const queuedLines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let buffer = "";
  const readerDone = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          transcript.push(line);
          const waiter = waiters.shift();
          if (waiter !== undefined) waiter(line);
          else queuedLines.push(line);
        }
        idx = buffer.indexOf("\n");
      }
    }
  })();

  function nextLine(timeoutMs = 90_000): Promise<string> {
    const existing = queuedLines.shift();
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timed out waiting for MCP response")),
        timeoutMs,
      );
      waiters.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
  }

  return {
    transcript,
    call: async (id, method, params) => {
      const message = { jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) };
      void proc.stdin.write(`${JSON.stringify(message)}\n`);
      await proc.stdin.flush();
      const line = await nextLine();
      // SAFETY: responses come from our own prism mcp subprocess speaking JSON-RPC; callers assert every field expectation.
      return JSON.parse(line) as JsonRpcResponse;
    },
    notify: async (method) => {
      void proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
      await proc.stdin.flush();
    },
    kill: async () => {
      proc.kill();
      await readerDone.catch(() => undefined);
    },
  };
}

function toolPayload(response: JsonRpcResponse): JsonValue {
  const text = response.result?.content?.[0]?.text ?? "{}";
  // SAFETY: the MCP server is our own subprocess; structured payloads are validated against frozen contracts below.
  return JSON.parse(text) as JsonValue;
}

function isStringValue(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return (
    value !== null &&
    value !== undefined &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function recordOf(value: JsonValue | undefined): Record<string, JsonValue> {
  if (!isRecord(value)) {
    throw new Error(`expected object, got ${JSON.stringify(value) ?? "undefined"}`);
  }
  return value;
}

function arrayOf(value: JsonValue | undefined): ReadonlyArray<JsonValue> {
  if (value === undefined || !Array.isArray(value)) {
    throw new Error(`expected array, got ${JSON.stringify(value) ?? "undefined"}`);
  }
  return value;
}

const MCP_TOOL_CALLS: ReadonlyArray<
  readonly [number, string, Record<string, JsonValue> | undefined]
> = [
  [10, "prism_status", {}],
  [11, "prism_positions", {}],
  [12, "prism_decisions", {}],
  [13, "prism_policy", undefined],
  [14, "prism_pending_proposals", {}],
  [15, "prism_report", {}],
  [16, "prism_health", undefined],
  [17, "prism_diagnostics", undefined],
  [18, "prism_settlements", {}],
  [19, "prism_managed_pools", undefined],
  [
    20,
    "prism_propose",
    {
      action: "HOLD",
      poolAddress: POOL,
      confidence: 0.5,
      reasoning: "golden MCP propose",
      proposalId: "golden-mcp-1",
    },
  ],
  [26, "prism_epoch_regression", {}],
  [
    23,
    "prism_feedback",
    {
      category: "ux",
      title: "golden harness feedback",
      body: "draft only; no submission",
    },
  ],
];

async function exerciseMcpCalls(client: McpClient): Promise<Record<string, JsonValue>> {
  const responses: Record<string, JsonValue> = {};
  for (const [id, name, args] of MCP_TOOL_CALLS) {
    const raw = await client.call(
      id,
      "tools/call",
      args === undefined ? { name } : { name, arguments: args },
    );
    expect(raw.error, `tools/call ${name} returned JSON-RPC error`).toBeUndefined();
    const payload = toolPayload(raw);
    const validation = validateMcpResponseEnvelope(name, payload);
    expect(validation, `${name} response contract`).toEqual({ ok: true, issues: [] });
    responses[name] = payload;
    assertNoLeak(
      JSON.stringify(payload),
      [HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET],
      `mcp ${name}`,
    );
  }
  return responses;
}

async function initializeAndListMcpTools(client: McpClient): Promise<ReadonlyArray<JsonValue>> {
  const init = await client.call(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "bench-golden", version: "1" },
  });
  expect(init.result).toBeDefined();
  await client.notify("notifications/initialized");
  const listed = await client.call(2, "tools/list");
  const tools = listed.result?.tools ?? [];
  expect(validateMcpToolCatalog(tools)).toEqual({ ok: true, issues: [] });
  const names = tools.map((tool) => recordOf(tool).name ?? null);
  expect(names).toEqual([...MCP_TOOL_NAMES]);
  expect(MCP_TOOL_CONTRACTS.map((contract) => contract.name)).toEqual([...MCP_TOOL_NAMES]);
  expect(names.some((name) => isStringValue(name) && name.toLowerCase().includes("approve"))).toBe(
    false,
  );
  for (const forbidden of MCP_NEVER_EXPOSED_TOOL_NAMES) {
    expect(names).not.toContain(forbidden);
  }
  return names;
}

async function assertMcpErrorEnvelope(client: McpClient): Promise<void> {
  const response = await client.call(24, "tools/call", {
    name: "prism_propose",
    arguments: {
      action: "HOLD",
      poolAddress: "not-a-valid-pool-pubkey",
      confidence: 0.5,
    },
  });
  expect(response.error).toBeUndefined();
  expect(response.result?.isError).toBe(true);
  const payload = toolPayload(response);
  expect(validateMcpResponseEnvelope("prism_propose", payload)).toEqual({
    ok: true,
    issues: [],
  });
  const record = recordOf(payload);
  expect(record.ok).toBe(false);
  expect(record.code).toBe("invalid_proposal");
  assertNoLeak(JSON.stringify(payload), [HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET], "mcp error");
}

async function assertMcpPendingAndNoApproval(client: McpClient): Promise<void> {
  const pending = await client.call(21, "tools/call", {
    name: "prism_pending_proposals",
    arguments: {},
  });
  const pendingPayload = recordOf(toolPayload(pending));
  expect(validateMcpResponseEnvelope("prism_pending_proposals", pendingPayload)).toEqual({
    ok: true,
    issues: [],
  });
  const pendingRows = arrayOf(pendingPayload.proposals);
  expect(pendingRows).toHaveLength(1);
  expect(recordOf(pendingRows[0]).proposalId).toBe("golden-mcp-1");

  // No self-approval: an approve tool call must not succeed or find a tool.
  const approveAttempt = await client.call(22, "tools/call", {
    name: "prism_approve",
    arguments: { proposalId: "golden-mcp-1" },
  });
  const approveText = approveAttempt.result?.content?.[0]?.text ?? "";
  expect(
    approveAttempt.error !== undefined ||
      approveAttempt.result?.isError === true ||
      !approveText.includes('"ok":true'),
  ).toBe(true);
}

function assertMcpTranscriptClean(client: McpClient): void {
  for (const line of client.transcript) {
    expect(() => JSON.parse(line)).not.toThrow();
    assertNoLeak(line, [HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET], "mcp transcript");
  }
}

describe("frozen harness envelopes + DB schema guard", () => {
  it("CLI JSON envelopes match frozen contracts with zero secret leakage", async () => {
    const isolatedHome = newIsolatedHome("prism-golden-cli-");
    const dbPath = path.join(isolatedHome, "prism.db");
    await seedGoldenLedger(dbPath);
    const walletSecret = bs58.encode(Keypair.generate().secretKey);
    const secretEnv = makeEnv(isolatedHome, {
      WALLET_PRIVATE_KEY: walletSecret,
      HELIUS_API_KEY: HELIUS_SECRET,
      SOLANA_RPC_URL: RPC_URL,
      GITHUB_TOKEN: GITHUB_SECRET,
    });
    const plainEnv = makeEnv(isolatedHome, {
      HELIUS_API_KEY: HELIUS_SECRET,
      SOLANA_RPC_URL: RPC_URL,
      GITHUB_TOKEN: GITHUB_SECRET,
    });
    // Keep the public config contract aligned with what the commands read.
    expect(Object.keys(CLI_ENVELOPE_CONTRACTS).sort()).toEqual([...CLI_COMMANDS].sort());

    const statusResult = runCli(secretEnv, ["status", "--json", "--offline"], isolatedHome);
    const status = parseCliJson(statusResult, "prism status --json --offline");
    expect(validateCliEnvelope("status", status)).toEqual({ ok: true, issues: [] });
    const statusRecord = recordOf(status);
    expect(statusRecord.paperTrading).toBe(true);
    expect(recordOf(statusRecord.portfolio).positionCount).toBe(1);
    assertNoLeak(
      statusResult.stdout,
      [walletSecret, HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET],
      "status",
    );

    const portfolioResult = runCli(plainEnv, ["portfolio", "--json"], isolatedHome);
    const portfolio = parseCliJson(portfolioResult, "prism portfolio --json");
    expect(validateCliEnvelope("portfolio", portfolio)).toEqual({ ok: true, issues: [] });
    expect(Array.isArray(recordOf(portfolio).positions)).toBe(true);
    assertNoLeak(portfolioResult.stdout, [HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET], "portfolio");

    const proposalsResult = runCli(plainEnv, ["proposals", "--json"], isolatedHome);
    const proposals = parseCliJson(proposalsResult, "prism proposals --json");
    expect(validateCliEnvelope("proposals", proposals)).toEqual({ ok: true, issues: [] });
    assertNoLeak(proposalsResult.stdout, [HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET], "proposals");

    const failedProposalsResult = runCli(
      plainEnv,
      ["proposals", "--json", "--status", "bogus"],
      isolatedHome,
    );
    expect(failedProposalsResult.exitCode).toBe(1);
    // SAFETY: failure envelopes are one JSON object emitted by our CLI.
    const failedProposals = JSON.parse(failedProposalsResult.stdout.trim()) as JsonValue;
    expect(recordOf(failedProposals).ok).toBe(false);
    expect(validateCliEnvelope("proposals", failedProposals)).toEqual({
      ok: true,
      issues: [],
    });
    assertNoLeak(
      failedProposalsResult.stdout,
      [HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET],
      "proposals error",
    );

    const auditDbPath = path.join(isolatedHome, "audit.db");
    createAuditFixtureDb(auditDbPath);
    const auditResult = runCli(
      plainEnv,
      ["audit-pnl", "--db", auditDbPath, "--json"],
      isolatedHome,
    );
    const audit = parseCliJson(auditResult, "prism audit-pnl --json");
    expect(validateCliEnvelope("audit-pnl", audit)).toEqual({ ok: true, issues: [] });
    expect(recordOf(recordOf(audit).counts).ok).toBe(1);
    assertNoLeak(auditResult.stdout, [HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET], "audit-pnl");

    const reportResult = runCli(plainEnv, ["report", "--json"], isolatedHome);
    const report = parseCliJson(reportResult, "prism report --json");
    expect(validateCliEnvelope("report", report)).toEqual({ ok: true, issues: [] });
    const reportRecord = recordOf(report);
    expect(reportRecord.schemaVersion).toBe(HARNESS_ENVELOPE_SCHEMA_VERSION);
    const performance = recordOf(reportRecord.performance);
    expect(performance.closedTrades).toBe(3);
    expect(performance.netRealizedPnlUsd).toBeCloseTo(40);
    expect(performance.topLane).toBe("launch");
    expect(performance.topBinStep).toBe(100);
    expect(performance.neutrals).toBe(0);
    expect(performance.solPricedTrades).toBe(3);
    expect(performance.solBasisTrades).toBe(3);
    const reportLanes = arrayOf(performance.byLane);
    expect(reportLanes.map((lane) => recordOf(lane).lane)).toEqual(["launch", "normal"]);
    const launchLane = recordOf(reportLanes[0]);
    expect(launchLane).toMatchObject({
      closedTrades: 2,
      pricedTrades: 2,
      unpricedTrades: 0,
      wins: 2,
      losses: 0,
      neutrals: 0,
      solPricedTrades: 2,
      netRealizedPnlUsd: 50,
      totalDepositedUsd: 200,
      avgTicketUsd: 100,
      claimedFeesUsd: 8,
      claimedRewardsUsd: 1,
      liquidityPnlUsd: 41,
      retainedFeePct: 100,
      modeledCloseCostsUsd: 0,
      modeledCloseCostsTrades: 0,
    });
    expect(launchLane.netRealizedPnlSol).toBeCloseTo(0.17);
    const capitalTime = recordOf(reportRecord.capitalTime);
    expect(capitalTime.totalIntervals).toBe(3);
    expect(capitalTime.pricedIntervalsUsd).toBe(3);
    expect(capitalTime.pricedIntervalsSol).toBe(3);
    const lpScore = recordOf(reportRecord.lpScore);
    for (const currency of ["sol", "usd"] as const) {
      const coverage = recordOf(recordOf(lpScore[currency]).coverage);
      expect(coverage).toMatchObject({
        closedInPeriod: 3,
        scored: 3,
        excludedDust: 0,
        excludedIncomplete: 0,
        excludedOpen: 1,
        excludedOutsidePeriod: 0,
        excludedRentUnaccounted: 0,
        coverageComplete: true,
        incompleteSharePct: 0,
      });
    }
    assertNoLeak(reportResult.stdout, [HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET], "report");

    writeArtifact("harness-envelopes-cli.json", {
      schemaVersion: HARNESS_ENVELOPE_SCHEMA_VERSION,
      commands: {
        status,
        portfolio,
        proposals,
        "audit-pnl": audit,
        report,
      },
    });
  }, 120_000);

  it("MCP stdio catalog, input schemas, responses, and non-self-approving invariant", async () => {
    const isolatedHome = newIsolatedHome("prism-golden-mcp-");
    const dbPath = path.join(isolatedHome, "prism.db");
    await seedGoldenLedger(dbPath);
    const env = makeEnv(isolatedHome, {
      HELIUS_API_KEY: HELIUS_SECRET,
      SOLANA_RPC_URL: RPC_URL,
      GITHUB_TOKEN: GITHUB_SECRET,
    });
    const client = startMcpClient(env, isolatedHome);
    try {
      const names = await initializeAndListMcpTools(client);
      const responses = await exerciseMcpCalls(client);
      const reportPayload = recordOf(responses["prism_report"]);
      const reportBody = recordOf(reportPayload.report);
      expect(reportBody.schemaVersion).toBe(HARNESS_ENVELOPE_SCHEMA_VERSION);
      expect(recordOf(reportBody.performance).closedTrades).toBe(3);
      await assertMcpErrorEnvelope(client);
      await assertMcpPendingAndNoApproval(client);
      assertMcpTranscriptClean(client);

      writeArtifact(
        "harness-envelopes-mcp.json",
        parseJsonValue(
          JSON.stringify({
            schemaVersion: HARNESS_ENVELOPE_SCHEMA_VERSION,
            toolNames: names,
            toolContracts: MCP_TOOL_CONTRACTS.map((contract) => ({
              name: contract.name,
              annotations: contract.annotations,
              required: contract.required,
              inputFields: contract.inputFields,
            })),
            responses,
          }),
        ),
      );
    } finally {
      await client.kill();
    }
  }, 120_000);

  it("HTTP status API GET endpoints match contracts and reject writes with 405", async () => {
    const isolatedHome = newIsolatedHome("prism-golden-http-");
    const dbPath = path.join(isolatedHome, "prism.db");
    await seedGoldenLedger(dbPath);
    const port = ephemeralPort();
    const httpWalletSecret = bs58.encode(Keypair.generate().secretKey);
    const config = defaultAppConfig({
      agentInstanceId: "primary",
      paperTrading: true,
      agentHttpPort: port,
      sqliteDbPath: dbPath,
      agentProposalMode: "supervised",
      walletPrivateKey: httpWalletSecret,
      heliusApiKey: HELIUS_SECRET,
      solanaRpcUrl: RPC_URL,
      githubToken: GITHUB_SECRET,
    });
    const runtime = ManagedRuntime.make(DbLive(dbPath));
    const db = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* DbService;
      }),
    );
    const stateSnapshot: PrismStateSnapshot = {
      ...initialSnapshot,
      programStartTime: Date.now() - 1_000,
      scanCount: 2,
      lastCycleAt: null,
      agentPolicy: {
        ...initialSnapshot.agentPolicy,
        mode: "supervised",
        proposalsQueued: 0,
      },
      pendingProposals: [],
    };
    const state = {
      getSnapshot: () => Effect.succeed(stateSnapshot),
      updateSnapshot: () => Effect.void,
      setAgentPolicy: () => Effect.void,
    };
    const server = new HttpStatusServer(config, state, { db });
    await Effect.runPromise(server.start());
    try {
      const base = `http://127.0.0.1:${port}`;
      const bodies: Record<string, JsonValue> = {};
      for (const endpoint of HTTP_STATUS_ENDPOINTS) {
        expect(HTTP_ENVELOPE_CONTRACTS[endpoint]).toBeDefined();
        const response = await fetch(`${base}${endpoint}`);
        expect(response.status, `GET ${endpoint}`).toBe(200);
        const text = await response.text();
        assertNoLeak(
          text,
          [httpWalletSecret, HELIUS_SECRET, RPC_SECRET, GITHUB_SECRET],
          `GET ${endpoint}`,
        );
        const body = parseJsonValue(text);
        expect(validateHttpStatusEnvelope(endpoint, body), `GET ${endpoint}`).toEqual({
          ok: true,
          issues: [],
        });
        bodies[endpoint] = body;
      }

      const configBody = recordOf(bodies["/config"]);
      expect(configBody.paperTrading).toBe(true);
      for (const forbidden of HTTP_FORBIDDEN_SECRET_FIELDS) {
        expect(Object.prototype.hasOwnProperty.call(configBody, forbidden)).toBe(false);
      }
      const statusBody = recordOf(bodies["/status"]);
      expect(recordOf(statusBody.portfolio).walletKnown).toBe(false);
      expect(recordOf(bodies["/agent-policy"]).mode).toBe("supervised");

      const rejected: Record<string, { status: number; body: JsonValue }> = {};
      for (const method of HTTP_DISALLOWED_WRITE_METHODS) {
        const init: RequestInit = {
          method,
          headers: { "Content-Type": "application/json" },
          body: method === "DELETE" ? null : JSON.stringify({ poolAddress: POOL }),
        };
        const response = await fetch(`${base}/status`, init);
        expect(response.status, `${method} /status`).toBe(405);
        const body = parseJsonValue(await response.text());
        expect(validateHarnessEnvelope(HTTP_ERROR_ENVELOPE_CONTRACT, body)).toEqual({
          ok: true,
          issues: [],
        });
        rejected[method] = { status: response.status, body };
      }
      const postPropose = await fetch(`${base}/propose`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "HOLD", poolAddress: POOL, confidence: 0.5 }),
      });
      expect(postPropose.status).toBe(405);

      writeArtifact(
        "harness-envelopes-http.json",
        parseJsonValue(
          JSON.stringify({
            schemaVersion: HARNESS_ENVELOPE_SCHEMA_VERSION,
            endpoints: HTTP_STATUS_ENDPOINTS,
            bodies,
            rejected,
          }),
        ),
      );
    } finally {
      await Effect.runPromise(server.stop());
      await runtime.dispose();
    }
  }, 120_000);

  it("older binaries refuse databases migrated by a newer binary with SchemaVersionMismatchError", async () => {
    const outcome = (dbVersion: number | null, binaryVersion: number) =>
      Effect.runPromise(
        assertCompatibleDbSchemaVersion(dbVersion, binaryVersion).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => null,
          }),
        ),
      );

    expect(await outcome(null, MAX_SUPPORTED_DB_MIGRATION_VERSION)).toBeNull();
    expect(
      await outcome(MAX_SUPPORTED_DB_MIGRATION_VERSION, MAX_SUPPORTED_DB_MIGRATION_VERSION),
    ).toBeNull();
    expect(
      await outcome(MAX_SUPPORTED_DB_MIGRATION_VERSION - 1, MAX_SUPPORTED_DB_MIGRATION_VERSION),
    ).toBeNull();

    const mismatch = await outcome(
      MAX_SUPPORTED_DB_MIGRATION_VERSION + 1,
      MAX_SUPPORTED_DB_MIGRATION_VERSION,
    );
    expect(mismatch).not.toBeNull();
    expect(mismatch).toBeInstanceOf(SchemaVersionMismatchError);
    if (mismatch === null) throw new Error("expected SchemaVersionMismatchError");
    const error = mismatch;
    expect(error._tag).toBe("SchemaVersionMismatchError");
    expect(error.dbSchemaVersion).toBe(MAX_SUPPORTED_DB_MIGRATION_VERSION + 1);
    expect(error.binarySchemaVersion).toBe(MAX_SUPPORTED_DB_MIGRATION_VERSION);
    expect(error.message.toLowerCase()).toContain("newer");
    expect(error.message).toContain("prism update");

    // The compiled binary's max migration constant matches a fresh database.
    const fresh = createDatabase(":memory:");
    try {
      // SAFETY: SELECT MAX(version) returns a single integer-or-null row shape.
      const row = fresh.query("SELECT MAX(version) AS v FROM _migrations").get() as {
        v: number | null;
      };
      expect(row.v).toBe(MAX_SUPPORTED_DB_MIGRATION_VERSION);
    } finally {
      fresh.close();
    }

    // A raw DB whose _migrations version exceeds the binary fails the DB-level guard.
    const newerPath = path.join(newIsolatedHome("prism-golden-schema-"), "newer.db");
    const raw = new Database(newerPath);
    try {
      raw.exec(`
        CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO _migrations VALUES (${MAX_SUPPORTED_DB_MIGRATION_VERSION + 1}, 'future_migration', 1);
      `);
    } finally {
      raw.close();
    }
    const rawCheck = new Database(newerPath, { readonly: true });
    let typedError: SchemaVersionMismatchError | null = null;
    try {
      typedError = await Effect.runPromise(
        assertCompatibleDatabaseSchema(rawCheck).pipe(
          Effect.match({
            onFailure: (err) => err,
            onSuccess: () => null,
          }),
        ),
      );
    } finally {
      rawCheck.close();
    }
    expect(typedError).toBeInstanceOf(SchemaVersionMismatchError);
    expect(typedError?.message).toContain("prism update");

    // DbLive refuses to open the newer database at all.
    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* DbService;
        }).pipe(Effect.provide(DbLive(newerPath))),
      ),
    ).rejects.toThrow(/schema version|prism update|newer/i);

    writeArtifact("harness-envelopes-schema-guard.json", {
      binarySchemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      newerSchemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION + 1,
      typedError:
        typedError === null ? null : { tag: typedError._tag, message: typedError.message },
    });
  }, 60_000);

  it("opens fresh and empty-table databases cleanly, fails corrupt versions closed, and closes the handle on schema refusal", async () => {
    const freshPath = path.join(newIsolatedHome("prism-golden-fresh-"), "fresh.db");
    // A raw DB with no _migrations table (fresh/pre-migration) is compatible.
    const rawFresh = new Database(freshPath);
    try {
      expect(await Effect.runPromise(assertCompatibleDatabaseSchema(rawFresh))).toBeUndefined();
    } finally {
      rawFresh.close();
    }
    const freshRuntime = ManagedRuntime.make(DbLive(freshPath));
    const freshDb = await freshRuntime.runPromise(
      Effect.gen(function* () {
        return yield* DbService;
      }),
    );
    try {
      // SAFETY: querying an actual SQLite handle owned by DbLive returns the
      // single MAX(version) row shape asserted below.
      const row = (freshDb.db as Database)
        .query("SELECT MAX(version) AS v FROM _migrations")
        .get() as {
        v: number | null;
      };
      expect(row.v).toBe(MAX_SUPPORTED_DB_MIGRATION_VERSION);
    } finally {
      await Effect.runPromise(freshDb.closeCleanly?.() ?? Effect.void);
      await freshRuntime.dispose();
    }

    // An empty _migrations table is also treated as fresh and migrates.
    const emptyMigrationsPath = path.join(
      newIsolatedHome("prism-golden-empty-migrations-"),
      "empty.db",
    );
    const rawEmpty = new Database(emptyMigrationsPath);
    try {
      rawEmpty.exec(
        "CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)",
      );
      expect(await Effect.runPromise(assertCompatibleDatabaseSchema(rawEmpty))).toBeUndefined();
    } finally {
      rawEmpty.close();
    }
    const emptyRuntime = ManagedRuntime.make(DbLive(emptyMigrationsPath));
    const emptyDb = await emptyRuntime.runPromise(
      Effect.gen(function* () {
        return yield* DbService;
      }),
    );
    try {
      // SAFETY: querying an actual SQLite handle owned by DbLive returns the
      // single MAX(version) row shape asserted below.
      const row = (emptyDb.db as Database)
        .query("SELECT MAX(version) AS v FROM _migrations")
        .get() as { v: number | null };
      expect(row.v).toBe(MAX_SUPPORTED_DB_MIGRATION_VERSION);
    } finally {
      await Effect.runPromise(emptyDb.closeCleanly?.() ?? Effect.void);
      await emptyRuntime.dispose();
    }

    // Corrupt non-numeric version fails closed instead of looking fresh.
    const corruptPath = path.join(newIsolatedHome("prism-golden-corrupt-"), "corrupt.db");
    const rawCorrupt = new Database(corruptPath);
    try {
      rawCorrupt.exec(`
        CREATE TABLE _migrations (version TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO _migrations VALUES ('garbage', 'future_migration', 1);
      `);
      const corruptOutcome = await Effect.runPromise(
        assertCompatibleDatabaseSchema(rawCorrupt).pipe(
          Effect.match({ onFailure: (error) => error, onSuccess: () => null }),
        ),
      );
      expect(corruptOutcome).toBeInstanceOf(SchemaVersionMismatchError);
    } finally {
      rawCorrupt.close();
    }

    // A newer database is refused AND the SQLite handle is closed (no leaked fd).
    const newerPath = path.join(newIsolatedHome("prism-golden-close-"), "newer.db");
    const newerRaw = new Database(newerPath);
    try {
      newerRaw.exec(`
        CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO _migrations VALUES (${MAX_SUPPORTED_DB_MIGRATION_VERSION + 1}, 'future_migration', 1);
      `);
    } finally {
      newerRaw.close();
    }
    const originalCloseDescriptor = Object.getOwnPropertyDescriptor(Database.prototype, "close");
    // SAFETY: Database.prototype.close is bun:sqlite's close method; capture its unbound function so the spy can wrap and later restore the exact descriptor.
    const originalClose = originalCloseDescriptor?.value as ((this: Database) => void) | undefined;
    let closeCalls = 0;
    Object.defineProperty(Database.prototype, "close", {
      configurable: true,
      writable: true,
      value: function patchedClose(this: Database): void {
        closeCalls += 1;
        if (originalClose !== undefined) originalClose.call(this);
      },
    });
    let refusal: Error | null = null;
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          return yield* DbService;
        }).pipe(Effect.provide(DbLive(newerPath))),
      );
    } catch (error) {
      refusal = error instanceof Error ? error : new Error(String(error));
    } finally {
      if (originalCloseDescriptor !== undefined) {
        Object.defineProperty(Database.prototype, "close", originalCloseDescriptor);
      }
    }
    expect(refusal).toBeInstanceOf(SchemaVersionMismatchError);
    expect(closeCalls).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("refuses unreadable _migrations metadata before WAL conversion and closes the handle", async () => {
    const malformedPath = path.join(
      newIsolatedHome("prism-golden-malformed-migrations-"),
      "malformed.db",
    );
    const malformedRaw = new Database(malformedPath);
    try {
      malformedRaw.exec("CREATE TABLE _migrations (foo TEXT);");
    } finally {
      malformedRaw.close();
    }

    const originalCloseDescriptor = Object.getOwnPropertyDescriptor(Database.prototype, "close");
    // SAFETY: Database.prototype.close is bun:sqlite's close method; capture its unbound function so the spy can wrap and later restore the exact descriptor.
    const originalClose = originalCloseDescriptor?.value as ((this: Database) => void) | undefined;
    let closeCalls = 0;
    Object.defineProperty(Database.prototype, "close", {
      configurable: true,
      writable: true,
      value: function patchedClose(this: Database): void {
        closeCalls += 1;
        if (originalClose !== undefined) originalClose.call(this);
      },
    });
    let refusal: Error | null = null;
    try {
      createDatabase(malformedPath);
    } catch (error) {
      refusal = error instanceof Error ? error : new Error(String(error));
    } finally {
      if (originalCloseDescriptor !== undefined) {
        Object.defineProperty(Database.prototype, "close", originalCloseDescriptor);
      }
    }
    expect(refusal).toBeInstanceOf(SchemaVersionMismatchError);
    expect(refusal?.message).toContain("could not be compared");
    expect(closeCalls).toBe(1);

    const inspect = new Database(malformedPath, { readonly: true });
    try {
      // SAFETY: PRAGMA journal_mode returns a single row with a `journal_mode` string column.
      const row = inspect.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
      expect(row?.journal_mode?.toLowerCase()).toBe("delete");
    } finally {
      inspect.close();
    }
  }, 60_000);
});

describe("additive report contract validation", () => {
  type MutableJsonRecord = { [key: string]: JsonValue };

  function recordAt(value: JsonValue | undefined): MutableJsonRecord {
    if (
      value === null ||
      value === undefined ||
      Array.isArray(value) ||
      Object.prototype.toString.call(value) !== "[object Object]"
    ) {
      throw new Error(`expected object, got ${JSON.stringify(value) ?? "undefined"}`);
    }
    // SAFETY: The preceding throw guard establishes a plain JSON object.
    return value as MutableJsonRecord;
  }

  function arrayAt(value: JsonValue | undefined): JsonValue[] {
    if (!Array.isArray(value)) {
      throw new Error(`expected array, got ${JSON.stringify(value) ?? "undefined"}`);
    }
    // SAFETY: The preceding throw guard establishes an array.
    return value as JsonValue[];
  }

  it("keeps additive fields optional for older payloads and validates enums, bounds, and counts", async () => {
    const layer = DbLive(":memory:");
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            poolAddress: POOL,
            positionId: "contract-row",
            positionPubKey: "contract-row",
            depositedUsd: 100,
            currentValueUsd: 100,
            entryPriceUsd: 150,
            entrySolPriceUsd: 100,
            timestamp: NOW - 2 * 3_600_000,
            closedAt: closedAtWithinMonth(3_600_000),
            realizedPnlUsd: 5,
            realizedPnlSol: 0.05,
            cumulativeFeesClaimedUsd: 1,
          }),
        );
        return yield* buildReportAnalytics({ db, nowMs: NOW });
      }).pipe(Effect.provide(layer)),
    );
    const cloneReport = (): MutableJsonRecord => {
      // SAFETY: JSON.parse output is plain JSON data; the envelope validator checks its shape.
      return JSON.parse(JSON.stringify(report)) as MutableJsonRecord;
    };
    const current = cloneReport();
    expect(validateCliEnvelope("report", current)).toEqual({ ok: true, issues: [] });

    const legacy = cloneReport();
    const legacyPerformance = recordAt(legacy.performance);
    delete legacyPerformance.neutrals;
    delete legacyPerformance.solPricedTrades;
    delete legacyPerformance.solBasisTrades;
    delete legacyPerformance.byLane;
    const legacyCapital = recordAt(legacy.capitalTime);
    delete legacyCapital.totalIntervals;
    delete legacyCapital.pricedIntervalsUsd;
    delete legacyCapital.pricedIntervalsSol;
    const legacyLpScore = recordAt(legacy.lpScore);
    for (const currency of ["sol", "usd"]) {
      const coverage = recordAt(recordAt(legacyLpScore[currency]).coverage);
      delete coverage.excludedRentUnaccounted;
      delete coverage.coverageComplete;
      delete coverage.incompleteSharePct;
    }
    expect(validateCliEnvelope("report", legacy)).toEqual({ ok: true, issues: [] });

    const expectInvalid = (
      mutate: (json: MutableJsonRecord) => void,
      pathFragment: string,
    ): void => {
      const json = cloneReport();
      mutate(json);
      const result = validateCliEnvelope("report", json);
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.includes(pathFragment))).toBe(true);
    };

    expectInvalid((json) => {
      recordAt(recordAt(json.lpScore).usd).status = "bogus";
    }, "lpScore.usd.status");
    expectInvalid((json) => {
      recordAt(recordAt(recordAt(json.lpScore).usd).metrics).profitSource = "not-a-source";
    }, "lpScore.usd.metrics.profitSource");
    expectInvalid((json) => {
      recordAt(recordAt(recordAt(json.lpScore).usd).dimensions).profitEarned = 101;
    }, "lpScore.usd.dimensions.profitEarned");
    expectInvalid((json) => {
      recordAt(recordAt(recordAt(json.lpScore).usd).coverage).scored = 0.5;
    }, "lpScore.usd.coverage.scored");
    expectInvalid((json) => {
      recordAt(recordAt(json.capitalTime)).totalIntervals = -1;
    }, "capitalTime.totalIntervals");
    expectInvalid((json) => {
      const performance = recordAt(json.performance);
      performance.winRatePct = 150;
    }, "performance.winRatePct");
    expectInvalid((json) => {
      const performance = recordAt(json.performance);
      recordAt(arrayAt(performance.byLane)[0]).retainedFeePct = 150;
    }, "performance.byLane[0].retainedFeePct");
  });
});

function ephemeralPort(): number {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  void probe.stop(true);
  if (port === undefined) throw new Error("ephemeral port probe failed");
  return port;
}
