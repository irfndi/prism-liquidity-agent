import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoggableData } from "../engine/logger.js";

const ORIGINAL_LOGS_DIR = process.env.PRISM_LOGS_DIR;
const isRoot = process.getuid?.() === 0;
const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-logger-test-"));
  tmpDirs.push(dir);
  return dir;
}

async function loadLogger(logsDir: string) {
  process.env.PRISM_LOGS_DIR = logsDir;
  vi.resetModules();
  return import("../engine/logger.js");
}

async function waitForFileContent(file: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const content = fs.readFileSync(file, "utf8");
      if (content.length > 0) return content;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

afterEach(() => {
  if (ORIGINAL_LOGS_DIR === undefined) {
    delete process.env.PRISM_LOGS_DIR;
  } else {
    process.env.PRISM_LOGS_DIR = ORIGINAL_LOGS_DIR;
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("logger fail-open hardening", () => {
  it("serializes bigint and cyclic args without crashing", async () => {
    const dir = makeTmpDir();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { createLogger } = await loadLogger(dir);
    const logger = createLogger("test");
    // SAFETY: JSON.parse's reviver injects a runtime bigint despite the JSON contract; this proves serialization survives it.
    const bigintData = JSON.parse('{"amount":42}', (_key, value) =>
      value === 42 ? 42n : value,
    ) as LoggableData;
    type MutableLogRecord = { [key: string]: LoggableData | undefined };
    const cyclic: MutableLogRecord = {};
    cyclic["self"] = cyclic;
    expect(() => logger.info("bigint arg", bigintData)).not.toThrow();
    expect(() => logger.info("cyclic arg", cyclic)).not.toThrow();
    const content = await waitForFileContent(path.join(dir, "audit-trail.jsonl"));
    // SAFETY: every audit-trail line is a JSON object written by serializeEntry above.
    const rows = content
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { msg: string; data?: { amount?: string; self?: string } },
      );
    const bigintRow = rows.find((row) => row.msg === "bigint arg");
    expect(bigintRow?.data?.amount).toBe("42");
    const cyclicRow = rows.find((row) => row.msg === "cyclic arg");
    expect(cyclicRow?.data?.self).toBe("[circular]");
  });

  it("redacts env secrets and URL credential query params from echo and audit trail", async () => {
    const dir = makeTmpDir();
    const secret = "SuperSecretWalletKey1234567890";
    process.env.WALLET_PRIVATE_KEY = secret;
    const consoleSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const { createLogger } = await loadLogger(dir);
      const logger = createLogger("test");
      logger.info("rpc https://rpc.helius.xyz/?api-key=querySecret123&x=1", {
        wallet: secret,
        url: "https://rpc.helius.xyz/?api-key=querySecret123&x=1",
      });
      const content = await waitForFileContent(path.join(dir, "audit-trail.jsonl"));
      expect(content).not.toContain(secret);
      expect(content).not.toContain("querySecret123");
      expect(content).toContain("[REDACTED]");
      expect(content).toContain("x=1");
      const echoed = consoleSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(echoed).not.toContain(secret);
      expect(echoed).not.toContain("querySecret123");
    } finally {
      delete process.env.WALLET_PRIVATE_KEY;
    }
  });

  it("orders staged sources numerically by timestamp then counter", async () => {
    const { sortStagedAuditSources } = await loadLogger(makeTmpDir());
    const prefix = "audit-trail.jsonl.rotating-";
    // A lexicographic counter sort would put `-10` before `-2`.
    expect(
      sortStagedAuditSources([
        `${prefix}2000-2`,
        `${prefix}1000-10`,
        `${prefix}1000-2`,
        `${prefix}2000-10`,
      ]),
    ).toEqual([`${prefix}1000-2`, `${prefix}1000-10`, `${prefix}2000-2`, `${prefix}2000-10`]);
  });

  it.skipIf(isRoot)("retries staged-source discovery after an unreadable scan", async () => {
    const dir = makeTmpDir();
    const previousMaxMb = process.env.PRISM_AUDIT_LOG_MAX_MB;
    process.env.PRISM_AUDIT_LOG_MAX_MB = "0.001";
    try {
      const { createLogger, AUDIT_TRAIL_MAX_BYTES, flushLogRotation } = await loadLogger(dir);
      const logPath = path.join(dir, "audit-trail.jsonl");
      fs.writeFileSync(logPath, "");
      fs.truncateSync(logPath, AUDIT_TRAIL_MAX_BYTES);
      const logger = createLogger("test");

      // First rotation: discovery cannot read the log dir.
      fs.chmodSync(dir, 0o300);
      logger.info(`before recovery ${"x".repeat(2_000)}`);
      await flushLogRotation();
      fs.chmodSync(dir, 0o700);

      // A staged source appears; the next rotation must retry discovery
      // because the failed scan did not mark recovery complete.
      const leftover = `${logPath}.rotating-1234-1`;
      fs.writeFileSync(leftover, '{"msg":"late leftover"}\n');
      logger.info(`after recovery ${"y".repeat(2_000)}`);
      await flushLogRotation();

      expect(fs.existsSync(leftover)).toBe(false);
      const archived = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("audit-trail.jsonl.") && name.endsWith(".gz"))
        .map((name) => gunzipSync(fs.readFileSync(path.join(dir, name))).toString("utf8"))
        .join("\n");
      expect(archived).toContain("late leftover");
    } finally {
      fs.chmodSync(dir, 0o700);
      if (previousMaxMb === undefined) delete process.env.PRISM_AUDIT_LOG_MAX_MB;
      else process.env.PRISM_AUDIT_LOG_MAX_MB = previousMaxMb;
    }
  });
});
