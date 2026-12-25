import { afterAll, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FLEET_TELEMETRY_CATEGORIES,
  FLEET_TELEMETRY_DEFAULT_MAX_ENTRIES,
  TelemetryPrivacyError,
  assertNoTelemetryPii,
  bucketBinConcentration,
  bucketExitImpactBps,
  bucketFeeCaptureRatio,
  bucketLatencyMs,
  bucketOorDurationSec,
  bucketProbability,
  bucketTimestamp15m,
  bucketVolumeAuthenticity,
  buildPoolObservationEvent,
  buildRpcHealthEvent,
  buildSystemOneVerdictOutcomeEvent,
  disableTelemetry,
  enableTelemetryCategory,
  enqueueTelemetryEvent,
  exportTelemetrySpool,
  getTelemetryConsentPath,
  getTelemetrySpoolPath,
  getTelemetryStatus,
  previewTelemetryPayload,
  rotateInstallId,
  validateFleetTelemetryEvent,
  type FleetTelemetryValue,
} from "../engine/fleet-telemetry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "fleet-telemetry-cli.json");
const tempRoot = mkdtempSync(path.join(tmpdir(), "prism-fleet-telemetry-"));
const cliCases: Array<{
  readonly args: ReadonlyArray<string>;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> = [];

// Low-entropy public-looking address (all '1's = System Program pubkey).
const POOL = "11111111111111111111111111111111";
const FIXED_TIME = Date.parse("2026-12-20T12:34:56.789Z");
const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALL_CATEGORIES_DISABLED = {
  usage: false,
  crashes: false,
  "pool-intel": false,
  "rpc-health": false,
  "systemone-calibration": false,
  "strategy-marketplace": false,
};

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  writeFileSync(
    ARTIFACT_PATH,
    JSON.stringify({ command: "prism telemetry", cases: cliCases }, null, 2),
  );
});

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };

function jsonRecord(value: JsonValue | undefined, label: string): JsonRecord {
  if (
    value === null ||
    value === undefined ||
    Object.prototype.toString.call(value) !== "[object Object]"
  ) {
    throw new Error(`${label} must be a JSON object`);
  }
  // SAFETY: the runtime Object tag check above establishes a plain JSON record.
  return value as JsonRecord;
}

function parseJsonObject(text: string): JsonRecord {
  const parsed: JsonValue = JSON.parse(text);
  return jsonRecord(parsed, "CLI JSON output");
}

function parseJsonLine(text: string, label: string): JsonRecord {
  const parsed: JsonValue = JSON.parse(text);
  return jsonRecord(parsed, label);
}

function consentCrashes(file: string): boolean {
  const parsed = parseJsonLine(readFileSync(file, "utf8"), "consent");
  // SAFETY: the unified consent fixture always stores categories as an object with boolean leaves.
  const categories = parsed.categories as { readonly crashes?: boolean };
  return categories.crashes === true;
}

function stringField(record: JsonRecord, key: string, label: string): string {
  const value = record[key];
  if (Object.prototype.toString.call(value) !== "[object String]") {
    throw new Error(`${label}.${key} must be a string`);
  }
  // SAFETY: the runtime String tag check above establishes a primitive string value.
  return value as string;
}

function makeStateDir(label: string): string {
  return mkdtempSync(path.join(tempRoot, `${label}-`));
}

function poolEvent(timestampMs = FIXED_TIME) {
  return buildPoolObservationEvent({
    timestampMs,
    venue: "meteora-dlmm",
    poolAddress: POOL,
    statsSource: "datapi",
    metrics: {
      oorDurationSec: 420,
      exitImpactBps: 25,
      feeCaptureRatio: 1.2,
      binConcentration: 0.22,
      volumeAuthenticity: 0.82,
    },
    forensicsFlags: ["oor", "low-fee-il"],
  });
}

function rpcEvent(timestampMs = FIXED_TIME) {
  return buildRpcHealthEvent({
    timestampMs,
    endpointClass: "public",
    statusClass: "429",
    latencyMs: 320,
    windowMin: 15,
  });
}

function systemOneEvent(timestampMs = FIXED_TIME) {
  return buildSystemOneVerdictOutcomeEvent({
    timestampMs,
    model: "clef-2",
    poolAddress: POOL,
    question: "drain_risk",
    probability: 0.42,
    outcome: "win",
  });
}

function runCli(args: ReadonlyArray<string>, extraEnv: Readonly<Record<string, string>> = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "PRISM_TELEMETRY" && key !== "PRISM_ERROR_REPORTING") {
      env[key] = value;
    }
  }
  const observed = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: { ...env, NO_COLOR: "1", ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const result = {
    exitCode: observed.exitCode ?? -1,
    stdout: new TextDecoder().decode(observed.stdout),
    stderr: new TextDecoder().decode(observed.stderr),
  };
  cliCases.push({ args, ...result });
  return result;
}

describe("fleet telemetry consent gate (strictly default OFF)", () => {
  it("requires BOTH PRISM_TELEMETRY and per-category consent to enqueue", () => {
    const dir = makeStateDir("consent-gate");
    const event = poolEvent();

    expect(existsSync(getTelemetryConsentPath(dir))).toBe(false);
    expect(enqueueTelemetryEvent(dir, event, { env: {} })).toBe(false);
    expect(enqueueTelemetryEvent(dir, event, { env: { PRISM_TELEMETRY: "1" } })).toBe(false);
    expect(existsSync(getTelemetrySpoolPath(dir))).toBe(false);

    const consent = enableTelemetryCategory(dir, "pool-intel");
    expect(consent.categories).toEqual({ ...ALL_CATEGORIES_DISABLED, "pool-intel": true });
    expect(enqueueTelemetryEvent(dir, event, { env: {} })).toBe(false);
    expect(enqueueTelemetryEvent(dir, event, { env: { PRISM_TELEMETRY: "off" } })).toBe(false);
    expect(enqueueTelemetryEvent(dir, event, { env: { PRISM_TELEMETRY: "yes" } })).toBe(true);
    expect(exportTelemetrySpool(dir)).toHaveLength(1);

    // Master ON but the event's category is not consented.
    expect(enqueueTelemetryEvent(dir, rpcEvent(), { env: { PRISM_TELEMETRY: "1" } })).toBe(false);
    expect(exportTelemetrySpool(dir)).toHaveLength(1);
  });

  it("accepts only explicit master literals and rejects everything else", () => {
    const dir = makeStateDir("master-literals");
    enableTelemetryCategory(dir, "rpc-health");
    const event = rpcEvent();
    for (const literal of ["1", "true", "yes", "on", "y", "TRUE", " On "]) {
      expect(
        enqueueTelemetryEvent(dir, event, { env: { PRISM_TELEMETRY: literal } }),
        literal,
      ).toBe(true);
    }
    for (const literal of ["0", "false", "off", "no", "n", "", "enabled"]) {
      expect(
        enqueueTelemetryEvent(dir, event, { env: { PRISM_TELEMETRY: literal } }),
        literal,
      ).toBe(false);
    }
    expect(enqueueTelemetryEvent(dir, event, { env: {} })).toBe(false);
  });
});

