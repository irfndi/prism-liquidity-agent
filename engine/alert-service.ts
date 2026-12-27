import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { join } from "path";
import { existsSync, readFileSync } from "fs";
import { ConfigService, type AppConfig } from "./config-service.js";
import { AlertService, DbService, type AlertApi, type EngineAlert } from "./services.js";
import { createLogger } from "./logger.js";
import {
  getPrismUserConfigDir,
  resolvePrismApiBaseUrl,
  resolvePrismCredentialsFile,
} from "./paths.js";
import { isSecureEndpointUrl } from "./endpoint-url.js";
import {
  buildAlertSinks,
  dispatchAlert,
  hasDeliveredAlertOutcome,
  type AlertSinkOutcome,
  type AlertSinkSettings,
  type CloudAlertSinkConfig,
} from "./alert-sinks.js";

const log = createLogger("alert-service");

// Cooldowns and the fee-milestone accumulator live in the SQLite metadata
// table so an engine restart does not reset throttling state.
const COOLDOWN_KEY_PREFIX = "alert_cooldown:";
const FEE_TOTAL_KEY = "alert_fee_total_usd";
const FEE_NEXT_MILESTONE_KEY = "alert_fee_next_milestone_usd";

function readPrismApiKey(configuredCredentialsFile?: string): string | null {
  try {
    const credentialsFile = resolvePrismCredentialsFile(configuredCredentialsFile);
    if (!existsSync(credentialsFile)) return null;
    const value: unknown = JSON.parse(readFileSync(credentialsFile, "utf-8"));
    if (
      value === null ||
      !(value instanceof Object) ||
      value instanceof Function ||
      !("apiKey" in value)
    ) {
      return null;
    }
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const key = (value as { apiKey: unknown }).apiKey;
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    return Object.prototype.toString.call(key) === "[object String]" && (key as string).length > 0
      ? // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
        (key as string)
      : null;
  } catch {
    return null;
  }
}

function readInstallId(): string | null {
  try {
    const installIdFile = join(getPrismUserConfigDir(), "install-id");
    if (!existsSync(installIdFile)) return null;
    const value = readFileSync(installIdFile, "utf-8").trim();
    return value.length >= 8 && value.length <= 128 ? value : null;
  } catch {
    return null;
  }
}

function cooldownKey(alert: EngineAlert): string {
  const base = `${COOLDOWN_KEY_PREFIX}${alert.type}:${alert.poolAddress ?? "global"}`;
  // Position-originated alerts throttle per position: two positions on the
  // same pool (e.g. a tight+wide pair) must not suppress each other's OOR.
  return alert.positionId !== undefined ? `${base}:${alert.positionId}` : base;
}

function parseNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Layered config fields win; process.env is only a fallback for hand-built configs. */
function envFallback(configured: string | undefined, name: string): string | undefined {
  return configured ?? process.env[name];
}

function resolveMinSeverity(config: AppConfig): AlertSinkSettings["alertMinSeverity"] {
  if (config.alertMinSeverity !== undefined) return config.alertMinSeverity;
  const raw = process.env.ALERT_MIN_SEVERITY?.trim();
  if (raw === "info" || raw === "warning" || raw === "warn" || raw === "critical") return raw;
  return undefined;
}

function alertSinkSettings(config: AppConfig): AlertSinkSettings {
  return {
    telegramBotToken: envFallback(config.telegramBotToken, "TELEGRAM_BOT_TOKEN"),
    telegramChatId: envFallback(config.telegramChatId, "TELEGRAM_CHAT_ID"),
    alertDiscordWebhookUrl: envFallback(config.alertDiscordWebhookUrl, "ALERT_DISCORD_WEBHOOK_URL"),
    alertSlackWebhookUrl: envFallback(config.alertSlackWebhookUrl, "ALERT_SLACK_WEBHOOK_URL"),
    alertWebhookUrl: envFallback(config.alertWebhookUrl, "ALERT_WEBHOOK_URL"),
    alertWebhookToken: envFallback(config.alertWebhookToken, "ALERT_WEBHOOK_TOKEN"),
    alertMinSeverity: resolveMinSeverity(config),
  };
}

