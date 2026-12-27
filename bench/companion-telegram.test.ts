import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseTelegramChatIds,
  resolveTelegramCompanionSettings,
  scrubTelegramSecret,
  TelegramCompanionBot,
  type TelegramCompanionSettings,
} from "../engine/companion-telegram.js";
import type { Logger } from "../engine/logger.js";
import type { JsonValue } from "../engine/types.js";

/**
 * Local-first BYO Telegram adapter.
 *
 * No network: the bot takes an injected `fetch`, `AbortSignal` factory, sleep
 * and logger. Covered failures: missing/invalid startup settings, unallowlisted
 * chats, token scrubbing on transport errors, delivery isolation, long-poll
 * offset advancement, SSE replay with `Last-Event-ID`, and the CLI's
 * fail-closed `init`/`run`/`card` behavior.
 */

const TOKEN = "123456:telegram-test-token-value";
const CHAT_ID = "424242";
const PORT = 18_790;

function settings(overrides: Partial<TelegramCompanionSettings> = {}): TelegramCompanionSettings {
  return {
    token: TOKEN,
    allowedChatIds: [Number(CHAT_ID)],
    apiBaseUrl: `http://127.0.0.1:${String(PORT)}`,
    pollTimeoutSeconds: 0,
    ...overrides,
  };
}

interface RecordedCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

interface RecordedFetch {
  readonly fetch: typeof globalThis.fetch;
  readonly calls: RecordedCall[];
}

function makeFetch(
  handler: (url: string, init: RequestInit | undefined) => Promise<Response>,
): RecordedFetch {
  const calls: RecordedCall[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    return handler(url, init);
  };
  const fetchImpl = Object.assign(impl, { preconnect: () => undefined });
  return { fetch: fetchImpl, calls };
}

function isStringBody(body: BodyInit | null | undefined): body is string {
  return Object.prototype.toString.call(body) === "[object String]";
}

function requestBodyText(body: BodyInit | null | undefined): string {
  if (body === null || body === undefined) return "";
  if (isStringBody(body)) return body;
  return JSON.stringify(body) ?? "";
}

function json(body: JsonValue, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface CapturedLog {
  readonly level: string;
  readonly message: string;
  readonly data: string;
}

function capturingLogger() {
  const logs: CapturedLog[] = [];
  type LoggerData = Parameters<Logger["warn"]>[1];
  const push = (level: string) => (message: string, data?: LoggerData) => {
    logs.push({ level, message, data: JSON.stringify(data ?? null) });
  };
  return {
    logger: { info: push("info"), warn: push("warn"), error: push("error") },
    logs,
  };
}

function summaryBody() {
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
    openCount: 0,
    maxOpenPositions: 3,
  } satisfies JsonValue;
}

function update(updateId: number, chatId: number, text: string): JsonValue {
  return {
    update_id: updateId,
    message: { message_id: updateId, chat: { id: chatId, type: "private" }, text },
  };
}

describe("Telegram companion settings", () => {
  it("fails closed on a missing token without echoing a value", () => {
    expect(() =>
      resolveTelegramCompanionSettings({
        env: {},
        apiBaseUrl: `http://127.0.0.1:${String(PORT)}`,
      }),
    ).toThrow(/TELEGRAM_BOT_TOKEN is required/);
  });

  it("fails closed on a missing or invalid chat allowlist", () => {
    expect(() =>
      resolveTelegramCompanionSettings({
        env: { TELEGRAM_BOT_TOKEN: TOKEN },
        apiBaseUrl: `http://127.0.0.1:${String(PORT)}`,
      }),
    ).toThrow(/TELEGRAM_ALLOWED_CHAT_IDS must list at least one/);
    expect(() =>
      resolveTelegramCompanionSettings({
        env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_CHAT_IDS: "123,not-a-chat-id" },
        apiBaseUrl: `http://127.0.0.1:${String(PORT)}`,
      }),
    ).toThrow(/comma-separated list of integer chat ids/);
  });

  it("refuses non-loopback Prism API URLs by default", () => {
    expect(() =>
      resolveTelegramCompanionSettings({
        env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ALLOWED_CHAT_IDS: CHAT_ID },
        apiBaseUrl: "http://10.1.2.3:18790",
      }),
    ).toThrow(/loopback/);
  });

  it("revalidates startup settings at the bot boundary", () => {
    expect(() => new TelegramCompanionBot(settings({ token: "" }))).toThrow(
      /TELEGRAM_BOT_TOKEN is required/,
    );
    expect(() => new TelegramCompanionBot(settings({ allowedChatIds: [] }))).toThrow(
      /TELEGRAM_ALLOWED_CHAT_IDS must list at least one/,
    );
    expect(
      () => new TelegramCompanionBot(settings({ apiBaseUrl: "http://example.invalid:18790" })),
    ).toThrow(/loopback/);
  });

  it("accepts IPv6 loopback and de-duplicates chat ids", () => {
    const resolved = resolveTelegramCompanionSettings({
      env: {
        TELEGRAM_BOT_TOKEN: TOKEN,
        TELEGRAM_ALLOWED_CHAT_IDS: ` ${CHAT_ID}, -1001234567890, ${CHAT_ID} `,
      },
      apiBaseUrl: "http://[::1]:18790",
    });
    expect(resolved.apiBaseUrl).toBe("http://[::1]:18790");
    expect(resolved.allowedChatIds).toEqual([424242, -1001234567890]);
    expect(parseTelegramChatIds(undefined)).toEqual([]);
  });

  it("scrubs the token and Telegram URLs from arbitrary error text", () => {
    const text = scrubTelegramSecret(
      `request failed: https://api.telegram.org/bot${TOKEN}/getUpdates?offset=0 token=${TOKEN}`,
      TOKEN,
    );
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("https://api.telegram.org/bot123456");
    expect(text).toContain("[redacted]");
  });
});