describe("fleet telemetry consent file and atomic spool storage", () => {
  it("writes the consent file atomically with 0600 mode and rotates installId", () => {
    const dir = makeStateDir("consent-file");
    const before = getTelemetryStatus(dir, {});
    const consentPath = getTelemetryConsentPath(dir);
    expect(existsSync(consentPath)).toBe(true);
    expect(statSync(consentPath).mode & 0o777).toBe(0o600);
    expect(readdirSyncNames(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    expect(before.installId).toMatch(UUID_V4_REGEX);
    expect(before.masterEnabled).toBe(false);
    expect(before.categories).toEqual(ALL_CATEGORIES_DISABLED);
    expect(before.enabledCategories).toEqual([]);
    expect(before.networkUploadEnabled).toBe(false);
    expect(before.localOnly).toBe(true);
    expect(before.uploadMode).toBe("local-only");
    expect(before.spoolCount).toBe(0);
    expect(before.spoolBytes).toBe(0);
    expect(before.consentPath).toBe(consentPath);
    expect(before.spoolPath).toBe(getTelemetrySpoolPath(dir));
    expect(before.lastSentAt).toBeNull();

    const rawConsent = parseJsonLine(readFileSync(consentPath, "utf8"), "consent");
    expect(rawConsent.schemaVersion).toBe(1);
    expect(stringField(rawConsent, "consentVersion", "consent").length).toBeGreaterThan(0);
    expect(rawConsent.categories).toEqual(ALL_CATEGORIES_DISABLED);
    expect(rawConsent.updatedAt).toBe(before.updatedAt);

    // Enforce 0600 again when rewriting an existing file that was loosened.
    chmodSync(consentPath, 0o644);
    const enabled = enableTelemetryCategory(dir, "pool-intel");
    expect(statSync(consentPath).mode & 0o777).toBe(0o600);
    expect(enabled.categories["pool-intel"]).toBe(true);

    const rotated = rotateInstallId(dir);
    expect(rotated.installId).not.toBe(before.installId);
    expect(rotated.installId).toMatch(UUID_V4_REGEX);
    expect(rotated.categories["pool-intel"]).toBe(true);
    expect(statSync(consentPath).mode & 0o777).toBe(0o600);
    const afterRotate = getTelemetryStatus(dir, {});
    expect(afterRotate.installId).toBe(rotated.installId);
    expect(afterRotate.installId).not.toBe(before.installId);
    expect(readdirSyncNames(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // Malformed consent resets fail-closed to all categories OFF.
    writeFileSync(consentPath, "{not-json", "utf8");
    const recovered = getTelemetryStatus(dir, {});
    expect(recovered.categories).toEqual(ALL_CATEGORIES_DISABLED);
    expect(recovered.installId).toMatch(UUID_V4_REGEX);
    expect(statSync(consentPath).mode & 0o777).toBe(0o600);
  });
});

function readdirSyncNames(dir: string): string[] {
  return readdirSync(dir);
}

describe("fleet telemetry privacy-safe bucketing", () => {
  it("floors timestamps to 15-minute UTC buckets and rejects invalid dates", () => {
    expect(bucketTimestamp15m(FIXED_TIME)).toBe("2026-12-20T12:30:00.000Z");
    expect(bucketTimestamp15m(Date.parse("2026-12-20T12:45:00.000Z"))).toBe(
      "2026-12-20T12:45:00.000Z",
    );
    expect(bucketTimestamp15m(Date.parse("2026-12-20T00:14:59.999Z"))).toBe(
      "2026-12-20T00:00:00.000Z",
    );
    expect(bucketTimestamp15m(Date.parse("2026-12-20T23:59:59.999Z"))).toBe(
      "2026-12-20T23:45:00.000Z",
    );
    expect(bucketTimestamp15m(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(bucketTimestamp15m(Date.UTC(9999, 11, 31, 23, 59, 59, 999))).toBe(
      "9999-12-31T23:45:00.000Z",
    );
    expect(() => bucketTimestamp15m(Number.NaN)).toThrow(RangeError);
    expect(() => bucketTimestamp15m(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => bucketTimestamp15m(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
    expect(() => bucketTimestamp15m(8_640_000_000_000_001)).toThrow(RangeError);
    expect(() => bucketTimestamp15m(-8_640_000_000_000_001)).toThrow(RangeError);
    expect(() => bucketTimestamp15m(-1)).toThrow(RangeError);
    expect(() => bucketTimestamp15m(-8_640_000_000_000_000)).toThrow(RangeError);
    expect(() => bucketTimestamp15m(8_640_000_000_000_000)).toThrow(RangeError);
    expect(() => bucketTimestamp15m(Date.UTC(10_000, 0, 1))).toThrow(RangeError);
  });

  it("buckets every metric at boundaries and maps invalid values to unknown", () => {
    expect(bucketOorDurationSec(0)).toBe("<1m");
    expect(bucketOorDurationSec(59)).toBe("<1m");
    expect(bucketOorDurationSec(60)).toBe("1-5m");
    expect(bucketOorDurationSec(300)).toBe("5-15m");
    expect(bucketOorDurationSec(900)).toBe("15-60m");
    expect(bucketOorDurationSec(3600)).toBe("1-4h");
    expect(bucketOorDurationSec(14_400)).toBe("4-24h");
    expect(bucketOorDurationSec(86_400)).toBe(">=24h");
    expect(bucketOorDurationSec(-1)).toBe("unknown");
    expect(bucketOorDurationSec(Number.NaN)).toBe("unknown");

    expect(bucketExitImpactBps(0)).toBe("<5bps");
    expect(bucketExitImpactBps(5)).toBe("5-15bps");
    expect(bucketExitImpactBps(15)).toBe("15-50bps");
    expect(bucketExitImpactBps(50)).toBe("50-100bps");
    expect(bucketExitImpactBps(100)).toBe("100-300bps");
    expect(bucketExitImpactBps(300)).toBe(">=300bps");
    expect(bucketExitImpactBps(-5)).toBe("unknown");
    expect(bucketExitImpactBps(Number.POSITIVE_INFINITY)).toBe("unknown");

    expect(bucketFeeCaptureRatio(0)).toBe("<0.25");
    expect(bucketFeeCaptureRatio(0.25)).toBe("0.25-0.5");
    expect(bucketFeeCaptureRatio(0.5)).toBe("0.5-0.75");
    expect(bucketFeeCaptureRatio(0.75)).toBe("0.75-1.0");
    expect(bucketFeeCaptureRatio(1)).toBe("1.0-1.5");
    expect(bucketFeeCaptureRatio(1.5)).toBe("1.5-2.0");
    expect(bucketFeeCaptureRatio(2)).toBe(">=2.0");
    expect(bucketFeeCaptureRatio(-0.1)).toBe("unknown");
    expect(bucketFeeCaptureRatio(Number.NaN)).toBe("unknown");

    expect(bucketBinConcentration(0)).toBe("<0.05");
    expect(bucketBinConcentration(0.05)).toBe("0.05-0.1");
    expect(bucketBinConcentration(0.1)).toBe("0.1-0.25");
    expect(bucketBinConcentration(0.25)).toBe("0.25-0.5");
    expect(bucketBinConcentration(0.5)).toBe("0.5-1.0");
    expect(bucketBinConcentration(1)).toBe("1.0-2.0");
    expect(bucketBinConcentration(2)).toBe(">=2.0");
    expect(bucketBinConcentration(Number.NaN)).toBe("unknown");

    expect(bucketVolumeAuthenticity(0)).toBe("<0.2");
    expect(bucketVolumeAuthenticity(0.2)).toBe("0.2-0.4");
    expect(bucketVolumeAuthenticity(0.4)).toBe("0.4-0.6");
    expect(bucketVolumeAuthenticity(0.6)).toBe("0.6-0.75");
    expect(bucketVolumeAuthenticity(0.75)).toBe("0.75-0.9");
    expect(bucketVolumeAuthenticity(0.9)).toBe("0.9-1.0");
    expect(bucketVolumeAuthenticity(1)).toBe("0.9-1.0");
    expect(bucketVolumeAuthenticity(1.01)).toBe("unknown");
    expect(bucketVolumeAuthenticity(-0.01)).toBe("unknown");
    expect(bucketVolumeAuthenticity(Number.NaN)).toBe("unknown");

    expect(bucketLatencyMs(0)).toBe("<50ms");
    expect(bucketLatencyMs(50)).toBe("50-100ms");
    expect(bucketLatencyMs(100)).toBe("100-250ms");
    expect(bucketLatencyMs(250)).toBe("250-500ms");
    expect(bucketLatencyMs(500)).toBe("500-1000ms");
    expect(bucketLatencyMs(1000)).toBe("1000-3000ms");
    expect(bucketLatencyMs(3000)).toBe(">=3000ms");
    expect(bucketLatencyMs(-1)).toBe("unknown");
    expect(bucketLatencyMs(Number.NaN)).toBe("unknown");

    expect(bucketProbability(0)).toBe("0.0-0.1");
    expect(bucketProbability(0.1)).toBe("0.1-0.2");
    expect(bucketProbability(0.5)).toBe("0.5-0.6");
    expect(bucketProbability(0.9)).toBe("0.9-1.0");
    expect(bucketProbability(1)).toBe("0.9-1.0");
    expect(bucketProbability(-0.1)).toBe("unknown");
    expect(bucketProbability(1.1)).toBe("unknown");
    expect(bucketProbability(Number.NaN)).toBe("unknown");
    expect(bucketProbability(Number.POSITIVE_INFINITY)).toBe("unknown");
  });
});

describe("fleet telemetry event schema + PII invariant", () => {
  it("builds and validates strict bucketed event shapes", () => {
    const pool = poolEvent();
    expect(pool).toMatchObject({
      schemaVersion: 1,
      type: "pool_observation",
      category: "pool-intel",
      timestampBucket: "2026-12-20T12:30:00.000Z",
      venue: "meteora-dlmm",
      poolAddress: POOL,
      statsSource: "datapi",
      forensicsFlags: ["oor", "low-fee-il"],
    });
    expect(pool.metrics.oorDurationSecBucket).toBe("5-15m");
    expect(pool.metrics.exitImpactBpsBucket).toBe("15-50bps");
    expect(pool.metrics.feeCaptureRatioBucket).toBe("1.0-1.5");
    expect(pool.metrics.binConcentrationBucket).toBe("0.1-0.25");
    expect(pool.metrics.volumeAuthenticityBucket).toBe("0.75-0.9");

    const rpc = rpcEvent();
    expect(rpc).toMatchObject({
      schemaVersion: 1,
      type: "rpc_health",
      category: "rpc-health",
      endpointClass: "public",
      statusClass: "429",
      latencyMsBucket: "250-500ms",
      windowMin: 15,
    });
    const verdict = systemOneEvent();
    expect(verdict).toMatchObject({
      schemaVersion: 1,
      type: "systemone_verdict_outcome",
      category: "systemone-calibration",
      model: "clef-2",
      poolAddress: POOL,
      question: "drain_risk",
      probabilityBucket: "0.4-0.5",
      outcome: "win",
    });

    for (const event of [pool, rpc, verdict]) {
      const result = validateFleetTelemetryEvent(event);
      expect(result.ok).toBe(true);
      expect(result.error).toBeNull();
      expect(result.event).not.toBeNull();
    }

    expect(validateFleetTelemetryEvent({ ...pool, schemaVersion: 2 }).ok).toBe(false);
    expect(validateFleetTelemetryEvent({ ...pool, category: "rpc-health" }).ok).toBe(false);
    expect(validateFleetTelemetryEvent({ ...pool, wallet: "low-entropy" }).ok).toBe(false);
    expect(validateFleetTelemetryEvent({ ...pool, metrics: { raw: 1 } }).ok).toBe(false);
    expect(validateFleetTelemetryEvent({ ...rpc, latencyMsBucket: "300ms" }).ok).toBe(false);
    expect(validateFleetTelemetryEvent({ ...verdict, outcome: "maybe" }).ok).toBe(false);
    expect(validateFleetTelemetryEvent({ ...pool, venue: "rpc.example.com" }).ok).toBe(false);
    expect(() => rpcEvent()).not.toThrow();
    expect(() =>
      buildRpcHealthEvent({
        endpointClass: "public",
        statusClass: "ok",
        latencyMs: 10,
        windowMin: 0,
      }),
    ).toThrow();
    expect(() =>
      buildPoolObservationEvent({
        venue: "meteora-dlmm",
        poolAddress: "not-a-pool",
        statsSource: "datapi",
        metrics: {
          oorDurationSec: 0,
          exitImpactBps: 0,
          feeCaptureRatio: 0,
          binConcentration: 0,
          volumeAuthenticity: 0,
        },
      }),
    ).toThrow();
  });

  it("rejects forbidden keys, URLs, auth material, paths, and opaque secrets fail-closed", () => {
    const lowEntropy = "a".repeat(16);
    const invalidPayloads: ReadonlyArray<FleetTelemetryValue> = [
      { wallet: lowEntropy },
      { walletPubkey: POOL },
      { privateKey: lowEntropy },
      { seed: lowEntropy },
      { rpcUrl: "https://rpc.example.invalid/?api-key=" + lowEntropy },
      { apiKey: lowEntropy },
      { balance: 100 },
      { amountUsd: 100 },
      { pnlUsd: -5 },
      { hostname: "node.internal.invalid" },
      { path: "/home/user/prism.db" },
      { token: lowEntropy },
      { authorization: `Bearer ${lowEntropy}` },
      { note: `https://rpc.example.invalid/${lowEntropy}` },
      { note: `wss://rpc.example.invalid/${lowEntropy}` },
      { note: "file://local-demo" },
      { note: "data:text/plain,low-entropy-demo" },
      { note: `Bearer ${lowEntropy}` },
      { note: "api_key=" + lowEntropy },
      { note: "/home/user/.config/prism" },
      { note: `C:\\Users\\demo\\${lowEntropy}` },
      { note: POOL },
      { note: "a".repeat(48) },
      { note: "00000000-0000-4000-8000-000000000000" },
      { installId: "not-a-uuid" },
      { poolAddress: "not-a-pool" },
      { metrics: { nested: { wallet: lowEntropy } } },
    ];
    for (const payload of invalidPayloads) {
      expect(() => assertNoTelemetryPii(payload)).toThrow(TelemetryPrivacyError);
    }
    expect(() =>
      assertNoTelemetryPii({
        poolAddress: POOL,
        installId: "00000000-0000-4000-8000-000000000000",
        bucket: "15-50bps",
      }),
    ).not.toThrow();
    expect(() => assertNoTelemetryPii({ score: Number.NaN })).toThrow(TelemetryPrivacyError);
  });

  it("rejects adversarial payloads during enqueue without writing to the spool", () => {
    const dir = makeStateDir("pii-enqueue");
    enableTelemetryCategory(dir, "pool-intel");
    enableTelemetryCategory(dir, "systemone-calibration");
    const env = { PRISM_TELEMETRY: "1" };
    const validPool = poolEvent();
    const validVerdict = systemOneEvent();
    const poisoned: ReadonlyArray<FleetTelemetryValue> = [
      { ...validPool, wallet: "a".repeat(16) },
      { ...validPool, rpcUrl: "https://rpc.example.invalid" },
      { ...validPool, venue: "rpc.example.com" },
      { ...validVerdict, model: "a".repeat(48) },
      { ...validPool, poolAddress: "1".repeat(88) },
      { ...validPool, metrics: { rawNumber: 42 } },
    ];
    for (const payload of poisoned) {
      expect(enqueueTelemetryEvent(dir, payload, { env })).toBe(false);
    }
    expect(exportTelemetrySpool(dir)).toEqual([]);
    expect(getTelemetryStatus(dir, env).spoolCount).toBe(0);

    expect(enqueueTelemetryEvent(dir, validPool, { env })).toBe(true);
    expect(exportTelemetrySpool(dir)).toHaveLength(1);
  });
});

describe("fleet telemetry bounded spool + disable semantics", () => {
  it("bounds the local spool to maxEntries (drops oldest) with 0600 mode", () => {
    const dir = makeStateDir("bounded");
    enableTelemetryCategory(dir, "rpc-health");
    const env = { PRISM_TELEMETRY: "1" };
    const base = Date.parse("2026-12-20T00:00:00Z");
    for (let index = 0; index < 6; index++) {
      expect(
        enqueueTelemetryEvent(dir, rpcEvent(base + index * 900_000), { env, maxEntries: 3 }),
      ).toBe(true);
    }
    const lines = exportTelemetrySpool(dir);
    expect(lines).toHaveLength(3);
    const buckets = lines.map((line) =>
      stringField(parseJsonLine(line, "spool line"), "timestampBucket", "spool line"),
    );
    expect(buckets).toEqual([
      "2026-12-20T00:45:00.000Z",
      "2026-12-20T01:00:00.000Z",
      "2026-12-20T01:15:00.000Z",
    ]);
    expect(statSync(getTelemetrySpoolPath(dir)).mode & 0o777).toBe(0o600);
    expect(FLEET_TELEMETRY_DEFAULT_MAX_ENTRIES).toBe(500);

    // Tampered/PII spool lines are filtered out of export/preview fail-closed.
    const spoolPath = getTelemetrySpoolPath(dir);
    writeFileSync(
      spoolPath,
      `${lines[0] ?? ""}\nnot-json\n${JSON.stringify({ wallet: "a".repeat(16) })}\n`,
      "utf8",
    );
    expect(exportTelemetrySpool(dir)).toHaveLength(1);
    const preview = previewTelemetryPayload(dir);
    expect(preview.source).toBe("spool");
    expect(preview.events).toHaveLength(1);
  });

  it("purging a category removes only its entries; disabling all wipes the spool", () => {
    const dir = makeStateDir("disable");
    enableTelemetryCategory(dir, "pool-intel");
    enableTelemetryCategory(dir, "rpc-health");
    enableTelemetryCategory(dir, "systemone-calibration");
    const env = { PRISM_TELEMETRY: "1" };
    expect(enqueueTelemetryEvent(dir, poolEvent(), { env })).toBe(true);
    expect(enqueueTelemetryEvent(dir, rpcEvent(), { env })).toBe(true);
    expect(enqueueTelemetryEvent(dir, systemOneEvent(), { env })).toBe(true);
    expect(exportTelemetrySpool(dir)).toHaveLength(3);

    const scoped = disableTelemetry(dir, "rpc-health");
    expect(scoped.spoolWiped).toBe(false);
    expect(scoped.spoolApplied).toBe(true);
    expect(scoped.removedEntries).toBe(1);
    expect(scoped.droppedCorruptLines).toBe(0);
    expect(scoped.disabledCategories).toEqual(["rpc-health"]);
    expect(scoped.consent.categories).toEqual({
      ...ALL_CATEGORIES_DISABLED,
      "pool-intel": true,
      "systemone-calibration": true,
    });
    const remainingCategories = exportTelemetrySpool(dir).map((line) =>
      stringField(parseJsonLine(line, "spool line"), "category", "spool line"),
    );
    expect(remainingCategories).toEqual(["pool-intel", "systemone-calibration"]);
    expect(statSync(getTelemetrySpoolPath(dir)).mode & 0o777).toBe(0o600);
    expect(enqueueTelemetryEvent(dir, rpcEvent(), { env })).toBe(false);

    const all = disableTelemetry(dir);
    expect(all.spoolWiped).toBe(true);
    expect(all.spoolApplied).toBe(true);
    expect(all.removedEntries).toBe(2);
    expect(all.disabledCategories).toEqual([...FLEET_TELEMETRY_CATEGORIES]);
    expect(existsSync(getTelemetrySpoolPath(dir))).toBe(false);
    expect(exportTelemetrySpool(dir)).toEqual([]);
    const status = getTelemetryStatus(dir, env);
    expect(status.categories).toEqual(ALL_CATEGORIES_DISABLED);
    expect(status.enabledCategories).toEqual([]);
    expect(status.masterEnabled).toBe(true);
    expect(status.networkUploadEnabled).toBe(false);
    expect(status.localOnly).toBe(true);
    expect(status.spoolCount).toBe(0);
    expect(status.spoolBytes).toBe(0);
  });

  it("drops corrupt spool lines on category purge and reports droppedCorruptLines", () => {
    const dir = makeStateDir("corrupt-purge");
    enableTelemetryCategory(dir, "pool-intel");
    enableTelemetryCategory(dir, "rpc-health");
    const env = { PRISM_TELEMETRY: "1" };
    expect(enqueueTelemetryEvent(dir, poolEvent(), { env })).toBe(true);
    expect(enqueueTelemetryEvent(dir, rpcEvent(), { env })).toBe(true);
    const spoolPath = getTelemetrySpoolPath(dir);
    const original = readFileSync(spoolPath, "utf8");
    writeFileSync(
      spoolPath,
      `${original}not-json\n${JSON.stringify({ wallet: "a".repeat(16) })}\n`,
      "utf8",
    );

    const purged = disableTelemetry(dir, "rpc-health");
    expect(purged.spoolApplied).toBe(true);
    expect(purged.removedEntries).toBe(1);
    expect(purged.droppedCorruptLines).toBe(2);
    const rawAfter = readFileSync(spoolPath, "utf8");
    expect(rawAfter).not.toContain("not-json");
    expect(rawAfter).not.toContain("wallet");
    const exported = exportTelemetrySpool(dir);
    expect(exported).toHaveLength(1);
    expect(parseJsonLine(exported[0] ?? "", "spool row").category).toBe("pool-intel");

    // Even when no targeted rows exist, a purge scrub drops corrupt lines.
    writeFileSync(spoolPath, `${rawAfter}corrupt-only-line\n`, "utf8");
    const scrub = disableTelemetry(dir, "rpc-health");
    expect(scrub.spoolApplied).toBe(true);
    expect(scrub.removedEntries).toBe(0);
    expect(scrub.droppedCorruptLines).toBe(1);
    expect(readFileSync(spoolPath, "utf8")).toBe(rawAfter);
  });

  it("reports failed spool writes honestly instead of claiming a wipe succeeded", () => {
    const dir = makeStateDir("wipe-failure");
    enableTelemetryCategory(dir, "pool-intel");
    const spoolPath = getTelemetrySpoolPath(dir);
    mkdirSync(spoolPath);
    const env = { PRISM_TELEMETRY: "1" };

    expect(enqueueTelemetryEvent(dir, poolEvent(), { env })).toBe(false);
    const result = disableTelemetry(dir);
    expect(result.spoolWiped).toBe(false);
    expect(result.spoolApplied).toBe(false);
    expect(result.removedEntries).toBe(0);
    expect(result.droppedCorruptLines).toBe(0);
    expect(result.error).toBeTruthy();
    expect(existsSync(spoolPath)).toBe(true);
    expect(result.consent.categories).toEqual(ALL_CATEGORIES_DISABLED);
  });

  it("tolerates torn and corrupt spool lines on append and keeps 0600 mode", () => {
    const dir = makeStateDir("append-torn");
    enableTelemetryCategory(dir, "pool-intel");
    const env = { PRISM_TELEMETRY: "1" };
    const base = Date.parse("2026-12-20T00:00:00Z");
    expect(enqueueTelemetryEvent(dir, poolEvent(base), { env })).toBe(true);
    const spoolPath = getTelemetrySpoolPath(dir);

    // Simulate a crash mid-append: partial trailing line with no newline.
    writeFileSync(
      spoolPath,
      `${readFileSync(spoolPath, "utf8")}{"type":"pool_observation","timest`,
      "utf8",
    );
    expect(enqueueTelemetryEvent(dir, poolEvent(base + 900_000), { env })).toBe(true);
    let exported = exportTelemetrySpool(dir);
    expect(exported).toHaveLength(2);
    expect(parseJsonLine(exported[1] ?? "", "torn tail row")).toMatchObject({
      type: "pool_observation",
      timestampBucket: "2026-12-20T00:15:00.000Z",
    });
    expect(statSync(spoolPath).mode & 0o777).toBe(0o600);

    // Corrupt row stays tolerated; a later append still lands on its own valid line.
    writeFileSync(spoolPath, `${readFileSync(spoolPath, "utf8")}not-json\n`, "utf8");
    expect(enqueueTelemetryEvent(dir, poolEvent(base + 1_800_000), { env })).toBe(true);
    exported = exportTelemetrySpool(dir);
    expect(exported).toHaveLength(3);
    expect(parseJsonLine(exported[2] ?? "", "post-corrupt row").timestampBucket).toBe(
      "2026-12-20T00:30:00.000Z",
    );

    // An externally loosened spool mode is tightened back to 0600 on append.
    chmodSync(spoolPath, 0o644);
    expect(enqueueTelemetryEvent(dir, poolEvent(base + 2_700_000), { env })).toBe(true);
    expect(statSync(spoolPath).mode & 0o777).toBe(0o600);
    expect(exportTelemetrySpool(dir)).toHaveLength(4);
  });

  it("bounds lazily across many appends while retaining the newest entries in order", () => {
    const dir = makeStateDir("lazy-cap");
    enableTelemetryCategory(dir, "rpc-health");
    const env = { PRISM_TELEMETRY: "1" };
    const base = Date.parse("2026-12-20T00:00:00Z");
    const total = 100;
    const maxEntries = 10;
    for (let index = 0; index < total; index++) {
      expect(
        enqueueTelemetryEvent(dir, rpcEvent(base + index * 900_000), { env, maxEntries }),
      ).toBe(true);
    }
    const lines = exportTelemetrySpool(dir);
    expect(lines.length).toBeGreaterThanOrEqual(maxEntries);
    expect(lines.length).toBeLessThanOrEqual(maxEntries * 2);
    const buckets = lines.map((line) =>
      stringField(parseJsonLine(line, "spool line"), "timestampBucket", "spool line"),
    );
    const expectedTail = Array.from({ length: lines.length }, (_, offset) => {
      const index = total - lines.length + offset;
      return new Date(base + index * 900_000).toISOString();
    });
    expect(buckets).toEqual(expectedTail);
    expect(statSync(getTelemetrySpoolPath(dir)).mode & 0o777).toBe(0o600);
  });

  it("keeps every line valid under concurrent-ish enqueues and external appends", () => {
    const dir = makeStateDir("concurrentish");
    enableTelemetryCategory(dir, "pool-intel");
    const env = { PRISM_TELEMETRY: "1" };
    const base = Date.parse("2026-12-20T00:00:00Z");
    const bursts = Array.from({ length: 40 }, (_, index) => poolEvent(base + index * 900_000));
    const results = bursts.map((event) => enqueueTelemetryEvent(dir, event, { env }));
    expect(results.every((ok) => ok)).toBe(true);
    expect(exportTelemetrySpool(dir)).toHaveLength(40);

    // Simulate another writer appending a valid line out of band.
    const spoolPath = getTelemetrySpoolPath(dir);
    const externalLine = JSON.stringify(rpcEvent(base + 3_600_000));
    writeFileSync(spoolPath, `${readFileSync(spoolPath, "utf8")}${externalLine}\n`, "utf8");
    expect(enqueueTelemetryEvent(dir, poolEvent(base + 4_500_000), { env })).toBe(true);
    const exported = exportTelemetrySpool(dir);
    expect(exported).toHaveLength(42);
    for (const line of exported) {
      expect(validateFleetTelemetryEvent(JSON.parse(line)).ok).toBe(true);
    }
    expect(parseJsonLine(exported[41] ?? "", "last row").timestampBucket).toBe(
      "2026-12-20T01:15:00.000Z",
    );
  });

  it("purges one category cleanly after append-only writes and preserves the export format", () => {
    const dir = makeStateDir("purge-after-append");
    enableTelemetryCategory(dir, "pool-intel");
    enableTelemetryCategory(dir, "rpc-health");
    enableTelemetryCategory(dir, "systemone-calibration");
    const env = { PRISM_TELEMETRY: "1" };
    expect(enqueueTelemetryEvent(dir, poolEvent(), { env })).toBe(true);
    expect(enqueueTelemetryEvent(dir, rpcEvent(), { env })).toBe(true);
    expect(enqueueTelemetryEvent(dir, systemOneEvent(), { env })).toBe(true);
    const spoolPath = getTelemetrySpoolPath(dir);
    chmodSync(spoolPath, 0o644);

    const purged = disableTelemetry(dir, "rpc-health");
    expect(purged.spoolApplied).toBe(true);
    expect(purged.removedEntries).toBe(1);
    expect(purged.droppedCorruptLines).toBe(0);
    expect(statSync(spoolPath).mode & 0o777).toBe(0o600);
    const raw = readFileSync(spoolPath, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    const categories = raw
      .split("\n")
      .filter((entry) => entry.length > 0)
      .map((line) => stringField(parseJsonLine(line, "spool line"), "category", "spool line"));
    expect(categories).toEqual(["pool-intel", "systemone-calibration"]);
    // Export remains the newline-joined valid lines, unchanged in shape.
    const exported = exportTelemetrySpool(dir);
    expect(exported).toEqual(raw.split("\n").filter((entry) => entry.length > 0));

    // Appending after the purge continues to work off a fresh state.
    expect(enqueueTelemetryEvent(dir, poolEvent(), { env })).toBe(true);
    expect(exportTelemetrySpool(dir)).toHaveLength(3);
  });
});

describe("fleet telemetry preview + export", () => {
  it("previews a representative sample before consent and switches to spool rows", () => {
    const dir = makeStateDir("preview");
    const before = getTelemetryStatus(dir, {});
    expect(before.categories).toEqual(ALL_CATEGORIES_DISABLED);
    const sample = previewTelemetryPayload(dir, { nowMs: FIXED_TIME });
    expect(sample.schemaVersion).toBe(1);
    expect(sample.source).toBe("sample");
    expect(sample.installId).toBe(before.installId);
    expect(sample.generatedAtBucket).toBe("2026-12-20T12:30:00.000Z");
    expect(sample.networkUploadEnabled).toBe(false);
    expect(sample.events.map((event) => event.type)).toEqual([
      "pool_observation",
      "rpc_health",
      "systemone_verdict_outcome",
      "usage",
    ]);
    for (const event of sample.events) {
      expect(validateFleetTelemetryEvent(event).ok).toBe(true);
    }

    enableTelemetryCategory(dir, "pool-intel");
    expect(
      enqueueTelemetryEvent(dir, poolEvent(), {
        env: { PRISM_TELEMETRY: "1" },
      }),
    ).toBe(true);
    const fromSpool = previewTelemetryPayload(dir, { nowMs: FIXED_TIME });
    expect(fromSpool.source).toBe("spool");
    expect(fromSpool.events).toHaveLength(1);
    expect(fromSpool.events[0]?.type).toBe("pool_observation");

    const emptyDir = makeStateDir("preview-empty");
    const noSample = previewTelemetryPayload(emptyDir, {
      nowMs: FIXED_TIME,
      includeSampleIfEmpty: false,
    });
    expect(noSample.source).toBe("spool");
    expect(noSample.events).toEqual([]);

    const lines = exportTelemetrySpool(dir);
    expect(lines).toHaveLength(1);
    expect(parseJsonLine(lines[0] ?? "", "export line")).toMatchObject({
      type: "pool_observation",
      poolAddress: POOL,
    });
  });
});

describe("prism telemetry CLI E2E (isolated config dir)", () => {
  it("supports status/enable/preview JSON and human output before consent", () => {
    const dir = makeStateDir("cli-before");
    const env = { PRISM_CONFIG_DIR: dir };
    const statusRun = runCli(["telemetry", "status", "--json"], env);
    expect(statusRun.exitCode, statusRun.stderr).toBe(0);
    const status = parseJsonObject(statusRun.stdout);
    expect(status.ok).toBe(true);
    expect(status.command).toBe("status");
    expect(status.masterEnabled).toBe(false);
    expect(status.categories).toEqual(ALL_CATEGORIES_DISABLED);
    expect(status.enabledCategories).toEqual([]);
    expect(status.networkUploadEnabled).toBe(false);
    expect(status.localOnly).toBe(true);
    expect(status.uploadMode).toBe("local-only");
    expect(status.consentPath).toBe(path.join(dir, "telemetry-consent.json"));
    expect(status.spoolPath).toBe(path.join(dir, "telemetry-spool.ndjson"));
    expect(status.errorReportingPreferenceEnabled).toBe(false);
    expect(status.errorReportingActive).toBe(false);
    expect(stringField(status, "installId", "status")).toMatch(UUID_V4_REGEX);
    expect(statSync(path.join(dir, "telemetry-consent.json")).mode & 0o777).toBe(0o600);

    const humanStatus = runCli(["telemetry", "status"], env);
    expect(humanStatus.exitCode, humanStatus.stderr).toBe(0);
    expect(humanStatus.stdout).toContain("Prism fleet telemetry");
    expect(humanStatus.stdout).toContain("PRISM_TELEMETRY");
    expect(humanStatus.stdout).toContain("pool-intel");
    expect(humanStatus.stdout).toContain("consent=no");
    expect(humanStatus.stdout).toContain("Client error reporting (crashes): preference=disabled");
    expect(humanStatus.stdout).toContain("disabled");

    const legacyEnable = runCli(["telemetry", "enable", "--json"], env);
    expect(legacyEnable.exitCode, legacyEnable.stderr).toBe(0);
    expect(parseJsonObject(legacyEnable.stdout)).toMatchObject({
      ok: true,
      command: "enable",
      scope: "error-reporting",
      errorReportingEnabled: true,
    });
    const afterLegacyEnable = parseJsonObject(
      runCli(["telemetry", "status", "--json"], env).stdout,
    );
    expect(afterLegacyEnable.errorReportingPreferenceEnabled).toBe(true);
    expect(afterLegacyEnable.categories).toEqual({ ...ALL_CATEGORIES_DISABLED, crashes: true });
    const invalid = runCli(["telemetry", "enable", "--category", "nope", "--json"], env);
    expect(invalid.exitCode).toBe(1);
    expect(parseJsonObject(invalid.stdout)).toMatchObject({
      ok: false,
      command: "enable",
      code: "invalid_category",
    });

    const enableRun = runCli(["telemetry", "enable", "--category", "pool-intel", "--json"], env);
    expect(enableRun.exitCode, enableRun.stderr).toBe(0);
    expect(parseJsonObject(enableRun.stdout)).toMatchObject({
      ok: true,
      command: "enable",
      category: "pool-intel",
    });
    const humanEnable = runCli(["telemetry", "enable", "--category", "rpc-health"], env);
    expect(humanEnable.exitCode, humanEnable.stderr).toBe(0);
    expect(humanEnable.stdout).toContain("rpc-health");
    expect(statSync(path.join(dir, "telemetry-consent.json")).mode & 0o777).toBe(0o600);

    const afterEnableRun = runCli(["telemetry", "status", "--json"], env);
    const afterEnable = parseJsonObject(afterEnableRun.stdout);
    expect(afterEnable.categories).toEqual({
      ...ALL_CATEGORIES_DISABLED,
      crashes: true,
      "pool-intel": true,
      "rpc-health": true,
    });
    // Consent alone is not effective while PRISM_TELEMETRY is off.
    expect(afterEnable.effectiveCategories).toEqual(ALL_CATEGORIES_DISABLED);
    expect(afterEnable.masterEnabled).toBe(false);

    const previewRun = runCli(["telemetry", "preview", "--json"], env);
    expect(previewRun.exitCode, previewRun.stderr).toBe(0);
    const preview = parseJsonObject(previewRun.stdout);
    expect(preview).toMatchObject({
      ok: true,
      command: "preview",
      schemaVersion: 1,
      source: "sample",
      networkUploadEnabled: false,
    });
    const previewEvents = preview.events;
    if (!Array.isArray(previewEvents)) throw new Error("preview.events must be an array");
    expect(previewEvents.map((event) => jsonRecord(event, "preview event").type)).toEqual([
      "pool_observation",
      "rpc_health",
      "systemone_verdict_outcome",
      "usage",
    ]);

    const humanPreview = runCli(["telemetry", "preview"], env);
    expect(humanPreview.exitCode, humanPreview.stderr).toBe(0);
    expect(humanPreview.stdout).toContain("source: sample");
    expect(humanPreview.stdout).toContain("pool_observation");
  });

  it("exports NDJSON, purges per category, wipes on disable-all, and rotates installId", () => {
    const dir = makeStateDir("cli-spool");
    const env = { PRISM_CONFIG_DIR: dir };
    expect(
      runCli(["telemetry", "enable", "--category", "pool-intel", "--json"], env).exitCode,
    ).toBe(0);
    expect(
      runCli(["telemetry", "enable", "--category", "rpc-health", "--json"], env).exitCode,
    ).toBe(0);
    const seedEnv = { PRISM_TELEMETRY: "1" };
    expect(enqueueTelemetryEvent(dir, poolEvent(), { env: seedEnv })).toBe(true);
    expect(enqueueTelemetryEvent(dir, rpcEvent(), { env: seedEnv })).toBe(true);
    expect(enqueueTelemetryEvent(dir, systemOneEvent(), { env: seedEnv })).toBe(false);

    const spoolPreview = parseJsonObject(runCli(["telemetry", "preview", "--json"], env).stdout);
    expect(spoolPreview).toMatchObject({ ok: true, command: "preview", source: "spool" });

    const exportRun = runCli(["telemetry", "export"], env);
    expect(exportRun.exitCode, exportRun.stderr).toBe(0);
    const lines = exportRun.stdout.split("\n").filter((line) => line.trim().length > 0);
    expect(lines).toHaveLength(2);
    expect(parseJsonLine(lines[0] ?? "", "export row")).toMatchObject({
      type: "pool_observation",
      category: "pool-intel",
    });
    expect(stringField(parseJsonLine(lines[1] ?? "", "export row"), "type", "export row")).toBe(
      "rpc_health",
    );

    const outPath = path.join(dir, "nested", "export.ndjson");
    const exportOutRun = runCli(["telemetry", "export", "--out", outPath], env);
    expect(exportOutRun.exitCode, exportOutRun.stderr).toBe(0);
    expect(statSync(outPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(outPath, "utf8")).toBe(exportRun.stdout);

    const disableInvalid = runCli(["telemetry", "disable", "--category", "nope", "--json"], env);
    expect(disableInvalid.exitCode).toBe(1);
    expect(parseJsonObject(disableInvalid.stdout)).toMatchObject({
      ok: false,
      command: "disable",
      code: "invalid_category",
    });

    const spoolPath = path.join(dir, "telemetry-spool.ndjson");
    writeFileSync(spoolPath, `${readFileSync(spoolPath, "utf8")}corrupt-spool-row\n`, "utf8");
    const scoped = runCli(["telemetry", "disable", "--category", "rpc-health", "--json"], env);
    expect(scoped.exitCode, scoped.stderr).toBe(0);
    expect(parseJsonObject(scoped.stdout)).toMatchObject({
      ok: true,
      command: "disable",
      category: "rpc-health",
      removedEntries: 1,
      spoolWiped: false,
      spoolApplied: true,
      droppedCorruptLines: 1,
    });
    expect(readFileSync(spoolPath, "utf8")).not.toContain("corrupt-spool-row");
    const remaining = runCli(["telemetry", "export"], env);
    expect(remaining.exitCode, remaining.stderr).toBe(0);
    const remainingLines = remaining.stdout.split("\n").filter((line) => line.trim().length > 0);
    expect(remainingLines).toHaveLength(1);
    expect(
      stringField(
        parseJsonLine(remainingLines[0] ?? "", "remaining row"),
        "category",
        "remaining row",
      ),
    ).toBe("pool-intel");

    const disableAll = runCli(["telemetry", "disable"], env);
    expect(disableAll.exitCode, disableAll.stderr).toBe(0);
    expect(disableAll.stdout).toContain("Disabled all fleet telemetry categories");
    expect(disableAll.stdout).toContain("1 event(s) removed");
    expect(disableAll.stdout).toContain("Client error reporting preference: disabled");
    expect(existsSync(path.join(dir, "telemetry-spool.ndjson"))).toBe(false);
    const emptyExport = runCli(["telemetry", "export"], env);
    expect(emptyExport.exitCode, emptyExport.stderr).toBe(0);
    expect(emptyExport.stdout).toBe("");

    const oldStatus = parseJsonObject(runCli(["telemetry", "status", "--json"], env).stdout);
    const oldId = stringField(oldStatus, "installId", "old status");
    const rotateRun = runCli(["telemetry", "rotate-id", "--json"], env);
    expect(rotateRun.exitCode, rotateRun.stderr).toBe(0);
    const rotated = parseJsonObject(rotateRun.stdout);
    expect(rotated).toMatchObject({ ok: true, command: "rotate-id" });
    const newId = stringField(rotated, "installId", "rotated");
    expect(newId).not.toBe(oldId);
    expect(newId).toMatch(UUID_V4_REGEX);
    expect(statSync(path.join(dir, "telemetry-consent.json")).mode & 0o777).toBe(0o600);
    const newStatus = parseJsonObject(runCli(["telemetry", "status", "--json"], env).stdout);
    expect(newStatus.installId).toBe(newId);
    expect(newStatus.categories).toEqual(ALL_CATEGORIES_DISABLED);

    const humanRotate = runCli(["telemetry", "rotate-id"], env);
    expect(humanRotate.exitCode, humanRotate.stderr).toBe(0);
    expect(humanRotate.stdout).toContain("Rotated fleet telemetry install ID");
  });

  it("round-trips legacy error reporting via bare enable/disable without touching fleet categories", () => {
    const dir = makeStateDir("cli-error-reporting-toggle");
    const env = { PRISM_CONFIG_DIR: dir };
    const consentPath = path.join(dir, "telemetry-consent.json");

    const initialStatus = parseJsonObject(runCli(["telemetry", "status", "--json"], env).stdout);
    expect(initialStatus.errorReportingPreferenceEnabled).toBe(false);
    expect(initialStatus.categories).toEqual(ALL_CATEGORIES_DISABLED);

    const disableRun = runCli(["telemetry", "disable", "--json"], env);
    expect(disableRun.exitCode, disableRun.stderr).toBe(0);
    const disabled = parseJsonObject(disableRun.stdout);
    expect(disabled).toMatchObject({
      ok: true,
      command: "disable",
      category: null,
      spoolWiped: true,
      spoolApplied: true,
      errorReportingEnabled: false,
    });
    expect(consentCrashes(consentPath)).toBe(false);
    const statusDisabled = parseJsonObject(runCli(["telemetry", "status", "--json"], env).stdout);
    expect(statusDisabled.errorReportingPreferenceEnabled).toBe(false);
    expect(statusDisabled.categories).toEqual(ALL_CATEGORIES_DISABLED);

    // Bare enable enables ONLY the unified crashes category.
    const enableRun = runCli(["telemetry", "enable", "--json"], env);
    expect(enableRun.exitCode, enableRun.stderr).toBe(0);
    expect(parseJsonObject(enableRun.stdout)).toMatchObject({
      ok: true,
      command: "enable",
      scope: "error-reporting",
      errorReportingEnabled: true,
    });
    expect(consentCrashes(consentPath)).toBe(true);
    const statusEnabled = parseJsonObject(runCli(["telemetry", "status", "--json"], env).stdout);
    expect(statusEnabled.errorReportingPreferenceEnabled).toBe(true);
    expect(statusEnabled.categories).toEqual({ ...ALL_CATEGORIES_DISABLED, crashes: true });
    expect(statusEnabled.enabledCategories).toEqual(["crashes"]);

    // Scoped category disable purges that category without touching crashes.
    expect(
      runCli(["telemetry", "enable", "--category", "pool-intel", "--json"], env).exitCode,
    ).toBe(0);
    const scopedDisable = runCli(
      ["telemetry", "disable", "--category", "pool-intel", "--json"],
      env,
    );
    expect(scopedDisable.exitCode, scopedDisable.stderr).toBe(0);
    expect(consentCrashes(consentPath)).toBe(true);
    const afterScoped = parseJsonObject(runCli(["telemetry", "status", "--json"], env).stdout);
    expect(afterScoped.errorReportingPreferenceEnabled).toBe(true);
    expect(afterScoped.categories).toEqual({ ...ALL_CATEGORIES_DISABLED, crashes: true });

    const humanEnable = runCli(["telemetry", "enable"], env);
    expect(humanEnable.exitCode, humanEnable.stderr).toBe(0);
    expect(humanEnable.stdout).toContain("Client error reporting preference enabled");
    expect(humanEnable.stdout).toContain("--category");

    const humanDisable = runCli(["telemetry", "disable"], env);
    expect(humanDisable.exitCode, humanDisable.stderr).toBe(0);
    expect(humanDisable.stdout).toContain("Client error reporting preference: disabled");
    expect(humanDisable.stdout).toContain("Disabled all fleet telemetry categories");
    const humanStatus = runCli(["telemetry", "status"], env);
    expect(humanStatus.exitCode, humanStatus.stderr).toBe(0);
    expect(humanStatus.stdout).toContain("Client error reporting (crashes): preference=disabled");
  });

  it("exits non-zero and reports failure honestly when the spool wipe cannot be applied", () => {
    const dir = makeStateDir("cli-wipe-failure");
    const env = { PRISM_CONFIG_DIR: dir };
    expect(
      runCli(["telemetry", "enable", "--category", "pool-intel", "--json"], env).exitCode,
    ).toBe(0);
    mkdirSync(path.join(dir, "telemetry-spool.ndjson"));
    const run = runCli(["telemetry", "disable", "--json"], env);
    expect(run.exitCode).toBe(1);
    const payload = parseJsonObject(run.stdout);
    expect(payload).toMatchObject({
      ok: false,
      command: "disable",
      code: "spool_wipe_failed",
      spoolWiped: false,
      spoolApplied: false,
      removedEntries: 0,
      errorReportingEnabled: false,
    });
    expect(stringField(payload, "error", "disable failure").length).toBeGreaterThan(0);
    expect(consentCrashes(path.join(dir, "telemetry-consent.json"))).toBe(false);
    const status = parseJsonObject(runCli(["telemetry", "status", "--json"], env).stdout);
    expect(status.categories).toEqual(ALL_CATEGORIES_DISABLED);

    const humanRun = runCli(["telemetry", "disable"], env);
    expect(humanRun.exitCode).toBe(1);
    expect(humanRun.stderr).toContain("Fleet telemetry disable failed");
  });
});
