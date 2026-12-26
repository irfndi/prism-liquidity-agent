import { Command } from "commander";
import {
  buildOpenCardDocumentFromPositions,
  buildPnlCardDocumentFromSummary,
  createCompanionBotHttpClient,
  parseCompanionCardPeriod,
  type CompanionBotHttpClient,
  type CompanionHttpFailure,
} from "../engine/companion-bot-router.js";
import {
  parseTelegramChatIds,
  resolveTelegramCompanionSettings,
  scrubTelegramSecret,
  TelegramCompanionBot,
} from "../engine/companion-telegram.js";
import { renderCompanionCard } from "../engine/companion-cards.js";

/**
 * `prism bot` — local-first companion bot setup, runner, and share cards.
 *
 * The runner reads `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_CHAT_IDS` from
 * the environment only (never argv) and refuses non-loopback API URLs. All
 * card commands read the loopback `/v1` surface; they never open the SQLite
 * database or touch wallet material.
 */

const DEFAULT_BOT_PORT = 18_790;
const HEALTH_PROBE_TIMEOUT_MS = 1_500;

interface BotInitOptions {
  readonly channel?: string;
  readonly port?: string;
  readonly chatIds?: string;
  readonly nonInteractive?: boolean;
  readonly json?: boolean;
}

interface BotRunOptions {
  readonly apiUrl?: string;
  readonly sse?: boolean;
  readonly percent?: boolean;
  readonly hideTip?: boolean;
}

interface BotCardOptions {
  readonly apiUrl?: string;
  readonly period?: string;
  readonly percent?: boolean;
  readonly hideTip?: boolean;
  readonly json?: boolean;
}

function defaultBotPort(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.AGENT_HTTP_PORT;
  if (raw === undefined || raw.trim() === "") return DEFAULT_BOT_PORT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) return DEFAULT_BOT_PORT;
  return parsed;
}

function defaultApiBaseUrl(env: Readonly<Record<string, string | undefined>>): string {
  return `http://127.0.0.1:${String(defaultBotPort(env))}`;
}

function resolvePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_BOT_PORT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error("--port must be an integer between 1 and 65535");
  }
  return parsed;
}

function fail(message: string, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(`error: ${message}`);
  }
  process.exitCode = 1;
}

function failHttp(result: CompanionHttpFailure, json: boolean): void {
  fail(result.message, json);
}

async function probeDaemonHealth(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/health`, {
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function telegramSystemdUnit(port: number): string {
  return [
    "[Unit]",
    "Description=Prism Telegram companion bot",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    "EnvironmentFile=%h/.config/prism/.env",
    // A trailing space keeps the output redactor's URL scanner from treating
    // the following JSON `\n` escape as part of the loopback URL.
    `ExecStart=%h/.local/bin/prism bot run --api-url http://127.0.0.1:${String(port)} `,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
  ].join("\n");
}

function telegramEnvSnippet(port: number, chatIds: ReadonlyArray<number>): string {
  return [
    "# ~/.config/prism/.env (mode 0600)",
    `AGENT_HTTP_PORT=${String(port)}`,
    "TELEGRAM_BOT_TOKEN=<paste the BotFather token here>",
    `TELEGRAM_ALLOWED_CHAT_IDS=${chatIds.length > 0 ? chatIds.join(",") : "<comma-separated integer chat ids>"}`,
  ].join("\n");
}

function runInitSteps(port: number, channel: string): ReadonlyArray<string> {
  const base = `http://127.0.0.1:${String(port)}`;
  if (channel === "discord") {
    return [
      `Set AGENT_HTTP_PORT=${String(port)} in the Prism daemon environment and restart it.`,
      "Set ALERT_DISCORD_WEBHOOK_URL in the Prism environment for push alerts.",
      "Verify delivery with `prism alert test --severity warning`.",
      "The Discord bot runtime (slash commands) is planned; no bot process ships yet.",
    ];
  }
  return [
    `Set AGENT_HTTP_PORT=${String(port)} in the Prism daemon environment and restart it (\`prism dev\` or the systemd unit).`,
    "Put TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_CHAT_IDS in `~/.config/prism/.env` (mode 0600).",
    `Run \`prism bot run --api-url ${base}\`.`,
    "Send `/status` from an allowlisted chat; the bot is read-only by default.",
    "Optional: install the systemd unit at `~/.config/systemd/user/prism-bot.service` and run `systemctl --user enable --now prism-bot`.",
  ];
}

type BotChannel = "telegram" | "discord";

interface BotInitInputs {
  readonly channel: BotChannel;
  readonly port: number;
  readonly chatIds: ReadonlyArray<number>;
}