describe("Telegram long polling", () => {
  it("answers an allowlisted /status command and advances the update offset", async () => {
    const { logger } = capturingLogger();
    const sent: string[] = [];
    let resolveSent: (() => void) | null = null;
    const sentReady = new Promise<void>((resolve) => {
      resolveSent = resolve;
    });
    let updateCalls = 0;
    let resolveSecondPoll: (() => void) | null = null;
    const secondPoll = new Promise<void>((resolve) => {
      resolveSecondPoll = resolve;
    });
    const recorded = makeFetch(async (url, init) => {
      if (url.includes("/getUpdates")) {
        updateCalls += 1;
        if (updateCalls === 1) {
          return json({ ok: true, result: [update(7, Number(CHAT_ID), "/status")] });
        }
        resolveSecondPoll?.();
        return json({ ok: true, result: [] });
      }
      if (url.endsWith("/v1/summary")) return json(summaryBody());
      if (url.includes("/sendMessage")) {
        sent.push(requestBodyText(init?.body));
        resolveSent?.();
        return json({ ok: true, result: { message_id: 1 } });
      }
      return json({ ok: false, description: "unexpected" }, 404);
    });
    const bot = new TelegramCompanionBot(settings(), {
      fetch: recorded.fetch,
      sse: false,
      logger,
      sleep: async () => undefined,
    });
    const running = bot.run();
    await sentReady;
    await secondPoll;
    bot.stop();
    await running;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("PRISM · STATUS");
    expect(sent[0]).toContain("mode paper");
    const secondPollCall = recorded.calls.filter((call) => call.url.includes("/getUpdates"))[1];
    expect(secondPollCall?.url).toContain("offset=8");
  });

  it("drops an unallowlisted chat before any Prism read or send", async () => {
    const { logger } = capturingLogger();
    let resolvePolled: (() => void) | null = null;
    const polled = new Promise<void>((resolve) => {
      resolvePolled = resolve;
    });
    let bot: TelegramCompanionBot;
    const recorded = makeFetch(async (url) => {
      if (url.includes("/getUpdates")) {
        resolvePolled?.();
        return json({ ok: true, result: [update(1, 999, "/status")] });
      }
      return json({ ok: false, description: "must not be called" }, 500);
    });
    bot = new TelegramCompanionBot(settings(), {
      fetch: recorded.fetch,
      sse: false,
      logger,
      sleep: async () => undefined,
    });
    const running = bot.run();
    await polled;
    bot.stop();
    await running;
    expect(recorded.calls.some((call) => call.url.includes("/sendMessage"))).toBe(false);
    expect(recorded.calls.some((call) => call.url.endsWith("/v1/summary"))).toBe(false);
  });

  it("logs a redacted transport error and keeps the loop alive", async () => {
    const { logger, logs } = capturingLogger();
    let bot: TelegramCompanionBot;
    let failures = 0;
    const recorded = makeFetch(async (url) => {
      if (url.includes("/getUpdates")) {
        failures += 1;
        return new Response(
          `Telegram exploded at https://api.telegram.org/bot${TOKEN}/getUpdates`,
          {
            status: 500,
          },
        );
      }
      return json({ ok: false }, 500);
    });
    bot = new TelegramCompanionBot(settings(), {
      fetch: recorded.fetch,
      sse: false,
      logger,
      sleep: async () => {
        bot.stop();
      },
    });
    await bot.run();
    const joined = logs.map((entry) => `${entry.message} ${entry.data}`).join("\n");
    expect(failures).toBeGreaterThan(0);
    expect(joined).toContain("Telegram getUpdates failed");
    expect(joined).not.toContain(TOKEN);
    expect(joined).not.toContain("api.telegram.org/bot123456");
  });

  it("never lets a delivery failure crash the poll loop", async () => {
    const { logger, logs } = capturingLogger();
    let bot: TelegramCompanionBot;
    let updateCalls = 0;
    let sends = 0;
    const recorded = makeFetch(async (url) => {
      if (url.includes("/getUpdates")) {
        updateCalls += 1;
        if (updateCalls === 1)
          return json({ ok: true, result: [update(1, Number(CHAT_ID), "/help")] });
        bot.stop();
        return json({ ok: true, result: [] });
      }
      if (url.includes("/sendMessage")) {
        sends += 1;
        return json({ ok: false, description: "blocked by user" }, 403);
      }
      return json({ ok: false }, 500);
    });
    bot = new TelegramCompanionBot(settings(), {
      fetch: recorded.fetch,
      sse: false,
      logger,
      sleep: async () => undefined,
    });
    await bot.run();
    expect(sends).toBe(1);
    expect(logs.some((entry) => entry.message === "Telegram message delivery failed")).toBe(true);
  });
});

