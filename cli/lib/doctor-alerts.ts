/** Doctor alert-sink readiness check (local-first direct sinks + cloud relay). */
import { readCredentials } from "../api.js";
import { isSecureEndpointUrl } from "../../engine/endpoint-url.js";
import { check, type DoctorCheck } from "./doctor-core.js";

export interface AlertDoctorConfig {
  readonly alertsEnabled?: boolean | undefined;
  readonly telegramBotToken?: string | undefined;
  readonly telegramChatId?: string | undefined;
  readonly alertDiscordWebhookUrl?: string | undefined;
  readonly alertSlackWebhookUrl?: string | undefined;
  readonly alertWebhookUrl?: string | undefined;
}

function configuredValue(
  configured: string | undefined,
  envName: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return (configured ?? env[envName] ?? "").trim();
}

interface SinkReadiness {
  readonly ready: ReadonlyArray<string>;
  readonly problems: ReadonlyArray<string>;
}

function checkWebhookUrl(name: string, raw: string, ready: string[], problems: string[]): void {
  if (raw === "") return;
  if (!isSecureEndpointUrl(raw)) {
    problems.push(`${name} must use https (http only for loopback)`);
    return;
  }
  ready.push(name);
}

function collectLocalSinkReadiness(
  env: Readonly<Record<string, string | undefined>>,
  effective?: AlertDoctorConfig,
): SinkReadiness {
  const ready: string[] = [];
  const problems: string[] = [];
  const telegramToken = configuredValue(effective?.telegramBotToken, "TELEGRAM_BOT_TOKEN", env);
  const telegramChatId = configuredValue(effective?.telegramChatId, "TELEGRAM_CHAT_ID", env);
  if (telegramToken !== "" || telegramChatId !== "") {
    if (telegramToken === "" || telegramChatId === "") {
      problems.push("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must both be set for Telegram alerts");
    } else {
      ready.push("telegram");
    }
  }
  checkWebhookUrl(
    "ALERT_DISCORD_WEBHOOK_URL",
    configuredValue(effective?.alertDiscordWebhookUrl, "ALERT_DISCORD_WEBHOOK_URL", env),
    ready,
    problems,
  );
  checkWebhookUrl(
    "ALERT_SLACK_WEBHOOK_URL",
    configuredValue(effective?.alertSlackWebhookUrl, "ALERT_SLACK_WEBHOOK_URL", env),
    ready,
    problems,
  );
  checkWebhookUrl(
    "ALERT_WEBHOOK_URL",
    configuredValue(effective?.alertWebhookUrl, "ALERT_WEBHOOK_URL", env),
    ready,
    problems,
  );
  return { ready, problems };
}

export function checkAlertSinks(
  env: Readonly<Record<string, string | undefined>> = process.env,
  effective?: AlertDoctorConfig,
): DoctorCheck {
  if (effective?.alertsEnabled === false) {
    return check("alert-sinks", "pass", "Alerts disabled (ALERTS_ENABLED=false)");
  }
  const { ready, problems } = collectLocalSinkReadiness(env, effective);
  if (problems.length > 0) {
    return check(
      "alert-sinks",
      "fail",
      `Alert sink misconfigured: ${problems.join("; ")} (values are not printed)`,
    );
  }
  if (ready.length > 0) {
    return check("alert-sinks", "pass", `Local-first alert sinks ready: ${ready.join(", ")}`);
  }
  if (readCredentials()?.apiKey) {
    return check(
      "alert-sinks",
      "pass",
      "No local alert sinks configured; cloud alert relay available (registered)",
    );
  }
  return check(
    "alert-sinks",
    "warn",
    "No alert delivery configured (local-first). Set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID or ALERT_DISCORD_WEBHOOK_URL / ALERT_SLACK_WEBHOOK_URL / ALERT_WEBHOOK_URL in .env; test with 'prism alert test'",
  );
}
