import {
  assertLoopbackApiBaseUrl,
  createCompanionBotRouter,
  formatCompanionBotEvent,
  parseCompanionBotCommand,
  parseCompanionBotEvent,
  type CompanionBotRouter,
} from "./companion-bot-router.js";
import { createLogger, type Logger } from "./logger.js";
import { combineAbortSignals } from "./wire-meter.js";
import type { JsonValue } from "./types.js";

/**
 * Local-first BYO Telegram companion bot.
 *
 * Runs directly against `https://api.telegram.org` with the operator's own
 * BotFather token — no Cloudflare Worker, no Prism account, no wallet key. The
 * bot is read-only by default and every command still passes the companion
 * guard inside the router.
 *
 * Fail-closed startup (enumerated before coding):
 *   - missing/empty `TELEGRAM_BOT_TOKEN`: refuse to start.
 *   - missing/empty/invalid `TELEGRAM_ALLOWED_CHAT_IDS`: refuse to start.
 *   - non-loopback Prism `apiBaseUrl`: refuse unless `allowRemoteApi` is set
 *     explicitly, so a mistyped URL never sends chat reads to another host.
 *
 * Runtime failure modes:
 *   - getUpdates/sendMessage failure: log a REDACTED error and retry/back off;
 *     a delivery failure never crashes the poll loop.
 *   - SSE disconnect: reconnect with bounded exponential backoff and forward
 *     `Last-Event-ID` so buffered lifecycle events replay once.
 *   - no exception may ever print the bot token or the Telegram URL.
 *
 * `fetch`, the timeout `AbortSignal` factory, and `sleep` are injectable so
 * unit tests are deterministic and make zero network calls.
 */

const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
const DEFAULT_POLL_TIMEOUT_SECONDS = 25;
const MAX_POLL_TIMEOUT_SECONDS = 50;
const SEND_TIMEOUT_MS = 10_000;
const SEND_TEXT_MAX = 4_096;
const SSE_READY_TIMEOUT_MS = 15_000;
const SSE_BACKOFF_MS: ReadonlyArray<number> = [1_000, 2_000, 5_000, 10_000, 30_000];

type JsonObject = { readonly [key: string]: JsonValue };

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function isJsonString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isJsonNumber(value: JsonValue | undefined): value is number {
  if (Object.prototype.toString.call(value) !== "[object Number]") return false;
  return Number.isFinite(Number(value));
}

function isJsonArray(value: JsonValue | undefined): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

function stringAt(object: JsonObject, key: string): string | null {
  const value = object[key];
  return isJsonString(value) ? value : null;
}

function numberAt(object: JsonObject, key: string): number | null {
  const value = object[key];
  return isJsonNumber(value) ? value : null;
}

/**
 * Remove the bot token (and any Telegram URL) from arbitrary text before it
 * can reach a log, an exception, or an operator console. A network error can
 * embed the full request URL, so this runs on every failure path.
 */
export function scrubTelegramSecret(text: string, token: string): string {
  let scrubbed = text;
  if (token.length > 0) scrubbed = scrubbed.split(token).join("[redacted]");
  scrubbed = scrubbed.replace(
    /https?:\/\/api\.telegram\.org\/bot[^/\s]+/gi,
    "https://api.telegram.org/bot[redacted]",
  );
  scrubbed = scrubbed.replace(/https?:\/\/\S+/gi, "[redacted]");
  return scrubbed;
}

/**
 * Parse `TELEGRAM_ALLOWED_CHAT_IDS` into safe integer chat ids.
 *
 * Fail-closed: any non-integer token rejects the whole list, and an empty list
 * is returned for absent/blank input (the caller refuses to start).
 */
export function parseTelegramChatIds(raw: string | undefined): ReadonlyArray<number> {
  if (raw === undefined) return [];
  const tokens = raw
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  const ids: number[] = [];
  for (const token of tokens) {
    if (!/^-?\d+$/.test(token)) {
      throw new Error(
        "TELEGRAM_ALLOWED_CHAT_IDS must be a comma-separated list of integer chat ids (for example 123456789,-1001234567890).",
      );
    }
    const parsed = Number(token);
    if (!Number.isSafeInteger(parsed) || parsed === 0) {
      throw new Error(
        "TELEGRAM_ALLOWED_CHAT_IDS contains a chat id outside the safe integer range.",
      );
    }
    if (!ids.includes(parsed)) ids.push(parsed);
  }
  return ids;
}

export interface TelegramCompanionSettingsInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly apiBaseUrl: string;
  readonly allowRemoteApi?: boolean | undefined;
  readonly pollTimeoutSeconds?: number | undefined;
}

export interface TelegramCompanionSettings {
  readonly token: string;
  readonly allowedChatIds: ReadonlyArray<number>;
  readonly apiBaseUrl: string;
  readonly pollTimeoutSeconds: number;
}

function clampPollTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_POLL_TIMEOUT_SECONDS;
  return Math.min(MAX_POLL_TIMEOUT_SECONDS, Math.max(0, Math.trunc(value)));
}

/**
 * Resolve and validate the bot's startup settings. Tokens are env-only (never
 * argv) and error messages never echo the token value.
 */
export function resolveTelegramCompanionSettings(
  input: TelegramCompanionSettingsInput,
): TelegramCompanionSettings {
  const token = (input.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  if (token.length === 0) {
    throw new Error(
      "TELEGRAM_BOT_TOKEN is required for the companion bot. Set it in .env or the environment (never on the command line).",
    );
  }
  const allowedChatIds = parseTelegramChatIds(input.env.TELEGRAM_ALLOWED_CHAT_IDS);
  if (allowedChatIds.length === 0) {
    throw new Error(
      "TELEGRAM_ALLOWED_CHAT_IDS must list at least one integer chat id. The bot refuses to start without an allowlist.",
    );
  }
  const apiBaseUrl = assertLoopbackApiBaseUrl(input.apiBaseUrl, {
    allowRemote: input.allowRemoteApi === true,
  });
  return {
    token,
    allowedChatIds,
    apiBaseUrl,
    pollTimeoutSeconds: clampPollTimeout(input.pollTimeoutSeconds),
  };
}

export interface TelegramCompanionBotOptions {
  readonly allowMutations?: boolean | undefined;
  readonly sse?: boolean | undefined;
  readonly percent?: boolean | undefined;
  readonly hideTipHint?: boolean | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly shutdownSignal?: AbortSignal | undefined;
  /** Alias for `shutdownSignal` for callers that use the conventional name. */
  readonly signal?: AbortSignal | undefined;
  readonly timeoutSignal?: ((ms: number) => AbortSignal) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly logger?: Pick<Logger, "info" | "warn" | "error"> | undefined;
  readonly now?: (() => number) | undefined;
}

interface TelegramMessage {
  readonly chatId: number;
  readonly text: string | null;
}

interface TelegramUpdate {
  readonly updateId: number;
  readonly message: TelegramMessage | null;
}

function parseTelegramUpdate(value: JsonValue): TelegramUpdate | null {
  if (!isJsonObject(value)) return null;
  const updateId = numberAt(value, "update_id");
  if (updateId === null || !Number.isSafeInteger(updateId)) return null;
  const messageValue = value["message"];
  if (messageValue === undefined || messageValue === null) return { updateId, message: null };
  if (!isJsonObject(messageValue)) return null;
  const chatValue = messageValue["chat"];
  if (!isJsonObject(chatValue)) return { updateId, message: null };
  const chatId = numberAt(chatValue, "id");
  if (chatId === null || !Number.isSafeInteger(chatId)) return { updateId, message: null };
  return {
    updateId,
    message: { chatId, text: stringAt(messageValue, "text") },
  };
}

function validateTelegramSettings(settings: TelegramCompanionSettings): TelegramCompanionSettings {
  if (settings.token.trim().length === 0) {
    throw new Error(
      "TELEGRAM_BOT_TOKEN is required for the companion bot. Set it in .env or the environment (never on the command line).",
    );
  }
  if (settings.allowedChatIds.length === 0) {
    throw new Error(
      "TELEGRAM_ALLOWED_CHAT_IDS must list at least one integer chat id. The bot refuses to start without an allowlist.",
    );
  }
  for (const chatId of settings.allowedChatIds) {
    if (!Number.isSafeInteger(chatId) || chatId === 0) {
      throw new Error("TELEGRAM_ALLOWED_CHAT_IDS contains an invalid chat id.");
    }
  }
  return { ...settings, apiBaseUrl: assertLoopbackApiBaseUrl(settings.apiBaseUrl) };
}

/**
 * Local long-polling Telegram adapter. Construct with validated settings, then
 * call `run()`; `stop()` (or the injected `shutdownSignal`) ends both loops.
 */
export class TelegramCompanionBot {
  private readonly settings: TelegramCompanionSettings;
  private readonly router: CompanionBotRouter;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutSignal: (ms: number) => AbortSignal;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: Pick<Logger, "info" | "warn" | "error">;
  private readonly sseEnabled: boolean;
  private readonly stopController = new AbortController();
  private nextOffset: number | null = null;
  private lastEventId: number | null = null;
  private stopped = false;

  constructor(settings: TelegramCompanionSettings, options: TelegramCompanionBotOptions = {}) {
    this.settings = validateTelegramSettings(settings);
    this.sseEnabled = options.sse !== false;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutSignal = options.timeoutSignal ?? ((ms) => AbortSignal.timeout(ms));
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.logger = options.logger ?? createLogger("CompanionTelegram");
    this.router = createCompanionBotRouter({
      apiBaseUrl: this.settings.apiBaseUrl,
      allowlistedChatIds: this.settings.allowedChatIds,
      allowMutations: options.allowMutations === true,
      fetch: options.fetch,
      now: options.now,
      defaultPnlPrivacy: options.percent === true ? "percent" : "usd",
      defaultHideTipHint: options.hideTipHint === true,
    });
    const shutdown = options.shutdownSignal ?? options.signal;
    if (shutdown !== undefined) {
      if (shutdown.aborted) this.stopped = true;
      else shutdown.addEventListener("abort", () => this.stop(), { once: true });
    }
  }

  /** Stop both the poll loop and any open SSE stream. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopController.abort();
  }

  /** Run until stopped. Never throws for a Telegram/SSE transport failure. */
  async run(): Promise<void> {
    if (this.isStopped()) return;
    this.logger.info("Companion Telegram bot started", {
      apiBaseUrl: this.settings.apiBaseUrl,
      sse: this.sseEnabled,
      chats: this.settings.allowedChatIds.length,
    });
    const tasks: Array<Promise<void>> = [this.pollLoop()];
    if (this.sseEnabled) tasks.push(this.eventStreamLoop());
    await Promise.all(tasks);
  }

  private isStopped(): boolean {
    return this.stopped || this.stopController.signal.aborted;
  }

  private requestSignal(timeoutMs: number): AbortSignal {
    return combineAbortSignals([this.timeoutSignal(timeoutMs), this.stopController.signal]);
  }

  private async pollLoop(): Promise<void> {
    let backoffMs = 1_000;
    while (!this.isStopped()) {
      try {
        const updates = await this.getUpdates();
        backoffMs = 1_000;
        if (updates.length === 0) {
          // A real long poll blocks for `timeout`; this bounded idle sleep only
          // protects against an endpoint that answers empty immediately.
          await this.sleep(100);
          continue;
        }
        for (const update of updates) {
          if (this.isStopped()) return;
          await this.handleUpdate(update);
        }
      } catch (error) {
        if (this.isStopped()) return;
        const message = error instanceof Error ? error.message : "network error";
        this.logger.warn("Telegram getUpdates failed; retrying", {
          error: scrubTelegramSecret(message, this.settings.token),
          retryInMs: backoffMs,
        });
        await this.sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 60_000);
      }
    }
  }

  private async getUpdates(): Promise<ReadonlyArray<TelegramUpdate>> {
    const params = new URLSearchParams({
      timeout: String(this.settings.pollTimeoutSeconds),
      allowed_updates: JSON.stringify(["message"]),
    });
    if (this.nextOffset !== null) params.set("offset", String(this.nextOffset));
    const result = await this.telegramRequest(
      "getUpdates",
      params,
      { method: "GET" },
      (this.settings.pollTimeoutSeconds + 15) * 1_000,
    );
    if (!isJsonArray(result)) throw new Error("Telegram getUpdates returned a non-array result");
    const updates: TelegramUpdate[] = [];
    for (const item of result) {
      const update = parseTelegramUpdate(item);
      if (update !== null) updates.push(update);
    }
    return updates;
  }

  private async telegramRequest(
    method: string,
    params: URLSearchParams,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<JsonValue> {
    const query = params.size === 0 ? "" : `?${params.toString()}`;
    const url = `${TELEGRAM_API_ORIGIN}/bot${this.settings.token}/${method}${query}`;
    try {
      const response = await this.fetchImpl(url, {
        ...init,
        signal: this.requestSignal(timeoutMs),
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(
          scrubTelegramSecret(
            `Telegram ${method} failed with HTTP ${response.status}: ${text}`,
            this.settings.token,
          ),
        );
      }
      const payload: JsonValue = JSON.parse(text);
      if (!isJsonObject(payload) || payload["ok"] !== true) {
        const description = isJsonObject(payload) ? stringAt(payload, "description") : null;
        throw new Error(
          scrubTelegramSecret(
            description ?? `Telegram ${method} returned ok=false`,
            this.settings.token,
          ),
        );
      }
      const result = payload["result"];
      if (result === undefined) {
        throw new Error(`Telegram ${method} returned no result`);
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Telegram request failed";
      throw new Error(scrubTelegramSecret(message, this.settings.token));
    }
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (this.nextOffset === null || update.updateId + 1 > this.nextOffset) {
      this.nextOffset = update.updateId + 1;
    }
    const message = update.message;
    if (message === null || message.text === null) return;
    if (parseCompanionBotCommand({ text: message.text, channel: "telegram" }) === null) return;
    // Every chat command reaches the guard inside the router. An unallowlisted
    // chat is then dropped silently before delivery, so it never learns the
    // bot exists and the denial path never touches an HTTP read.
    const reply = await this.router.handle({
      chatId: message.chatId,
      text: message.text,
      channel: "telegram",
    });
    if (!reply.ok && reply.verdict === "unallowlisted-chat") return;
    if (!this.settings.allowedChatIds.includes(message.chatId)) return;
    await this.safeSend(message.chatId, reply.text);
  }

  private async sendMessage(chatId: number, text: string): Promise<void> {
    const body = JSON.stringify({
      chat_id: chatId,
      text: text.slice(0, SEND_TEXT_MAX),
      disable_web_page_preview: true,
    });
    await this.telegramRequest(
      "sendMessage",
      new URLSearchParams(),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      },
      SEND_TIMEOUT_MS,
    );
  }

  private async safeSend(chatId: number, text: string): Promise<void> {
    try {
      await this.sendMessage(chatId, text);
    } catch (error) {
      const message = error instanceof Error ? error.message : "delivery failed";
      this.logger.warn("Telegram message delivery failed", {
        error: scrubTelegramSecret(message, this.settings.token),
        chatId,
      });
    }
  }

  private async eventStreamLoop(): Promise<void> {
    let attempt = 0;
    while (!this.isStopped()) {
      try {
        await this.consumeEventStream();
        attempt = 0;
      } catch (error) {
        if (this.isStopped()) return;
        const message = error instanceof Error ? error.message : "SSE disconnected";
        this.logger.warn("Companion SSE stream disconnected; reconnecting", {
          error: scrubTelegramSecret(message, this.settings.token),
        });
      }
      if (this.isStopped()) return;
      const delay = SSE_BACKOFF_MS[Math.min(attempt, SSE_BACKOFF_MS.length - 1)] ?? 30_000;
      attempt += 1;
      await this.sleep(delay);
    }
  }

  private async consumeEventStream(): Promise<void> {
    const headers = new Headers({ Accept: "text/event-stream" });
    if (this.lastEventId !== null) headers.set("Last-Event-ID", String(this.lastEventId));
    // Bound the CONNECT phase only: an AbortSignal.timeout on the whole fetch
    // would kill a healthy long-lived stream after the same interval.
    const readyController = new AbortController();
    const readyTimer = setTimeout(() => readyController.abort(), SSE_READY_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.settings.apiBaseUrl}/v1/events/stream`, {
        headers,
        signal: combineAbortSignals([readyController.signal, this.stopController.signal]),
      });
    } finally {
      clearTimeout(readyTimer);
    }
    if (!response.ok || response.body === null) {
      throw new Error(`Companion SSE stream failed with HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (!this.isStopped()) {
        const chunk = await reader.read();
        if (chunk.done) return;
        if (chunk.value !== undefined) buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          await this.handleSseFrame(frame);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  private async handleSseFrame(frame: string): Promise<void> {
    let data = "";
    for (const line of frame.split("\n")) {
      if (!line.startsWith("data:")) continue;
      data += `${line.slice(5).trimStart()}\n`;
    }
    if (data.trim().length === 0) return;
    let payload: JsonValue;
    try {
      payload = JSON.parse(data.trim());
    } catch {
      return;
    }
    const event = parseCompanionBotEvent(payload);
    if (event === null) return;
    this.lastEventId = event.id;
    const text = formatCompanionBotEvent(event);
    if (text === null) return;
    for (const chatId of this.settings.allowedChatIds) {
      if (this.isStopped()) return;
      await this.safeSend(chatId, text);
    }
  }
}
