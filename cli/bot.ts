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
import { COMPANION_EVENT_MAX_CLIENTS } from "../engine/companion-events.js";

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
  readonly target?: string;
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

type BotChannel = "telegram" | "discord";
type BotTarget = BotChannel | "mcp" | "http-agent" | "all";

interface BotInitInputs {
  readonly target: BotTarget;
  readonly channel: BotChannel | null;
  readonly port: number;
  readonly chatIds: ReadonlyArray<number>;
}

interface McpHarnessRecipe {
  readonly harness: string;
  readonly configPath: string;
  readonly format: "json" | "toml";
  readonly snippet: string;
  readonly command?: string;
}

interface McpInitBundle {
  readonly transport: "stdio";
  readonly command: "prism";
  readonly args: ReadonlyArray<"mcp">;
  readonly jsonSnippet: string;
  readonly profileEnv: Readonly<Record<string, string>>;
  readonly profileEnvNote: string;
  readonly harnesses: ReadonlyArray<McpHarnessRecipe>;
  readonly attribution: string;
  readonly isolation: string;
}

interface HttpAgentEndpoint {
  readonly method: "GET";
  readonly path: string;
  readonly purpose: string;
}

interface RemoteAccessRecipe {
  readonly kind: "ssh" | "tailscale-wireguard";
  readonly command: string;
  readonly note: string;
}

interface HttpAgentInitBundle {
  readonly baseUrl: string;
  readonly openapi: {
    readonly specUrl: string;
    readonly note: string;
  };
  readonly endpoints: ReadonlyArray<HttpAgentEndpoint>;
  readonly curlExample: string;
  readonly sseExample: string;
  readonly sameHostIsolation: ReadonlyArray<string>;
  readonly remoteAccess: ReadonlyArray<RemoteAccessRecipe>;
  readonly concurrency: {
    readonly maxSseClients: number;
    readonly multipleMcpServers: boolean;
    readonly telegramBot: boolean;
    readonly note: string;
  };
  readonly warnings: ReadonlyArray<string>;
}

interface BotInitPayload {
  readonly ok: true;
  readonly target: BotTarget;
  readonly channel: BotChannel | null;
  readonly apiBaseUrl: string;
  readonly daemon: {
    readonly port: number;
    readonly reachable: boolean;
    readonly healthUrl: string;
    readonly bindHost: "127.0.0.1";
  };
  readonly envSnippet: string;
  readonly systemdUnit: string | null;
  readonly mcp: McpInitBundle | null;
  readonly httpAgent: HttpAgentInitBundle | null;
  readonly steps: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
}

function isBotTarget(value: string): value is BotTarget {
  return (
    value === "telegram" ||
    value === "discord" ||
    value === "mcp" ||
    value === "http-agent" ||
    value === "all"
  );
}

function resolveTargetChannel(target: BotTarget): BotChannel | null {
  if (target === "telegram" || target === "discord") return target;
  if (target === "all") return "telegram";
  return null;
}

interface ResolvedTarget {
  readonly target: BotTarget;
  readonly channel: BotChannel | null;
}

function resolveExplicitTarget(rawTarget: string, rawChannel: string): ResolvedTarget {
  if (rawChannel.length > 0) throw new Error("pass either --target or --channel, not both");
  if (!isBotTarget(rawTarget)) {
    throw new Error("--target must be telegram, discord, mcp, http-agent, or all");
  }
  return { target: rawTarget, channel: resolveTargetChannel(rawTarget) };
}

function resolveLegacyChannel(rawChannel: string): ResolvedTarget {
  const channel = rawChannel.length > 0 ? rawChannel : "telegram";
  if (channel !== "telegram" && channel !== "discord") {
    throw new Error("--channel must be telegram or discord");
  }
  return { target: channel, channel };
}

function resolveTarget(options: BotInitOptions): ResolvedTarget {
  const rawTarget = options.target?.trim().toLowerCase() ?? "";
  if (rawTarget.length > 0) {
    return resolveExplicitTarget(rawTarget, options.channel?.trim().toLowerCase() ?? "");
  }
  return resolveLegacyChannel(options.channel?.trim().toLowerCase() ?? "");
}

