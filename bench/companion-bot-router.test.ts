import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildOpenCardDocumentFromPositions,
  buildPnlCardDocumentFromSummary,
  createCompanionBotHttpClient,
  createCompanionBotRouter,
  formatCompanionBotEvent,
  parseCompanionBotCommand,
  parseCompanionBotEvent,
  type CompanionPnlPeriod,
  type CompanionPosition,
  type CompanionSummary,
} from "../engine/companion-bot-router.js";
import { flattenCompanionCard, type CompanionCardFlatDocument } from "../engine/companion-cards.js";
import type { CompanionEvent, CompanionEventType } from "../engine/companion-events.js";
import { HttpStatusServer } from "../engine/http-status-server.js";
import { DbLive } from "../engine/db-service.js";
import { DbService, type AgentStateApi } from "../engine/services.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";
import type { JsonValue } from "../engine/types.js";
import { defaultAppConfig, makePosition } from "./helpers.js";

/**
 * Channel-agnostic companion bot router.
 *
 * Verifies the security contract first (guard before any read, fail-closed
 * allowlist, read-only default), then deterministic card/status/scan output,
 * ledger-read honesty, secret hygiene, SSE formatting, and the additive
 * `/v1/summary?include=pnl` closed-performance block the `/pnl` card needs.
 */

const CHAT = "424242";

function jsonResponse(body: JsonValue, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function readJson(response: Response): Promise<JsonValue> {
  const value: JsonValue = await response.json();
  return value;
}

function isJsonObjectValue(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  if (value === null || Array.isArray(value)) return false;
  return Object.prototype.toString.call(value) === "[object Object]";
}

function asObject(value: JsonValue): { readonly [key: string]: JsonValue } | null {
  return isJsonObjectValue(value) ? value : null;
}

interface RecordedFetch {
  readonly fetch: typeof globalThis.fetch;
  readonly calls: string[];
}

function routeFetch(
  routes: Readonly<Record<string, { readonly body: JsonValue; readonly status?: number }>>,
): RecordedFetch {
  const calls: string[] = [];
  const impl = async (input: RequestInfo | URL): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    const pathname = new URL(url).pathname;
    const route = routes[pathname];
    if (route === undefined) {
      return jsonResponse({ ok: false, error: "not_found", message: "not found" }, 404);
    }
    return jsonResponse(route.body, route.status ?? 200);
  };
  const fetchImpl = Object.assign(impl, { preconnect: () => undefined });
  return { fetch: fetchImpl, calls };
}

function summaryBody(overrides: Readonly<Record<string, JsonValue>> = {}): JsonValue {
  return {
    schemaVersion: 1,
    timestamp: "2026-12-27T00:00:00.000Z",
    version: "0.8.0",
    paperTrading: true,
    running: true,
    healthy: true,
    dbReadable: true,
    positionsReadFailed: false,
    safetyPause: null,
    walletUsd: 845,
    deployedUsd: 155,
    equityUsd: 1_000,
    realizedPnlUsd: 7.5,
    realizedPnlSol: 0.05,
    openCount: 2,
    maxOpenPositions: 3,
    ...overrides,
  };
}

function pnlPerformance(): JsonValue {
  const period = (overrides: Readonly<Record<string, JsonValue>> = {}): JsonValue => ({
    closedPositions: 4,
    winRatePct: 75,
    realizedPnlUsd: 12.34,
    realizedPnlPct: 8,
    capitalDeployedUsd: 154.25,
    feesEarnedUsd: 2.1,
    bestTradeUsd: 20,
    worstTradeUsd: -4,
    ...overrides,
  });
  return {
    periods: {
      "all-time": period(),
      "7d": period({ closedPositions: 2, winRatePct: 100, realizedPnlUsd: 8 }),
      "30d": period({ closedPositions: 3 }),
      "90d": period({ closedPositions: 4 }),
    },
  };
}