interface BotInitPayload {
  readonly ok: true;
  readonly channel: BotChannel;
  readonly apiBaseUrl: string;
  readonly daemon: {
    readonly port: number;
    readonly reachable: boolean;
    readonly healthUrl: string;
  };
  readonly envSnippet: string;
  readonly systemdUnit: string | null;
  readonly steps: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
}

function resolveInitInputs(options: BotInitOptions): BotInitInputs {
  const channel = (options.channel ?? "telegram").trim().toLowerCase();
  if (channel !== "telegram" && channel !== "discord") {
    throw new Error("--channel must be telegram or discord");
  }
  const chatIds = options.chatIds === undefined ? [] : parseTelegramChatIds(options.chatIds);
  return { channel, port: resolvePort(options.port), chatIds };
}

function discordEnvSnippet(port: number): string {
  return [
    "# ~/.config/prism/.env (mode 0600)",
    `AGENT_HTTP_PORT=${String(port)}`,
    "ALERT_DISCORD_WEBHOOK_URL=<discord webhook url>",
  ].join("\n");
}

function botInitNotes(channel: BotChannel): ReadonlyArray<string> {
  if (channel === "discord") {
    return [
      "Discord push alerts use ALERT_DISCORD_WEBHOOK_URL today.",
      "Discord slash-command bot runtime and chat-driven mutations remain planned.",
    ];
  }
  return [
    "The bot token is read from TELEGRAM_BOT_TOKEN at runtime and is never passed on the command line.",
    "The bot refuses to start without a non-empty TELEGRAM_ALLOWED_CHAT_IDS allowlist.",
    "The bot is read-only: mutations, approvals, and chat-driven config changes are not implemented.",
  ];
}

function buildInitPayload(inputs: BotInitInputs, reachable: boolean): BotInitPayload {
  const apiBaseUrl = `http://127.0.0.1:${String(inputs.port)}`;
  return {
    ok: true,
    channel: inputs.channel,
    apiBaseUrl,
    daemon: { port: inputs.port, reachable, healthUrl: `${apiBaseUrl}/health` },
    envSnippet:
      inputs.channel === "telegram"
        ? telegramEnvSnippet(inputs.port, inputs.chatIds)
        : discordEnvSnippet(inputs.port),
    systemdUnit: inputs.channel === "telegram" ? telegramSystemdUnit(inputs.port) : null,
    steps: runInitSteps(inputs.port, inputs.channel),
    notes: botInitNotes(inputs.channel),
  };
}

function printInitPayload(payload: BotInitPayload): void {
  console.log(`PRISM · COMPANION BOT INIT (${payload.channel})`);
  console.log(`API base: ${payload.apiBaseUrl}`);
  console.log(
    `Daemon health: ${payload.daemon.reachable ? "reachable" : "not reachable (non-fatal — start prism dev with AGENT_HTTP_PORT set)"}`,
  );
  console.log("\n.env snippet (placeholders only):\n");
  console.log(payload.envSnippet);
  if (payload.systemdUnit !== null) {
    console.log("\nOptional systemd user unit:\n");
    console.log(payload.systemdUnit);
  }
  console.log("\nSteps:");
  for (const [index, step] of payload.steps.entries()) {
    console.log(`${String(index + 1)}. ${step}`);
  }
  console.log("\nNotes:");
  for (const note of payload.notes) console.log(`- ${note}`);
}

async function runBotInit(options: BotInitOptions): Promise<void> {
  const json = options.json === true;
  let inputs: BotInitInputs;
  try {
    inputs = resolveInitInputs(options);
  } catch (error) {
    fail(error instanceof Error ? error.message : "invalid bot init options", json);
    return;
  }
  const reachable = await probeDaemonHealth(inputs.port);
  const payload = buildInitPayload(inputs, reachable);
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  printInitPayload(payload);
}

