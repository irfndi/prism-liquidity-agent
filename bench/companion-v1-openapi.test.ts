// oxlint-disable anti-slop/no-runtime-typeof -- the OpenAPI schema walker inspects raw JSON types from the fetched spec.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  BLOOD_KERNEL_SHADOW_FLAG,
  createBloodKernelWorker,
  resetBloodKernelShadowStats,
  runBloodKernelWithFallback,
} from "../engine/blood-kernels-worker.js";
import { HttpStatusServer, HttpStatusServerLive } from "../engine/http-status-server.js";
import {
  buildRedactedBugBundle,
  extractGateTag,
  scrubCompanionText,
} from "../engine/bug-bundle.js";
import { COMPANION_V1_ENDPOINTS } from "../engine/companion-http-contracts.js";
import { AUTONOMOUS_TOKEN_CONFIG_DEFAULTS, type AppConfig } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import { NO_EPOCH_REGRESSION } from "../engine/deploy-epochs.js";
import type { HarnessReadModel } from "../engine/harness-read-model.js";
import { DbService, HttpStatusServerService, type AgentStateApi } from "../engine/services.js";
import { AgentStateMutable, type PrismStateSnapshot } from "../engine/state-service.js";
import type { AgentProposal, JsonValue } from "../engine/types.js";
import { defaultAppConfig, makePosition } from "./helpers.js";

/**
 * Issue #1027 slice 4A — machine-readable discovery, full diagnostic reads,
 * and the one-call redacted bug bundle.
 *
 * Failure modes covered:
 * - a versioned route returns non-JSON, drops schemaVersion, or accepts writes;
 * - `/v1/openapi.json` omits a route advertised by `/v1/capabilities`;
 * - a wallet key, Helius key, RPC query key or Telegram/Anthropic token leaks
 *   through config, decisions, proposals, settlements, capabilities or bundle;
 * - `/v1/decisions` loses bracket gate tags or ignores limit/pool/action;
 * - `/v1/proposals` loses `sourceAgent` attribution needed for multi-bot
 *   handoff, or status filters are not enforced.
 */

const MARKERS = {
  wallet: ["test", "wallet", "private", "key", "01"].join("-"),
  helius: ["test", "helius", "key", "01"].join("-"),
  rpc: ["test", "rpc", "query", "key", "01"].join("-"),
  telegram: ["test", "telegram", "bot", "token", "01"].join("-"),
  anthropic: ["test", "anthropic", "key", "01"].join("-"),
} as const;

const RPC_URL = `https://rpc.example.invalid/?api-key=${MARKERS.rpc}`;
const POOL_A = "Pool111111111111111111111111111111111111111";
const POOL_B = "Pool222222222222222222222222222222222222222";

const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
}

function restoreEnv(): void {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
}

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

function appConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return defaultAppConfig({
    ...AUTONOMOUS_TOKEN_CONFIG_DEFAULTS,
    agentInstanceId: "primary",
    paperTrading: true,
    agentHttpPort: 0,
    agentProposalMode: "supervised",
    walletPrivateKey: MARKERS.wallet,
    heliusApiKey: MARKERS.helius,
    solanaRpcUrl: RPC_URL,
    githubToken: MARKERS.anthropic,
    ...overrides,
  });
}

function snapshot(): PrismStateSnapshot {
  return {
    programStartTime: Date.now(),
    scanCount: 4,
    lastCycleAt: Date.now(),
    portfolio: {
      totalValueUsd: 1_000,
      unrealizedPnlUsd: 5,
      realizedPnlUsd: 7.5,
      openPositions: 1,
      maxPositions: 3,
      walletBalanceUsd: 845,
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
        proposalStaleMs: 300_000,
      },
    },
    pendingProposals: [],
  };
}

function mockState(): AgentStateApi {
  return {
    getSnapshot: () => Effect.succeed(snapshot()),
    updateSnapshot: () => Effect.void,
    setAgentPolicy: () => Effect.void,
  };
}