function positionsBody(overrides: Readonly<Record<string, JsonValue>> = {}): JsonValue {
  return {
    schemaVersion: 1,
    timestamp: "2026-12-27T00:00:00.000Z",
    dbReadable: true,
    positionsReadFailed: false,
    count: 2,
    totalValueUsd: 155,
    totalUnrealizedPnlUsd: 5,
    totalAccruedFeesUsd: 3,
    positions: [
      {
        positionId: "paper-launch-1",
        poolAddress: "PoolLaunch111111111111111111111111111111",
        pair: "SOL/USDC",
        lane: "launch",
        inRange: true,
        oorSide: null,
        openedAt: "2026-12-26T22:30:00.000Z",
        ageMinutes: 90,
        entryUsd: 100,
        currentUsd: 101.5,
        accruedFeesUsd: 2,
        unrealizedPnlUsd: 3.5,
        unrealizedPnlPct: 3.5,
        lowerBinId: 90,
        upperBinId: 110,
        activeBinId: 100,
      },
      {
        positionId: "paper-normal-2",
        poolAddress: "PoolNormal111111111111111111111111111111",
        pair: "BONK/SOL",
        lane: "normal",
        inRange: false,
        oorSide: "below",
        openedAt: "2026-12-26T20:00:00.000Z",
        ageMinutes: 240,
        entryUsd: 50,
        currentUsd: 48.5,
        accruedFeesUsd: 1,
        unrealizedPnlUsd: 1.5,
        unrealizedPnlPct: 3,
        lowerBinId: 40,
        upperBinId: 60,
        activeBinId: 30,
      },
    ],
    ...overrides,
  };
}

const CARD_POSITIONS: ReadonlyArray<CompanionPosition> = [
  {
    positionId: "paper-launch-1",
    poolAddress: "PoolLaunch111111111111111111111111111111",
    pair: "SOL/USDC",
    lane: "launch",
    inRange: true,
    oorSide: null,
    openedAt: "2026-12-26T22:30:00.000Z",
    ageMinutes: 90,
    entryUsd: 100,
    currentUsd: 101.5,
    accruedFeesUsd: 2,
    unrealizedPnlUsd: 3.5,
    unrealizedPnlPct: 3.5,
    lowerBinId: 90,
    upperBinId: 110,
    activeBinId: 100,
  },
  {
    positionId: "paper-normal-2",
    poolAddress: "PoolNormal111111111111111111111111111111",
    pair: "BONK/SOL",
    lane: "normal",
    inRange: false,
    oorSide: "below",
    openedAt: "2026-12-26T20:00:00.000Z",
    ageMinutes: 240,
    entryUsd: 50,
    currentUsd: 48.5,
    accruedFeesUsd: 1,
    unrealizedPnlUsd: 1.5,
    unrealizedPnlPct: 3,
    lowerBinId: 40,
    upperBinId: 60,
    activeBinId: 30,
  },
];

function typedPnlPeriod(overrides: Partial<CompanionPnlPeriod> = {}): CompanionPnlPeriod {
  return {
    closedPositions: 4,
    winRatePct: 75,
    realizedPnlUsd: 12.34,
    realizedPnlPct: 8,
    capitalDeployedUsd: 154.25,
    feesEarnedUsd: 2.1,
    bestTradeUsd: 20,
    worstTradeUsd: -4,
    ...overrides,
  };
}

