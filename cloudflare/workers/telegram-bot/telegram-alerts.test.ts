import { describe, it, expect, beforeEach, beforeAll, vi } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker from "./index";

const WEBHOOK_SECRET = "test-secret";
const BOT_API_SECRET = "test-bot-api-secret";
const testEnv = {
  ...env,
  TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  BOT_API_SECRET,
} as unknown as typeof env;

interface TestMessage {
  message_id: number;
  from: { id: number; is_bot: boolean; first_name: string };
  chat: { id: number; type: "private" | "group" | "supergroup" | "channel" };
  text?: string;
  date: number;
}

function postWebhook(
  update: { update_id: number; message?: TestMessage },
  options: { secret?: string } = {},
): Request {
  return new Request("https://example.com/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": options.secret ?? WEBHOOK_SECRET,
    },
    body: JSON.stringify(update),
  });
}

function privateMessage(updateId: number, text: string, firstName = "Test") {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: 12345, is_bot: false, first_name: firstName },
      chat: { id: 12345, type: "private" as const },
      text,
      date: Date.now(),
    },
  };
}

function groupMessage(updateId: number, text: string) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: 12345, is_bot: false, first_name: "Test" },
      chat: { id: -100999, type: "supergroup" as const },
      text,
      date: Date.now(),
    },
  };
}

/** Extracts the JSON body of the nth mocked fetch call. */
function sentJson(
  fetchSpy: ReturnType<typeof vi.spyOn>,
  callIndex: number,
): Record<string, unknown> {
  const init = fetchSpy.mock.calls[callIndex]?.[1] as { body?: string } | undefined;
  return JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
}

