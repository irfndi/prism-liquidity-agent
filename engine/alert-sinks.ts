/**
 * Local-first direct alert sinks (Telegram Bot API, Discord/Slack webhooks,
 * generic JSON webhook / ntfy.sh) plus the optional Prism Cloud relay.
 *
 * Every sink is best-effort and bounded by a 5s timeout. Dispatch uses
 * `Promise.allSettled` so one failing or hanging sink never blocks another and
 * never throws into the caller (the scan loop or an EXIT path). Secrets and
 * webhook URLs are never logged.
 */
import { isSecureEndpointUrl } from "./endpoint-url.js";
import { createLogger, redactSecrets } from "./logger.js";
import type { AlertSeverity, AlertType, EngineAlert, JsonValue } from "./services.js";

const log = createLogger("alert-sinks");

const ALERT_SINK_TIMEOUT_MS = 5_000;
const DISCORD_CONTENT_MAX = 1_900;
const TELEGRAM_TEXT_MAX = 4_000;
const SLACK_TEXT_MAX = 3_000;
const URL_TEXT_RE = /https?:\/\/[^\s"'<>]+/gi;
const TELEGRAM_BOT_PATH_RE = /\/bot[^/\s]+/gi;

type AlertSinkKind = "cloud" | "telegram" | "discord" | "slack" | "webhook";

interface AlertSink {
  readonly kind: AlertSinkKind;
  readonly send: (alert: EngineAlert) => Promise<void>;
  readonly skipReason?: (alert: EngineAlert) => string | undefined;
}

export interface AlertSinkSettings {
  readonly telegramBotToken?: string | undefined;
  readonly telegramChatId?: string | undefined;
  readonly alertDiscordWebhookUrl?: string | undefined;
  readonly alertSlackWebhookUrl?: string | undefined;
  readonly alertWebhookUrl?: string | undefined;
  readonly alertWebhookToken?: string | undefined;
  readonly alertMinSeverity?: AlertSeverity | "warn" | undefined;
}

export interface CloudAlertSinkConfig {
  readonly apiKey: string;
  readonly installId: string | null;
  readonly baseUrl: string;
}

interface AlertSinkDependencies {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface BuildAlertSinksInput {
  readonly settings: AlertSinkSettings;
  readonly cloud?: CloudAlertSinkConfig | undefined;
  readonly dependencies?: AlertSinkDependencies | undefined;
}

export interface AlertSinkOutcome {
  readonly kind: AlertSinkKind;
  readonly ok: boolean;
  readonly status?: number | undefined;
  readonly error?: string | undefined;
  readonly skipped?: boolean | undefined;
  readonly skipReason?: string | undefined;
}

class AlertSinkError extends Error {
  readonly kind: AlertSinkKind;
  readonly status: number | undefined;

  constructor(kind: AlertSinkKind, message: string, status?: number) {
    super(message);
    this.name = "AlertSinkError";
    this.kind = kind;
    this.status = status;
  }
}

interface AlertHttpRequest {
  readonly url: string;
  readonly body: string;
  readonly contentType: string;
  readonly headers: Headers;
  readonly kind: AlertSinkKind;
  readonly secretValues: ReadonlyArray<string>;
  readonly dependencies: AlertSinkDependencies;
}

interface WebhookAlertMetadata {
  poolAddress?: string;
  positionId?: string;
  data?: JsonValue;
}

interface WebhookAlertPayload {
  readonly event: AlertType;
  readonly severity: AlertSeverity;
  readonly title: string;
  readonly message: string;
  readonly timestamp: string;
  readonly metadata: WebhookAlertMetadata;
}

interface CloudAlertBody {
  type: AlertType;
  severity: AlertSeverity;
  message: string;
  poolAddress?: string;
  positionId?: string;
  data?: JsonValue;
}

const SEVERITY_RANK: Readonly<Record<AlertSeverity, number>> = {
  info: 0,
  warning: 1,
  critical: 2,
};

function trimmed(value: string | undefined): string {
  return (value ?? "").trim();
}

function normalizeSeverity(value: AlertSeverity | "warn" | undefined): AlertSeverity {
  return value === "warn" ? "warning" : (value ?? "info");
}

function severityAtLeast(severity: AlertSeverity, minimum: AlertSeverity | "warn"): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[normalizeSeverity(minimum)];
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

function formatAlertTitle(alert: EngineAlert): string {
  return `[${alert.severity.toUpperCase()}] Prism alert: ${alert.type}`;
}

function alertContextLines(alert: EngineAlert): ReadonlyArray<string> {
  const lines: string[] = [];
  if (alert.poolAddress !== undefined) lines.push(`Pool: ${alert.poolAddress}`);
  if (alert.positionId !== undefined) lines.push(`Position: ${alert.positionId}`);
  if (alert.data !== undefined) lines.push(`Data: ${JSON.stringify(alert.data)}`);
  return lines;
}

function formatAlertBody(alert: EngineAlert): string {
  return [alert.message, ...alertContextLines(alert)].join("\n");
}

function formatAlertText(alert: EngineAlert): string {
  return [formatAlertTitle(alert), formatAlertBody(alert)].join("\n");
}

function buildWebhookPayload(alert: EngineAlert, nowMs: number): WebhookAlertPayload {
  const metadata: WebhookAlertMetadata = {};
  if (alert.poolAddress !== undefined) metadata.poolAddress = alert.poolAddress;
  if (alert.positionId !== undefined) metadata.positionId = alert.positionId;
  if (alert.data !== undefined) metadata.data = alert.data;
  return {
    event: alert.type,
    severity: alert.severity,
    title: formatAlertTitle(alert),
    message: alert.message,
    timestamp: new Date(nowMs).toISOString(),
    metadata,
  };
}

function buildCloudAlertBody(alert: EngineAlert): CloudAlertBody {
  const body: CloudAlertBody = {
    type: alert.type,
    severity: alert.severity,
    message: alert.message,
  };
  if (alert.poolAddress !== undefined) body.poolAddress = alert.poolAddress;
  if (alert.positionId !== undefined) body.positionId = alert.positionId;
  if (alert.data !== undefined) body.data = alert.data;
  return body;
}

function sanitizeAlertError(cause: unknown, secretValues: ReadonlyArray<string> = []): string {
  let message = cause instanceof Error ? cause.message : String(cause);
  for (const secret of secretValues) {
    if (secret.length >= 4) message = message.split(secret).join("[REDACTED]");
  }
  message = message
    .replace(TELEGRAM_BOT_PATH_RE, "/bot[REDACTED]")
    .replace(URL_TEXT_RE, "[REDACTED_URL]");
  return redactSecrets(message);
}

async function postAlertHttp(request: AlertHttpRequest): Promise<void> {
  const fetchImpl = request.dependencies.fetchImpl ?? globalThis.fetch;
  const timeoutMs = request.dependencies.timeoutMs ?? ALERT_SINK_TIMEOUT_MS;
  const headers = new Headers(request.headers);
  headers.set("Content-Type", request.contentType);
  let response: Response;
  try {
    response = await fetchImpl(request.url, {
      method: "POST",
      headers,
      body: request.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    throw new AlertSinkError(request.kind, sanitizeAlertError(cause, request.secretValues));
  }
  if (!response.ok) {
    throw new AlertSinkError(request.kind, `HTTP ${response.status}`, response.status);
  }
}

function buildTelegramSink(
  token: string,
  chatId: string,
  dependencies: AlertSinkDependencies,
): AlertSink {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  return {
    kind: "telegram",
    send: async (alert) => {
      const body = JSON.stringify({
        chat_id: chatId,
        text: truncateText(formatAlertText(alert), TELEGRAM_TEXT_MAX),
        disable_web_page_preview: true,
      });
      await postAlertHttp({
        url,
        body,
        contentType: "application/json",
        headers: new Headers(),
        kind: "telegram",
        secretValues: [token],
        dependencies,
      });
    },
  };
}

function buildDiscordSink(url: string, dependencies: AlertSinkDependencies): AlertSink {
  return {
    kind: "discord",
    send: async (alert) => {
      const content = truncateText(formatAlertText(alert), DISCORD_CONTENT_MAX);
      await postAlertHttp({
        url,
        body: JSON.stringify({ content }),
        contentType: "application/json",
        headers: new Headers(),
        kind: "discord",
        secretValues: [url],
        dependencies,
      });
    },
  };
}

function buildSlackSink(url: string, dependencies: AlertSinkDependencies): AlertSink {
  return {
    kind: "slack",
    send: async (alert) => {
      const text = truncateText(formatAlertText(alert), SLACK_TEXT_MAX);
      await postAlertHttp({
        url,
        body: JSON.stringify({ text }),
        contentType: "application/json",
        headers: new Headers(),
        kind: "slack",
        secretValues: [url],
        dependencies,
      });
    },
  };
}

function isNtfyWebhookUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "ntfy.sh" || host.endsWith(".ntfy.sh");
  } catch {
    return false;
  }
}

function ntfyPriority(severity: AlertSeverity): string {
  if (severity === "critical") return "5";
  if (severity === "warning") return "4";
  return "3";
}

function buildWebhookSink(
  url: string,
  token: string,
  dependencies: AlertSinkDependencies,
): AlertSink {
  const ntfy = isNtfyWebhookUrl(url);
  const secretValues = token === "" ? [url] : [url, token];
  return {
    kind: "webhook",
    send: async (alert) => {
      const headers = new Headers();
      if (token !== "") headers.set("Authorization", `Bearer ${token}`);
      if (ntfy) {
        headers.set("Title", formatAlertTitle(alert));
        headers.set("Priority", ntfyPriority(alert.severity));
        await postAlertHttp({
          url,
          body: formatAlertBody(alert),
          contentType: "text/plain; charset=utf-8",
          headers,
          kind: "webhook",
          secretValues,
          dependencies,
        });
        return;
      }
      const now = dependencies.now ?? Date.now;
      await postAlertHttp({
        url,
        body: JSON.stringify(buildWebhookPayload(alert, now())),
        contentType: "application/json",
        headers,
        kind: "webhook",
        secretValues,
        dependencies,
      });
    },
  };
}

function buildCloudAlertSink(
  config: CloudAlertSinkConfig,
  dependencies: AlertSinkDependencies,
): AlertSink {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const headers = new Headers({ Authorization: `Bearer ${config.apiKey}` });
  if (config.installId !== null) headers.set("X-Install-Id", config.installId);
  return {
    kind: "cloud",
    send: async (alert) => {
      await postAlertHttp({
        url: `${baseUrl}/v1/alerts`,
        body: JSON.stringify(buildCloudAlertBody(alert)),
        contentType: "application/json",
        headers,
        kind: "cloud",
        secretValues: [config.apiKey],
        dependencies,
      });
    },
  };
}

function addWebhookSink(
  sinks: AlertSink[],
  kind: "discord" | "slack" | "webhook",
  rawUrl: string | undefined,
  token: string,
  dependencies: AlertSinkDependencies,
): void {
  const url = trimmed(rawUrl);
  if (url === "") return;
  if (!isSecureEndpointUrl(url)) {
    log.warn(
      `Refusing insecure ${kind} alert webhook URL — https required (http only for loopback); sink disabled`,
      { sink: kind },
    );
    return;
  }
  if (kind === "discord") sinks.push(buildDiscordSink(url, dependencies));
  else if (kind === "slack") sinks.push(buildSlackSink(url, dependencies));
  else sinks.push(buildWebhookSink(url, token, dependencies));
}

function buildLocalAlertSinks(
  settings: AlertSinkSettings,
  dependencies: AlertSinkDependencies,
): ReadonlyArray<AlertSink> {
  const sinks: AlertSink[] = [];
  const telegramToken = trimmed(settings.telegramBotToken);
  const telegramChatId = trimmed(settings.telegramChatId);
  if (telegramToken !== "" || telegramChatId !== "") {
    if (telegramToken === "" || telegramChatId === "") {
      log.warn(
        "Telegram alert sink requires both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID; skipped",
      );
    } else {
      sinks.push(buildTelegramSink(telegramToken, telegramChatId, dependencies));
    }
  }
  addWebhookSink(sinks, "discord", settings.alertDiscordWebhookUrl, "", dependencies);
  addWebhookSink(sinks, "slack", settings.alertSlackWebhookUrl, "", dependencies);
  addWebhookSink(
    sinks,
    "webhook",
    settings.alertWebhookUrl,
    trimmed(settings.alertWebhookToken),
    dependencies,
  );
  return sinks;
}

function withSeverityFilter(sink: AlertSink, minimum: AlertSeverity | "warn"): AlertSink {
  const normalizedMinimum = normalizeSeverity(minimum);
  return {
    kind: sink.kind,
    skipReason: (alert) =>
      severityAtLeast(alert.severity, normalizedMinimum)
        ? undefined
        : `severity ${alert.severity} below ALERT_MIN_SEVERITY ${normalizedMinimum}`,
    send: async (alert) => {
      if (!severityAtLeast(alert.severity, normalizedMinimum)) return;
      await sink.send(alert);
    },
  };
}

/** Build every configured sink. Empty settings + no cloud config = zero sinks. */
export function buildAlertSinks(input: BuildAlertSinksInput): ReadonlyArray<AlertSink> {
  const dependencies = input.dependencies ?? {};
  const minimum = normalizeSeverity(input.settings.alertMinSeverity);
  const sinks = buildLocalAlertSinks(input.settings, dependencies).map((sink) =>
    withSeverityFilter(sink, minimum),
  );
  if (input.cloud === undefined) return sinks;
  if (!isSecureEndpointUrl(input.cloud.baseUrl)) {
    log.warn(
      "Refusing insecure cloud alert base URL — https required (http only for loopback); cloud sink disabled",
    );
    return sinks;
  }
  return [...sinks, buildCloudAlertSink(input.cloud, dependencies)];
}

function outcomeForFailure(sink: AlertSink, cause: unknown): AlertSinkOutcome {
  if (cause instanceof AlertSinkError) {
    return {
      kind: sink.kind,
      ok: false,
      status: cause.status,
      error: cause.message,
    };
  }
  return {
    kind: sink.kind,
    ok: false,
    error: sanitizeAlertError(cause),
  };
}

/**
 * Fan out to every sink concurrently. Resolves with per-sink outcomes and
 * never rejects — a failing or timing-out sink is logged (secret-redacted) and
 * isolated from the rest.
 */
export function hasDeliveredAlertOutcome(outcomes: ReadonlyArray<AlertSinkOutcome>): boolean {
  return outcomes.some((outcome) => outcome.ok && outcome.skipped !== true);
}

export async function dispatchAlert(
  sinks: ReadonlyArray<AlertSink>,
  alert: EngineAlert,
): Promise<ReadonlyArray<AlertSinkOutcome>> {
  if (sinks.length === 0) return [];
  const skipReasons = sinks.map((sink) => sink.skipReason?.(alert));
  const settled = await Promise.allSettled(
    sinks.map((sink, index) =>
      skipReasons[index] === undefined ? sink.send(alert) : Promise.resolve(),
    ),
  );
  const outcomes: AlertSinkOutcome[] = [];
  for (let index = 0; index < sinks.length; index += 1) {
    const sink = sinks[index];
    const result = settled[index];
    if (sink === undefined || result === undefined) continue;
    const skipReason = skipReasons[index];
    if (skipReason !== undefined) {
      outcomes.push({ kind: sink.kind, ok: true, skipped: true, skipReason });
      continue;
    }
    if (result.status === "fulfilled") {
      outcomes.push({ kind: sink.kind, ok: true });
      continue;
    }
    const outcome = outcomeForFailure(sink, result.reason);
    log.warn("Alert delivery failed (continuing)", {
      sink: sink.kind,
      type: alert.type,
      error: outcome.error ?? "unknown error",
    });
    outcomes.push(outcome);
  }
  return outcomes;
}