describe("Telegram SSE alerts", () => {
  it("reconnects with Last-Event-ID and broadcasts a lifecycle alert", async () => {
    const { logger } = capturingLogger();
    const event: JsonValue = {
      schemaVersion: 1,
      id: 42,
      type: "position.closed",
      timestamp: "2026-12-27T00:00:00.000Z",
      payload: { pair: "SOL/USDC", lane: "launch", realizedPnlUsd: 1.23, realizedPnlSol: 0.01 },
    };
    const frame = `id: 42\nevent: position.closed\ndata: ${JSON.stringify(event)}\n\n`;
    let sseCalls = 0;
    let resolveSecondStream: (() => void) | null = null;
    const secondStream = new Promise<void>((resolve) => {
      resolveSecondStream = resolve;
    });
    let resolveAlert: (() => void) | null = null;
    const alertSeen = new Promise<void>((resolve) => {
      resolveAlert = resolve;
    });
    let sentBody = "";
    let bot: TelegramCompanionBot;
    const recorded = makeFetch(async (url, init) => {
      if (url.includes("/getUpdates")) return json({ ok: true, result: [] });
      if (url.endsWith("/v1/events/stream")) {
        sseCalls += 1;
        if (sseCalls === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(frame));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        const lastEventId = new Headers(init?.headers).get("last-event-id");
        expect(lastEventId).toBe("42");
        resolveSecondStream?.();
        bot.stop();
        return new Response(
          new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
          {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      }
      if (url.includes("/sendMessage")) {
        sentBody = requestBodyText(init?.body);
        resolveAlert?.();
        return json({ ok: true, result: { message_id: 1 } });
      }
      return json({ ok: false }, 500);
    });
    bot = new TelegramCompanionBot(settings(), {
      fetch: recorded.fetch,
      sse: true,
      logger,
      sleep: async () => undefined,
    });
    const running = bot.run();
    await secondStream;
    await alertSeen;
    bot.stop();
    await running;
    expect(sseCalls).toBeGreaterThanOrEqual(2);
    expect(sentBody).toContain("POSITION CLOSED");
    expect(sentBody).toContain("SOL/USDC");
    expect(sentBody).not.toContain("https://");
  });
});

// ─── CLI ────────────────────────────────────────────────────────────────────

const CLI = path.join(import.meta.dirname, "..", "cli", "index.ts");

function isolatedEnv(home: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
    PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
    SQLITE_DB_PATH: path.join(home, "prism.db"),
  })) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_CHAT_IDS", "AGENT_HTTP_PORT"]) {
    delete env[key];
  }
  return env;
}