function scanBody(): JsonValue {
  return {
    schemaVersion: 1,
    timestamp: "2026-12-27T00:00:00.000Z",
    lastCycleAt: "2026-12-26T23:59:00.000Z",
    slots: {
      open: 2,
      max: 3,
      byLane: { normal: 1, "hot-window": 0, launch: 1, "fallen-angel": 0 },
    },
    pools: [
      {
        poolAddress: "PoolGate1111111111111111111111111111111",
        action: "ENTER",
        confidence: 0.72,
        executed: false,
        cycleId: "cycle-1",
        timestamp: "2026-12-26T23:58:00.000Z",
        reasoning: "[candidate-gate] rejected",
        gates: ["candidate-gate", "fee-il-gate"],
        ruleIds: ["R-1"],
        error: null,
      },
    ],
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

const BLOOD_SHIM = fileURLToPath(new URL("./fixtures/blood-ta-enter-shim.ts", import.meta.url));

/** A stand-in Blood binary: logs the subcommand, copies the payload, writes a fixed frame. */
function installFakeBlood(frameText: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-companion-router-blood-"));
  const bin = path.join(dir, "prism-blood-kernels");
  const subcommandLog = path.join(dir, "subcommand.txt");
  const payloadPath = path.join(dir, "payload.json");
  const framePath = path.join(dir, "frame.txt");
  fs.writeFileSync(framePath, frameText);
  // The router authorizes through the Blood-primary companion-guard family, so
  // the `serve` kernel worker delegates to the shared test shim while the card
  // render subcommand still reports the captured frame.
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$1" = "serve" ]; then exec '${BLOOD_SHIM}' serve; fi\nprintf '%s' "$1" > '${subcommandLog}'\ncp "$2" '${payloadPath}'\ncat '${framePath}' > "$3"\n`,
  );
  fs.chmodSync(bin, 0o755);
  vi.stubEnv("PRISM_BLOOD_BIN", bin);
  return { subcommandLog, payloadPath };
}

function routerWith(
  fetchImpl: typeof globalThis.fetch,
  overrides: Partial<Parameters<typeof createCompanionBotRouter>[0]> = {},
) {
  return createCompanionBotRouter({
    apiBaseUrl: "http://127.0.0.1:18790",
    allowlistedChatIds: [CHAT],
    fetch: fetchImpl,
    now: () => 1_760_000_000_000,
    ...overrides,
  });
}

describe("companion bot command parsing", () => {
  it("parses Telegram/Discord/Slack commands and pnl flags", () => {
    expect(parseCompanionBotCommand({ text: "/open", channel: "telegram" })).toMatchObject({
      command: "open",
      period: "all-time",
      privacy: "usd",
      hideTipHint: false,
    });
    expect(
      parseCompanionBotCommand({ text: "/pnl@PrismBot % 7d no-tip", channel: "telegram" }),
    ).toMatchObject({
      command: "pnl",
      period: "7d",
      privacy: "percent",
      hideTipHint: true,
    });
    expect(parseCompanionBotCommand({ text: "/start", channel: "telegram" })?.command).toBe("help");
    expect(
      parseCompanionBotCommand({ text: "<@123456> !pnl 30d", channel: "discord" })?.period,
    ).toBe("30d");
    expect(parseCompanionBotCommand({ text: "@PrismBot /status", channel: "slack" })?.command).toBe(
      "status",
    );
    expect(parseCompanionBotCommand({ text: "hello", channel: "telegram" })).toBeNull();
  });

  it("applies the bot's default percent/no-tip settings unless a flag overrides them", () => {
    expect(
      parseCompanionBotCommand({
        text: "/pnl",
        channel: "telegram",
        defaultPrivacy: "percent",
        defaultHideTipHint: true,
      }),
    ).toMatchObject({ privacy: "percent", hideTipHint: true });
  });
});

describe("companion bot guard-first routing", () => {
  it("denies an unallowlisted chat before any HTTP read", async () => {
    const recorded = routeFetch({ "/v1/positions": { body: positionsBody() } });
    const router = routerWith(recorded.fetch);
    const reply = await router.handle({ chatId: "999", text: "/open", channel: "telegram" });
    expect(reply.ok).toBe(false);
    expect(reply.verdict).toBe("unallowlisted-chat");
    expect(reply.text).toContain("not allowlisted");
    expect(recorded.calls).toEqual([]);
  });

  it("denies mutation commands under the read-only default without a fetch", async () => {
    const recorded = routeFetch({});
    const router = routerWith(recorded.fetch);
    const reply = await router.handle({ chatId: CHAT, text: "/close pos-1", channel: "telegram" });
    expect(reply.ok).toBe(false);
    expect(reply.verdict).toBe("mutations-disabled");
    expect(recorded.calls).toEqual([]);
  });

  it("denies unknown commands and serves /help locally", async () => {
    const recorded = routeFetch({});
    const router = routerWith(recorded.fetch);
    const unknown = await router.handle({ chatId: CHAT, text: "/wat", channel: "telegram" });
    expect(unknown.verdict).toBe("unknown-command");
    const help = await router.handle({ chatId: CHAT, text: "/help", channel: "telegram" });
    expect(help.ok).toBe(true);
    expect(help.text).toContain("/open");
    expect(recorded.calls).toEqual([]);
  });
});

describe("companion bot read commands", () => {
  it("renders /open through the Blood card frame", async () => {
    const recorded = routeFetch({ "/v1/positions": { body: positionsBody() } });
    const router = routerWith(recorded.fetch);
    const fake = installFakeBlood("PRISM · OPEN POSITIONS\nPowered by Prism\n");
    const reply = await router.handle({ chatId: CHAT, text: "/open", channel: "telegram" });
    expect(reply.ok).toBe(true);
    expect(reply.text).toBe("PRISM · OPEN POSITIONS\nPowered by Prism");
    expect(fs.readFileSync(fake.subcommandLog, "utf8")).toBe("companion-card");
    // SAFETY: the fake Blood binary copied the flattened companion-card wire document.
    const payload = JSON.parse(
      fs.readFileSync(fake.payloadPath, "utf8"),
    ) as CompanionCardFlatDocument;
    expect(payload).toEqual(
      flattenCompanionCard(buildOpenCardDocumentFromPositions(CARD_POSITIONS, 1_760_000_000_000)),
    );
    expect(payload.positions.map((position) => position.pair)).toEqual(["SOL/USDC", "BONK/SOL"]);
    expect(recorded.calls).toEqual(["http://127.0.0.1:18790/v1/positions"]);
  });

  it("refuses to render an empty card when the position ledger read failed", async () => {
    const recorded = routeFetch({
      "/v1/positions": {
        body: positionsBody({ positions: [], count: 0, positionsReadFailed: true }),
      },
    });
    const router = routerWith(recorded.fetch);
    const reply = await router.handle({ chatId: CHAT, text: "/open", channel: "telegram" });
    expect(reply.ok).toBe(false);
    expect(reply.text).toContain("could not be read");
    expect(reply.text).not.toContain("no open positions");
  });

  it("renders a percent-only /pnl card and hides the tip hint", async () => {
    const recorded = routeFetch({
      "/v1/summary": { body: summaryBody({ pnl: pnlPerformance() }) },
    });
    const router = routerWith(recorded.fetch);
    const frame = [
      "PRISM · PNL CARD · 7D",
      "closed 2 · win rate 100.0%",
      "realized +8.00%",
      "Powered by Prism",
    ].join("\n");
    const fake = installFakeBlood(`${frame}\n`);
    const reply = await router.handle({
      chatId: CHAT,
      text: "/pnl % 7d no-tip",
      channel: "telegram",
    });
    expect(reply.ok).toBe(true);
    expect(reply.text).toBe(frame);
    expect(reply.text).not.toContain("$");
    expect(reply.text).not.toContain("tips:");
    // SAFETY: the fake Blood binary copied the flattened companion-card wire document.
    const payload = JSON.parse(
      fs.readFileSync(fake.payloadPath, "utf8"),
    ) as CompanionCardFlatDocument;
    expect(payload).toMatchObject({
      card: "pnl",
      period: "7d",
      privacy: "percent",
      hide_tip_hint: true,
      closed_positions: 2,
      win_rate_bps: 10_000,
      realized_pnl_cents: 800,
      realized_pnl_bps: 800,
    });
    expect(recorded.calls).toEqual(["http://127.0.0.1:18790/v1/summary?include=pnl"]);
  });

  it("does not fabricate a PnL card when the daemon has no closed-performance block", async () => {
    const recorded = routeFetch({ "/v1/summary": { body: summaryBody() } });
    const router = routerWith(recorded.fetch);
    const reply = await router.handle({ chatId: CHAT, text: "/pnl", channel: "telegram" });
    expect(reply.ok).toBe(false);
    expect(reply.text).toContain("unavailable");
    expect(reply.text).not.toContain("no closed trades yet");
  });

  it("reports unknown exposure instead of zeros when the ledger read failed", async () => {
    const recorded = routeFetch({
      "/v1/summary": {
        body: summaryBody({ positionsReadFailed: true, dbReadable: false }),
      },
    });
    const router = routerWith(recorded.fetch);
    const status = await router.handle({ chatId: CHAT, text: "/status", channel: "telegram" });
    expect(status.text).toContain("ledger read failed");
    expect(status.text).not.toContain("realized $0.00");
    const pnl = await router.handle({ chatId: CHAT, text: "/pnl", channel: "telegram" });
    expect(pnl.ok).toBe(false);
    expect(pnl.text).toContain("could not be read");
  });

  it("renders /status and /scan from the versioned envelopes", async () => {
    const recorded = routeFetch({
      "/v1/summary": { body: summaryBody() },
      "/v1/scan/latest": { body: scanBody() },
    });
    const router = routerWith(recorded.fetch);
    const status = await router.handle({ chatId: CHAT, text: "/status", channel: "telegram" });
    expect(status.text).toContain("mode paper · running yes · healthy yes");
    expect(status.text).toContain("equity $1000.00");
    expect(status.text).toContain("open 2/3");
    const scan = await router.handle({ chatId: CHAT, text: "/scan", channel: "telegram" });
    expect(scan.text).toContain("slots 2/3");
    expect(scan.text).toContain("candidate-gate");
    expect(scan.text).toContain("fee-il-gate");
  });

  it("returns a clean, redacted error for an HTTP failure", async () => {
    const recorded = routeFetch({
      "/v1/summary": {
        body: { ok: false, error: "boom", message: "see https://secret.example/token" },
        status: 503,
      },
    });
    const router = routerWith(recorded.fetch);
    const reply = await router.handle({ chatId: CHAT, text: "/status", channel: "telegram" });
    expect(reply.ok).toBe(false);
    expect(reply.text).toContain("HTTP 503");
    expect(reply.text).not.toContain("https://secret.example");
  });

  it("rejects a malformed /v1 payload instead of inventing values", async () => {
    const recorded = routeFetch({
      "/v1/positions": { body: { schemaVersion: 1, positions: [] } },
    });
    const router = routerWith(recorded.fetch);
    const reply = await router.handle({ chatId: CHAT, text: "/open", channel: "telegram" });
    expect(reply.ok).toBe(false);
    expect(reply.text).toContain("unexpected /v1 payload");
  });

  it("never includes URLs, wallet keys, or RPC secrets in the card payload or frame", async () => {
    const recorded = routeFetch({
      "/v1/positions": { body: positionsBody() },
    });
    const router = routerWith(recorded.fetch);
    const fake = installFakeBlood("PRISM · OPEN POSITIONS\nPowered by Prism\n");
    const reply = await router.handle({ chatId: CHAT, text: "/open", channel: "telegram" });
    const payload = fs.readFileSync(fake.payloadPath, "utf8");
    for (const secret of ["https://", "WALLET_PRIVATE_KEY", "SOLANA_RPC_URL", ".env"]) {
      expect(reply.text).not.toContain(secret);
      expect(payload).not.toContain(secret);
    }
  });
});

describe("companion bot card builders", () => {
  it("builds the /open document from versioned positions", () => {
    const document = buildOpenCardDocumentFromPositions(CARD_POSITIONS, 1_760_000_000_000);
    expect(document.card).toBe("open");
    expect(document.positions).toHaveLength(2);
    expect(document.totals.entryUsdCents).toBe(15_000);
    expect(document.totals.unrealizedPnlUsdCents).toBe(500);
  });

  it("builds the /pnl document only when the period block exists", () => {
    const summary: CompanionSummary = {
      schemaVersion: 1,
      version: "0.8.0",
      paperTrading: true,
      running: true,
      healthy: true,
      dbReadable: true,
      positionsReadFailed: false,
      safetyPause: null,
      walletUsd: 845,
      deployedUsd: 155,
      equityUsd: 1_000,
      realizedPnlUsd: 7.5,
      realizedPnlSol: 0.05,
      openCount: 2,
      maxOpenPositions: 3,
      pnl: {
        periods: {
          "all-time": typedPnlPeriod(),
          "7d": typedPnlPeriod({ closedPositions: 2 }),
          "30d": typedPnlPeriod({ closedPositions: 3 }),
          "90d": typedPnlPeriod(),
        },
      },
    };
    const document = buildPnlCardDocumentFromSummary(summary, "30d", "percent", true);
    expect(document?.card).toBe("pnl");
    expect(document?.privacy).toBe("percent");
    expect(document?.closedPositions).toBe(3);
    const withoutPnl: CompanionSummary = {
      ...summary,
      pnl: undefined,
    };
    const missing = buildPnlCardDocumentFromSummary(withoutPnl, "30d", "usd", false);
    expect(missing).toBeNull();
  });
});

function eventOf(
  type: CompanionEventType,
  payload: Readonly<Record<string, JsonValue>>,
): CompanionEvent {
  return {
    schemaVersion: 1,
    id: 42,
    type,
    timestamp: "2026-12-27T00:00:00.000Z",
    payload,
  };
}

describe("companion bot SSE formatting", () => {
  it("renders every lifecycle event with structured fields only", () => {
    const cases: ReadonlyArray<[CompanionEventType, Readonly<Record<string, JsonValue>>, string]> =
      [
        ["position.opened", { pair: "SOL/USDC", lane: "launch", entryUsd: 100 }, "POSITION OPENED"],
        [
          "position.closed",
          { pair: "SOL/USDC", lane: "launch", realizedPnlUsd: 1.23, realizedPnlSol: 0.01 },
          "POSITION CLOSED",
        ],
        [
          "position.rebalanced",
          { pair: "SOL/USDC", lane: "normal", lowerBinId: 10, upperBinId: 20, activeBinId: 15 },
          "POSITION REBALANCED",
        ],
        [
          "position.oor",
          {
            pair: "SOL/USDC",
            lane: "normal",
            side: "below",
            activeBinId: 5,
            lowerBinId: 10,
            upperBinId: 20,
          },
          "OUT OF RANGE",
        ],
        [
          "safety_pause.triggered",
          {
            reason: "daily_drawdown https://secret.example",
            triggeredAt: "2026-12-27T00:00:00.000Z",
          },
          "SAFETY PAUSE",
        ],
        [
          "safety_pause.resolved",
          {
            reason: "daily_drawdown",
            triggeredAt: "2026-12-27T00:00:00.000Z",
            resolvedAt: "2026-12-27T01:00:00.000Z",
          },
          "SAFETY PAUSE RESOLVED",
        ],
        [
          "proposal.created",
          {
            proposalId: "prop-123456789",
            action: "ENTER",
            confidence: 0.7,
            expiresAt: "2026-12-27T00:30:00.000Z",
          },
          "PROPOSAL CREATED",
        ],
      ];
    for (const [type, payload, expected] of cases) {
      const text = formatCompanionBotEvent(eventOf(type, payload));
      expect(text, type).toContain(expected);
      expect(text, type).not.toContain("https://");
      expect(text, type).not.toContain("WALLET_PRIVATE_KEY");
    }
    expect(formatCompanionBotEvent(eventOf("scan.completed", { scanned: 3 }))).toBeNull();
  });

  it("parses only known event envelopes", () => {
    const event: JsonValue = {
      schemaVersion: 1,
      id: 1,
      type: "position.closed",
      timestamp: "2026-12-27T00:00:00.000Z",
      payload: { pair: "SOL/USDC", realizedPnlUsd: 1.23 },
    };
    expect(parseCompanionBotEvent(event)).not.toBeNull();
    expect(
      parseCompanionBotEvent({
        schemaVersion: 1,
        id: 1,
        type: "unknown.event",
        timestamp: "2026-12-27T00:00:00.000Z",
        payload: {},
      }),
    ).toBeNull();
  });
});

// ─── /v1/summary?include=pnl integration ────────────────────────────────────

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

function snapshot(): PrismStateSnapshot {
  return {
    programStartTime: Date.now(),
    scanCount: 1,
    lastCycleAt: Date.now(),
    portfolio: {
      totalValueUsd: 1_000,
      unrealizedPnlUsd: 0,
      realizedPnlUsd: 0,
      openPositions: 0,
      maxPositions: 3,
      walletBalanceUsd: 1_000,
    },
    positions: [],
    recentDecisions: [],
    agentPolicy: {
      mode: "autonomous",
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

describe("companion /v1/summary?include=pnl", () => {
  it("summarizes closed trades by card period and renders /pnl from live daemon state", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-companion-router-"));
    const dbPath = path.join(home, "prism.db");
    const runtime = ManagedRuntime.make(DbLive(dbPath));
    try {
      const db = await runtime.runPromise(
        Effect.gen(function* () {
          return yield* DbService;
        }),
      );
      const now = Date.now();
      const day = 24 * 60 * 60 * 1000;
      await runtime.runPromise(
        Effect.gen(function* () {
          yield* db.savePosition(
            makePosition({
              positionId: "paper-win-7d",
              poolAddress: "PoolWin11111111111111111111111111111111",
              paperExitedAt: now - 2 * day,
              realizedPnlUsd: 12.5,
              depositedUsd: 100,
              cumulativeFeesClaimedUsd: 3,
            }),
          );
          yield* db.savePosition(
            makePosition({
              positionId: "paper-win-30d",
              poolAddress: "PoolWin22222222222222222222222222222222",
              paperExitedAt: now - 10 * day,
              realizedPnlUsd: 4,
              depositedUsd: 100,
              cumulativeFeesClaimedUsd: 2,
            }),
          );
          yield* db.savePosition(
            makePosition({
              positionId: "paper-loss-90d",
              poolAddress: "PoolLoss3333333333333333333333333333333",
              paperExitedAt: now - 40 * day,
              realizedPnlUsd: -5,
              depositedUsd: 100,
              cumulativeFeesClaimedUsd: 1,
            }),
          );
        }),
      );
      const port = ephemeralPort();
      const server = new HttpStatusServer(
        defaultAppConfig({ agentHttpPort: port, paperTrading: true }),
        mockState(),
        { db },
      );
      await Effect.runPromise(server.start());
      const base = `http://127.0.0.1:${String(port)}`;
      try {
        const response = await fetch(`${base}/v1/summary?include=pnl`);
        const body = await readJson(response);
        expect(body).toMatchObject({
          schemaVersion: 1,
          positionsReadFailed: false,
        });
        expect(asObject(body)?.["pnl"]).toBeDefined();
        const client = createCompanionBotHttpClient({ apiBaseUrl: base });
        const summary = await client.getSummary({ includePnl: true });
        expect(summary.ok).toBe(true);
        if (!summary.ok) throw new Error("summary read failed");
        expect(summary.value.pnl?.periods["7d"].closedPositions).toBe(1);
        expect(summary.value.pnl?.periods["7d"].realizedPnlUsd).toBe(12.5);
        expect(summary.value.pnl?.periods["30d"].closedPositions).toBe(2);
        expect(summary.value.pnl?.periods["90d"].closedPositions).toBe(3);
        expect(summary.value.pnl?.periods["all-time"].winRatePct).toBeCloseTo(66.666, 2);
        expect(summary.value.pnl?.periods["all-time"].bestTradeUsd).toBe(12.5);
        expect(summary.value.pnl?.periods["all-time"].worstTradeUsd).toBe(-5);

        const fake = installFakeBlood(
          "PRISM · PNL CARD · 30D\nclosed 2 · win rate 100.0%\nrealized +8.00%\nPowered by Prism\n",
        );
        const router = createCompanionBotRouter({
          apiBaseUrl: base,
          allowlistedChatIds: [CHAT],
        });
        const reply = await router.handle({
          chatId: CHAT,
          text: "/pnl 30d %",
          channel: "telegram",
        });
        expect(reply.ok).toBe(true);
        expect(reply.text).toContain("PRISM · PNL CARD · 30D");
        expect(reply.text).toContain("closed 2");
        expect(reply.text).not.toContain("$");
        // SAFETY: the fake Blood binary copied the flattened companion-card wire document.
        const payload = JSON.parse(
          fs.readFileSync(fake.payloadPath, "utf8"),
        ) as CompanionCardFlatDocument;
        expect(payload).toMatchObject({
          card: "pnl",
          period: "30d",
          privacy: "percent",
          closed_positions: 2,
        });
      } finally {
        await Effect.runPromise(server.stop());
      }
    } finally {
      await runtime.dispose();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
