import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import { Effect } from "effect";
import worker, { rateLimitHit, timingSafeEqual, type Env } from "./index";
import { applyMigration } from "./migration-helper";
import { sanitizeErrorForLog } from "../shared/security";
import { buildRequest, clearRegisterRateLimit, setupCommonSchema } from "./test-utils";

const ADMIN_KEY = "test-admin-hardening-key";
const BOT_SECRET = "test-bot-hardening-secret";
const testEnv = env as unknown as Env;
const adminEnv = {
  ...env,
  ADMIN_API_KEY: ADMIN_KEY,
  BOT_API_SECRET: BOT_SECRET,
} as unknown as Env;
const VALID_ADDRESS = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const MAX_JSON_BODY_BYTES = 64 * 1024;

let apiKey = "";

function authedRequest(
  method: string,
  path: string,
  body?: unknown,
  token: string = apiKey,
): Request {
  return buildRequest(method, path, body, { Authorization: `Bearer ${token}` });
}

function adminRequest(method: string, path: string, body?: unknown): Request {
  return buildRequest(method, path, body, { Authorization: `Bearer ${ADMIN_KEY}` });
}

function streamRequestBody(totalBytes: number): ReadableStream<Uint8Array> {
  const chunk = new TextEncoder().encode("a".repeat(1024));
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const remaining = totalBytes - sent;
      const piece = chunk.slice(0, Math.min(chunk.byteLength, remaining));
      controller.enqueue(piece);
      sent += piece.byteLength;
    },
  });
}