function nowIso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function readModel(): HarnessReadModel {
  const now = Date.now();
  return {
    ok: true,
    instanceId: "paper:primary:diagnostic-test",
    paperTrading: true,
    running: true,
    stale: false,
    dbPath: "/home/prism-secret/prism.db",
    timestamp: new Date(now).toISOString(),
    proposals: { mode: "supervised", pending: 1, approved: 1, pendingSummary: [] },
    portfolio: {
      totalDepositedUsd: 100,
      totalCurrentValueUsd: 105,
      totalUnrealizedPnlUsd: 5,
      totalUnrealizedPnlPct: 5,
      totalFeesClaimedUsd: 2,
      totalRewardsClaimedUsd: 0,
      positionCount: 1,
      walletBalanceUsd: 845,
      totalEquityUsd: 950,
      walletKnown: true,
      realizedPnlUsd: 7.5,
      netIfClosedUsd: 12.5,
    },
    capitalEfficiency: {
      deployedUsd: 105,
      idleCashUsd: 845,
      totalEquityUsd: 950,
      deploymentPct: 11,
      slotsUsed: 1,
      slotsMax: 3,
      slotUtilizationPct: 33.33,
      largestPositionSharePct: 100,
    },
    solEquity: {
      priceUsd: 150,
      equitySol: 6.33,
      baselineDay: nowIso().slice(0, 10),
      baselineSol: 6.4,
      dailyDrawdownPctSol: 0.5,
      gateEnabled: false,
      maxDailyDrawdownPctSol: 0,
    },
    paperFidelity: {
      isParity: false,
      mode: "idealized-sandbox",
      banner: "Paper fidelity: idealized sandbox",
    },
    positions: [
      {
        poolAddress: POOL_A,
        poolName: "SOL/USDC",
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        lane: "normal",
        positionId: "paper-open-1",
        positionPubKey: null,
        closePendingVerificationAt: null,
        pendingClose: false,
        depositedUsd: 100,
        currentValueUsd: 105,
        unrealizedPnlUsd: 5,
        unrealizedPnlPct: 5,
        entryPriceUsd: 150,
        feesClaimedUsd: 2,
        rewardsClaimedUsd: 0,
        hodlValueUsd: 104,
        ilVsHodlUsd: -1,
        timeInRangePct: 90,
        feeAprPct: 120,
        activeBinId: 100,
        currentActiveBinId: 100,
        lowerBinId: 90,
        upperBinId: 110,
        timestamp: now - 3_600_000,
        outOfRangeSince: null,
        age: "1h",
      },
    ],
    recentDecisions: [
      {
        timestamp: nowIso(-1_000),
        cycleId: "cycle-1",
        action: "ENTER",
        pool: POOL_A,
        poolAddress: POOL_A,
        confidence: 0.8,
        reasoning: `[exit-impact] quoted impact 0.17 > 0.05 for ${RPC_URL}`,
        executed: false,
        paperTrading: true,
        positionId: null,
        error: null,
        ruleIds: ["exit-impact"],
      },
      {
        timestamp: nowIso(-2_000),
        cycleId: "cycle-1",
        action: "EXIT",
        pool: POOL_B,
        poolAddress: POOL_B,
        confidence: 0.9,
        reasoning:
          "[whale-dump-impact] holder dump exceeds band capacity; swap rpc failed via " + RPC_URL,
        executed: false,
        paperTrading: true,
        positionId: "paper-open-1",
        error: `quote failed: ${RPC_URL}`,
        ruleIds: ["whale-dump"],
      },
      {
        timestamp: nowIso(-3_000),
        cycleId: "cycle-1",
        action: "HOLD",
        pool: POOL_A,
        poolAddress: POOL_A,
        confidence: 0.6,
        reasoning: "[lvr-gate] fee yield below LVR hurdle",
        executed: false,
        paperTrading: true,
        positionId: null,
        error: null,
        ruleIds: ["lvr"],
      },
    ],
    diagnostics: [],
    safetyPause: null,
    safetyPauseReadFailed: false,
    positionsReadFailed: false,
    walletAddressError: null,
    settlements: {
      pendingCount: 1,
      pendingNotionalUsd: 25,
      pendingUnpricedCount: 0,
      totalCount: 3,
      readFailed: false,
    },
    lastCycle: {
      timestamp: new Date(now).toISOString(),
      timestampMs: now,
      budgetSkipped: 0,
      rpc429s: 0,
      rpcFailovers: 0,
      rpcBudgetExhausted: 0,
      rpcDegraded: false,
      stale: false,
      staleAfterMs: 1_200_000,
      scanCount: 4,
      source: "heartbeat",
    },
    marketStage: null,
    managedPools: [],
    autonomous: {
      mode: "off",
      walletAddress: null,
      agentInstanceId: "primary",
      candidates: [],
      operations: [],
      settlements: [
        {
          id: "settlement-pending",
          positionId: "paper-open-1",
          attributionKey: null,
          status: "pending",
          poolAddress: POOL_A,
          tokenMint: "Mint111",
          amountAtomic: "1000",
          confirmedOutputAtomic: null,
          attempts: 1,
          nextRetryAt: nowIso(60_000),
          expiresAt: nowIso(3_600_000),
          createdAt: nowIso(-5_000),
          txSignature: null,
          error: `sale quote failed: ${RPC_URL}`,
        },
        {
          id: "settlement-confirmed",
          positionId: "paper-open-1",
          attributionKey: null,
          status: "confirmed",
          poolAddress: POOL_A,
          tokenMint: "Mint111",
          amountAtomic: "500",
          confirmedOutputAtomic: "500",
          attempts: 1,
          nextRetryAt: null,
          expiresAt: nowIso(3_600_000),
          createdAt: nowIso(-10_000),
          txSignature: "sig",
          error: null,
        },
        {
          id: "settlement-terminal",
          positionId: "paper-open-1",
          attributionKey: null,
          status: "terminal",
          poolAddress: POOL_A,
          tokenMint: "Mint111",
          amountAtomic: "500",
          confirmedOutputAtomic: null,
          attempts: 3,
          nextRetryAt: null,
          expiresAt: nowIso(-1_000),
          createdAt: nowIso(-20_000),
          txSignature: null,
          error: null,
        },
      ],
      safetyPause: null,
    },
    realizedPnlUsd: 7.5,
    netIfClosedUsd: 12.5,
    currentEpochRegression: NO_EPOCH_REGRESSION,
  };
}

