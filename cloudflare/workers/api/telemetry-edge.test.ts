import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker, { type Env } from "./index";
import { applyMigration } from "./migration-helper";
import { buildRequest, clearRegisterRateLimit, setupCommonSchema } from "./test-utils";

const testEnv = env as unknown as Env;
const UUID_A = "11111111-1111-4111-8111-111111111111";
const POOL = "11111111111111111111111111111111";

function usageEvent(version: string, runtime: "ts-bun" | "blood") {
  return {
    schemaVersion: 1,
    type: "usage",
    category: "usage",
    timestampBucket: "2026-12-20T12:30:00.000Z",
    version,
    platform: "linux",
    arch: "x64",
    runtime,
    mode: "paper",
    activeVenues: 1,
    activeLanes: 1,
  };
}

function rpcEvent() {
  return {
    schemaVersion: 1,
    type: "rpc_health",
    category: "rpc-health",
    timestampBucket: "2026-12-20T12:30:00.000Z",
    endpointClass: "public",
    statusClass: "429",
    latencyMsBucket: "250-500ms",
    windowMin: 15,
  };
}

function poolEvent() {
  return {
    schemaVersion: 1,
    type: "pool_observation",
    category: "pool-intel",
    timestampBucket: "2026-12-20T12:30:00.000Z",
    venue: "meteora-dlmm",
    poolAddress: POOL,
    statsSource: "datapi",
    metrics: {
      oorDurationSecBucket: "5-15m",
      exitImpactBpsBucket: "15-50bps",
      feeCaptureRatioBucket: "1.0-1.5",
      binConcentrationBucket: "0.1-0.25",
      volumeAuthenticityBucket: "0.75-0.9",
    },
    forensicsFlags: ["oor"],
  };
}