describe("API worker hardening", () => {
  beforeAll(async () => {
    await setupCommonSchema(env.DB);
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        details TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS audit_event_summary (
        user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        event_key TEXT NOT NULL,
        details TEXT,
        first_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        occurrence_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (user_id, action, event_key)
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS wallets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        pubkey TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS error_logs (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        agent_id TEXT,
        error_type TEXT NOT NULL,
        message TEXT NOT NULL,
        stack_trace TEXT,
        prism_version TEXT NOT NULL,
        platform TEXT,
        severity TEXT DEFAULT 'error',
        is_recoverable INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`,
    ).run();
    await applyMigration(env.DB, "0015_telemetry_summaries.sql");
    await clearRegisterRateLimit(env.CACHE);

    const response = await worker.fetch(
      buildRequest("POST", "/v1/register", {}),
      testEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { api_key: string };
    apiKey = body.api_key;
  });

  beforeEach(async () => {
    await env.CACHE.delete("fee_wallet_address");
    await env.CACHE.delete("platform_fee_rate");
  });

  describe("request body limits", () => {
    it("rejects an oversized Content-Length header with 413", async () => {
      const request = new Request("https://example.com/v1/issue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "Content-Length": String(MAX_JSON_BODY_BYTES + 1),
        },
      });
      expect(request.headers.get("Content-Length")).toBe(String(MAX_JSON_BODY_BYTES + 1));

      const response = await worker.fetch(request, testEnv, createExecutionContext());
      expect(response.status).toBe(413);
      const body = (await response.json()) as { error: string };
      expect(body.error).toMatch(/payload too large/i);
    });

    it("rejects an oversized streamed payload without Content-Length with 413", async () => {
      const request = new Request("https://example.com/v1/issue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: streamRequestBody(MAX_JSON_BODY_BYTES + 2048),
      });

      const response = await worker.fetch(request, testEnv, createExecutionContext());
      expect(response.status).toBe(413);
    });

    it("returns 400 for malformed JSON and non-object payloads instead of 500", async () => {
      const malformed = new Request("https://example.com/v1/issue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: "{not-json",
      });
      const malformedResponse = await worker.fetch(
        malformed,
        testEnv,
        createExecutionContext(),
      );
      expect(malformedResponse.status).toBe(400);

      const primitive = new Request("https://example.com/v1/issue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify("just-a-string"),
      });
      expect(
        (await worker.fetch(primitive, testEnv, createExecutionContext())).status,
      ).toBe(400);

      const array = new Request("https://example.com/v1/issue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify([]),
      });
      expect((await worker.fetch(array, testEnv, createExecutionContext())).status).toBe(400);
    });
  });

  describe("error telemetry payload validation", () => {
    it("rejects a non-array reports field with 400", async () => {
      const response = await worker.fetch(
        authedRequest("POST", "/v1/errors/batch", { reports: "not-an-array" }),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(400);
    });

    it("rejects malformed report items with 400, never a TypeError 500", async () => {
      const response = await worker.fetch(
        authedRequest("POST", "/v1/errors/batch", {
          reports: [null, 42, "string-report", { id: 123, message: {} }, []],
        }),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as {
        error: string;
        rejected: Array<{ id: string; error: string }>;
      };
      expect(body.error).toContain("No valid reports");
      expect(body.rejected).toHaveLength(5);
      expect(body.rejected.every((entry) => typeof entry.error === "string")).toBe(true);
    });

    it("accepts valid reports while rejecting malformed siblings in a mixed batch", async () => {
      const response = await worker.fetch(
        authedRequest("POST", "/v1/errors/batch", {
          reports: [
            {
              id: "hardening-mixed-valid",
              agentId: "hardening",
              errorType: "TypeA",
              message: "valid message",
              prismVersion: "1.0.0",
            },
            null,
            { id: "hardening-bad", agentId: "hardening", errorType: "TypeB", message: 123 },
          ],
        }),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        inserted: number;
        rejected: Array<{ id: string; error: string }>;
      };
      expect(body.inserted).toBe(1);
      expect(body.rejected).toHaveLength(2);
    });

    it("rejects non-string required fields on /v1/errors/report with 400", async () => {
      const response = await worker.fetch(
        authedRequest("POST", "/v1/errors/report", {
          id: "hardening-bad-report",
          agentId: "hardening",
          errorType: "TypeA",
          message: 123,
          prismVersion: "1.0.0",
        }),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(400);
    });
  });

  describe("/v1/fee-wallet and platformFeeRate hardening", () => {
    it("rejects base58-shaped strings that do not decode to 32 bytes", async () => {
      for (const invalid of ["1".repeat(44), "0".repeat(44), " ".repeat(32), "z".repeat(44)]) {
        const response = await worker.fetch(
          adminRequest("PUT", "/v1/fee-wallet", { address: invalid }),
          adminEnv,
          createExecutionContext(),
        );
        expect(response.status).toBe(400);
        const body = (await response.json()) as { error: string };
        expect(body.error).toMatch(/invalid solana/i);
      }

      const stored = await env.CACHE.get("fee_wallet_address");
      expect(stored).toBeNull();
    });

    it("rejects invalid platformFeeRate strings and absurd >10% rates", async () => {
      const invalidRates: unknown[] = [
        "not-a-number",
        "0.5",
        "1e-1",
        "-0.01",
        0.5,
        1,
        -0.01,
        Number.POSITIVE_INFINITY,
        null,
        {},
      ];
      for (const platformFeeRate of invalidRates) {
        const response = await worker.fetch(
          adminRequest("PUT", "/v1/fee-wallet", {
            address: VALID_ADDRESS,
            platformFeeRate,
          }),
          adminEnv,
          createExecutionContext(),
        );
        expect(response.status).toBe(400);
      }
      expect(await env.CACHE.get("fee_wallet_address")).toBeNull();
      expect(await env.CACHE.get("platform_fee_rate")).toBeNull();
    });

    it("accepts a valid address and conservative platformFeeRate and serves it in /v1/config", async () => {
      const response = await worker.fetch(
        adminRequest("PUT", "/v1/fee-wallet", {
          address: VALID_ADDRESS,
          platformFeeRate: "0.05",
        }),
        adminEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        address: VALID_ADDRESS,
        updated: true,
        platformFeeRate: 0.05,
      });
      expect(await env.CACHE.get("platform_fee_rate")).toBe("0.05");

      const configResponse = await worker.fetch(
        authedRequest("GET", "/v1/config"),
        testEnv,
        createExecutionContext(),
      );
      expect(configResponse.status).toBe(200);
      const config = (await configResponse.json()) as {
        platformFeeRate: number;
        feeWalletAddress: string | null;
      };
      expect(config.platformFeeRate).toBe(0.05);
      expect(config.feeWalletAddress).toBe(VALID_ADDRESS);
    });

    it("validates wallet pubkeys as 32-byte base58 keys too", async () => {
      const response = await worker.fetch(
        authedRequest("POST", "/v1/wallet", { pubkey: "1".repeat(44) }),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(400);

      const validResponse = await worker.fetch(
        authedRequest("POST", "/v1/wallet", { pubkey: VALID_ADDRESS }),
        testEnv,
        createExecutionContext(),
      );
      expect(validResponse.status).toBe(200);
    });
  });

  describe("authentication policy", () => {
    it("fails closed for unclassified /v1 routes unless a valid API key is present", async () => {
      const unauthResponse = await worker.fetch(
        buildRequest("GET", "/v1/not-a-registered-route"),
        testEnv,
        createExecutionContext(),
      );
      expect(unauthResponse.status).toBe(401);
      const unauthBody = (await unauthResponse.json()) as { error: string };
      expect(unauthBody.error).toContain("API key required");

      const authedResponse = await worker.fetch(
        authedRequest("GET", "/v1/not-a-registered-route"),
        testEnv,
        createExecutionContext(),
      );
      expect(authedResponse.status).toBe(404);
    });

    it("does not let a user API key reach admin or bot-secret routes", async () => {
      const adminResponse = await worker.fetch(
        authedRequest("GET", "/v1/audit"),
        testEnv,
        createExecutionContext(),
      );
      expect(adminResponse.status).toBe(401);

      const botResponse = await worker.fetch(
        authedRequest("POST", "/v1/whoami-telegram", { telegram_id: "12345" }),
        testEnv,
        createExecutionContext(),
      );
      expect(botResponse.status).toBe(401);
    });
  });

  describe("timingSafeEqual helper", () => {
    it("compares arbitrary-length strings over fixed-size digests", async () => {
      await expect(timingSafeEqual("same-secret", "same-secret")).resolves.toBe(true);
      await expect(timingSafeEqual("same-secret", "same-secreT")).resolves.toBe(false);
      await expect(timingSafeEqual("short", "much-longer-secret")).resolves.toBe(false);
      await expect(timingSafeEqual("", "")).resolves.toBe(true);
      const longSecret = "a".repeat(10_000);
      await expect(timingSafeEqual(longSecret, longSecret)).resolves.toBe(true);
      await expect(timingSafeEqual(longSecret, `${"a".repeat(9_999)}b`)).resolves.toBe(false);
    });

    it("passes 32-byte SHA-256 digests to crypto.subtle.timingSafeEqual", async () => {
      const digestLengths: number[] = [];
      const original = crypto.subtle.timingSafeEqual.bind(crypto.subtle);
      const spy = vi.spyOn(crypto.subtle, "timingSafeEqual").mockImplementation((a, b) => {
        digestLengths.push(
          new Uint8Array(a as ArrayBuffer).byteLength,
          new Uint8Array(b as ArrayBuffer).byteLength,
        );
        return original(a, b);
      });
      try {
        await expect(timingSafeEqual("short", "a-much-longer-secret")).resolves.toBe(false);
        await expect(timingSafeEqual("ok", "ok")).resolves.toBe(true);
      } finally {
        spy.mockRestore();
      }
      expect(digestLengths).toEqual([32, 32, 32, 32]);
    });
  });

  describe("log sanitization", () => {
    it("redacts URLs, bot tokens, bearer tokens, and API keys", () => {
      const sanitized = sanitizeErrorForLog(
        new Error(
          "fetch failed for https://api.telegram.org/bot123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi/sendMessage?token=secret Bearer abc.def sk-prism-abcdef123456",
        ),
      );
      expect(sanitized).not.toContain("https://");
      expect(sanitized).not.toContain("123456789:");
      expect(sanitized).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
      expect(sanitized).not.toContain("Bearer abc.def");
      expect(sanitized).not.toContain("sk-prism-abcdef123456");
      expect(sanitized).toContain("[redacted-url]");
      expect(sanitized).toContain("[redacted-token]");
    });
  });

  describe("rateLimitHit without runtime DDL", () => {
    it("uses only the atomic counter query and does not recreate a missing table", async () => {
      const key = "rate_limit:hardening:no-ddl";
      await expect(Effect.runPromise(rateLimitHit(env.DB, key, 2))).resolves.toBe(true);
      await expect(Effect.runPromise(rateLimitHit(env.DB, key, 2))).resolves.toBe(true);
      await expect(Effect.runPromise(rateLimitHit(env.DB, key, 2))).resolves.toBe(false);

      await env.DB.prepare("DROP TABLE rate_limits").run();
      try {
        await expect(Effect.runPromise(rateLimitHit(env.DB, key, 2))).rejects.toBeTruthy();
        const row = await env.DB.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rate_limits'",
        ).first<{ name: string }>();
        expect(row).toBeNull();
      } finally {
        await env.DB.prepare(
          `CREATE TABLE IF NOT EXISTS rate_limits (
            key TEXT PRIMARY KEY,
            count INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          )`,
        ).run();
      }
    });
  });
});
