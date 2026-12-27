/**
 * E2E: multi-harness onboarding + read-only MCP diagnostics.
 *
 * Covers `prism bot init --target mcp|http-agent|all` (placeholders only, zero
 * secret echo, loopback/SSH safety guidance, sourceAgent attribution), the
 * backwards-compatible `--channel telegram|discord` form, and the
 * `prism_scan_diag` / `prism_paper_drift` MCP tools over real JSON-RPC against
 * fixture SQLite databases. The repeatable artifact is
 * `bench/tmp-e2e/bot-multi-harness-init.json`.
 */
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { createDatabase } from "../engine/db.js";
import type { JsonValue } from "../engine/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "bot-multi-harness-init.json");
const HOUR_MS = 3_600_000;
const TEMP_DIRS: string[] = [];
const SECRETS = {
  wallet: "5KQwrPbwdL6PhXujxW37FSSQZ1JiwsST4cqQzDeyXtP79zkvFD3",
  rpc: "https://rpc.secret.example.invalid/CREDENTIAL",
  telegram: "123456:telegram-secret-token",
  helius: "helius-secret-key",
} as const;

afterEach(() => {
  for (const dir of TEMP_DIRS.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

interface IsolatedEnv {
  readonly home: string;
  readonly env: Record<string, string>;
}

function isolatedEnv(prefix: string, extra: Record<string, string> = {}): IsolatedEnv {
  const home = tempDir(prefix);
  const install = path.join(home, "install");
  fs.mkdirSync(install, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    PRISM_INSTALL_DIR: install,
    PRISM_CONFIG_DIR: path.join(home, ".config", "prism"),
    PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
    PRISM_LOGS_DIR: path.join(home, "logs"),
    SQLITE_DB_PATH: path.join(home, "prism.db"),
    ...extra,
  })) {
    if (value !== undefined) env[key] = value;
  }
  return { home, env };
}

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(env: Record<string, string>, args: ReadonlyArray<string>): CliResult {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

interface InitPayload {
  readonly ok: boolean;
  readonly target: string;
  readonly channel: string | null;
  readonly apiBaseUrl: string;
  readonly daemon: {
    readonly port: number;
    readonly reachable: boolean;
    readonly healthUrl: string;
    readonly bindHost: string;
  };
  readonly envSnippet: string;
  readonly systemdUnit: string | null;
  readonly mcp: {
    readonly transport: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly jsonSnippet: string;
    readonly profileEnv: Readonly<Record<string, string>>;
    readonly harnesses: ReadonlyArray<{
      readonly harness: string;
      readonly configPath: string;
      readonly format: string;
      readonly snippet: string;
      readonly command?: string;
    }>;
    readonly attribution: string;
    readonly isolation: string;
  } | null;
  readonly httpAgent: {
    readonly baseUrl: string;
    readonly openapi: { readonly specUrl: string; readonly note: string };
    readonly endpoints: ReadonlyArray<{
      readonly method: string;
      readonly path: string;
      readonly purpose: string;
    }>;
    readonly curlExample: string;
    readonly sseExample: string;
    readonly sameHostIsolation: ReadonlyArray<string>;
    readonly remoteAccess: ReadonlyArray<{
      readonly kind: string;
      readonly command: string;
      readonly note: string;
    }>;
    readonly concurrency: {
      readonly maxSseClients: number;
      readonly multipleMcpServers: boolean;
      readonly telegramBot: boolean;
      readonly note: string;
    };
    readonly warnings: ReadonlyArray<string>;
  } | null;
  readonly steps: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
}

function parseInitPayload(stdout: string): InitPayload {
  // SAFETY: the CLI emits this envelope; the fields asserted below are its documented contract.
  return JSON.parse(stdout) as InitPayload;
}

function requireMcp(payload: InitPayload): NonNullable<InitPayload["mcp"]> {
  const bundle = payload.mcp;
  if (bundle === null) throw new Error("missing MCP bundle");
  return bundle;
}

function requireHttpAgent(payload: InitPayload): NonNullable<InitPayload["httpAgent"]> {
  const bundle = payload.httpAgent;
  if (bundle === null) throw new Error("missing httpAgent bundle");
  return bundle;
}

function expectNoSecretEcho(output: string): void {
  for (const secret of Object.values(SECRETS)) {
    expect(output).not.toContain(secret);
  }
  expect(output).not.toContain(SECRETS.rpc);
}

function secretEnv() {
  return {
    WALLET_PRIVATE_KEY: SECRETS.wallet,
    SOLANA_RPC_URL: SECRETS.rpc,
    TELEGRAM_BOT_TOKEN: SECRETS.telegram,
    HELIUS_API_KEY: SECRETS.helius,
  };
}

function jsonCall(id: number, method: string, params?: JsonValue): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) });
}

interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

interface ToolEnvelope {
  readonly ok?: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly report?: {
    readonly universe?: number;
    readonly admitted?: number;
    readonly histograms?: ReadonlyArray<unknown>;
    readonly kind?: string;
    readonly windowDays?: number;
    readonly matchedPoolCount?: number;
    readonly pools?: ReadonlyArray<{ readonly poolAddress?: string }>;
    readonly verdict?: { readonly status?: string };
    readonly dlmmPro?: {
      readonly sampleSize?: number;
      readonly lowTvlCloses?: number;
      readonly lowTvlThresholdUsd?: number;
    } | null;
  };
  readonly sources?: { readonly paper?: string; readonly live?: string };
}

interface JsonRpcResponse {
  readonly result?: {
    readonly tools?: ReadonlyArray<McpTool>;
    readonly isError?: boolean;
    readonly structuredContent?: ToolEnvelope;
  };
  readonly error?: { readonly message?: string };
}

interface McpClient {
  readonly call: (message: string) => Promise<JsonRpcResponse>;
  readonly notify: (message: string) => Promise<void>;
  readonly kill: () => Promise<void>;
}

function startMcpClient(env: Record<string, string>): McpClient {
  const proc = Bun.spawn([process.execPath, CLI, "mcp"], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const queued: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let buffer = "";
  const readerDone = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length > 0) {
          const waiter = waiters.shift();
          if (waiter !== undefined) waiter(line);
          else queued.push(line);
        }
        index = buffer.indexOf("\n");
      }
    }
  })();

  function nextLine(timeoutMs = 90_000): Promise<string> {
    const existing = queued.shift();
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timed out waiting for MCP response")),
        timeoutMs,
      );
      waiters.push((line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
  }

  return {
    call: async (message) => {
      void proc.stdin.write(`${message}\n`);
      await proc.stdin.flush();
      const line = await nextLine();
      // SAFETY: responses come from our own `prism mcp` subprocess speaking JSON-RPC; fields are asserted per call.
      return JSON.parse(line) as JsonRpcResponse;
    },
    notify: async (message) => {
      void proc.stdin.write(`${message}\n`);
      await proc.stdin.flush();
    },
    kill: async () => {
      proc.kill();
      await readerDone.catch(() => undefined);
    },
  };
}

// ─── Paper-vs-live drift fixture ─────────────────────────────────────────────

const DRIFT_POOLS = Array.from(
  { length: 5 },
  (_, index) => `BotHarnessPool${String(index + 1)}11111111111111111111`,
);