async function runBotRun(options: BotRunOptions): Promise<void> {
  const apiBaseUrl = options.apiUrl ?? defaultApiBaseUrl(process.env);
  try {
    const settings = resolveTelegramCompanionSettings({
      env: process.env,
      apiBaseUrl,
    });
    const shutdown = new AbortController();
    const bot = new TelegramCompanionBot(settings, {
      sse: options.sse !== false,
      percent: options.percent === true,
      hideTipHint: options.hideTip === true,
      shutdownSignal: shutdown.signal,
    });
    const stop = (): void => {
      shutdown.abort();
      bot.stop();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      console.log("prism bot run: polling Telegram (read-only; token from env)");
      await bot.run();
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "bot startup failed";
    console.error(`error: ${scrubTelegramSecret(message, process.env.TELEGRAM_BOT_TOKEN ?? "")}`);
    process.exitCode = 1;
  }
}

function makeCardClient(options: BotCardOptions): CompanionBotHttpClient {
  return createCompanionBotHttpClient({
    apiBaseUrl: options.apiUrl ?? defaultApiBaseUrl(process.env),
    allowRemoteApi: false,
  });
}

async function runCardOpen(client: CompanionBotHttpClient, json: boolean): Promise<void> {
  const result = await client.getPositions();
  if (!result.ok) {
    failHttp(result, json);
    return;
  }
  if (result.value.positionsReadFailed) {
    fail(
      "the position ledger could not be read; exposure and PnL are unknown (not showing a flat book)",
      json,
    );
    return;
  }
  const document = buildOpenCardDocumentFromPositions(result.value.positions);
  if (json) {
    console.log(JSON.stringify(document, null, 2));
    return;
  }
  console.log(renderCompanionCard(document));
}

async function runCardPnl(
  client: CompanionBotHttpClient,
  options: BotCardOptions,
  json: boolean,
): Promise<void> {
  const period = parseCompanionCardPeriod(options.period ?? "all-time");
  if (period === null) {
    fail("--period must be all-time, 7d, 30d, or 90d", json);
    return;
  }
  const result = await client.getSummary({ includePnl: true });
  if (!result.ok) {
    failHttp(result, json);
    return;
  }
  if (result.value.positionsReadFailed) {
    fail("the position ledger could not be read; PnL is unknown (not showing zeros)", json);
    return;
  }
  const document = buildPnlCardDocumentFromSummary(
    result.value,
    period,
    options.percent === true ? "percent" : "usd",
    options.hideTip === true,
  );
  if (document === null) {
    fail(
      "PnL card data is unavailable from this daemon (no closed-trade performance block); upgrade Prism and retry",
      json,
    );
    return;
  }
  if (json) {
    console.log(JSON.stringify(document, null, 2));
    return;
  }
  console.log(renderCompanionCard(document));
}

async function runBotCard(kind: string, options: BotCardOptions): Promise<void> {
  const json = options.json === true;
  const normalized = kind.trim().toLowerCase();
  if (normalized !== "open" && normalized !== "pnl") {
    fail("card kind must be open or pnl", json);
    return;
  }
  let client: CompanionBotHttpClient;
  try {
    client = makeCardClient(options);
  } catch (error) {
    fail(error instanceof Error ? error.message : "invalid --api-url", json);
    return;
  }
  if (normalized === "open") {
    await runCardOpen(client, json);
    return;
  }
  await runCardPnl(client, options, json);
}

const initCommand = new Command("init")
  .description("Print local-first setup for a companion bot (Telegram or Discord)")
  .option("--channel <channel>", "telegram | discord", "telegram")
  .option("--port <port>", "loopback AGENT_HTTP_PORT to document and probe")
  .option("--chat-ids <ids>", "TELEGRAM_ALLOWED_CHAT_IDS for the .env snippet")
  .option("--non-interactive", "Never prompt (the command is already non-interactive)")
  .option("--json", "Print a machine-readable setup envelope")
  .action(async (options: BotInitOptions) => {
    await runBotInit(options);
  });

const runCommand = new Command("run")
  .description("Run the local-first BYO Telegram bot (token + allowlist from env)")
  .option("--api-url <url>", "Prism /v1 base URL (loopback only)")
  .option("--sse", "Enable the SSE lifecycle alert subscriber (default)")
  .option("--no-sse", "Disable the SSE lifecycle alert subscriber")
  .option("--percent", "Default /pnl cards to percent-only privacy")
  .option("--hide-tip", "Default /pnl cards to hide the tip hint")
  .action(async (options: BotRunOptions) => {
    await runBotRun(options);
  });

const cardCommand = new Command("card")
  .description("Render a deterministic /open or shareable /pnl card from the loopback /v1 API")
  .argument("<kind>", "open | pnl")
  .option("--api-url <url>", "Prism /v1 base URL (loopback only)")
  .option("--period <period>", "all-time | 7d | 30d | 90d", "all-time")
  .option("--percent", "Hide USD figures (percent-only privacy)")
  .option("--hide-tip", "Hide the tip hint")
  .option("--json", "Print the card document as JSON")
  .action(async (kind: string, options: BotCardOptions) => {
    await runBotCard(kind, options);
  });

export const botCommand = new Command("bot")
  .description("Local-first companion bot setup, runner, and share cards")
  .addCommand(initCommand)
  .addCommand(runCommand)
  .addCommand(cardCommand);
