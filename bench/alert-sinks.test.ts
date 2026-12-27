import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildAlertSinks, dispatchAlert, hasDeliveredAlertOutcome } from "../engine/alert-sinks.js";
import { AlertLive } from "../engine/alert-service.js";
import { AlertService, type EngineAlert } from "../engine/services.js";
import { ConfigService } from "../engine/config-service.js";
import { defaultAppConfig, asFetch, mockFetch } from "./helpers.js";
import { DbLive } from "../engine/db-service.js";
import { redactConfigValue } from "../engine/config-toml.js";
import { isEnvOnlyConfigKey, isSecretConfigKey } from "../engine/config/fields.js";
import { redactConfig, REDACTION_PLACEHOLDER } from "../engine/replay/cycle-fixture.js";
import { redactSecrets } from "../engine/logger.js";
import { checkAlertSinks } from "../cli/lib/doctor-alerts.js";

const POOL = "Pool1111111111111111111111111111111111111";
const ALERT: EngineAlert = {
  type: "exit_executed",
  severity: "critical",
  message: "EXIT executed on SOL/USDC",
  poolAddress: POOL,
  data: { reasoning: "stop" },
};

interface CapturedRequest {
  readonly url: string;
  readonly body: string;
  readonly headers: Headers;
}

function captureRequests(status = 200) {
  const requests: CapturedRequest[] = [];
  const restore = mockFetch(
    (input: string, init: { body?: string; headers?: HeadersInit } = {}) => {
      requests.push({
        url: String(input),
        body: init.body ?? "",
        headers: new Headers(init.headers),
      });
      return Promise.resolve(new Response("{}", { status }));
    },
  );
  return { requests, restore };
}

interface TelegramPayload {
  readonly chat_id: string;
  readonly text: string;
}

interface ContentPayload {
  readonly content: string;
}

interface TextPayload {
  readonly text: string;
}

interface WebhookMetadataPayload {
  readonly poolAddress?: string;
  readonly data?: { readonly reasoning?: string };
}

interface WebhookPayload {
  readonly event: string;
  readonly severity: string;
  readonly title: string;
  readonly message: string;
  readonly timestamp: string;
  readonly metadata: WebhookMetadataPayload;
}

function parseTelegramBody(body: string): TelegramPayload {
  // SAFETY: tests only assert on the known Telegram sendMessage payload shape.
  return JSON.parse(body) as TelegramPayload;
}

function parseContentBody(body: string): ContentPayload {
  // SAFETY: tests only assert on the known Discord webhook payload shape.
  return JSON.parse(body) as ContentPayload;
}

function parseTextBody(body: string): TextPayload {
  // SAFETY: tests only assert on the known Slack webhook payload shape.
  return JSON.parse(body) as TextPayload;
}

function parseWebhookBody(body: string): WebhookPayload {
  // SAFETY: tests only assert on the known generic webhook payload shape.
  return JSON.parse(body) as WebhookPayload;
}

function requestUrl(input: RequestInfo | URL): string {
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return input;
}