function seedPosition(
  dbPath: string,
  row: {
    readonly id: string;
    readonly pool: string;
    readonly pubkey: string | null;
    readonly realized: number;
    readonly overhead: number | null;
    readonly closedAt: number;
  },
): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO positions (position_id, pool_address, position_pubkey,
       token_x_symbol, token_y_symbol, deposited_usd, current_value_usd, timestamp,
       cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd, closed_at,
       realized_pnl_usd, realized_pnl_sol, entry_overhead_usd, entry_sol_price_usd,
       paper_exited_at)
     VALUES (?, ?, ?, 'SOL', 'TOKEN', 100, 100, ?, 0, 0, ?, ?, 0.01, ?, 150, NULL)`,
  ).run(
    row.id,
    row.pool,
    row.pubkey,
    row.closedAt - 2 * HOUR_MS,
    row.closedAt,
    row.realized,
    row.overhead,
  );
  db.close();
}

function seedDlmmProLowTvl(dbPath: string, closedAt: number): void {
  const db = new Database(dbPath);
  db.query(
    `INSERT INTO dlmm_pro_paper_positions (position_id, pool_address, venue, pair_name,
       token_x_mint, token_x_symbol, token_x_decimals, token_y_mint, token_y_symbol,
       token_y_decimals, entry_price_native, entry_quote_price_usd, entry_tick, lower_tick,
       upper_tick, tick_spacing, lower_price, upper_price, deposited_usd, current_value_usd,
       cumulative_fees_usd, entry_fee_apr_pct, entry_tvl_usd, entry_fee_rate_ppm,
       entry_pool_age_hours, opened_at, last_accrued_at, closed_at, close_reason,
       realized_pnl_usd)
     VALUES (?, ?, 'meteora-dlmm-pro', 'SOL/TOKEN', 'xMint', 'SOL', 9, 'yMint', 'TOKEN', 6,
       1.2, 1.2, 0, -10, 10, 1, 1, 2, 100, 100, 1, 50, ?, 3000, 5, ?, ?, ?, 'test', ?)`,
  ).run(
    `${String(closedAt)}-dlmm-pro`,
    DRIFT_POOLS[0] ?? "pool",
    5_000,
    closedAt - 2 * HOUR_MS,
    closedAt,
    closedAt,
    1,
  );
  db.close();
}

interface DriftFixture {
  readonly paperDbPath: string;
  readonly liveDbPath: string;
}

function seedDriftFixture(): DriftFixture {
  const dir = tempDir("prism-bot-drift-");
  const paperDbPath = path.join(dir, "paper.db");
  const liveDbPath = path.join(dir, "live.db");
  createDatabase(paperDbPath).close();
  createDatabase(liveDbPath).close();
  const closedAt = Date.now() - HOUR_MS;
  for (const [index, pool] of DRIFT_POOLS.entries()) {
    for (let leg = 0; leg < 2; leg += 1) {
      seedPosition(paperDbPath, {
        id: `paper-${String(index)}-${String(leg)}`,
        pool,
        pubkey: null,
        realized: 6,
        overhead: null,
        closedAt: closedAt - leg * 1_000,
      });
      seedPosition(liveDbPath, {
        id: `live-${String(index)}-${String(leg)}`,
        pool,
        pubkey: `Live${String(index)}${String(leg)}`,
        realized: leg === 0 ? -1 : 2,
        overhead: 1.2,
        closedAt: closedAt - leg * 1_000,
      });
    }
  }
  seedDlmmProLowTvl(paperDbPath, closedAt);
  return { paperDbPath, liveDbPath };
}

// ─── MCP diagnostic helpers ─────────────────────────────────────────────────

function toolEnvelope(response: JsonRpcResponse): ToolEnvelope {
  expect(response.result?.isError).toBeUndefined();
  const envelope = response.result?.structuredContent;
  if (envelope === undefined) throw new Error("MCP tool returned no structuredContent");
  return envelope;
}

function toolErrorEnvelope(response: JsonRpcResponse): ToolEnvelope {
  expect(response.result?.isError).toBe(true);
  const envelope = response.result?.structuredContent;
  if (envelope === undefined) throw new Error("MCP tool error carried no structuredContent");
  return envelope;
}

function requireReport(envelope: ToolEnvelope): NonNullable<ToolEnvelope["report"]> {
  const report = envelope.report;
  if (report === undefined) throw new Error("MCP diagnostic returned no report");
  return report;
}

async function listDiagnosticTools(client: McpClient): Promise<void> {
  const listed = await client.call(jsonCall(2, "tools/list"));
  const tools = listed.result?.tools ?? [];
  const scanDiag = tools.find((tool) => tool.name === "prism_scan_diag");
  const paperDrift = tools.find((tool) => tool.name === "prism_paper_drift");
  expect(scanDiag).toBeDefined();
  expect(paperDrift).toBeDefined();
  expect(scanDiag?.annotations?.readOnlyHint).toBe(true);
  expect(paperDrift?.annotations?.readOnlyHint).toBe(true);
  expect(scanDiag?.description).toContain("Read-only");
  expect(paperDrift?.description).toContain("SQLite-readonly");
}

async function callScanDiag(client: McpClient): Promise<ToolEnvelope> {
  const response = await client.call(
    jsonCall(3, "tools/call", {
      name: "prism_scan_diag",
      arguments: { pages: 1, top: 5 },
    }),
  );
  const envelope = toolEnvelope(response);
  expect(envelope.ok).toBe(true);
  const report = requireReport(envelope);
  expect(report.universe).toBe(0);
  expect(report.admitted).toBe(0);
  expect(report.histograms).toEqual([]);
  return envelope;
}

async function callPaperDrift(
  client: McpClient,
  fixture: DriftFixture,
): Promise<ReadonlyArray<ToolEnvelope>> {
  const missingResponse = await client.call(
    jsonCall(4, "tools/call", {
      name: "prism_paper_drift",
      arguments: { paperDbPath: path.join(tempDir("prism-missing-"), "absent.db") },
    }),
  );
  const missing = toolErrorEnvelope(missingResponse);
  expect(missing.ok).toBe(false);
  expect(missing.code).toBe("paper_drift_unreadable");
  expect(missing.error).toContain("not found");

  const driftResponse = await client.call(
    jsonCall(5, "tools/call", {
      name: "prism_paper_drift",
      arguments: {
        paperDbPath: fixture.paperDbPath,
        liveDbPath: fixture.liveDbPath,
        windowDays: 7,
      },
    }),
  );
  const drift = toolEnvelope(driftResponse);
  expect(drift.ok).toBe(true);
  expect(drift.sources?.paper).toBe("paper.db");
  expect(drift.sources?.live).toBe("live.db");
  const report = requireReport(drift);
  expect(report.kind).toBe("paper-live-realism-drift");
  expect(report.windowDays).toBe(7);
  expect(report.matchedPoolCount).toBe(5);
  expect(report.pools).toHaveLength(5);
  expect(report.verdict?.status).toBe("paper_optimistic");
  const dlmmPro = report.dlmmPro;
  if (dlmmPro === undefined || dlmmPro === null) throw new Error("missing DLMM Pro audit");
  expect(dlmmPro.sampleSize).toBe(1);
  expect(dlmmPro.lowTvlCloses).toBe(1);
  expect(dlmmPro.lowTvlThresholdUsd).toBe(20_000);
  expect(JSON.stringify(drift)).not.toContain(SECRETS.rpc);
  expect(JSON.stringify(drift)).not.toContain(SECRETS.wallet);
  return [missing, drift];
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("prism bot init multi-harness onboarding", () => {
  it("emits a copy-paste MCP bundle with sourceAgent attribution and no secrets", () => {
    const { env } = isolatedEnv("prism-bot-mcp-", secretEnv());
    const result = runCli(env, ["bot", "init", "--target", "mcp", "--json"]);
    expect(result.exitCode).toBe(0);
    expectNoSecretEcho(result.stdout);
    const payload = parseInitPayload(result.stdout);
    expect(payload).toMatchObject({ ok: true, target: "mcp", channel: null });
    expect(payload.daemon.bindHost).toBe("127.0.0.1");
    const mcp = requireMcp(payload);
    expect(mcp.transport).toBe("stdio");
    expect(mcp.command).toBe("prism");
    expect(mcp.args).toEqual(["mcp"]);
    expect(mcp.jsonSnippet).toContain('"mcpServers"');
    expect(mcp.jsonSnippet).toContain('"prism"');
    expect(mcp.profileEnv.PRISM_CONFIG_DIR).toContain("absolute config dir");
    expect(mcp.profileEnv.PRISM_DATA_DIR).toContain("absolute data dir");
    expect(mcp.harnesses.map((recipe) => recipe.harness)).toEqual(
      expect.arrayContaining(["Claude Code", "Codex", "OpenCode", "pi"]),
    );
    expect(mcp.harnesses.find((recipe) => recipe.harness === "Codex")?.format).toBe("toml");
    expect(JSON.stringify(payload)).toContain("sourceAgent");
    expect(payload.notes.join("\n")).toContain("wallet key");
    expect(payload.httpAgent).toBeNull();
    expect(payload.systemdUnit).toBeNull();
  });

  it("emits the loopback /v1 + SSE + OpenAPI recipe with SSH guidance and a 0.0.0.0 warning", () => {
    const { env } = isolatedEnv("prism-bot-http-", secretEnv());
    const result = runCli(env, [
      "bot",
      "init",
      "--target",
      "http-agent",
      "--port",
      "19991",
      "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expectNoSecretEcho(result.stdout);
    const payload = parseInitPayload(result.stdout);
    expect(payload).toMatchObject({ ok: true, target: "http-agent", channel: null });
    const http = requireHttpAgent(payload);
    expect(http.baseUrl).toBe("http://127.0.0.1:19991");
    expect(http.openapi.specUrl).toBe("http://127.0.0.1:19991/v1/openapi.json");
    const paths = http.endpoints.map((endpoint) => endpoint.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "/health",
        "/v1/summary",
        "/v1/positions",
        "/v1/scan/latest",
        "/v1/events/stream",
      ]),
    );
    expect(paths.every((pathname) => pathname.startsWith("/"))).toBe(true);
    expect(http.curlExample).toContain("http://127.0.0.1:19991/v1/summary");
    expect(http.sseExample).toContain("EventSource");
    expect(http.remoteAccess.map((recipe) => recipe.kind)).toEqual(["ssh", "tailscale-wireguard"]);
    for (const recipe of http.remoteAccess) {
      expect(recipe.command).toContain("ssh -N -L 19991:127.0.0.1:19991");
    }
    expect(http.concurrency.maxSseClients).toBe(16);
    expect(http.concurrency.multipleMcpServers).toBe(true);
    expect(http.concurrency.telegramBot).toBe(true);
    expect(http.warnings.join("\n")).toContain("NEVER");
    expect(http.warnings.join("\n")).toContain("0.0.0.0");
    expect(payload.mcp).toBeNull();
  });

  it("emits the combined bundle (MCP + HTTP/SSE + Telegram + tunnel) for --target all", () => {
    const { env } = isolatedEnv("prism-bot-all-", secretEnv());
    const result = runCli(env, [
      "bot",
      "init",
      "--target",
      "all",
      "--port",
      "19992",
      "--chat-ids",
      "424242",
      "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expectNoSecretEcho(result.stdout);
    const payload = parseInitPayload(result.stdout);
    expect(payload).toMatchObject({ ok: true, target: "all", channel: "telegram" });
    expect(requireMcp(payload).command).toBe("prism");
    expect(requireHttpAgent(payload).baseUrl).toBe("http://127.0.0.1:19992");
    expect(payload.envSnippet).toContain("AGENT_HTTP_PORT=19992");
    expect(payload.envSnippet).toContain("AGENT_PROPOSAL_MODE=supervised");
    expect(payload.envSnippet).toContain("TELEGRAM_BOT_TOKEN=<paste the BotFather token here>");
    expect(payload.envSnippet).toContain("TELEGRAM_ALLOWED_CHAT_IDS=424242");
    expect(payload.systemdUnit).toContain("prism bot run");
    const steps = payload.steps.join("\n");
    expect(steps).toContain("prism mcp");
    expect(steps).toContain("/v1/events/stream");
    expect(steps).toContain("prism bot run");
    expect(steps).toContain("ssh -N -L 19992:127.0.0.1:19992");

    const human = runCli(env, ["bot", "init", "--target", "all", "--port", "19992"]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("MULTI-HARNESS ONBOARDING (all)");
    expect(human.stdout).toContain("mcpServers");
    expect(human.stdout).toContain("ssh -N -L 19992:127.0.0.1:19992");
    expect(human.stdout).toContain("NEVER bind AGENT_HTTP_PORT");
    expectNoSecretEcho(human.stdout);
  });

  it("keeps --channel telegram|discord backwards compatible", () => {
    const { env } = isolatedEnv("prism-bot-channel-", secretEnv());
    const telegram = runCli(env, ["bot", "init", "--channel", "telegram", "--json"]);
    expect(telegram.exitCode).toBe(0);
    expectNoSecretEcho(telegram.stdout);
    const telegramPayload = parseInitPayload(telegram.stdout);
    expect(telegramPayload).toMatchObject({
      ok: true,
      target: "telegram",
      channel: "telegram",
    });
    expect(telegramPayload.envSnippet).toContain(
      "TELEGRAM_BOT_TOKEN=<paste the BotFather token here>",
    );
    expect(telegramPayload.systemdUnit).toContain("prism bot run");
    expect(telegramPayload.mcp).toBeNull();
    expect(telegramPayload.httpAgent).toBeNull();

    const discord = runCli(env, ["bot", "init", "--channel", "discord", "--json"]);
    expect(discord.exitCode).toBe(0);
    expectNoSecretEcho(discord.stdout);
    const discordPayload = parseInitPayload(discord.stdout);
    expect(discordPayload).toMatchObject({ ok: true, target: "discord", channel: "discord" });
    expect(discordPayload.envSnippet).toContain("ALERT_DISCORD_WEBHOOK_URL");
    expect(discordPayload.systemdUnit).toBeNull();

    const defaulted = runCli(env, ["bot", "init", "--json"]);
    expect(defaulted.exitCode).toBe(0);
    expect(parseInitPayload(defaulted.stdout).target).toBe("telegram");

    const both = runCli(env, ["bot", "init", "--target", "mcp", "--channel", "telegram", "--json"]);
    expect(both.exitCode).toBe(1);
    expect(both.stdout).toContain("not both");

    const invalid = runCli(env, ["bot", "init", "--target", "unknown", "--json"]);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stdout).toContain("--target must be");
  });
});

describe("prism mcp read-only diagnostics", () => {
  let payloads: unknown[] = [];

  afterEach(() => {
    payloads = [];
  });

  function writeArtifact(): void {
    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    fs.writeFileSync(ARTIFACT_PATH, JSON.stringify(payloads, null, 2));
    expect(fs.existsSync(ARTIFACT_PATH)).toBe(true);
  }

  it("lists prism_scan_diag / prism_paper_drift and serves both read-only tools", async () => {
    const { env } = isolatedEnv("prism-mcp-diag-", {
      ...secretEnv(),
      // Dead loopback Data API: universe discovery fails fast and yields the
      // explicit empty report instead of reaching the network.
      METEORA_POOLS_URL: "http://127.0.0.1:1/pools",
    });
    const fixture = seedDriftFixture();
    const client = startMcpClient(env);
    try {
      const init = await client.call(
        jsonCall(1, "initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "bench-multi-harness", version: "0" },
        }),
      );
      expect(init.result).toBeDefined();
      await client.notify(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));

      await listDiagnosticTools(client);
      payloads.push(await callScanDiag(client));
      for (const envelope of await callPaperDrift(client, fixture)) payloads.push(envelope);

      writeArtifact();
    } finally {
      await client.kill();
    }
  }, 120_000);
});
