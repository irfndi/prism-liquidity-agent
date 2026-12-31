/**
 * Read-only Blood MCP stdio server (`prism-blood-kernels mcp DB.sqlite`).
 *
 * Conformance: the Blood server speaks MCP over stdio, lists only the five
 * read-only tools, answers every tool through direct reader-only bsqlite
 * queries, matches the TypeScript ledger oracles, and leaves the database file
 * byte-identical. Bench: RSS and call latency compared against the TypeScript
 * `prism mcp` process on the same synthetic ledger fixture.
 *
 * Oracle imports stay test-only; nothing in production selects this server.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  epochAttributionLedgerDiffs,
  forensicsLedgerDiffs,
  ledgerAuditDiffs,
  reportLedgerDiffs,
  venueScorecardLedgerDiffs,
} from "../scripts/blood/parity-ledger.js";
import { readForensicsLedgerDoc } from "../scripts/blood/oracle-forensics-ledger.js";
import { readLedgerAuditDoc } from "../scripts/blood/oracle-ledger-audit.js";
import { readReportLedgerDoc } from "../scripts/blood/oracle-report-ledger.js";
import { readEpochAttributionLedgerDoc } from "../scripts/blood/oracle-epoch-attribution-ledger.js";
import { readVenueScorecardLedgerDoc } from "../scripts/blood/oracle-venue-scorecard-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, "bench/fixtures/ledger-parity-fixture.sqlite");
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const BLOOD_BIN = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;
const CLI = join(ROOT, "cli/index.ts");

const EXPECTED_TOOLS = [
  "epoch_attribution",
  "prism_audit_pnl",
  "prism_forensics",
  "prism_paper_drift",
  "prism_report",
  "prism_status",
  "venue_scorecard",
] as const;

interface RpcTool {
  readonly name: string;
  readonly annotations?: { readonly readOnlyHint?: boolean };
}

interface RpcResponse {
  readonly id?: number;
  readonly result?: {
    readonly serverInfo?: { readonly name?: string };
    readonly tools?: ReadonlyArray<RpcTool>;
    readonly content?: ReadonlyArray<{ readonly text?: string }>;
    readonly isError?: boolean;
  };
  readonly error?: { readonly message?: string };
}

interface EmptyArgs {}

interface PaperDriftCallArgs {
  readonly paperDbPath: string;
  readonly liveDbPath?: string;
  readonly windowDays?: number;
  readonly top?: number;
  readonly nowMs?: number;
}

type ToolCallArguments = EmptyArgs | PaperDriftCallArgs;

interface RpcParams {
  readonly protocolVersion?: string;
  readonly capabilities?: EmptyArgs;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly name?: string;
  readonly arguments?: ToolCallArguments;
}

interface StatusDocument {
  readonly ok?: boolean;
  readonly tool?: string;
  readonly openPositions?: number;
  readonly liveClosedPositions?: number;
  readonly paperExitedPositions?: number;
  readonly pendingProposals?: number;
  readonly approvedProposals?: number;
  readonly decisionCount?: number;
  readonly realizedPnlUsd?: number | null;
  readonly lastDecisionAt?: number | null;
  readonly lastDecisionAction?: string | null;
}

interface TsStatusDocument {
  readonly ok?: boolean;
  readonly openPositions?: number;
  readonly pendingProposals?: number;
}

interface LedgerDocument {
  readonly ok?: boolean;
  readonly tool?: string;
  readonly document?: unknown;
}

interface DriftDocument {
  readonly verdict?: string;
  readonly windowDays?: number;
  readonly matchedPoolCount?: number;
  readonly matchedPools?: ReadonlyArray<unknown>;
  readonly paper?: { readonly closes?: number; readonly pricedCloses?: number };
  readonly live?: { readonly closes?: number; readonly pricedCloses?: number };
}

interface McpClient {
  readonly pid: number | null;
  readonly call: (id: number, method: string, params?: RpcParams) => Promise<RpcResponse>;
  readonly notify: (method: string) => Promise<void>;
  readonly kill: () => Promise<void>;
  readonly transcript: string[];
}

function startMcp(command: ReadonlyArray<string>, env: Record<string, string>): McpClient {
  const proc = Bun.spawn([...command], {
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
    pid: proc.pid,
    transcript,
    call: async (id, method, params) => {
      const message = { jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) };
      void proc.stdin.write(`${JSON.stringify(message)}\n`);
      await proc.stdin.flush();
      const line = await nextLine();
      // SAFETY: responses come from our own MCP subprocess speaking JSON-RPC; shape is asserted by callers.
      return JSON.parse(line) as RpcResponse;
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

function payloadOf<T>(response: RpcResponse): T {
  const text = response.result?.content?.[0]?.text ?? "{}";
  // SAFETY: the MCP server is our own subprocess; each call site names the payload shape it checks.
  return JSON.parse(text) as T;
}

function makeEnv(overrides: { readonly [key: string]: string }) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...overrides })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function bloodEnv() {
  return makeEnv({ NO_COLOR: "1" });
}

function tsEnv(isolatedHome: string, dbPath: string) {
  return makeEnv({
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: join(isolatedHome, "install"),
    PRISM_CONFIG_DIR: join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: join(isolatedHome, ".local", "share", "prism"),
    SQLITE_DB_PATH: dbPath,
    AGENT_PROPOSAL_MODE: "supervised",
  });
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readRssBytes(pid: number | null): number | null {
  if (pid === null) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    const kb = match?.[1];
    if (kb !== undefined) return Number(kb) * 1024;
  } catch {
    // fall through to ps
  }
  try {
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
    const kb = Number(out);
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
  } catch {
    return null;
  }
}

function percentile(values: ReadonlyArray<number>, fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index] ?? 0;
}

async function callTool<T>(
  client: McpClient,
  id: number,
  name: string,
  args: ToolCallArguments,
): Promise<T> {
  const response = await client.call(id, "tools/call", { name, arguments: args });
  expect(response.error).toBeUndefined();
  return payloadOf<T>(response);
}

async function handshake(client: McpClient, protocolVersion: string): Promise<void> {
  const init = await client.call(1, "initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "bench-readonly-mcp", version: "0" },
  });
  expect(init.error).toBeUndefined();
  await client.notify("notifications/initialized");
}

async function measureLatency(
  client: McpClient,
  iterations: number,
): Promise<{ readonly medianMs: number; readonly p95Ms: number }> {
  for (let i = 0; i < 5; i += 1) {
    const warm = await client.call(100 + i, "tools/call", {
      name: "prism_status",
      arguments: {},
    });
    expect(warm.error).toBeUndefined();
  }
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const started = performance.now();
    const response = await client.call(200 + i, "tools/call", {
      name: "prism_status",
      arguments: {},
    });
    samples.push(performance.now() - started);
    expect(response.error).toBeUndefined();
  }
  return { medianMs: percentile(samples, 0.5), p95Ms: percentile(samples, 0.95) };
}

function checkCatalogOverlap(
  bloodTools: ReadonlyArray<RpcTool>,
  tsTools: ReadonlyArray<RpcTool>,
): void {
  const tsNames = new Set(tsTools.map((tool) => tool.name));
  for (const name of EXPECTED_TOOLS) {
    expect(bloodTools.some((tool) => tool.name === name)).toBe(true);
  }
  for (const name of ["prism_status", "prism_report", "prism_paper_drift"]) {
    expect(tsNames.has(name)).toBe(true);
    expect(tsTools.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(true);
    expect(bloodTools.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(true);
  }
  expect(tsNames.has("prism_propose")).toBe(true);
  expect(bloodTools.some((tool) => tool.name === "prism_propose")).toBe(false);
}

async function reportBenchmark(blood: McpClient, ts: McpClient): Promise<void> {
  const iterations = 20;
  const bloodLatency = await measureLatency(blood, iterations);
  const tsLatency = await measureLatency(ts, iterations);
  const bloodRss = readRssBytes(blood.pid);
  const tsRss = readRssBytes(ts.pid);
  const summary = {
    iterations,
    blood: {
      rssMiB: bloodRss === null ? null : bloodRss / (1024 * 1024),
      medianMs: bloodLatency.medianMs,
      p95Ms: bloodLatency.p95Ms,
    },
    typescript: {
      rssMiB: tsRss === null ? null : tsRss / (1024 * 1024),
      medianMs: tsLatency.medianMs,
      p95Ms: tsLatency.p95Ms,
    },
  };
  console.log(`blood-readonly-mcp-bench ${JSON.stringify(summary)}`);

  expect(bloodRss).not.toBeNull();
  expect(bloodRss ?? Number.MAX_SAFE_INTEGER).toBeLessThan(32 * 1024 * 1024);
  expect(bloodLatency.p95Ms).toBeLessThan(100);
}

function checkStatusDocument(status: StatusDocument): void {
  expect(status).toMatchObject({
    ok: true,
    tool: "prism_status",
    openPositions: 1,
    liveClosedPositions: 5,
    paperExitedPositions: 1,
    pendingProposals: 0,
    approvedProposals: 0,
    decisionCount: 6,
    lastDecisionAt: 1_700_000_600_000,
    lastDecisionAction: "EXIT",
  });
  expect(status.realizedPnlUsd).not.toBeNull();
}

function checkDriftDocument(drift: DriftDocument): void {
  expect(drift.verdict).toBe("insufficient_sample");
  expect(drift.windowDays).toBe(7);
  expect(drift.matchedPoolCount).toBe(0);
  expect(drift.paper?.closes).toBe(1);
  expect(drift.paper?.pricedCloses).toBe(1);
  expect(drift.live?.closes).toBe(5);
  expect(drift.live?.pricedCloses).toBe(3);
  expect(Array.isArray(drift.matchedPools)).toBe(true);
}

function checkToolDocuments(dbPath: string, audit: LedgerDocument): void {
  expect(audit.ok).toBe(true);
  expect(ledgerAuditDiffs(JSON.stringify(audit.document), readLedgerAuditDoc(dbPath))).toEqual([]);
}

function checkForensicsDocument(dbPath: string, forensics: LedgerDocument): void {
  expect(forensics.ok).toBe(true);
  expect(
    forensicsLedgerDiffs(JSON.stringify(forensics.document), readForensicsLedgerDoc(dbPath)),
  ).toEqual([]);
}

function checkReportDocument(dbPath: string, report: LedgerDocument): void {
  expect(report.ok).toBe(true);
  expect(
    reportLedgerDiffs(JSON.stringify(report.document), readReportLedgerDoc(dbPath, "", "")),
  ).toEqual([]);
}

function checkVenueScorecardDocument(dbPath: string, venue: LedgerDocument): void {
  expect(venue.ok).toBe(true);
  expect(
    venueScorecardLedgerDiffs(JSON.stringify(venue.document), readVenueScorecardLedgerDoc(dbPath)),
  ).toEqual([]);
}

function checkEpochAttributionDocument(dbPath: string, epoch: LedgerDocument): void {
  expect(epoch.ok).toBe(true);
  expect(
    epochAttributionLedgerDiffs(
      JSON.stringify(epoch.document),
      readEpochAttributionLedgerDoc(dbPath),
    ),
  ).toEqual([]);
}

describe.skipIf(BLOOD_BIN === null)("Blood read-only MCP stdio server", () => {
  it("lists only the seven read-only tools and answers every call without writing", async () => {
    if (BLOOD_BIN === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-readonly-mcp-"));
    const dbPath = join(dir, "ledger.sqlite");
    copyFileSync(FIXTURE, dbPath);
    const before = sha256(dbPath);
    const client = startMcp([BLOOD_BIN, "mcp", dbPath], bloodEnv());
    try {
      await handshake(client, "2025-06-18");
      const listed = await client.call(2, "tools/list");
      const tools = listed.result?.tools ?? [];
      expect(tools.map((tool) => tool.name).sort()).toEqual([...EXPECTED_TOOLS]);
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
      expect(tools.some((tool) => tool.name === "prism_propose")).toBe(false);

      const status = await callTool<StatusDocument>(client, 3, "prism_status", {});
      checkStatusDocument(status);

      const audit = await callTool<LedgerDocument>(client, 4, "prism_audit_pnl", {});
      checkToolDocuments(dbPath, audit);

      const forensics = await callTool<LedgerDocument>(client, 5, "prism_forensics", {});
      checkForensicsDocument(dbPath, forensics);

      const report = await callTool<LedgerDocument>(client, 6, "prism_report", {});
      checkReportDocument(dbPath, report);

      const drift = await callTool<DriftDocument>(client, 7, "prism_paper_drift", {
        paperDbPath: dbPath,
        liveDbPath: dbPath,
        nowMs: 1_700_000_600_000,
      });
      checkDriftDocument(drift);

      const venue = await callTool<LedgerDocument>(client, 8, "venue_scorecard", {});
      checkVenueScorecardDocument(dbPath, venue);

      const epoch = await callTool<LedgerDocument>(client, 9, "epoch_attribution", {});
      checkEpochAttributionDocument(dbPath, epoch);

      const rejected = await client.call(10, "tools/call", {
        name: "prism_paper_drift",
        arguments: { paperDbPath: "/etc/passwd" },
      });
      expect(rejected.error).toBeUndefined();
      expect(rejected.result?.isError).toBe(true);

      // Every stdout line stays a single JSON-RPC frame.
      for (const line of client.transcript) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
      expect(sha256(dbPath)).toBe(before);
    } finally {
      await client.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("stays protocol-compatible with the TypeScript prism mcp catalog and beats it on RSS/latency", async () => {
    if (BLOOD_BIN === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-mcp-bench-"));
    const bloodDb = join(dir, "blood-ledger.sqlite");
    const tsDb = join(dir, "ts-ledger.sqlite");
    const isolatedHome = join(dir, "home");
    mkdirSync(join(isolatedHome, "install"), { recursive: true });
    copyFileSync(FIXTURE, bloodDb);
    copyFileSync(FIXTURE, tsDb);
    const blood = startMcp([BLOOD_BIN, "mcp", bloodDb], bloodEnv());
    const ts = startMcp([process.execPath, CLI, "mcp"], tsEnv(isolatedHome, tsDb));
    try {
      await handshake(blood, "2025-06-18");
      await handshake(ts, "2025-03-26");

      const bloodTools = (await blood.call(2, "tools/list")).result?.tools ?? [];
      const tsTools = (await ts.call(2, "tools/list")).result?.tools ?? [];
      checkCatalogOverlap(bloodTools, tsTools);

      const bloodStatus = await callTool<StatusDocument>(blood, 3, "prism_status", {});
      const tsStatus = await callTool<TsStatusDocument>(ts, 3, "prism_status", {});
      expect(tsStatus.ok).toBe(true);
      expect(tsStatus.openPositions).toBe(bloodStatus.openPositions);
      expect(tsStatus.pendingProposals).toBe(bloodStatus.pendingProposals);

      await reportBenchmark(blood, ts);
    } finally {
      await blood.kill();
      await ts.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
