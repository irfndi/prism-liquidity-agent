import { describe, it, expect, beforeEach, vi } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import worker from "./index";

const WEBHOOK_SECRET = "test-webhook-secret";
const BOT_API_SECRET = "test-bot-api-secret";
const testEnv = {
  ...env,
  TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  BOT_API_SECRET,
} as unknown as typeof env;

function webhookRequest(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request("https://example.com/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
      ...headers,
    },
    ...(body === null ? {} : { body }),
  });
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

function startUpdate(text = "/start") {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      from: { id: 12345, is_bot: false, first_name: "Test" },
      chat: { id: 12345, type: "private" as const },
      text,
      date: Date.now(),
    },
  };
}

describe("Telegram bot hardening", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("bounded request bodies", () => {
    it("rejects an oversized Content-Length header with 413", async () => {
      const request = webhookRequest(null, {
        "Content-Length": String(256 * 1024 + 1),
      });
      expect(request.headers.get("Content-Length")).toBe(String(256 * 1024 + 1));

      const response = await worker.fetch(request, testEnv, createExecutionContext());
      expect(response.status).toBe(413);
    });

    it("rejects an oversized streamed payload with 413", async () => {
      const request = webhookRequest(streamRequestBody(256 * 1024 + 2048));
      const response = await worker.fetch(request, testEnv, createExecutionContext());
      expect(response.status).toBe(413);
    });

    it("rejects malformed JSON and invalid update shapes with 400", async () => {
      const malformed = await worker.fetch(
        webhookRequest("{not-json"),
        testEnv,
        createExecutionContext(),
      );
      expect(malformed.status).toBe(400);

      const invalidShape = await worker.fetch(
        webhookRequest(JSON.stringify({ not_an_update: true })),
        testEnv,
        createExecutionContext(),
      );
      expect(invalidShape.status).toBe(400);
    });

    it("rejects an oversized deliver-alert payload with 413", async () => {
      const request = new Request("https://example.com/internal/deliver-alert", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bot-Api-Secret": BOT_API_SECRET,
        },
        body: streamRequestBody(64 * 1024 + 2048),
      });
      const response = await worker.fetch(request, testEnv, createExecutionContext());
      expect(response.status).toBe(413);
    });
  });

  describe("structured logging and redaction", () => {
    it("logs fetch errors as structured JSON with URLs and tokens redacted", async () => {
      const leakyError = new Error(
        "request to https://api.telegram.org/bot123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi/sendMessage failed",
      );
      vi.spyOn(globalThis, "fetch").mockRejectedValue(leakyError);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await worker.fetch(
        webhookRequest(JSON.stringify(startUpdate("/start"))),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      expect(errorSpy).toHaveBeenCalled();

      const logged = errorSpy.mock.calls
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n");
      expect(logged).not.toContain("https://");
      expect(logged).not.toContain("123456789:");
      expect(logged).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi");

      const structuredEntries = errorSpy.mock.calls
        .map((call) => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((entry): entry is Record<string, unknown> => entry !== null);
      expect(structuredEntries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: "Telegram sendMessage failed",
            error: expect.stringContaining("[redacted-url]"),
          }),
        ]),
      );
    });

    it("logs non-ok Telegram responses as structured JSON without raw bodies or URLs", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("secret-body https://api.telegram.org/bot123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ/sendMessage", {
          status: 500,
          statusText: "Internal Server Error",
        }),
      );
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await worker.fetch(
        webhookRequest(JSON.stringify(startUpdate("/start"))),
        testEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);

      const entry = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(entry.message).toBe("Telegram sendMessage failed");
      expect(entry.status).toBe(500);
      expect(String(entry.body)).toContain("[redacted-url]");
      expect(String(entry.body)).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    });
  });
});
