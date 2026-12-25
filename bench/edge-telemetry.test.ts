import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildPoolObservationEvent,
  buildRpcHealthEvent,
  buildUsageEvent,
  enableTelemetryCategory,
  enqueueTelemetryEvent,
  exportTelemetrySpool,
  getTelemetryConsentPath,
  getTelemetryStatus,
  uploadTelemetrySpool,
} from "../engine/fleet-telemetry.js";
import { sendHeartbeatPing } from "../engine/heartbeat.js";
import {
  readTelemetryPreference,
  writeTelemetryPreference,
} from "../engine/telemetry-preference.js";

const tempRoot = mkdtempSync(path.join(tmpdir(), "prism-edge-telemetry-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

function makeStateDir(label: string): string {
  return mkdtempSync(path.join(tempRoot, `${label}-`));
}

const POOL = "11111111111111111111111111111111";
const FIXED_TIME = Date.parse("2026-12-20T12:34:56.789Z");
const ENV_ON = { PRISM_TELEMETRY: "1" };

function usageEvent() {
  return buildUsageEvent({
    timestampMs: FIXED_TIME,
    version: "0.25.0",
    platform: "linux",
    arch: "x64",
    runtime: "blood",
    mode: "live",
    activeVenues: 1,
    activeLanes: 2,
  });
}

function poolEvent() {
  return buildPoolObservationEvent({
    timestampMs: FIXED_TIME,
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
  });
}

function rpcEvent() {
  return buildRpcHealthEvent({
    timestampMs: FIXED_TIME,
    endpointClass: "public",
    statusClass: "429",
    latencyMs: 320,
    windowMin: 15,
  });
}

interface TelemetryConsentFile {
  readonly categories: { readonly crashes: boolean; readonly usage: boolean };
}

function readConsentFile(dir: string): TelemetryConsentFile {
  // SAFETY: the consent file was just written by the strict fleet-telemetry schema.
  return JSON.parse(readFileSync(getTelemetryConsentPath(dir), "utf8")) as TelemetryConsentFile;
}

describe("unified strict-default-OFF telemetry consent", () => {
  it("defaults every category and crash reporting to OFF", () => {
    const dir = makeStateDir("defaults");
    expect(readTelemetryPreference(dir).enabled).toBe(false);
    const status = getTelemetryStatus(dir, {});
    expect(status.categories.usage).toBe(false);
    expect(status.categories.crashes).toBe(false);
    expect(status.categories["pool-intel"]).toBe(false);
    expect(status.categories["rpc-health"]).toBe(false);
    expect(status.effectiveCategories).toEqual({
      usage: false,
      crashes: false,
      "pool-intel": false,
      "rpc-health": false,
      "systemone-calibration": false,
      "strategy-marketplace": false,
    });
    expect(status.networkUploadEnabled).toBe(false);
    expect(status.localOnly).toBe(true);
  });

  it("gates categories independently and unifies crash preference into crashes consent", () => {
    const dir = makeStateDir("independent");
    enableTelemetryCategory(dir, "usage");
    expect(enqueueTelemetryEvent(dir, usageEvent(), { env: ENV_ON })).toBe(true);
    expect(enqueueTelemetryEvent(dir, poolEvent(), { env: ENV_ON })).toBe(false);
    expect(enqueueTelemetryEvent(dir, rpcEvent(), { env: ENV_ON })).toBe(false);
    expect(exportTelemetrySpool(dir)).toHaveLength(1);

    enableTelemetryCategory(dir, "pool-intel");
    expect(enqueueTelemetryEvent(dir, poolEvent(), { env: ENV_ON })).toBe(true);
    expect(enqueueTelemetryEvent(dir, rpcEvent(), { env: ENV_ON })).toBe(false);

    expect(readTelemetryPreference(dir).enabled).toBe(false);
    const write = writeTelemetryPreference(true, dir);
    expect(write.ok).toBe(true);
    expect(readTelemetryPreference(dir).enabled).toBe(true);
    const consent = readConsentFile(dir);
    expect(consent.categories.crashes).toBe(true);
    expect(consent.categories.usage).toBe(true);
    expect(writeTelemetryPreference(false, dir).ok).toBe(true);
    expect(readTelemetryPreference(dir).enabled).toBe(false);
  });

  it("enforces the master env literal even with consent", () => {
    const dir = makeStateDir("master");
    enableTelemetryCategory(dir, "usage");
    for (const literal of ["", "0", "off", "no", "false"]) {
      expect(enqueueTelemetryEvent(dir, usageEvent(), { env: { PRISM_TELEMETRY: literal } })).toBe(
        false,
      );
    }
    expect(enqueueTelemetryEvent(dir, usageEvent(), { env: { PRISM_TELEMETRY: "y" } })).toBe(true);
  });
});

describe("opt-in fleet spool upload (fail-open)", () => {
  it("skips without master opt-in or a secure endpoint", async () => {
    const dir = makeStateDir("upload-skip");
    enableTelemetryCategory(dir, "usage");
    enqueueTelemetryEvent(dir, usageEvent(), { env: ENV_ON });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const off = await uploadTelemetrySpool(dir, { env: {} });
    expect(off).toMatchObject({ ok: false, skipped: true, reason: "master_opt_in_off" });

    const noEndpoint = await uploadTelemetrySpool(dir, { env: { PRISM_TELEMETRY: "1" } });
    expect(noEndpoint).toMatchObject({ ok: false, skipped: true, reason: "no_secure_endpoint" });

    const insecure = await uploadTelemetrySpool(dir, {
      env: { PRISM_TELEMETRY: "1", PRISM_TELEMETRY_ENDPOINT: "http://evil.example/upload" },
    });
    expect(insecure).toMatchObject({ ok: false, skipped: true, reason: "no_secure_endpoint" });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(exportTelemetrySpool(dir)).toHaveLength(1);
  });

  it("uploads events, trims the spool, and updates lastSentAt", async () => {
    const dir = makeStateDir("upload-ok");
    enableTelemetryCategory(dir, "usage");
    enableTelemetryCategory(dir, "rpc-health");
    enqueueTelemetryEvent(dir, usageEvent(), { env: ENV_ON });
    enqueueTelemetryEvent(dir, rpcEvent(), { env: ENV_ON });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const result = await uploadTelemetrySpool(dir, {
      env: {
        PRISM_TELEMETRY: "1",
        PRISM_TELEMETRY_ENDPOINT: "https://edge.example/v1/telemetry/fleet",
      },
    });
    expect(result).toMatchObject({ ok: true, skipped: false, uploaded: 2, remaining: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // SAFETY: uploadTelemetrySpool calls fetch with the resolved endpoint string and a JSON RequestInit.
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://edge.example/v1/telemetry/fleet");
    // SAFETY: uploadTelemetrySpool serializes the payload with JSON.stringify into a string body.
    const rawBody = init.body as string;
    // SAFETY: rawBody is JSON produced by the uploader above with the documented batch fields.
    const payload = JSON.parse(rawBody) as {
      readonly installId: string;
      readonly events: ReadonlyArray<{ readonly type: string }>;
    };
    expect(payload.installId).toMatch(/^[0-9a-f-]{36}$/);
    expect(payload.events.map((event) => event.type)).toEqual(["usage", "rpc_health"]);
    expect(exportTelemetrySpool(dir)).toEqual([]);
    const status = getTelemetryStatus(dir, { PRISM_TELEMETRY: "1" });
    expect(status.lastSentAt).not.toBeNull();
  });

  it("keeps the spool intact on network failure or non-2xx", async () => {
    const dir = makeStateDir("upload-fail");
    enableTelemetryCategory(dir, "usage");
    enqueueTelemetryEvent(dir, usageEvent(), { env: ENV_ON });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("nope", { status: 503 }));
    const failed = await uploadTelemetrySpool(dir, {
      env: { PRISM_TELEMETRY: "1", PRISM_TELEMETRY_ENDPOINT: "https://edge.example/upload" },
    });
    expect(failed).toMatchObject({ ok: false, skipped: false, status: 503, uploaded: 0 });
    expect(exportTelemetrySpool(dir)).toHaveLength(1);

    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline"));
    const thrown = await uploadTelemetrySpool(dir, {
      env: { PRISM_TELEMETRY: "1", PRISM_TELEMETRY_ENDPOINT: "https://edge.example/upload" },
    });
    expect(thrown).toMatchObject({ ok: false, skipped: false });
    expect(thrown.error).toContain("offline");
    expect(exportTelemetrySpool(dir)).toHaveLength(1);
  });
});

describe("local dead-man's-switch heartbeat ping (opt-in, fail-open)", () => {
  it("is disabled by default and requires a secure endpoint", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const skipped = await sendHeartbeatPing({ env: {} });
    expect(skipped).toMatchObject({ ok: false, skipped: true, reason: "disabled" });
    const noEndpoint = await sendHeartbeatPing({
      env: { PRISM_HEARTBEAT_ENABLED: "1", PRISM_HEARTBEAT_INSTANCE_ID: "instance-1234" },
    });
    expect(noEndpoint).toMatchObject({ ok: false, skipped: true, reason: "no_secure_endpoint" });
    const insecure = await sendHeartbeatPing({
      env: {
        PRISM_HEARTBEAT_ENABLED: "1",
        PRISM_HEARTBEAT_URL: "http://evil.example",
        PRISM_HEARTBEAT_INSTANCE_ID: "instance-1234",
      },
    });
    expect(insecure).toMatchObject({ ok: false, skipped: true, reason: "no_secure_endpoint" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("posts a minimal payload, derives the endpoint from PRISM_API_URL, and never throws", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const derived = await sendHeartbeatPing({
      env: {
        PRISM_HEARTBEAT_ENABLED: "1",
        PRISM_API_URL: "https://edge.example",
        PRISM_HEARTBEAT_INSTANCE_ID: "instance-1234",
      },
      mode: "live",
      version: "0.25.0",
    });
    expect(derived).toMatchObject({ ok: true, skipped: false, status: 200 });
    // SAFETY: sendHeartbeatPing calls fetch with the resolved endpoint string and a JSON RequestInit.
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://edge.example/v1/heartbeat");
    fetchSpy.mockClear();
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const ok = await sendHeartbeatPing({
      env: {
        PRISM_HEARTBEAT_ENABLED: "1",
        PRISM_HEARTBEAT_URL: "https://edge.example/v1/heartbeat",
        PRISM_HEARTBEAT_INSTANCE_ID: "instance-1234",
      },
      mode: "live",
      version: "0.25.0",
    });
    expect(ok).toMatchObject({ ok: true, skipped: false, status: 200 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // SAFETY: sendHeartbeatPing calls fetch with the resolved endpoint string and a JSON RequestInit.
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://edge.example/v1/heartbeat");
    // SAFETY: sendHeartbeatPing serializes buildHeartbeatPayload with JSON.stringify into a string body.
    const rawBody = init.body as string;
    // SAFETY: rawBody is JSON produced by the sender above with the heartbeat payload fields.
    const sent = JSON.parse(rawBody) as {
      readonly instanceId: string;
      readonly mode: string;
      readonly status: string;
      readonly version: string;
    };
    expect(sent).toEqual({
      instanceId: "instance-1234",
      mode: "live",
      status: "running",
      version: "0.25.0",
    });

    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("offline"));
    const failed = await sendHeartbeatPing({
      env: {
        PRISM_HEARTBEAT_ENABLED: "1",
        PRISM_HEARTBEAT_URL: "https://edge.example/v1/heartbeat",
        PRISM_HEARTBEAT_INSTANCE_ID: "instance-1234",
      },
    });
    expect(failed).toMatchObject({ ok: false, skipped: false });
    expect(failed.error).toContain("offline");
  });
});