function resolveInitInputs(options: BotInitOptions): BotInitInputs {
  const { target, channel } = resolveTarget(options);
  const chatIds = options.chatIds === undefined ? [] : parseTelegramChatIds(options.chatIds);
  return { target, channel, port: resolvePort(options.port), chatIds };
}

function mcpServersJson(): string {
  return JSON.stringify({ mcpServers: { prism: { command: "prism", args: ["mcp"] } } }, null, 2);
}

function buildMcpBundle(): McpInitBundle {
  const jsonSnippet = mcpServersJson();
  return {
    transport: "stdio",
    command: "prism",
    args: ["mcp"],
    jsonSnippet,
    profileEnv: {
      PRISM_CONFIG_DIR: "<absolute config dir; omit for the default profile>",
      PRISM_DATA_DIR: "<absolute data dir; omit for the default profile>",
    },
    profileEnvNote:
      "Add these to the server's env only for a non-default profile (one config dir = one wallet/identity). Never put secrets in argv or the snippet.",
    harnesses: [
      {
        harness: "Claude Code",
        configPath: ".mcp.json (project) or user config",
        format: "json",
        snippet: jsonSnippet,
        command: "claude mcp add prism -- prism mcp",
      },
      {
        harness: "Codex",
        configPath: "~/.codex/config.toml",
        format: "toml",
        snippet: '[mcp_servers.prism]\ncommand = "prism"\nargs = ["mcp"]',
      },
      {
        harness: "OpenCode",
        configPath: "opencode.json",
        format: "json",
        snippet: JSON.stringify(
          { mcp: { prism: { type: "local", command: ["prism", "mcp"], enabled: true } } },
          null,
          2,
        ),
      },
      {
        harness: "pi",
        configPath: "pi MCP config (mcpServers JSON, stdio)",
        format: "json",
        snippet: jsonSnippet,
      },
    ],
    attribution:
      "Pass sourceAgent on prism_propose (claude-code, codex, opencode, pi, ...) so multiple harnesses can share one Prism daemon and proposals stay attributable. Set AGENT_PROPOSAL_MODE=supervised in the DAEMON environment; approve only with `prism approve <proposalId>`.",
    isolation:
      "prism mcp needs no wallet key and cannot sign: keep WALLET_PRIVATE_KEY out of the harness MCP env allowlist. Proposals are inert rows until a human approves them and the daemon re-validates them.",
  };
}