describe("local-first alert sinks", () => {
  it("is a no-op with zero network calls when no sink is configured", async () => {
    const { requests, restore } = captureRequests();
    try {
      const sinks = buildAlertSinks({ settings: {} });
      expect(sinks).toHaveLength(0);
      expect(await dispatchAlert(sinks, ALERT)).toEqual([]);
      expect(requests).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("dispatches Telegram Bot API sendMessage payloads", async () => {
    const { requests, restore } = captureRequests();
    try {
      const sinks = buildAlertSinks({
        settings: { telegramBotToken: "12345:secret-token", telegramChatId: "42" },
      });
      expect(sinks.map((sink) => sink.kind)).toEqual(["telegram"]);
      const outcomes = await dispatchAlert(sinks, ALERT);
      expect(outcomes).toEqual([{ kind: "telegram", ok: true }]);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toBe("https://api.telegram.org/bot12345:secret-token/sendMessage");
      const body = parseTelegramBody(requests[0]!.body);
      expect(body.chat_id).toBe("42");
      expect(body.text).toContain("[CRITICAL] Prism alert: exit_executed");
      expect(body.text).toContain("EXIT executed on SOL/USDC");
      expect(body.text).toContain(`Pool: ${POOL}`);
    } finally {
      restore();
    }
  });

  it("dispatches Discord and Slack webhook payloads", async () => {
    const { requests, restore } = captureRequests();
    try {
      const sinks = buildAlertSinks({
        settings: {
          alertDiscordWebhookUrl: "https://discord.example/api/webhooks/1/token",
          alertSlackWebhookUrl: "https://hooks.slack.com/services/T/B/X",
        },
      });
      const outcomes = await dispatchAlert(sinks, ALERT);
      expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
      expect(requests).toHaveLength(2);
      const discord = requests.find((request) => request.url.includes("discord.example"));
      const slack = requests.find((request) => request.url.includes("hooks.slack.com"));
      expect(parseContentBody(discord!.body).content).toContain("EXIT executed");
      expect(parseTextBody(slack!.body).text).toContain("EXIT executed");
    } finally {
      restore();
    }
  });

  it("dispatches generic webhook JSON with optional Bearer token and timestamp", async () => {
    const { requests, restore } = captureRequests();
    try {
      const sinks = buildAlertSinks({
        settings: {
          alertWebhookUrl: "https://hooks.example/alerts",
          alertWebhookToken: "webhook-secret",
        },
        dependencies: { now: () => 1_700_000_000_000 },
      });
      const outcomes = await dispatchAlert(sinks, ALERT);
      expect(outcomes).toEqual([{ kind: "webhook", ok: true }]);
      expect(requests[0]!.headers.get("Authorization")).toBe("Bearer webhook-secret");
      const body = parseWebhookBody(requests[0]!.body);
      expect(body).toMatchObject({
        event: "exit_executed",
        severity: "critical",
        message: "EXIT executed on SOL/USDC",
        timestamp: "2023-11-14T22:13:20.000Z",
      });
      expect(body.title).toContain("exit_executed");
      expect(body.metadata).toMatchObject({ poolAddress: POOL, data: { reasoning: "stop" } });
    } finally {
      restore();
    }
  });

  it("formats ntfy.sh webhooks as plain text with Title, Priority and auth headers", async () => {
    const { requests, restore } = captureRequests();
    try {
      const sinks = buildAlertSinks({
        settings: {
          alertWebhookUrl: "https://ntfy.sh/prism-alerts",
          alertWebhookToken: "ntfy-token",
        },
      });
      await dispatchAlert(sinks, ALERT);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.headers.get("Title")).toContain("exit_executed");
      expect(requests[0]!.headers.get("Priority")).toBe("5");
      expect(requests[0]!.headers.get("Authorization")).toBe("Bearer ntfy-token");
      expect(requests[0]!.body).toContain("EXIT executed on SOL/USDC");
    } finally {
      restore();
    }
  });

  it("applies ALERT_MIN_SEVERITY to direct sinks", async () => {
    const { requests, restore } = captureRequests();
    try {
      const sinks = buildAlertSinks({
        settings: { alertWebhookUrl: "https://hooks.example/alerts", alertMinSeverity: "critical" },
      });
      const filtered = await dispatchAlert(sinks, { ...ALERT, severity: "warning" });
      expect(requests).toHaveLength(0);
      expect(filtered).toEqual([
        {
          kind: "webhook",
          ok: true,
          skipped: true,
          skipReason: "severity warning below ALERT_MIN_SEVERITY critical",
        },
      ]);
      expect(hasDeliveredAlertOutcome(filtered)).toBe(false);
      const delivered = await dispatchAlert(sinks, ALERT);
      expect(requests).toHaveLength(1);
      expect(hasDeliveredAlertOutcome(delivered)).toBe(true);
    } finally {
      restore();
    }
  });

  it("refuses insecure webhook URLs and never logs their secrets", async () => {
    const { requests, restore } = captureRequests();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sinks = buildAlertSinks({
        settings: {
          alertDiscordWebhookUrl: "http://evil.example/webhook/secret-discord",
          alertSlackWebhookUrl: "file:///etc/passwd",
          alertWebhookUrl: "https://hooks.example/alerts",
          alertWebhookToken: "secret-webhook-token",
        },
      });
      expect(sinks.map((sink) => sink.kind)).toEqual(["webhook"]);
      await dispatchAlert(sinks, ALERT);
      expect(requests).toHaveLength(1);
      const logged = warnSpy.mock.calls.flat().map(String).join("\n");
      expect(logged).not.toContain("secret-discord");
      expect(logged).not.toContain("/etc/passwd");
    } finally {
      restore();
      warnSpy.mockRestore();
    }
  });

  it("isolates a failing sink from successful siblings and redacts error logs", async () => {
    const seen: string[] = [];
    const fetchImpl = (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      seen.push(url);
      if (url.includes("discord.example"))
        return Promise.resolve(new Response("bad", { status: 500 }));
      if (url.includes("hooks.slack.com")) {
        return Promise.reject(
          new Error(`network down https://hooks.slack.com/services/secret-token`),
        );
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sinks = buildAlertSinks({
        settings: {
          alertDiscordWebhookUrl: "https://discord.example/api/webhooks/1/discord-secret",
          alertSlackWebhookUrl: "https://hooks.slack.com/services/secret-token",
          alertWebhookUrl: "https://hooks.example/alerts",
        },
        dependencies: { fetchImpl: asFetch(fetchImpl) },
      });
      const outcomes = await dispatchAlert(sinks, ALERT);
      expect(seen).toHaveLength(3);
      expect(outcomes.map((outcome) => [outcome.kind, outcome.ok])).toEqual([
        ["discord", false],
        ["slack", false],
        ["webhook", true],
      ]);
      const logged = warnSpy.mock.calls.flat().map(String).join("\n");
      expect(logged).not.toContain("secret-token");
      expect(logged).not.toContain("discord-secret");
      expect(logged).not.toContain("https://");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("bounds a hanging sink with a timeout while other sinks still deliver", async () => {
    const fetchImpl = (input: RequestInfo | URL, init?: RequestInit) => {
      if (requestUrl(input).includes("slow.example")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    const startedAt = Date.now();
    const sinks = buildAlertSinks({
      settings: {
        alertDiscordWebhookUrl: "https://slow.example/hook",
        alertWebhookUrl: "https://fast.example/hook",
      },
      dependencies: { fetchImpl: asFetch(fetchImpl), timeoutMs: 20 },
    });
    const outcomes = await dispatchAlert(sinks, ALERT);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(outcomes[0]).toMatchObject({ kind: "discord", ok: false });
    expect(outcomes[1]).toMatchObject({ kind: "webhook", ok: true });
  });
});

describe("AlertService local-first delivery", () => {
  let tmpDir: string;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "prism-alert-sinks-test-"));
    savedConfigDir = process.env.PRISM_CONFIG_DIR;
    process.env.PRISM_CONFIG_DIR = tmpDir;
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.PRISM_CONFIG_DIR;
    else process.env.PRISM_CONFIG_DIR = savedConfigDir;
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function makeLayer(overrides: Parameters<typeof defaultAppConfig>[0]) {
    return Layer.provide(
      AlertLive,
      Layer.merge(
        DbLive(join(tmpDir, "alerts.db")),
        Layer.succeed(
          ConfigService,
          defaultAppConfig({ alertsEnabled: true, alertCooldownMinutes: 120, ...overrides }),
        ),
      ),
    );
  }

  it("delivers to local sinks without Prism credentials and preserves cooldown", async () => {
    const { requests, restore } = captureRequests();
    try {
      const layer = makeLayer({
        alertWebhookUrl: "https://hooks.example/secret-path",
        alertWebhookToken: "local-token",
      });
      await Effect.runPromise(
        Effect.gen(function* () {
          const alerts = yield* AlertService;
          yield* alerts.sendAlert(ALERT);
          yield* alerts.sendAlert(ALERT);
        }).pipe(Effect.provide(layer)),
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]!.url).toBe("https://hooks.example/secret-path");
      expect(requests[0]!.headers.get("Authorization")).toBe("Bearer local-token");
    } finally {
      restore();
    }
  });

  it("fans out to cloud and local sinks together and never throws when one fails", async () => {
    writeFileSync(join(tmpDir, "credentials.json"), JSON.stringify({ apiKey: "cloud-key" }), {
      mode: 0o600,
    });
    const seen: string[] = [];
    const fetchImpl = (input: RequestInfo | URL) => {
      const url = requestUrl(input);
      seen.push(url);
      if (url.includes("local.example")) return Promise.reject(new Error("local down"));
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    const restore = mockFetch((input: string) => fetchImpl(input));
    try {
      const layer = makeLayer({
        prismApiUrl: "https://cloud.example",
        alertSlackWebhookUrl: "https://local.example/hook",
      });
      await Effect.runPromise(
        Effect.gen(function* () {
          const alerts = yield* AlertService;
          yield* alerts.sendAlert(ALERT);
        }).pipe(Effect.provide(layer)),
      );
      expect(seen).toHaveLength(2);
      expect(seen.some((url) => url === "https://cloud.example/v1/alerts")).toBe(true);
      expect(seen.some((url) => url === "https://local.example/hook")).toBe(true);
    } finally {
      restore();
    }
  });
});

describe("alert sink secret redaction", () => {
  it("marks webhook URLs and tokens as secret/env-only config keys", () => {
    for (const key of [
      "ALERT_DISCORD_WEBHOOK_URL",
      "ALERT_SLACK_WEBHOOK_URL",
      "ALERT_WEBHOOK_URL",
      "ALERT_WEBHOOK_TOKEN",
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_CHAT_ID",
    ]) {
      expect(isEnvOnlyConfigKey(key)).toBe(true);
    }
    for (const key of [
      "ALERT_DISCORD_WEBHOOK_URL",
      "ALERT_SLACK_WEBHOOK_URL",
      "ALERT_WEBHOOK_URL",
      "ALERT_WEBHOOK_TOKEN",
      "TELEGRAM_BOT_TOKEN",
    ]) {
      expect(isSecretConfigKey(key)).toBe(true);
    }
  });

  it("redacts webhook URLs/tokens in config display, logs and replay fixtures", () => {
    expect(redactConfigValue("ALERT_DISCORD_WEBHOOK_URL", "https://discord.example/x")).toBe("***");
    expect(redactConfigValue("ALERT_SLACK_WEBHOOK_URL", "https://hooks.slack.com/x")).toBe("***");
    expect(redactConfigValue("ALERT_WEBHOOK_URL", "https://ntfy.sh/topic")).toBe("***");
    expect(redactConfigValue("ALERT_WEBHOOK_TOKEN", "secret-token")).toBe("***");
    expect(redactConfigValue("TELEGRAM_BOT_TOKEN", "123:secret")).toBe("***");

    vi.stubEnv("ALERT_WEBHOOK_TOKEN", "env-secret-token");
    vi.stubEnv("ALERT_DISCORD_WEBHOOK_URL", "https://discord.example/api/webhooks/1/env-secret");
    const redacted = redactSecrets(
      "token=env-secret-token url=https://discord.example/api/webhooks/1/env-secret",
    );
    expect(redacted).not.toContain("env-secret-token");
    expect(redacted).not.toContain("env-secret");

    const { config, redactions } = redactConfig(
      defaultAppConfig({
        telegramBotToken: "123:telegram-secret",
        telegramChatId: "chat-42",
        alertDiscordWebhookUrl: "https://discord.example/api/webhooks/1/discord-secret",
        alertSlackWebhookUrl: "https://hooks.slack.com/services/slack-secret",
        alertWebhookUrl: "https://hooks.example/webhook-secret",
        alertWebhookToken: "webhook-token",
      }),
    );
    for (const key of [
      "telegramBotToken",
      "telegramChatId",
      "alertDiscordWebhookUrl",
      "alertSlackWebhookUrl",
      "alertWebhookUrl",
      "alertWebhookToken",
    ]) {
      expect(config[key]).toBe(REDACTION_PLACEHOLDER);
      expect(redactions).toContain(key);
    }
  });

  it("reports alert-sink readiness in prism doctor", () => {
    const ready = checkAlertSinks(
      {
        TELEGRAM_BOT_TOKEN: "123:secret",
        TELEGRAM_CHAT_ID: "42",
        ALERT_DISCORD_WEBHOOK_URL: "https://discord.example/hook",
      },
      { alertsEnabled: true },
    );
    expect(ready.status).toBe("pass");
    expect(ready.message).toContain("telegram");
    expect(ready.message).toContain("ALERT_DISCORD_WEBHOOK_URL");

    const insecure = checkAlertSinks(
      { ALERT_WEBHOOK_URL: "http://evil.example/hook" },
      { alertsEnabled: true },
    );
    expect(insecure.status).toBe("fail");
    expect(insecure.message).not.toContain("evil.example");

    const incomplete = checkAlertSinks(
      { TELEGRAM_BOT_TOKEN: "123:secret" },
      { alertsEnabled: true },
    );
    expect(incomplete.status).toBe("fail");
    expect(incomplete.message).not.toContain("secret");

    const none = checkAlertSinks({}, { alertsEnabled: true });
    expect(none.status).toBe("warn");
  });
});