function proposalRow(input: {
  readonly proposalId: string;
  readonly poolAddress: string;
  readonly sourceAgent: string;
  readonly proposedAt: number;
  readonly expiresAt: number;
  readonly reasoning: string;
}): AgentProposal {
  return {
    proposalId: input.proposalId,
    poolAddress: input.poolAddress,
    action: "ENTER",
    confidence: 0.8,
    reasoning: input.reasoning,
    positionSizeUsd: 25,
    proposedAt: input.proposedAt,
    expiresAt: input.expiresAt,
    source: "mcp",
    sourceAgent: input.sourceAgent,
    status: "pending",
  };
}

let base = "";
let server: HttpStatusServer | undefined;
let runtime: ReturnType<typeof createRuntime> | undefined;

function createRuntime() {
  return ManagedRuntime.make(DbLive(":memory:"));
}

type JsonObject = { readonly [key: string]: JsonValue };

function jsonObject(value: JsonValue | undefined): JsonObject {
  if (
    value !== undefined &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  ) {
    // SAFETY: the runtime tag check above proves a plain JSON object.
    return value as JsonObject;
  }
  throw new Error("expected JSON object");
}

function jsonArray(value: JsonValue | undefined): ReadonlyArray<JsonValue> {
  if (!Array.isArray(value)) throw new Error("expected JSON array");
  return value;
}

function jsonString(value: JsonValue | undefined): string {
  if (Object.prototype.toString.call(value) !== "[object String]") {
    throw new Error("expected JSON string");
  }
  // SAFETY: the runtime tag check above proves a string.
  return value as string;
}

async function fetchJson(path: string): Promise<JsonObject> {
  const response = await fetch(`${base}${path}`);
  expect(response.status, path).toBe(200);
  return jsonObject(await response.json());
}

function jsonValueType(value: JsonValue): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function openApiSchemaTypes(schema: JsonObject): readonly string[] {
  const declared = schema.type;
  if (typeof declared === "string") return [declared];
  if (Array.isArray(declared)) {
    return declared.filter((entry): entry is string => typeof entry === "string");
  }
  return [];
}