function buildHttpAgentBundle(port: number): HttpAgentInitBundle {
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  return {
    baseUrl,
    openapi: {
      specUrl: `${baseUrl}/v1/openapi.json`,
      note: "Read-only OpenAPI description of the /v1 companion surface. If this build returns 404, use the endpoint list below; every route is GET/HEAD-only and writes return 405.",
    },
    endpoints: [
      { method: "GET", path: "/health", purpose: "liveness + DB readability" },
      {
        method: "GET",
        path: "/v1/summary",
        purpose: "portfolio/health summary (schemaVersion 1)",
      },
      {
        method: "GET",
        path: "/v1/positions",
        purpose: "open positions with lane, range and PnL",
      },
      {
        method: "GET",
        path: "/v1/scan/latest",
        purpose: "last cycle decisions with structured gate tags (bounded)",
      },
      {
        method: "GET",
        path: "/v1/events/stream",
        purpose:
          "SSE lifecycle events (position.*, safety_pause.*, scan.completed, proposal.created)",
      },
      { method: "GET", path: "/status", purpose: "unified read model (legacy route)" },
      { method: "GET", path: "/positions", purpose: "open positions (legacy route)" },
      { method: "GET", path: "/diagnostics", purpose: "diagnostics warnings + last-cycle health" },
    ],
    curlExample: `curl -s ${baseUrl}/v1/summary`,
    // A trailing space keeps the output redactor's URL scanner from treating
    // the following JSON-escaped quote as part of the loopback URL.
    sseExample: `const stream = new EventSource("${baseUrl}/v1/events/stream ");\nstream.addEventListener("position.closed", (event) => {\n  console.log(JSON.parse(event.data));\n});`,
    sameHostIsolation: [
      "Run the bot as a separate OS user or container that cannot read ~/.config/prism/.env, the keystore, or prism.db.",
      "Give it only the loopback HTTP API: no prism binary, MCP server, or filesystem access.",
    ],
    remoteAccess: [
      {
        kind: "ssh",
        command: `ssh -N -L ${String(port)}:127.0.0.1:${String(port)} <user>@<host>`,
        note: "Then point the remote bot at http://127.0.0.1:<port>; the tunnel carries the loopback-only API.",
      },
      {
        kind: "tailscale-wireguard",
        command: `ssh -N -L ${String(port)}:127.0.0.1:${String(port)} <user>@<tailscale-or-wireguard-host>`,
        note: "Reach the Prism host over Tailscale/WireGuard, keep the API on loopback, and forward it over SSH; never expose the port on the VPN interface.",
      },
    ],
    concurrency: {
      maxSseClients: COMPANION_EVENT_MAX_CLIENTS,
      multipleMcpServers: true,
      telegramBot: true,
      note: "Several prism mcp stdio servers, up to 16 concurrent /v1/events/stream subscribers, and one prism bot run Telegram process can read the same daemon at the same time; only the daemon executes.",
    },
    warnings: [
      "NEVER bind AGENT_HTTP_PORT to 0.0.0.0, port-forward it publicly, or put it behind an unauthenticated reverse proxy: the read API has no authentication.",
      "SSE subscribers beyond the cap receive 503 sse_capacity_exceeded; reconnect with backoff.",
    ],
  };
}

function discordEnvSnippet(port: number): string {
  return [
    "# ~/.config/prism/.env (mode 0600)",
    `AGENT_HTTP_PORT=${String(port)}`,
    "ALERT_DISCORD_WEBHOOK_URL=<discord webhook url>",
  ].join("\n");
}

function combinedEnvSnippet(port: number, chatIds: ReadonlyArray<number>): string {
  return [
    "# ~/.config/prism/.env (mode 0600)",
    `AGENT_HTTP_PORT=${String(port)}`,
    "AGENT_PROPOSAL_MODE=supervised",
    "TELEGRAM_BOT_TOKEN=<paste the BotFather token here>",
    `TELEGRAM_ALLOWED_CHAT_IDS=${chatIds.length > 0 ? chatIds.join(",") : "<comma-separated integer chat ids>"}`,
  ].join("\n");
}

function mcpEnvSnippet(): string {
  return [
    "# Optional: point prism mcp at a non-default profile (harness MCP env, never argv):",
    "# PRISM_CONFIG_DIR=<absolute config dir>",
    "# PRISM_DATA_DIR=<absolute data dir>",
    "# prism mcp needs no wallet key; proposals are inert queue rows.",
  ].join("\n");
}

