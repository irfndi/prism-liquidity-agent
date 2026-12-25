import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker, { runHeartbeatWatchdog, type Env } from "./index";
import { buildRequest } from "./test-utils";

const baseEnv = env as unknown as Env;

function heartbeatEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...baseEnv,
    WATCHDOG_WEBHOOK_URL: "https://alerts.example/hook",
    ...overrides,
  } as Env;
}

async function insertHeartbeat(
  instanceId: string,
  lastSeenMs: number,
  options: { mode?: string; status?: string; lastAlertAtMs?: number | null } = {},
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO heartbeat_instances
      (instance_id, mode, status, version, last_seen_at_ms, first_seen_at_ms, last_alert_at_ms, alert_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
  )
    .bind(
      instanceId,
      options.mode ?? "live",
      options.status ?? "running",
      "0.25.0",
      lastSeenMs,
      lastSeenMs,
      options.lastAlertAtMs ?? null,
    )
    .run();
}

describe("Dead-man's-switch heartbeat + watchdog", () => {
  beforeAll(async () => {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS heartbeat_instances (
        instance_id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'live',
        status TEXT NOT NULL DEFAULT 'running', version TEXT,
        last_seen_at_ms INTEGER NOT NULL, first_seen_at_ms INTEGER NOT NULL,
        last_alert_at_ms INTEGER, alert_count INTEGER NOT NULL DEFAULT 0,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, telegram_id TEXT UNIQUE, tier TEXT NOT NULL DEFAULT 'free',
        alerts_enabled INTEGER NOT NULL DEFAULT 1, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS api_keys (
        key_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP, last_used_at DATETIME
      )`,
    ).run();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await env.DB.prepare("DELETE FROM heartbeat_instances").run();
    await env.DB.prepare("DELETE FROM rate_limits").run();
  });

  it("records heartbeats and accepts stopped status", async () => {
    const envWith = heartbeatEnv();
    const response = await worker.fetch(
      buildRequest("POST", "/v1/heartbeat", {
        instanceId: "instance-aaaa-1111",
        mode: "live",
        status: "running",
        version: "0.25.0",
      }),
      envWith,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT mode, status, version FROM heartbeat_instances WHERE instance_id = ?",
    )
      .bind("instance-aaaa-1111")
      .first<{ mode: string; status: string; version: string }>();
    expect(row).toMatchObject({ mode: "live", status: "running", version: "0.25.0" });

    const stopped = await worker.fetch(
      buildRequest("POST", "/v1/heartbeat", {
        instanceId: "instance-aaaa-1111",
        mode: "live",
        status: "stopped",
      }),
      envWith,
      createExecutionContext(),
    );
    expect(stopped.status).toBe(200);
    const stoppedRow = await env.DB.prepare(
      "SELECT status FROM heartbeat_instances WHERE instance_id = ?",
    )
      .bind("instance-aaaa-1111")
      .first<{ status: string }>();
    expect(stoppedRow?.status).toBe("stopped");
  });

  it("rejects malformed heartbeat payloads fail-closed", async () => {
    for (const body of [
      {},
      { instanceId: "short" },
      { instanceId: "instance-aaaa-1111", mode: "weird" },
      { instanceId: "instance-aaaa-1111", status: "weird" },
      { instanceId: "instance-aaaa-1111", version: "https://evil" },
    ]) {
      const response = await worker.fetch(
        buildRequest("POST", "/v1/heartbeat", body),
        heartbeatEnv(),
        createExecutionContext(),
      );
      expect(response.status).toBe(400);
    }
  });

  it("alerts once for a stale live instance and coalesces repeated runs", async () => {
    const now = Date.parse("2026-12-26T00:00:00Z");
    await insertHeartbeat("stale-instance-1", now - 20 * 60 * 1000);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const envWith = heartbeatEnv();
    const first = await runHeartbeatWatchdog(envWith, { nowMs: now });
    expect(first).toMatchObject({ ok: true, stale: 1, alertsSent: 1, failed: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://alerts.example/hook");
    const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      type: "daemon_offline",
      severity: "critical",
      instanceId: "stale-instance-1",
      mode: "live",
    });

    // Second run within coalesce window sends nothing.
    const second = await runHeartbeatWatchdog(envWith, { nowMs: now + 60_000 });
    expect(second).toMatchObject({ stale: 1, alertsSent: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not alert fresh or stopped or paper instances", async () => {
    const now = Date.parse("2026-12-26T00:00:00Z");
    await insertHeartbeat("fresh-instance-1", now - 60_000);
    await insertHeartbeat("stopped-instance-1", now - 30 * 60 * 1000, { status: "stopped" });
    await insertHeartbeat("paper-instance-1", now - 30 * 60 * 1000, { mode: "paper" });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const result = await runHeartbeatWatchdog(heartbeatEnv(), { nowMs: now });
    expect(result).toMatchObject({ ok: true, stale: 0, alertsSent: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("first-seen stale row alerts; missing alert config skips without error", async () => {
    const now = Date.parse("2026-12-26T00:00:00Z");
    await insertHeartbeat("first-seen-1", now - 30 * 60 * 1000);
    const noDest = await runHeartbeatWatchdog(
      { ...baseEnv, WATCHDOG_WEBHOOK_URL: "", WATCHDOG_DISCORD_WEBHOOK_URL: "", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "" } as Env,
      { nowMs: now },
    );
    expect(noDest).toMatchObject({ ok: true, skipped: "no_alert_destination", stale: 1 });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("ok", { status: 200 }));
    const alert = await runHeartbeatWatchdog(heartbeatEnv(), { nowMs: now });
    expect(alert).toMatchObject({ ok: true, alertsSent: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("isolates a failing destination from a working one", async () => {
    const now = Date.parse("2026-12-26T00:00:00Z");
    await insertHeartbeat("isolated-instance-1", now - 30 * 60 * 1000);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.includes("discord")) {
        return Promise.resolve(new Response("fail", { status: 500 }));
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    });
    const envWith = heartbeatEnv({
      WATCHDOG_DISCORD_WEBHOOK_URL: "https://discord.example/hook",
      WATCHDOG_WEBHOOK_URL: "https://alerts.example/hook",
    } as Partial<Env>);
    const result = await runHeartbeatWatchdog(envWith, { nowMs: now });
    expect(result).toMatchObject({ ok: true, stale: 1, alertsSent: 1, failed: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("scheduled handler runs the watchdog and never throws", async () => {
    const now = Date.parse("2026-12-26T00:00:00Z");
    await insertHeartbeat("scheduled-instance-1", now - 30 * 60 * 1000);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("ok", { status: 200 }));
    await expect(
      worker.scheduled(
        { scheduledTime: now, cron: "*/5 * * * *", noRetry: () => {} } as unknown as ScheduledController,
        heartbeatEnv(),
        createExecutionContext(),
      ),
    ).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
