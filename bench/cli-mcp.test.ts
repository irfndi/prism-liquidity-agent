/**
 * E2E: `prism mcp` stdio subprocess — initialize, tools/list (typed,
 * annotated), prism_propose write, pending/status reads over real
 * JSON-RPC. The verifiable artifact is the transcript written to
 * bench/tmp-e2e/cli-mcp-transcript.json.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import type { JsonValue } from "../engine/services.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const POOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

interface JsonRpcResponse {
  readonly id?: number;
  readonly result?: {
    readonly tools?: ReadonlyArray<{
      readonly name: string;
      readonly annotations?: { readonly readOnlyHint?: boolean };
    }>;
    readonly content?: ReadonlyArray<{ readonly text?: string }>;
  };
  readonly error?: { readonly message?: string };
}

interface ToolPayload {
  readonly ok?: boolean;
  readonly proposalId?: string;
  readonly status?: string;
  readonly idempotent?: boolean;
  readonly pendingProposals?: number;
  readonly proposalMode?: string;
  readonly proposals?: ReadonlyArray<{
    readonly proposalId?: string;
    readonly source?: string;
  }>;
  readonly report?: {
    readonly markouts?: { readonly entryCohorts?: ReadonlyArray<unknown> };
    readonly meteoraHistory?: { readonly provenance?: string };
  };
}

function payloadOf(result: JsonRpcResponse["result"]): ToolPayload {
  const text = result?.content?.[0]?.text ?? "{}";
  // SAFETY: the MCP server is our own subprocess; its structured payload shape is asserted by the explicit field expectations in each test below.
  return JSON.parse(text) as ToolPayload;
}

interface McpClient {
  readonly call: (
    id: number,
    method: string,
    params?: { readonly [key: string]: JsonValue },
  ) => Promise<JsonRpcResponse>;
  readonly notify: (method: string) => Promise<void>;
  readonly transcript: string[];
  readonly kill: () => Promise<void>;
}

function startMcpClient(env: Record<string, string>): McpClient {
  const proc = Bun.spawn([process.execPath, CLI, "mcp"], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const transcript: string[] = [];
  const queuedLines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  let buffer = "";
  const readerDone = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          transcript.push(line);
          const waiter = waiters.shift();
          if (waiter !== undefined) waiter(line);
          else queuedLines.push(line);
        }
        idx = buffer.indexOf("\n");
      }
    }
  })();

  function nextLine(timeoutMs = 90_000): Promise<string> {
    const existing = queuedLines.shift();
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
    transcript,
    call: async (id, method, params) => {
      const message = { jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) };
      void proc.stdin.write(`${JSON.stringify(message)}\n`);
      await proc.stdin.flush();
      const line = await nextLine();
      // SAFETY: responses come from our own prism mcp subprocess speaking JSON-RPC; shape is asserted by callers' field expectations.
      return JSON.parse(line) as JsonRpcResponse;
    },
    notify: async (method) => {
      void proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
      await proc.stdin.flush();
    },
    kill: async () => {
      proc.kill();
      await readerDone.catch(() => undefined);
    },
  };
}

function makeEnv(isolatedHome: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: path.join(isolatedHome, "install"),
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
    // A checkout .env may pin SQLITE_DB_PATH; the sandbox must win so suites stay hermetic.
    SQLITE_DB_PATH: path.join(isolatedHome, "prism.db"),
    AGENT_PROPOSAL_MODE: "supervised",
  })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

async function exerciseTools(client: McpClient): Promise<void> {
  const proposeArgs = {
    action: "ENTER",
    poolAddress: POOL,
    confidence: 0.85,
    positionSizeUsd: 250,
    reasoning: "mcp e2e pick",
    proposalId: "mcp-e2e-1",
  };
  const proposed = payloadOf(
    (await client.call(3, "tools/call", { name: "prism_propose", arguments: proposeArgs })).result,
  );
  expect(proposed).toMatchObject({ ok: true, proposalId: "mcp-e2e-1", status: "enqueued" });

  const retry = payloadOf(
    (await client.call(4, "tools/call", { name: "prism_propose", arguments: proposeArgs })).result,
  );
  expect(retry.idempotent).toBe(true);

  const pending = payloadOf(
    (await client.call(5, "tools/call", { name: "prism_pending_proposals", arguments: {} })).result,
  );
  expect(pending.proposals).toHaveLength(1);
  expect(pending.proposals?.[0]?.proposalId).toBe("mcp-e2e-1");
  expect(pending.proposals?.[0]?.source).toBe("mcp");

  const status = payloadOf(
    (await client.call(6, "tools/call", { name: "prism_status", arguments: {} })).result,
  );
  expect(status.pendingProposals).toBe(1);
  expect(status.proposalMode).toBe("supervised");

  // Profitability report tool: read-only, DB-backed, gross-history provenance
  // always present and the Data API fetch opt-in (not requested here).
  const report = payloadOf(
    (await client.call(7, "tools/call", { name: "prism_report", arguments: {} })).result,
  );
  expect(report.ok).toBe(true);
  expect(report.report?.meteoraHistory?.provenance).toBe("meteora-datapi-gross");
  expect(report.report?.markouts?.entryCohorts).toEqual([]);
}

describe("prism mcp (stdio) end-to-end", () => {
  it("initialize → tools/list → propose → pending/status over JSON-RPC", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-mcp-e2e-"));
    fs.mkdirSync(path.join(isolatedHome, "install"), { recursive: true });
    const client = startMcpClient(makeEnv(isolatedHome));

    try {
      const init = await client.call(1, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "bench-e2e", version: "0" },
      });
      expect(init.result).toBeDefined();
      await client.notify("notifications/initialized");

      const listed = await client.call(2, "tools/list");
      const tools = listed.result?.tools ?? [];
      const names = tools.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "prism_status",
          "prism_positions",
          "prism_decisions",
          "prism_policy",
          "prism_propose",
          "prism_pending_proposals",
          "prism_report",
        ]),
      );
      expect(names).not.toContain("prism_approve_proposals");
      expect(tools.find((t) => t.name === "prism_status")?.annotations?.readOnlyHint).toBe(true);
      expect(tools.find((t) => t.name === "prism_propose")?.annotations?.readOnlyHint).toBe(false);
      expect(tools.find((t) => t.name === "prism_report")?.annotations?.readOnlyHint).toBe(true);

      await exerciseTools(client);

      // Stdout purity: every transcript line must be a JSON-RPC frame
      // (engine log lines belong on stderr in stdio mode).
      for (const line of client.transcript) {
        expect(() => JSON.parse(line)).not.toThrow();
      }

      fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
      const artifact = path.join(ARTIFACT_DIR, "cli-mcp-transcript.json");
      fs.writeFileSync(artifact, JSON.stringify(client.transcript, null, 2));
      expect(fs.existsSync(artifact)).toBe(true);
    } finally {
      await client.kill();
    }
  }, 120_000);
});