/** Minimal JSON-schema walker for the OpenAPI 3.1 constructs our spec uses. */
// oxlint-disable-next-line complexity -- one linear walk over the OpenAPI constructs the spec emits.
function openApiSchemaIssues(value: JsonValue, schema: JsonObject, at: string): string[] {
  const issues: string[] = [];
  const declaredTypes = openApiSchemaTypes(schema);
  const actualType = jsonValueType(value);
  const matchesDeclared =
    declaredTypes.includes(actualType) ||
    (actualType === "number" && declaredTypes.includes("integer") && Number.isInteger(value));
  if (declaredTypes.length > 0 && !matchesDeclared) {
    issues.push(`${at}: expected ${declaredTypes.join("|")}, got ${actualType}`);
    return issues;
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    issues.push(`${at}: expected const ${JSON.stringify(schema.const)}`);
  }
  if (typeof value === "number" && typeof schema.minimum === "number") {
    if (value < schema.minimum) issues.push(`${at}: ${value} < minimum ${schema.minimum}`);
  }
  if (typeof value === "string" && Array.isArray(schema.enum)) {
    const allowed = schema.enum.filter((entry): entry is string => typeof entry === "string");
    if (!allowed.includes(value)) issues.push(`${at}: ${value} not in enum`);
  }
  if (Array.isArray(value) && schema.items !== undefined && typeof schema.items === "object") {
    const itemSchema = jsonObject(schema.items);
    value.forEach((item, index) => {
      issues.push(...openApiSchemaIssues(item, itemSchema, `${at}[${index}]`));
    });
    return issues;
  }
  if (actualType !== "object" || value === null || Array.isArray(value)) return issues;
  const object = jsonObject(value);
  const properties =
    schema.properties !== undefined && typeof schema.properties === "object"
      ? jsonObject(schema.properties)
      : {};
  if (Array.isArray(schema.required)) {
    for (const key of schema.required.map(jsonString)) {
      if (!(key in object)) issues.push(`${at}.${key}: missing required field`);
    }
  }
  for (const [key, fieldSchema] of Object.entries(properties)) {
    if (!(key in object)) continue;
    if (typeof fieldSchema !== "object" || fieldSchema === null) continue;
    issues.push(
      ...openApiSchemaIssues(object[key] ?? null, jsonObject(fieldSchema), `${at}.${key}`),
    );
  }
  const additional = schema.additionalProperties;
  for (const [key, entry] of Object.entries(object)) {
    if (key in properties) continue;
    if (additional === false) {
      issues.push(`${at}.${key}: additional property not allowed`);
      continue;
    }
    if (additional !== undefined && typeof additional === "object") {
      issues.push(...openApiSchemaIssues(entry, jsonObject(additional), `${at}.${key}`));
    }
  }
  return issues;
}

beforeAll(async () => {
  setEnv("WALLET_PRIVATE_KEY", MARKERS.wallet);
  setEnv("HELIUS_API_KEY", MARKERS.helius);
  setEnv("SOLANA_RPC_URL", RPC_URL);
  setEnv("TELEGRAM_BOT_TOKEN", MARKERS.telegram);
  setEnv("ANTHROPIC_API_KEY", MARKERS.anthropic);
  setEnv("COPY_SIGNALS_ENDPOINT", RPC_URL);
  setEnv("SCAN_INTERVAL_MS", "12345");

  runtime = createRuntime();
  const db = await runtime.runPromise(
    Effect.gen(function* () {
      return yield* DbService;
    }),
  );
  const now = Date.now();
  await runtime.runPromise(
    db.insertProposal(
      proposalRow({
        proposalId: "proposal-grokbot",
        poolAddress: POOL_A,
        sourceAgent: "grokbot",
        proposedAt: now - 2_000,
        expiresAt: now + 1_800_000,
        reasoning: `grokbot handoff: ${RPC_URL}`,
      }),
      50,
    ),
  );
  await runtime.runPromise(
    db.insertProposal(
      proposalRow({
        proposalId: "proposal-hermes",
        poolAddress: POOL_B,
        sourceAgent: "hermes",
        proposedAt: now - 1_000,
        expiresAt: now + 1_800_000,
        reasoning: "hermes handoff: open position exit",
      }),
      50,
    ),
  );
  await runtime.runPromise(db.setProposalStatus("proposal-hermes", "approved"));

  const port = ephemeralPort();
  const model = readModel();
  server = new HttpStatusServer(appConfig({ agentHttpPort: port }), mockState(), {
    db,
    readModel: () => Effect.succeed(model),
  });
  await Effect.runPromise(server.start());
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (server !== undefined) await Effect.runPromise(server.stop());
  if (runtime !== undefined) await runtime.dispose();
  restoreEnv();
});

