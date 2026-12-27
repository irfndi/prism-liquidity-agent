/** `prism alert test` — validate or send one test ping through local alert sinks. */
import { Command } from "commander";
import * as Effect from "effect/Effect";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { buildAlertSinks, dispatchAlert, hasDeliveredAlertOutcome } from "../engine/alert-sinks.js";
import type { AlertSeverity, EngineAlert } from "../engine/services.js";

interface AlertTestOptions {
  readonly dryRun?: boolean;
  readonly json?: boolean;
  readonly severity?: string;
}

function parseTestSeverity(raw: string | undefined): AlertSeverity | null {
  if (raw === undefined || raw === "") return "info";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "info" || normalized === "warning" || normalized === "critical") {
    return normalized;
  }
  if (normalized === "warn") return "warning";
  return null;
}

function settingsFor(config: AppConfig) {
  return {
    telegramBotToken: config.telegramBotToken,
    telegramChatId: config.telegramChatId,
    alertDiscordWebhookUrl: config.alertDiscordWebhookUrl,
    alertSlackWebhookUrl: config.alertSlackWebhookUrl,
    alertWebhookUrl: config.alertWebhookUrl,
    alertWebhookToken: config.alertWebhookToken,
    alertMinSeverity: config.alertMinSeverity,
  };
}

function reportNoSinks(json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ ok: false, error: "no local alert sinks configured" }, null, 2));
  } else {
    console.error(
      "No local alert sinks configured. Set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID or ALERT_DISCORD_WEBHOOK_URL / ALERT_SLACK_WEBHOOK_URL / ALERT_WEBHOOK_URL in .env.",
    );
  }
  process.exitCode = 1;
}

function reportTestOutcomes(
  outcomes: Awaited<ReturnType<typeof dispatchAlert>>,
  json: boolean,
): void {
  const ok = outcomes.every((outcome) => outcome.ok) && hasDeliveredAlertOutcome(outcomes);
  if (json) {
    console.log(JSON.stringify({ ok, outcomes }, null, 2));
  } else {
    for (const outcome of outcomes) {
      if (outcome.skipped === true) {
        console.log(`SKIPPED ${outcome.kind}: ${outcome.skipReason ?? "filtered"}`);
        continue;
      }
      const status = outcome.ok ? "PASS" : "FAIL";
      const detail = outcome.error === undefined ? "" : `: ${outcome.error}`;
      console.log(`${status} ${outcome.kind}${detail}`);
    }
    if (!hasDeliveredAlertOutcome(outcomes)) {
      console.error(
        "No sink delivered the test alert (severity-filtered or failed). Check ALERT_MIN_SEVERITY and sink configuration.",
      );
    }
  }
  if (!ok) process.exitCode = 1;
}

async function runAlertTest(options: AlertTestOptions): Promise<void> {
  const severity = parseTestSeverity(options.severity);
  if (severity === null) {
    console.error("Invalid --severity (expected info, warning, or critical)");
    process.exitCode = 1;
    return;
  }
  const config = await Effect.runPromise(Effect.provide(ConfigService, ConfigLive));
  const sinks = buildAlertSinks({ settings: settingsFor(config) });
  if (sinks.length === 0) {
    reportNoSinks(options.json === true);
    return;
  }
  if (options.dryRun === true) {
    const names = sinks.map((sink) => sink.kind);
    if (options.json === true) {
      console.log(JSON.stringify({ ok: true, dryRun: true, sinks: names }, null, 2));
    } else {
      console.log(`Alert sinks ready (dry-run, no network sent): ${names.join(", ")}`);
    }
    return;
  }
  const alert: EngineAlert = {
    type: "test",
    severity,
    message: "Prism alert sink test — local-first alert delivery is working.",
    data: { source: "prism alert test" },
  };
  const outcomes = await dispatchAlert(sinks, alert);
  reportTestOutcomes(outcomes, options.json === true);
}

const testCommand = new Command("test")
  .description("Send one test alert through configured local-first alert sinks")
  .option("--dry-run", "Validate configured alert sinks without sending any network request")
  .option("--json", "Print machine-readable JSON")
  .option("--severity <level>", "Test alert severity: info | warning | critical", "info")
  .action(async (options: AlertTestOptions) => {
    await runAlertTest(options);
  });

export const alertCommand = new Command("alert")
  .description("Inspect and test local-first direct alert sinks (Telegram/Discord/Slack/webhook)")
  .addCommand(testCommand);
