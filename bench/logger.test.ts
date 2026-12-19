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
    vi.spyOn(console, "log").mockImplementation(() => undefined);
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
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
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

  it("keeps the rotated audit source when archive compression fails", async () => {
    const dir = makeTmpDir();
    const { createLogger, AUDIT_TRAIL_MAX_BYTES, flushLogRotation } = await loadLogger(dir);
    const logPath = path.join(dir, "audit-trail.jsonl");
    fs.writeFileSync(logPath, "");
    fs.truncateSync(logPath, AUDIT_TRAIL_MAX_BYTES);
    // Sink construction fails (e.g. ENOSPC on the archive directory).
    vi.spyOn(fs, "createWriteStream").mockImplementation(() => {
      throw new Error("ENOSPC");
    });
    const logger = createLogger("test");
    logger.info("after failed rotation");
    await waitForFileContent(logPath);
    await flushLogRotation();
    expect(fs.existsSync(`${logPath}.1.gz`)).toBe(false);
    // The complete rotated source survives a failed publication so a later
    // rotation can still archive those lines.
    const stashed = fs.readdirSync(dir).filter((name) => name.includes(".rotating-"));
    expect(stashed).toHaveLength(1);
  });

  it("retries a preserved rotated source once compression recovers", async () => {
    const dir = makeTmpDir();
    const previousMaxMb = process.env.PRISM_AUDIT_LOG_MAX_MB;
    process.env.PRISM_AUDIT_LOG_MAX_MB = "0.001";
    try {
      const { createLogger, flushLogRotation } = await loadLogger(dir);
      const sink = vi.spyOn(fs, "createWriteStream").mockImplementation(() => {
        throw new Error("ENOSPC");
      });
      const logger = createLogger("test");
      // Two oversized lines: the first writes past the cap, the second rotates.
      logger.info(`stashed line ${"x".repeat(2_000)}`);
      logger.info(`stashed line ${"y".repeat(2_000)}`);
      await flushLogRotation();
      const stashed = fs.readdirSync(dir).filter((name) => name.includes(".rotating-"));
      expect(stashed).toHaveLength(1);

      sink.mockRestore();
      // The next rotation must first retry the preserved source.
      logger.info(`recovered line ${"a".repeat(2_000)}`);
      logger.info(`recovered line ${"b".repeat(2_000)}`);
      await flushLogRotation();

      expect(fs.readdirSync(dir).filter((name) => name.includes(".rotating-"))).toEqual([]);
      const archives = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("audit-trail.jsonl.") && name.endsWith(".gz"))
        .sort();
      expect(archives.length).toBeGreaterThanOrEqual(2);
      const restored = archives
        .map((name) => gunzipSync(fs.readFileSync(path.join(dir, name))).toString("utf8"))
        .join("\n");
      expect(restored).toContain("stashed line");
      expect(restored).toContain("recovered line");
    } finally {
      if (previousMaxMb === undefined) delete process.env.PRISM_AUDIT_LOG_MAX_MB;
      else process.env.PRISM_AUDIT_LOG_MAX_MB = previousMaxMb;
    }
  });

  it("rediscovers staged sources left behind by a previous process", async () => {
    const dir = makeTmpDir();
    const previousMaxMb = process.env.PRISM_AUDIT_LOG_MAX_MB;
    process.env.PRISM_AUDIT_LOG_MAX_MB = "0.001";
    try {
      const logPath = path.join(dir, "audit-trail.jsonl");
      const leftover = `${logPath}.rotating-1234-1`;
      fs.writeFileSync(leftover, '{"msg":"leftover line"}\n');
      const { createLogger, flushLogRotation } = await loadLogger(dir);
      const logger = createLogger("test");
      logger.info(`fresh line ${"z".repeat(2_000)}`);
      logger.info(`fresh line ${"w".repeat(2_000)}`);
      await flushLogRotation();

      expect(fs.existsSync(leftover)).toBe(false);
      expect(fs.readdirSync(dir).filter((name) => name.includes(".rotating-"))).toEqual([]);
      const archives = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("audit-trail.jsonl.") && name.endsWith(".gz"))
        .sort();
      const restored = archives
        .map((name) => gunzipSync(fs.readFileSync(path.join(dir, name))).toString("utf8"))
        .join("\n");
      expect(restored).toContain("leftover line");
    } finally {
      if (previousMaxMb === undefined) delete process.env.PRISM_AUDIT_LOG_MAX_MB;
      else process.env.PRISM_AUDIT_LOG_MAX_MB = previousMaxMb;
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

  it("applies archive retention to recovered staged sources oldest-first", async () => {
    const dir = makeTmpDir();
    const previousMaxMb = process.env.PRISM_AUDIT_LOG_MAX_MB;
    const previousMaxFiles = process.env.PRISM_AUDIT_LOG_MAX_FILES;
    process.env.PRISM_AUDIT_LOG_MAX_MB = "0.001";
    process.env.PRISM_AUDIT_LOG_MAX_FILES = "2";
    try {
      const logPath = path.join(dir, "audit-trail.jsonl");
      const older = `${logPath}.rotating-1000-1`;
      const newer = `${logPath}.rotating-2000-2`;
      // Create newer first so a filesystem returning creation order exercises
      // the sort; the contract is oldest-first regardless of enumeration.
      fs.writeFileSync(newer, '{"msg":"newer leftover"}\n');
      fs.writeFileSync(older, '{"msg":"older leftover"}\n');
      const { createLogger, flushLogRotation } = await loadLogger(dir);
      const logger = createLogger("test");
      logger.info(`fresh line ${"z".repeat(2_000)}`);
      logger.info(`fresh line ${"w".repeat(2_000)}`);
      await flushLogRotation();

      const newest = gunzipSync(fs.readFileSync(`${logPath}.1.gz`)).toString("utf8");
      const second = gunzipSync(fs.readFileSync(`${logPath}.2.gz`)).toString("utf8");
      expect(newest).toContain("fresh line");
      expect(second).toContain("newer leftover");
      expect(newest).not.toContain("older leftover");
      expect(second).not.toContain("older leftover");
    } finally {
      if (previousMaxMb === undefined) delete process.env.PRISM_AUDIT_LOG_MAX_MB;
      else process.env.PRISM_AUDIT_LOG_MAX_MB = previousMaxMb;
      if (previousMaxFiles === undefined) delete process.env.PRISM_AUDIT_LOG_MAX_FILES;
      else process.env.PRISM_AUDIT_LOG_MAX_FILES = previousMaxFiles;
    }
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

  it("rotates the audit trail to .1.gz and starts a fresh file after the byte cap", async () => {
    const dir = makeTmpDir();
    const { createLogger, AUDIT_TRAIL_MAX_BYTES, flushLogRotation } = await loadLogger(dir);
    const logPath = path.join(dir, "audit-trail.jsonl");
    // Sparse pre-sized file: cheap to create and proves the rotation branch.
    fs.writeFileSync(logPath, "");
    fs.truncateSync(logPath, AUDIT_TRAIL_MAX_BYTES);
    const logger = createLogger("test");
    logger.info("after rotation");
    const content = await waitForFileContent(logPath);
    expect(content).toContain("after rotation");
    expect(content).not.toContain("\u0000");
    const rotated = `${logPath}.1.gz`;
    await flushLogRotation();
    expect(fs.existsSync(rotated)).toBe(true);
    expect(fs.statSync(rotated).mode & 0o777).toBe(0o600);
    expect(gunzipSync(fs.readFileSync(rotated)).length).toBe(AUDIT_TRAIL_MAX_BYTES);
  });
});