function runCli(env: Record<string, string>, args: string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

async function runCliAsync(env: Record<string, string>, args: string[]) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("prism bot CLI", () => {
  it("init prints placeholders and never echoes a configured token", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-bot-init-"));
    try {
      const env = isolatedEnv(home);
      env.TELEGRAM_BOT_TOKEN = "super-secret-token";
      const result = runCli(env, ["bot", "init", "--json", "--port", "19999"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("TELEGRAM_BOT_TOKEN=<paste the BotFather token here>");
      expect(result.stdout).not.toContain("super-secret-token");
      expect(result.stdout).toContain("AGENT_HTTP_PORT=19999");
      expect(result.stdout).toContain("healthUrl");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses to start without the token/allowlist environment", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-bot-run-missing-"));
    try {
      const result = runCli(isolatedEnv(home), [
        "bot",
        "run",
        "--api-url",
        "http://127.0.0.1:18790",
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("TELEGRAM_BOT_TOKEN is required");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses a non-loopback API URL without printing the token", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-bot-run-remote-"));
    try {
      const env = isolatedEnv(home);
      env.TELEGRAM_BOT_TOKEN = TOKEN;
      env.TELEGRAM_ALLOWED_CHAT_IDS = CHAT_ID;
      const result = runCli(env, ["bot", "run", "--api-url", "http://10.1.2.3:18790"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("loopback");
      expect(result.stderr).not.toContain(TOKEN);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("renders /open and /pnl cards from the loopback /v1 API", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-bot-card-"));
    const env = isolatedEnv(home);
    const framePath = path.join(home, "card-frame.txt");
    const bloodBin = path.join(home, "prism-blood-kernels");
    fs.writeFileSync(framePath, "PRISM · PNL CARD · 7D\nrealized +8.00%\nPowered by Prism\n");
    fs.writeFileSync(bloodBin, `#!/bin/sh\ncat '${framePath}' > "$3"\n`);
    fs.chmodSync(bloodBin, 0o755);
    env.PRISM_BLOOD_BIN = bloodBin;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/v1/positions") {
          return json({
            schemaVersion: 1,
            timestamp: "2026-12-27T00:00:00.000Z",
            dbReadable: true,
            positionsReadFailed: false,
            count: 1,
            totalValueUsd: 100,
            totalUnrealizedPnlUsd: 2,
            totalAccruedFeesUsd: 1,
            positions: [
              {
                positionId: "paper-1",
                poolAddress: "Pool111111111111111111111111111111111111",
                pair: "SOL/USDC",
                lane: "normal",
                inRange: true,
                oorSide: null,
                openedAt: "2026-12-26T22:00:00.000Z",
                ageMinutes: 120,
                entryUsd: 100,
                currentUsd: 101,
                accruedFeesUsd: 1,
                unrealizedPnlUsd: 2,
                unrealizedPnlPct: 2,
                lowerBinId: 10,
                upperBinId: 20,
                activeBinId: 15,
              },
            ],
          });
        }
        if (pathname === "/v1/summary") {
          return json({
            ...summaryBody(),
            pnl: {
              periods: {
                "all-time": {
                  closedPositions: 2,
                  winRatePct: 100,
                  realizedPnlUsd: 4,
                  realizedPnlPct: 8,
                  capitalDeployedUsd: 50,
                  feesEarnedUsd: 1,
                  bestTradeUsd: 3,
                  worstTradeUsd: 1,
                },
                "7d": {
                  closedPositions: 1,
                  winRatePct: 100,
                  realizedPnlUsd: 2,
                  realizedPnlPct: 8,
                  capitalDeployedUsd: 25,
                  feesEarnedUsd: 0.5,
                  bestTradeUsd: 2,
                  worstTradeUsd: 2,
                },
                "30d": {
                  closedPositions: 2,
                  winRatePct: 100,
                  realizedPnlUsd: 4,
                  realizedPnlPct: 8,
                  capitalDeployedUsd: 50,
                  feesEarnedUsd: 1,
                  bestTradeUsd: 3,
                  worstTradeUsd: 1,
                },
                "90d": {
                  closedPositions: 2,
                  winRatePct: 100,
                  realizedPnlUsd: 4,
                  realizedPnlPct: 8,
                  capitalDeployedUsd: 50,
                  feesEarnedUsd: 1,
                  bestTradeUsd: 3,
                  worstTradeUsd: 1,
                },
              },
            },
          });
        }
        return json({ ok: false }, 404);
      },
    });
    const port = server.port;
    if (port === undefined) throw new Error("server did not bind");
    const base = `http://127.0.0.1:${String(port)}`;
    try {
      const open = await runCliAsync(env, ["bot", "card", "open", "--api-url", base, "--json"]);
      expect(open.exitCode).toBe(0);
      const openDocument: JsonValue = JSON.parse(open.stdout);
      expect(openDocument).toMatchObject({ card: "open" });
      expect(open.stdout).toContain("SOL/USDC");

      const pnl = await runCliAsync(env, [
        "bot",
        "card",
        "pnl",
        "--api-url",
        base,
        "--period",
        "7d",
        "--percent",
        "--hide-tip",
      ]);
      expect(pnl.exitCode).toBe(0);
      expect(pnl.stdout).toContain("PRISM · PNL CARD · 7D");
      expect(pnl.stdout).toContain("realized +8.00%");
      expect(pnl.stdout).not.toContain("$");
      expect(pnl.stdout).not.toContain("tips:");
    } finally {
      void server.stop(true);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