describe("Edge telemetry, anonymous pings, fleet upload and public stats", () => {
  beforeAll(async () => {
    await setupCommonSchema(env.DB);
    await applyMigration(env.DB, "0015_telemetry_summaries.sql");
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS installs (
        id TEXT PRIMARY KEY, install_id TEXT NOT NULL, event TEXT NOT NULL, version TEXT,
        channel TEXT, platform TEXT, user_id TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS error_logs (
        id TEXT PRIMARY KEY, user_id TEXT, agent_id TEXT, error_type TEXT NOT NULL,
        message TEXT NOT NULL, stack_trace TEXT, prism_version TEXT NOT NULL, platform TEXT,
        severity TEXT DEFAULT 'error', is_recoverable INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await applyMigration(env.DB, "0015_telemetry_summaries.sql");
    await clearRegisterRateLimit(env.CACHE);
  });

  beforeEach(async () => {
    for (const table of [
      "fleet_telemetry_events",
      "fleet_telemetry_rollups",
      "install_event_summary",
      "error_logs",
      "error_report_receipts",
      "rate_limits",
    ]) {
      await env.DB.prepare(`DELETE FROM ${table}`).run();
    }
  });

  it("accepts anonymous opt-in dev_start usage pings and stores runtime/mode", async () => {
    const response = await worker.fetch(
      buildRequest("POST", "/v1/installs/ping", {
        installId: "anon-install-1234",
        event: "dev_start",
        version: "0.25.0",
        channel: "stable",
        platform: "linux",
        arch: "x64",
        runtime: "blood",
        mode: "live",
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT runtime, arch, mode, user_id FROM install_event_summary WHERE install_id = ?",
    )
      .bind("anon-install-1234")
      .first<{ runtime: string; arch: string; mode: string; user_id: string | null }>();
    expect(row).toMatchObject({ runtime: "blood", arch: "x64", mode: "live", user_id: null });
  });

  it("accepts anonymous opt-in crash reports without an API key", async () => {
    const response = await worker.fetch(
      buildRequest(
        "POST",
        "/v1/errors/report",
        {
          id: "anon-report-1",
          agentId: "engine",
          errorType: "RPC_RateLimit",
          message: "429 Too Many Requests",
          prismVersion: "0.25.0",
          platform: "linux",
        },
        { "X-Install-Id": "anon-install-1234" },
      ),
      testEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT user_id FROM error_logs WHERE last_report_id = ?",
    )
      .bind("anon-report-1")
      .first<{ user_id: string }>();
    expect(row?.user_id).toMatch(/^anon-[0-9a-f]{32}$/);
  });

  it("rejects invalid runtime on installs ping", async () => {
    const response = await worker.fetch(
      buildRequest("POST", "/v1/installs/ping", {
        installId: "anon-install-1234",
        event: "dev_start",
        runtime: "evil",
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(400);
  });

  it("uploads a validated fleet batch, dedupes retries, and enforces k-anonymity on public stats", async () => {
    // Five distinct installs for pool-intel so K>=5 publishes; four for rpc only.
    for (let i = 0; i < 5; i++) {
      const installId = `0000000${i}-1111-4111-8111-11111111111${i}`;
      const response = await worker.fetch(
        buildRequest("POST", "/v1/telemetry/fleet", {
          schemaVersion: 1,
          consentVersion: "1",
          installId,
          events: [poolEvent(), rpcEvent(), usageEvent("0.25.0", i === 0 ? "blood" : "ts-bun")],
        }),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, accepted: 3, duplicates: 0 });
    }
    // Duplicate retry is deduped (same events, same install id).
    const retry = await worker.fetch(
      buildRequest("POST", "/v1/telemetry/fleet", {
        schemaVersion: 1,
        consentVersion: "1",
        installId: "00000000-1111-4111-8111-111111111110",
        events: [poolEvent(), rpcEvent(), usageEvent("0.25.0", "blood")],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ accepted: 0, duplicates: 3 });

    const statsResponse = await worker.fetch(
      new Request("https://example.com/v1/stats/public"),
      testEnv,
      createExecutionContext(),
    );
    expect(statsResponse.status).toBe(200);
    expect(statsResponse.headers.get("Cache-Control")).toContain("max-age=300");
    const stats = (await statsResponse.json()) as {
      kAnonymityThreshold: number;
      versionAdoption: Array<{ version: string; installs: number }>;
      runtimeShare: { total: number; blood: number; tsBun: number; bloodPct: number };
      rpcScorecards: Array<{ endpointClass: string; statusClass: string; events: number; installs: number }>;
      poolIntelPriors: Array<{ dimension: string; bucket: string; installs: number; events: number }>;
    };
    expect(stats.kAnonymityThreshold).toBe(5);
    expect(stats.versionAdoption).toEqual([
      expect.objectContaining({ version: "0.25.0", installs: 5 }),
    ]);
    expect(stats.runtimeShare).toMatchObject({ total: 5, blood: 1, tsBun: 4, bloodPct: 20 });
    expect(stats.rpcScorecards).toEqual([
      expect.objectContaining({
        endpointClass: "public",
        statusClass: "429",
        latencyMsBucket: "250-500ms",
        installs: 5,
      }),
    ]);
    expect(stats.poolIntelPriors.length).toBeGreaterThan(0);
    expect(stats.poolIntelPriors.every((row) => row.installs >= 5)).toBe(true);
    expect(JSON.stringify(stats)).not.toContain(POOL);
    expect(JSON.stringify(stats)).not.toContain("11111111-1111-4111-8111-111111111111");
  });

  it("withholds pool-intel priors below K>=5 distinct installs", async () => {
    for (let i = 0; i < 4; i++) {
      const response = await worker.fetch(
        buildRequest("POST", "/v1/telemetry/fleet", {
          schemaVersion: 1,
          consentVersion: "1",
          installId: `0000000${i}-1111-4111-8111-11111111111${i}`,
          events: [poolEvent()],
        }),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
    }
    const statsResponse = await worker.fetch(
      new Request("https://example.com/v1/stats/public"),
      testEnv,
      createExecutionContext(),
    );
    const stats = (await statsResponse.json()) as { poolIntelPriors: unknown[] };
    expect(stats.poolIntelPriors).toEqual([]);
  });

  it("fails closed on PII-shaped fleet events and invalid schemas", async () => {
    const withWallet = await worker.fetch(
      buildRequest("POST", "/v1/telemetry/fleet", {
        schemaVersion: 1,
        consentVersion: "1",
        installId: UUID_A,
        events: [{ ...usageEvent("0.25.0", "ts-bun"), wallet: "secret" }],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(withWallet.status).toBe(400);

    const withUrl = await worker.fetch(
      buildRequest("POST", "/v1/telemetry/fleet", {
        schemaVersion: 1,
        consentVersion: "1",
        installId: UUID_A,
        events: [{ ...usageEvent("0.25.0", "ts-bun"), version: "https://evil.example" }],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(withUrl.status).toBe(400);

    const badInstall = await worker.fetch(
      buildRequest("POST", "/v1/telemetry/fleet", {
        schemaVersion: 1,
        consentVersion: "1",
        installId: "not-a-uuid",
        events: [usageEvent("0.25.0", "ts-bun")],
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(badInstall.status).toBe(400);
  });

  it("retired revenue/referral/fee-wallet/wallet/config routes return 404", async () => {
    for (const [method, path] of [
      ["GET", "/v1/referral/code"],
      ["POST", "/v1/referral/apply"],
      ["POST", "/v1/revenue/log"],
      ["GET", "/v1/revenue"],
      ["GET", "/v1/fee-wallet"],
      ["PUT", "/v1/fee-wallet"],
      ["GET", "/v1/subscription/status"],
      ["GET", "/v1/config"],
      ["POST", "/v1/wallet"],
      ["GET", "/v1/wallet"],
    ] as const) {
      const response = await worker.fetch(
        buildRequest(method, path, method === "GET" ? undefined : {}),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status, `${method} ${path}`).toBe(404);
    }
  });
});
