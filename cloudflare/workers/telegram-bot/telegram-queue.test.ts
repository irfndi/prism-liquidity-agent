import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import apiWorker, { type Env as ApiEnv } from "../api/index";
import botWorker from "./index";
import { buildRequest } from "../api/test-utils";

const BOT_SECRET = "test-bot-secret";
const apiTestEnv = { ...env, BOT_API_SECRET: BOT_SECRET } as unknown as ApiEnv;

describe("Telegram alert delivery via Cloudflare Queue", () => {
  beforeAll(async () => {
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
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, tier TEXT NOT NULL,
        period_start DATETIME NOT NULL, period_end DATETIME NOT NULL,
        payment_method TEXT, payment_tx_signature TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL,
        pool_address TEXT, severity TEXT NOT NULL, message TEXT NOT NULL, data TEXT,
        delivered_at DATETIME, claim_token TEXT, claimed_at INTEGER,
        delivery_attempts INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
        action TEXT NOT NULL, details TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS audit_event_summary (
        user_id TEXT NOT NULL, action TEXT NOT NULL, event_key TEXT NOT NULL, details TEXT,
        first_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP, last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        occurrence_count INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, action, event_key)
      )`,
    ).run();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const table of ["alerts", "api_keys", "users", "rate_limits", "subscriptions"]) {
      await env.DB.prepare(`DELETE FROM ${table}`).run();
    }
  });

  async function seedUserAndAlert(telegramId: string | null, alertsEnabled = 1) {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO users (id, telegram_id, alerts_enabled) VALUES (?, ?, ?)",
    )
      .bind("user-1", telegramId, alertsEnabled)
      .run();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO alerts (id, user_id, type, severity, message) VALUES (?, ?, ?, ?, ?)`,
    )
      .bind("alert-1", "user-1", "position_out_of_range", "critical", "Out of range")
      .run();
  }

  function fakeMessage(body: unknown) {
    return {
      id: "msg-1",
      timestamp: new Date(),
      body,
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    };
  }

  function fakeBatch(messages: Array<ReturnType<typeof fakeMessage>>) {
    return {
      queue: "prism-alert-queue",
      messages,
      metadata: { backlogCount: messages.length, backlogBytes: 0 },
      ackAll: vi.fn(),
      retryAll: vi.fn(),
    } as unknown as MessageBatch<unknown>;
  }

  it("API alert POST enqueues to ALERT_QUEUE when bound", async () => {
    const send = vi.fn(async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }));
    const queueEnv = { ...apiTestEnv, ALERT_QUEUE: { send } } as unknown as ApiEnv;
    const response = await apiWorker.fetch(
      buildRequest("POST", "/v1/register", {}),
      queueEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const reg = (await response.json()) as { api_key: string };
    const alertResponse = await apiWorker.fetch(
      buildRequest(
        "POST",
        "/v1/alerts",
        { type: "position_out_of_range", severity: "critical", message: "Out" },
        { Authorization: `Bearer ${reg.api_key}` },
      ),
      queueEnv,
      createExecutionContext(),
    );
    expect(alertResponse.status).toBe(200);
    expect(await alertResponse.json()).toMatchObject({ delivered: false, queued: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("queue consumer delivers, marks delivered, and acks", async () => {
    await seedUserAndAlert("12345");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const message = fakeMessage({ alertId: "alert-1", userId: "user-1" });
    await botWorker.queue(
      fakeBatch([message]),
      { ...env, TELEGRAM_BOT_TOKEN: "bot-token" } as unknown as typeof env,
      createExecutionContext(),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
    const row = await env.DB.prepare("SELECT delivered_at FROM alerts WHERE id = ?")
      .bind("alert-1")
      .first<{ delivered_at: string | null }>();
    expect(row?.delivered_at).not.toBeNull();
  });

  it("queue consumer retries failed deliveries and isolates one bad message", async () => {
    await seedUserAndAlert("12345");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("fail", { status: 500 }));
    const failed = fakeMessage({ alertId: "alert-1" });
    const skipped = fakeMessage({ alertId: "missing-alert" });
    await botWorker.queue(
      fakeBatch([failed, skipped]),
      { ...env, TELEGRAM_BOT_TOKEN: "bot-token" } as unknown as typeof env,
      createExecutionContext(),
    );
    expect(failed.retry).toHaveBeenCalledTimes(1);
    expect(skipped.ack).toHaveBeenCalledTimes(1);
    const row = await env.DB.prepare(
      "SELECT delivered_at, delivery_attempts FROM alerts WHERE id = ?",
    )
      .bind("alert-1")
      .first<{ delivered_at: string | null; delivery_attempts: number }>();
    expect(row).toMatchObject({ delivered_at: null, delivery_attempts: 1 });
  });

  it("a redelivered or concurrent queue message sends Telegram only once", async () => {
    await seedUserAndAlert("12345");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const first = fakeMessage({ alertId: "alert-1" });
    const second = fakeMessage({ alertId: "alert-1" });
    await botWorker.queue(
      fakeBatch([first, second]),
      { ...env, TELEGRAM_BOT_TOKEN: "bot-token" } as unknown as typeof env,
      createExecutionContext(),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(first.ack).toHaveBeenCalledTimes(1);
    expect(second.ack).toHaveBeenCalledTimes(1);
  });

  it("queue consumer acks without sending for unlinked or opted-out users", async () => {
    await seedUserAndAlert(null);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const message = fakeMessage({ alertId: "alert-1" });
    await botWorker.queue(
      fakeBatch([message]),
      { ...env, TELEGRAM_BOT_TOKEN: "bot-token" } as unknown as typeof env,
      createExecutionContext(),
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    await seedUserAndAlert("12345", 0);
    const optedOut = fakeMessage({ alertId: "alert-1" });
    await botWorker.queue(
      fakeBatch([optedOut]),
      { ...env, TELEGRAM_BOT_TOKEN: "bot-token" } as unknown as typeof env,
      createExecutionContext(),
    );
    expect(optedOut.ack).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