describe("Telegram alert delivery", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("/alerts command", () => {
    it("turns alerts on via the API and confirms", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(
          new Response(JSON.stringify({ ok: true, success: true }), { status: 200 }),
        );

      const response = await worker.fetch(
        postWebhook(privateMessage(500, "/alerts on")),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);

      // First call: preferences update to the API with the shared secret.
      const [apiUrl, apiInit] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(String(apiUrl)).toContain("/v1/alerts/preferences");
      const headers = new Headers(apiInit.headers);
      expect(headers.get("X-Bot-Api-Secret")).toBe(BOT_API_SECRET);
      const prefBody = JSON.parse(String(apiInit.body)) as Record<string, unknown>;
      expect(prefBody.telegram_id).toBe("12345");
      expect(prefBody.enabled).toBe(true);

      // Second call: confirmation message to Telegram.
      const sent = sentJson(fetchSpy, 1);
      expect(String(sent.text)).toMatch(/alerts enabled/i);
    });

    it("turns alerts off via the API and confirms", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(
          new Response(JSON.stringify({ ok: true, success: true }), { status: 200 }),
        );

      const response = await worker.fetch(
        postWebhook(privateMessage(501, "/alerts off")),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);

      const prefBody = sentJson(fetchSpy, 0);
      expect(prefBody.enabled).toBe(false);
      const sent = sentJson(fetchSpy, 1);
      expect(String(sent.text)).toMatch(/alerts disabled/i);
    });

    it("replies with usage when the argument is missing or invalid", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

      const response = await worker.fetch(
        postWebhook(privateMessage(502, "/alerts")),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);

      // Only one call: the usage reply. No API preferences call.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const sent = sentJson(fetchSpy, 0);
      expect(String(sent.text)).toMatch(/usage/i);
    });

    it("refuses /alerts in a group chat", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

      const response = await worker.fetch(
        postWebhook(groupMessage(503, "/alerts off")),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);

      // Exactly one call: the private-chat refusal. No preferences update.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const sent = sentJson(fetchSpy, 0);
      expect(String(sent.text)).toMatch(/private chat/i);
    });

    it("reports an error when the API rejects the preference update", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
        if (String(url).includes("/v1/alerts/preferences")) {
          return Promise.resolve(
            new Response(JSON.stringify({ error: "User not found" }), { status: 404 }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      });

      const response = await worker.fetch(
        postWebhook(privateMessage(504, "/alerts on")),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      const sent = sentJson(fetchSpy, 1);
      expect(String(sent.text)).toMatch(/could not update/i);
    });
  });

  // Claim lifecycle over the `alerts` state machine: pending = no claim and no
  // delivered_at, claimed = claim_token + claimed_at, delivered = delivered_at.
  describe("POST /internal/flush-alerts — claim state machine", () => {
    function postFlush(): Request {
      return new Request("https://example.com/internal/flush-alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bot-Api-Secret": BOT_API_SECRET },
        body: "{}",
      });
    }

    async function seedAlert(id: string): Promise<void> {
      await env.DB.prepare("INSERT INTO users (id, telegram_id) VALUES (?, ?)")
        .bind("user-claim", "12345")
        .run()
        .catch(() => {});
      await env.DB.prepare(
        `INSERT INTO alerts (id, user_id, type, severity, message) VALUES (?, ?, ?, ?, ?)`,
      )
        .bind(id, "user-claim", "position_out_of_range", "critical", "Claim state alert")
        .run();
    }

    async function readRow(id: string) {
      return await env.DB.prepare(
        "SELECT claim_token, delivered_at, claimed_at, delivery_attempts FROM alerts WHERE id = ?",
      )
        .bind(id)
        .first<{
          claim_token: string | null;
          delivered_at: string | null;
          claimed_at: number | null;
          delivery_attempts: number;
        }>();
    }

    beforeAll(async () => {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS users (
           id TEXT PRIMARY KEY,
           telegram_id TEXT,
           tier TEXT NOT NULL DEFAULT 'free',
           alerts_enabled INTEGER NOT NULL DEFAULT 1,
           created_at DATETIME DEFAULT CURRENT_TIMESTAMP
         )`,
      ).run();
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS alerts (
           id TEXT PRIMARY KEY,
           user_id TEXT NOT NULL,
           type TEXT NOT NULL,
           pool_address TEXT,
           severity TEXT NOT NULL,
           message TEXT NOT NULL,
           data TEXT,
           delivered_at DATETIME,
           claim_token TEXT,
           claimed_at INTEGER,
           delivery_attempts INTEGER NOT NULL DEFAULT 0,
           created_at DATETIME DEFAULT CURRENT_TIMESTAMP
         )`,
      ).run();
      // A shared D1 may predate migration 0017 from an earlier file run.
      for (const statement of [
        "ALTER TABLE alerts ADD COLUMN claim_token TEXT",
        "ALTER TABLE alerts ADD COLUMN claimed_at INTEGER",
      ]) {
        await env.DB.prepare(statement)
          .run()
          .catch(() => {});
      }
    });

    beforeEach(async () => {
      vi.restoreAllMocks();
      await env.DB.prepare("DELETE FROM alerts").run();
      await env.DB.prepare("DELETE FROM users").run();
    });

    it("never delivers the same row from two concurrent flushes", async () => {
      await seedAlert("alert-race");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

      const [first, second] = await Promise.all([
        worker.fetch(postFlush(), testEnv, createExecutionContext()),
        worker.fetch(postFlush(), testEnv, createExecutionContext()),
      ]);
      const bodies = [
        (await first.json()) as { delivered: number },
        (await second.json()) as { delivered: number },
      ];

      expect((bodies[0]?.delivered ?? 0) + (bodies[1]?.delivered ?? 0)).toBe(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const row = await readRow("alert-race");
      expect(row?.delivered_at).not.toBeNull();
    });

    it("never re-claims an already delivered row", async () => {
      await seedAlert("alert-done");
      await env.DB.prepare("UPDATE alerts SET delivered_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind("alert-done")
        .run();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));

      const response = await worker.fetch(postFlush(), testEnv, createExecutionContext());
      expect(await response.json()).toMatchObject({ checked: 0, delivered: 0 });
      expect(fetchSpy).not.toHaveBeenCalled();

      const row = await readRow("alert-done");
      expect(row?.claim_token).toBeNull();
      expect(row?.delivery_attempts).toBe(0);
    });
  });
});