describe("companion v1 discovery and diagnostic reads", () => {
  it("serves every versioned route as JSON and rejects writes with 405", async () => {
    for (const endpoint of COMPANION_V1_ENDPOINTS) {
      const response = await fetch(`${base}${endpoint}`);
      expect(response.status, endpoint).toBe(200);
      expect(response.headers.get("content-type"), endpoint).toContain("application/json");
      const body = jsonObject(await response.json());
      if (endpoint === "/v1/openapi.json") {
        expect(body.openapi).toBe("3.1.0");
      } else {
        expect(body.schemaVersion, endpoint).toBe(1);
      }
    }

    for (const endpoint of COMPANION_V1_ENDPOINTS) {
      const post = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "ENTER" }),
      });
      expect(post.status, `POST ${endpoint}`).toBe(405);
    }
    const post = await fetch(`${base}/v1/decisions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "ENTER" }),
    });
    expect(jsonObject(await post.json()).code).toBe("method_not_allowed");

    const putBundle = await fetch(`${base}/v1/bug-bundle`, { method: "PUT" });
    expect(putBundle.status).toBe(405);

    const head = await fetch(`${base}/v1/capabilities`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("documents every endpoint advertised by /v1/capabilities", async () => {
    const capabilities = await fetchJson("/v1/capabilities");
    expect(capabilities.readOnly).toBe(true);
    expect(capabilities.schemaVersion).toBe(1);
    expect(Array.isArray(capabilities.endpoints)).toBe(true);
    const openapi = await fetchJson("/v1/openapi.json");
    const paths = jsonObject(openapi.paths);
    expect(openapi.openapi).toBe("3.1.0");
    for (const endpoint of jsonArray(capabilities.endpoints).map(jsonString)) {
      expect(paths[endpoint], endpoint).toBeDefined();
      expect(jsonObject(paths[endpoint]).get, `${endpoint} get operation`).toBeDefined();
    }
    expect(paths["/v1/events/stream"]).toBeDefined();
  });

  it("matches the /v1/capabilities response against the OpenAPI Capabilities schema", async () => {
    resetBloodKernelShadowStats();
    const worker = createBloodKernelWorker({ binary: null });
    worker.request = async () => JSON.stringify([{ name: "probe", penaltyBps: 1, finalCenti: 2 }]);
    try {
      await runBloodKernelWithFallback({
        family: "pool-score",
        args: { cases: [] },
        schema: z.array(
          z.object({ name: z.string(), penaltyBps: z.number(), finalCenti: z.number() }),
        ),
        fallback: () => [{ name: "probe", penaltyBps: 0, finalCenti: 0 }],
        worker,
        env: { [BLOOD_KERNEL_SHADOW_FLAG]: "1" },
      });
    } finally {
      worker.close();
    }
    const capabilities = await fetchJson("/v1/capabilities");
    const openapi = await fetchJson("/v1/openapi.json");
    const schemas = jsonObject(jsonObject(openapi.components).schemas);
    const capabilitiesSchema = jsonObject(schemas.Capabilities);
    expect(openApiSchemaIssues(capabilities, capabilitiesSchema, "$")).toEqual([]);
    const bloodKernel = jsonObject(capabilities.bloodKernel);
    const families = jsonObject(bloodKernel.families);
    expect(jsonObject(families["pool-score"])).toMatchObject({
      calls: 1,
      mismatches: 1,
      fallbacks: 0,
    });
    const orchestrator = jsonObject(capabilities.bloodOrchestrator);
    expect(Object.keys(jsonObject(orchestrator.primaryByLabel)).sort()).toEqual([
      "candidate-gate",
      "enter-quality",
      "enter-skip",
      "exit-ladder",
      "exit-ordering",
      "launch-lane",
      "rebalance-lane",
      "schedule",
      "weighted-score",
    ]);
    expect(jsonObject(orchestrator.primaryByLabel)["candidate-gate"]).toEqual({
      decisions: 0,
      mismatches: 0,
      fallbacks: 0,
    });
  });

  it("never leaks runtime secrets through any diagnostic read", async () => {
    const paths = [
      "/v1/config",
      "/v1/bug-bundle",
      "/v1/decisions?limit=200",
      "/v1/proposals?status=all&limit=50",
      "/v1/settlements?limit=50",
      "/v1/capabilities",
      "/v1/openapi.json",
    ];
    for (const path of paths) {
      const response = await fetch(`${base}${path}`);
      expect(response.status, path).toBe(200);
      const text = await response.text();
      for (const marker of Object.values(MARKERS)) {
        expect(text, `${path} leaked ${marker}`).not.toContain(marker);
      }
      expect(text, `${path} leaked RPC URL`).not.toContain("https://rpc.example.invalid");
    }

    const config = await fetchJson("/v1/config");
    expect(config.redacted).toBe(true);
    const configText = JSON.stringify(config.config);
    for (const forbidden of [
      "WALLET_PRIVATE_KEY",
      "SOLANA_RPC_URL",
      "HELIUS_API_KEY",
      "TELEGRAM_BOT_TOKEN",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
    ]) {
      expect(configText).not.toContain(forbidden);
    }
    expect(configText).toContain("SCAN_INTERVAL_MS");
    expect(configText).toContain("12345");

    const bundle = await fetchJson("/v1/bug-bundle");
    expect(bundle.redacted).toBe(true);
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.ledgerSummary).toMatchObject({ openCount: 1, closedCount: 0 });
    expect(JSON.stringify(bundle.nonSecretConfig)).not.toContain(MARKERS.rpc);
  });

  it("extracts bracket gate tags and honors limit, pool and action filters", async () => {
    const limited = await fetchJson("/v1/decisions?limit=2");
    expect(limited.count).toBe(2);
    expect(limited.filters).toEqual({ limit: 2, pool: null, action: null });
    const decisions = jsonArray(limited.decisions).map(jsonObject);
    expect(decisions[0]?.gateTag).toBe("[exit-impact]");
    expect(decisions[1]?.gateTag).toBe("[whale-dump-impact]");

    const byPool = await fetchJson(`/v1/decisions?pool=${POOL_A}&limit=200`);
    expect(byPool.count).toBe(2);
    for (const decision of jsonArray(byPool.decisions).map(jsonObject)) {
      expect(decision.poolAddress).toBe(POOL_A);
    }

    const exits = await fetchJson("/v1/decisions?action=EXIT");
    expect(exits.count).toBe(1);
    const exit = jsonObject(jsonArray(exits.decisions)[0]);
    expect(exit?.action).toBe("EXIT");
    expect(exit?.gateTag).toBe("[whale-dump-impact]");

    const capped = await fetchJson("/v1/decisions?limit=999");
    expect(jsonObject(capped.filters).limit).toBe(200);

    const invalid = await fetch(`${base}/v1/decisions?action=SELL`);
    expect(invalid.status).toBe(400);
    expect(jsonObject(await invalid.json()).code).toBe("invalid_action");
  });

  it("exposes sourceAgent attribution and enforces proposal status filters", async () => {
    const all = await fetchJson("/v1/proposals?status=all&limit=50");
    expect(all.count).toBe(2);
    const proposals = jsonArray(all.proposals).map(jsonObject);
    expect(new Set(proposals.map((proposal) => proposal.sourceAgent))).toEqual(
      new Set(["grokbot", "hermes"]),
    );
    const grokbot = proposals.find((proposal) => proposal.proposalId === "proposal-grokbot");
    expect(grokbot?.sourceAgent).toBe("grokbot");

    const approved = await fetchJson("/v1/proposals?status=approved");
    expect(approved.count).toBe(1);
    expect(jsonObject(jsonArray(approved.proposals)[0]).sourceAgent).toBe("hermes");

    const pending = await fetchJson("/v1/proposals?status=pending");
    expect(pending.count).toBe(1);
    expect(jsonObject(jsonArray(pending.proposals)[0]).sourceAgent).toBe("grokbot");

    const invalid = await fetch(`${base}/v1/proposals?status=rejected`);
    expect(invalid.status).toBe(400);
  });

  it("reports settlement status counts and recent unresolved jobs only", async () => {
    const settlements = await fetchJson("/v1/settlements?limit=50");
    expect(settlements.countsByStatus).toMatchObject({
      pending: 1,
      confirmed: 1,
      terminal: 1,
    });
    const jobs = jsonArray(settlements.jobs).map(jsonObject);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.status).toBe("pending");
    expect(jobs[0]?.error).toContain("[url]");
    expect(JSON.stringify(jobs)).not.toContain(MARKERS.rpc);
  });

  it("builds a deterministic bundle and filters secret-looking config keys", () => {
    const input = {
      version: "test",
      generatedAt: "2026-12-27T00:00:00.000Z",
      paperTrading: true,
      proposalMode: "autonomous",
      safetyPause: null,
      safetyPauseReadFailed: false,
      nonSecretConfig: {
        SCAN_INTERVAL_MS: "1000",
        WALLET_PRIVATE_KEY: MARKERS.wallet,
        SOLANA_RPC_URL: RPC_URL,
        COPY_SIGNALS_ENDPOINT: RPC_URL,
      },
      decisions: [],
      settlements: {
        summary: {
          pendingCount: 0,
          pendingNotionalUsd: 0,
          pendingUnpricedCount: 0,
          totalCount: 0,
          readFailed: false,
        },
        jobs: [],
      },
      ledger: {
        openCount: 0,
        closedCount: 0,
        realizedPnlUsd: 0,
        positionsReadFailed: false,
      },
    };
    const first = buildRedactedBugBundle(input);
    const second = buildRedactedBugBundle(input);
    expect(first).toEqual(second);
    expect(first.nonSecretConfig.SCAN_INTERVAL_MS).toBe("1000");
    expect(first.nonSecretConfig.COPY_SIGNALS_ENDPOINT).toBeDefined();
    expect(first.nonSecretConfig.COPY_SIGNALS_ENDPOINT).not.toContain(MARKERS.rpc);
    expect(first.nonSecretConfig.COPY_SIGNALS_ENDPOINT).not.toContain("https://");
    expect(first.nonSecretConfig.WALLET_PRIVATE_KEY).toBeUndefined();
    expect(first.nonSecretConfig.SOLANA_RPC_URL).toBeUndefined();
  });

  it("scrubs header and key/value credentials and refuses credential-shaped gate tags", () => {
    // Synthetic credentials are assembled at runtime so the checked-in source
    // holds no credential-shaped literal for static secret scanners
    // (gitleaks/GitGuardian); the runtime values are exactly the shapes the
    // scrubber must redact.
    const bearer = [
      ["eyJ", "hbGciOiJIUzI1NiJ9"].join(""),
      ["eyJ", "zdWIiOiJwYXBlciJ9"].join(""),
      ["c2ln", "bmF0dXJl", "LXZhbHVl"].join(""),
    ].join(".");
    const basic = ["dXNl", "cjpw", "YXNz"].join("");

    // `Authorization` credentials are masked by header shape even when the
    // value is NOT configured in process.env: the scrubber never relies on
    // exact-secret substitution for protocol credentials.
    const scrubbedBearer = scrubCompanionText(`Authorization: Bearer ${bearer}`);
    expect(scrubbedBearer).not.toContain(bearer);
    expect(scrubbedBearer).toBe("Authorization: Bearer [redacted]");

    const scrubbedBasic = scrubCompanionText(`Proxy-Authorization: Basic ${basic}`);
    expect(scrubbedBasic).not.toContain(basic);
    expect(scrubbedBasic).toBe("Proxy-Authorization: Basic [redacted]");

    const authTokenValue = ["super", "secret", "value", "12345"].join("-");
    const scrubbedJson = scrubCompanionText(`{"authToken":"${authTokenValue}"}`);
    expect(scrubbedJson).not.toContain(authTokenValue);
    expect(scrubbedJson).toBe('{"authToken":"[redacted]"}');

    // Standalone scheme tokens are masked only when token-shaped; prose after
    // "Basic" survives so normal English is never swallowed.
    expect(scrubCompanionText(`retrying with Bearer ${bearer}`)).not.toContain(bearer);
    expect(scrubCompanionText("Basic authentication is required")).toBe(
      "Basic authentication is required",
    );
    const apiKeyName = ["api", "key"].join("_");
    const apiKeyValue = ["abcd", "1234", "secret"].join("");
    expect(scrubCompanionText(`${apiKeyName}=${apiKeyValue}`)).not.toContain(apiKeyValue);
    const passwordName = ["pass", "word"].join("");
    const passwordValue = ["hun", "ter", "2"].join("");
    expect(scrubCompanionText(`${passwordName}: ${passwordValue}`)).not.toContain(passwordValue);

    expect(extractGateTag("[exit-impact] quoted impact too high")).toBe("[exit-impact]");
    expect(extractGateTag("[hot-window:oor] below band")).toBe("[hot-window:oor]");
    // 24 characters after the `sk-` prefix, assembled with splits: the runtime
    // value still exercises the credential-shaped-token scrub, while the
    // checked-in source holds no `sk-` literal.
    const credentialProbe = ["sk", ["abcd", "efgh", "ijkl", "mnop", "qrst", "uvwx"].join("")].join(
      "-",
    );
    expect(extractGateTag(`[${credentialProbe}] leaked credential`)).toBeNull();
    expect(extractGateTag("[redacted] placeholder")).toBeNull();

    const bundle = buildRedactedBugBundle({
      version: "test",
      generatedAt: "2026-12-27T00:00:00.000Z",
      paperTrading: true,
      proposalMode: "autonomous",
      safetyPause: null,
      safetyPauseReadFailed: false,
      nonSecretConfig: {},
      decisions: [
        {
          timestamp: "2026-12-27T00:00:00.000Z",
          cycleId: "cycle-secret-tag",
          action: "ENTER",
          pool: POOL_A,
          poolAddress: POOL_A,
          confidence: 0.5,
          reasoning: `[${credentialProbe}] blocked; [exit-impact] too high; [hot-window:oor] below`,
          executed: false,
          paperTrading: true,
          positionId: null,
          error: null,
          ruleIds: [],
        },
      ],
      settlements: {
        summary: {
          pendingCount: 0,
          pendingNotionalUsd: 0,
          pendingUnpricedCount: 0,
          totalCount: 0,
          readFailed: false,
        },
        jobs: [],
      },
      ledger: {
        openCount: 0,
        closedCount: 0,
        realizedPnlUsd: 0,
        positionsReadFailed: false,
      },
    });
    expect(bundle.recentDecisions[0]?.gateTag).toBe("[exit-impact]");
    expect(bundle.gateRejectionHistogram.map((entry) => entry.tag)).toEqual([
      "[exit-impact]",
      "[hot-window:oor]",
    ]);
    expect(JSON.stringify(bundle)).not.toContain(credentialProbe);
  });

  it("wires the production HttpStatusServerLive layer with its DB handle", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-companion-live-layer-"));
    const dbPath = path.join(home, "prism.db");
    const port = ephemeralPort();
    const runtime = ManagedRuntime.make(
      Layer.provideMerge(
        HttpStatusServerLive(appConfig({ agentHttpPort: port, sqliteDbPath: dbPath })),
        Layer.merge(AgentStateMutable().layer, DbLive(dbPath)),
      ),
    );
    try {
      const db = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* DbService;
        }),
      );
      const now = Date.now();
      await runtime.runPromise(
        db.insertProposal(
          proposalRow({
            proposalId: "live-layer-pending",
            poolAddress: POOL_A,
            sourceAgent: "grokbot",
            proposedAt: now - 1_000,
            expiresAt: now + 1_800_000,
            reasoning: "pending handoff",
          }),
          50,
        ),
      );
      await runtime.runPromise(
        db.insertProposal(
          proposalRow({
            proposalId: "live-layer-approved",
            poolAddress: POOL_B,
            sourceAgent: "hermes",
            proposedAt: now - 2_000,
            expiresAt: now + 1_800_000,
            reasoning: "approved handoff",
          }),
          50,
        ),
      );
      await runtime.runPromise(db.setProposalStatus("live-layer-approved", "approved"));
      await runtime.runPromise(
        db.savePosition(
          makePosition({
            positionId: "live-layer-closed",
            poolAddress: POOL_A,
            closedAt: now - 60_000,
            realizedPnlUsd: 1,
          }),
        ),
      );

      const server = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* HttpStatusServerService;
        }),
      );
      await Effect.runPromise(server.start());
      const base = `http://127.0.0.1:${port}`;
      try {
        const approvedResponse = await fetch(`${base}/v1/proposals?status=approved`);
        expect(approvedResponse.status).toBe(200);
        const approved = jsonObject(await approvedResponse.json());
        expect(approved.count).toBe(1);
        expect(jsonObject(jsonArray(approved.proposals)[0]).proposalId).toBe("live-layer-approved");

        const bundleResponse = await fetch(`${base}/v1/bug-bundle`);
        expect(bundleResponse.status).toBe(200);
        const bundle = jsonObject(await bundleResponse.json());
        const ledger = jsonObject(bundle.ledgerSummary);
        expect(ledger.closedCount).toBe(1);
      } finally {
        await Effect.runPromise(server.stop());
      }
    } finally {
      await runtime.dispose();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