function httpAgentEnvSnippet(port: number): string {
  return [
    "# ~/.config/prism/.env (mode 0600) — daemon environment",
    `AGENT_HTTP_PORT=${String(port)}`,
    "# Loopback only: never bind 0.0.0.0 or expose this port through a proxy.",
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

const INIT_SECURITY_NOTE =
  "This command prints placeholders only: tokens, wallet keys and RPC URLs stay in the environment and are never echoed.";

function telegramCredentialSteps(port: number): ReadonlyArray<string> {
  const base = `http://127.0.0.1:${String(port)}`;
  return [
    "Put TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_CHAT_IDS in `~/.config/prism/.env` (mode 0600).",
    `Run \`prism bot run --api-url ${base}\`.`,
    "Send `/status` from an allowlisted chat; the bot is read-only by default.",
    "Optional: install the systemd unit at `~/.config/systemd/user/prism-bot.service` and run `systemctl --user enable --now prism-bot`.",
  ];
}

function runInitSteps(port: number, channel: BotChannel): ReadonlyArray<string> {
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
    ...telegramCredentialSteps(port),
  ];
}

function mcpInitSteps(): ReadonlyArray<string> {
  return [
    "Spawn `prism mcp` from each harness (Claude Code, Codex, OpenCode, pi) with the stdio config above.",
    "Set AGENT_PROPOSAL_MODE=supervised in the daemon environment so ENTER/REBALANCE proposals need `prism approve`.",
    "Pass sourceAgent on prism_propose and approve only with `prism approve <proposalId>`.",
  ];
}

function httpAgentInitSteps(port: number): ReadonlyArray<string> {
  const base = `http://127.0.0.1:${String(port)}`;
  return [
    `Set AGENT_HTTP_PORT=${String(port)} in the daemon environment and restart it (\`prism dev\` or the systemd unit).`,
    `From the same host (separate OS user/container): curl -s ${base}/v1/summary and subscribe to /v1/events/stream.`,
    `From another place: ssh -N -L ${String(port)}:127.0.0.1:${String(port)} <user>@<host>, then use ${base} locally.`,
    "Never bind the API on 0.0.0.0 or expose it through an unauthenticated proxy.",
  ];
}

function initSteps(inputs: BotInitInputs): ReadonlyArray<string> {
  const steps: string[] = [];
  if (inputs.target === "mcp" || inputs.target === "all") steps.push(...mcpInitSteps());
  if (inputs.target === "http-agent" || inputs.target === "all") {
    steps.push(...httpAgentInitSteps(inputs.port));
  }
  if (inputs.target === "all") {
    steps.push(...telegramCredentialSteps(inputs.port));
  } else if (inputs.channel !== null) {
    steps.push(...runInitSteps(inputs.port, inputs.channel));
  }
  return steps;
}

function mcpInitNotes(): ReadonlyArray<string> {
  return [
    "prism mcp is a stdio subprocess spawned by each harness; it works with the daemon stopped and needs no wallet key.",
    "Prism never connects back to a harness. Proposals are inert DB rows until a human approves them and the daemon re-validates them.",
    "Several harnesses can share one daemon: proposals carry sourceAgent for attribution and approval stays CLI-only.",
  ];
}

function httpAgentInitNotes(port: number): ReadonlyArray<string> {
  return [
    `The HTTP API is loopback-only and disabled unless AGENT_HTTP_PORT is non-zero (documented port: ${String(port)}).`,
    "Multiple prism mcp servers, up to 16 SSE subscribers and one Telegram bot can read the same daemon concurrently.",
    "Remote bots must tunnel the loopback port (SSH/Tailscale/WireGuard); never expose AGENT_HTTP_PORT publicly.",
  ];
}

function initNotes(inputs: BotInitInputs): ReadonlyArray<string> {
  const notes: string[] = [];
  if (inputs.channel !== null) notes.push(...botInitNotes(inputs.channel));
  if (inputs.target === "mcp" || inputs.target === "all") notes.push(...mcpInitNotes());
  if (inputs.target === "http-agent" || inputs.target === "all") {
    notes.push(...httpAgentInitNotes(inputs.port));
  }
  notes.push(INIT_SECURITY_NOTE);
  return [...new Set(notes)];
}

function initEnvSnippet(inputs: BotInitInputs): string {
  if (inputs.target === "all") return combinedEnvSnippet(inputs.port, inputs.chatIds);
  if (inputs.target === "mcp") return mcpEnvSnippet();
  if (inputs.target === "http-agent") return httpAgentEnvSnippet(inputs.port);
  return inputs.channel === "discord"
    ? discordEnvSnippet(inputs.port)
    : telegramEnvSnippet(inputs.port, inputs.chatIds);
}

function buildInitPayload(inputs: BotInitInputs, reachable: boolean): BotInitPayload {
  const apiBaseUrl = `http://127.0.0.1:${String(inputs.port)}`;
  return {
    ok: true,
    target: inputs.target,
    channel: inputs.channel,
    apiBaseUrl,
    daemon: {
      port: inputs.port,
      reachable,
      healthUrl: `${apiBaseUrl}/health`,
      bindHost: "127.0.0.1",
    },
    envSnippet: initEnvSnippet(inputs),
    systemdUnit: inputs.channel === "telegram" ? telegramSystemdUnit(inputs.port) : null,
    mcp: inputs.target === "mcp" || inputs.target === "all" ? buildMcpBundle() : null,
    httpAgent:
      inputs.target === "http-agent" || inputs.target === "all"
        ? buildHttpAgentBundle(inputs.port)
        : null,
    steps: initSteps(inputs),
    notes: initNotes(inputs),
  };
}

function printMcpBundle(bundle: McpInitBundle): void {
  console.log("\nMCP stdio config (Claude Code, Codex, OpenCode, pi):\n");
  console.log(bundle.jsonSnippet);
  for (const recipe of bundle.harnesses) {
    console.log(`\n${recipe.harness} — ${recipe.configPath} (${recipe.format})`);
    console.log(recipe.snippet);
    if (recipe.command !== undefined) console.log(`CLI: ${recipe.command}`);
  }
  console.log(`\nAttribution: ${bundle.attribution}`);
  console.log(`Isolation: ${bundle.isolation}`);
  console.log(
    `Optional profile env: ${JSON.stringify(bundle.profileEnv)} — ${bundle.profileEnvNote}`,
  );
}

function printHttpAgentBundle(bundle: HttpAgentInitBundle): void {
  console.log(
    "\nHTTP / SSE connection recipe (OpenBot, Hermes, GrokBot, Muse, OpenClaw, scripts):\n",
  );
  console.log(`Base URL (loopback only): ${bundle.baseUrl}`);
  console.log(`OpenAPI: ${bundle.openapi.specUrl}`);
  console.log(`  ${bundle.openapi.note}`);
  console.log("Endpoints:");
  for (const endpoint of bundle.endpoints) {
    console.log(`  ${endpoint.method} ${endpoint.path} — ${endpoint.purpose}`);
  }
  console.log("\nCurl:");
  console.log(bundle.curlExample);
  console.log("\nSSE (browser/Node EventSource):");
  console.log(bundle.sseExample);
  console.log("\nSame-server isolation:");
  for (const line of bundle.sameHostIsolation) console.log(`- ${line}`);
  console.log("\nRemote access:");
  for (const recipe of bundle.remoteAccess) {
    console.log(`- ${recipe.kind}: ${recipe.command}`);
    console.log(`  ${recipe.note}`);
  }
  console.log("\nConcurrency:");
  console.log(
    `- multiple prism mcp: ${bundle.concurrency.multipleMcpServers ? "yes" : "no"}; SSE subscribers: ${String(bundle.concurrency.maxSseClients)}; Telegram bot: ${bundle.concurrency.telegramBot ? "yes" : "no"}`,
  );
  console.log(`  ${bundle.concurrency.note}`);
  console.log("\nWarnings:");
  for (const warning of bundle.warnings) console.log(`- ${warning}`);
}

function printInitPayload(payload: BotInitPayload): void {
  const heading =
    payload.channel !== null && payload.target === payload.channel
      ? `PRISM · COMPANION BOT INIT (${payload.channel})`
      : `PRISM · MULTI-HARNESS ONBOARDING (${payload.target})`;
  console.log(heading);
  console.log(`API base: ${payload.apiBaseUrl} (loopback only)`);
  console.log(
    `Daemon health: ${payload.daemon.reachable ? "reachable" : "not reachable (non-fatal — start prism dev with AGENT_HTTP_PORT set)"}`,
  );
  if (payload.mcp !== null) printMcpBundle(payload.mcp);
  if (payload.httpAgent !== null) printHttpAgentBundle(payload.httpAgent);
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
  .description(
    "Print local-first setup for companion bots and MCP/HTTP harnesses (Telegram, Discord, MCP, http-agent, all)",
  )
  .option("--target <target>", "telegram | discord | mcp | http-agent | all")
  .option("--channel <channel>", "telegram | discord (legacy single-channel form)")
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