function buildCloudSinkConfig(
  apiKey: string | null,
  configuredApiBaseUrl?: string,
): CloudAlertSinkConfig | null {
  if (!apiKey) return null;
  const baseUrl = resolvePrismApiBaseUrl(configuredApiBaseUrl).replace(/\/+$/, "");
  if (baseUrl.length === 0) {
    log.debug("Prism Cloud API not configured (PRISM_API_URL unset) — cloud alert sink disabled");
    return null;
  }
  if (!isSecureEndpointUrl(baseUrl)) {
    log.warn(
      "Refusing insecure PRISM_API_URL for alert delivery — https required (http only for loopback); alert not sent",
    );
    return null;
  }
  return { apiKey, installId: readInstallId(), baseUrl };
}

export const AlertLive: Layer.Layer<AlertService, never, DbService | ConfigService> = Layer.effect(
  AlertService,
  Effect.gen(function* () {
    const db = yield* DbService;
    const config = yield* ConfigService;

    const sendAlert: AlertApi["sendAlert"] = (alert) =>
      Effect.gen(function* () {
        if (!config.alertsEnabled) return;
        // Read per call: a SIGHUP hot reload mutates the shared config object,
        // so a layer-time snapshot would keep enforcing the restart-time cooldown.
        const cooldownMs = config.alertCooldownMinutes * 60_000;
        const key = cooldownKey(alert);
        const now = Date.now();
        const lastRaw = yield* db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)));
        const lastSent = parseNumber(lastRaw);
        if (lastSent !== null && now - lastSent < cooldownMs) return;

        const apiKey = readPrismApiKey(config.prismCredentialsFile);
        const cloud = buildCloudSinkConfig(apiKey, config.prismApiUrl);
        const sinks = buildAlertSinks({
          settings: alertSinkSettings(config),
          cloud: cloud ?? undefined,
        });
        if (sinks.length === 0) {
          // Local-first: unregistered installs with no direct sinks send nothing.
          log.debug(
            "Skipping alert — no local alert sinks configured and no Prism credentials registered (local-first mode)",
            { type: alert.type },
          );
          return;
        }

        const outcomes = yield* Effect.tryPromise(() => dispatchAlert(sinks, alert)).pipe(
          // Fail-open is the core contract: an alert delivery failure must never
          // block or fail a scan cycle.
          Effect.catch(() =>
            Effect.sync((): ReadonlyArray<AlertSinkOutcome> => {
              log.warn("Alert dispatch failed (continuing)", { type: alert.type });
              return [];
            }),
          ),
        );

        if (hasDeliveredAlertOutcome(outcomes)) {
          yield* db.setMetadata(key, String(now)).pipe(Effect.catch(() => Effect.void));
        } else if (outcomes.length > 0) {
          log.warn("Alert delivered to no sink — cooldown not stamped, retrying next cycle", {
            type: alert.type,
          });
        }
      });

    const recordFeeClaim: AlertApi["recordFeeClaim"] = (poolAddress, feeUsd) =>
      Effect.gen(function* () {
        if (!config.alertsEnabled) return;
        if (!Number.isFinite(feeUsd) || feeUsd <= 0) return;

        const totalRaw = yield* db
          .getMetadata(FEE_TOTAL_KEY)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const total = (parseNumber(totalRaw) ?? 0) + feeUsd;
        yield* db.setMetadata(FEE_TOTAL_KEY, String(total)).pipe(Effect.catch(() => Effect.void));

        const nextRaw = yield* db
          .getMetadata(FEE_NEXT_MILESTONE_KEY)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const nextMilestone = parseNumber(nextRaw) ?? config.alertFeeMilestoneUsd;
        if (total < nextMilestone) return;

        let following = nextMilestone;
        while (following <= total) {
          following += config.alertFeeMilestoneUsd;
        }
        const lastCrossed = following - config.alertFeeMilestoneUsd;
        const crossedCount = (following - nextMilestone) / config.alertFeeMilestoneUsd;
        yield* db
          .setMetadata(FEE_NEXT_MILESTONE_KEY, String(following))
          .pipe(Effect.catch(() => Effect.void));

        yield* sendAlert({
          type: "fee_milestone",
          severity: "info",
          message: `Cumulative fees claimed crossed $${lastCrossed.toFixed(2)} (total $${total.toFixed(2)})`,
          poolAddress,
          data: { totalFeesUsd: total, milestoneUsd: lastCrossed, crossedCount },
        });
      });

    return { sendAlert, recordFeeClaim };
  }),
);
