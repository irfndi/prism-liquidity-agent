import { Effect } from "effect";
import { Hono } from "hono";
import { readJsonObjectBody } from "../../shared/http";
import type { ApiHonoEnv } from "../env";
import {
  MAX_JSON_BODY_BYTES,
  causeMessage,
  isBotAuthorized,
  linkTelegramStartHandler,
  logAudit,
  rateLimitHit,
  registerHandler,
  registerTelegramHandler,
} from "../lib/core";

const LINK_CONFIRM_RATE_LIMIT_PER_HOUR = 10;
const LINK_CODE_MAX_ATTEMPTS = 5;

export function registerAuthRoutes(app: Hono<ApiHonoEnv>): void {
  app.get("/health", async (c) => {
    return c.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.post("/v1/register", async (c) => {
    const { DB } = c.env;
    const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
    const parsed = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;

    const rateKey = `rate_limit:register:${clientIp}`;
    const withinLimit = await Effect.runPromise(rateLimitHit(DB, rateKey, 5));
    if (!withinLimit) {
      return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
    }

    const rawTelegramId = body.telegram_id;
    const hasTelegramId =
      rawTelegramId !== undefined && rawTelegramId !== null && rawTelegramId !== "";
    let telegramId: string | undefined;
    if (hasTelegramId) {
      if (!(await isBotAuthorized(c.env, c.req.header("X-Bot-Api-Secret")))) {
        return c.json({ error: "Unauthorized" }, 401);
      }
      if (typeof rawTelegramId !== "string" || !/^\d+$/.test(rawTelegramId)) {
        return c.json({ error: "Invalid telegram_id format. Must be numeric." }, 400);
      }
      telegramId = rawTelegramId;
    }

    const registration = Effect.gen(function* () {
      const result = yield* registerHandler(DB);
      if (telegramId !== undefined) {
        yield* Effect.tryPromise(() =>
          DB.prepare("UPDATE users SET telegram_id = ? WHERE id = ?")
            .bind(telegramId, result.userId)
            .run(),
        );
      }
      yield* logAudit(DB, result.userId, "register", { tier: "free" });
      return c.json({ user_id: result.userId, api_key: result.apiKey, tier: "free" });
    });

    return Effect.runPromise(
      registration.pipe(
        Effect.catch(() => Effect.succeed(c.json({ error: "Registration failed" }, 500))),
      ),
    );
  });

  app.post("/v1/login", async (c) => {
    const user = c.get("user");
    return c.json(user);
  });

  app.get("/v1/whoami", async (c) => {
    const user = c.get("user");
    return c.json(user);
  });

  app.post("/v1/link-telegram/start", async (c) => {
    const { DB } = c.env;
    const user = c.get("user");
    return Effect.runPromise(
      linkTelegramStartHandler(DB, user.id).pipe(
        Effect.match({
          onFailure: () => c.json({ error: "Unauthorized" }, 401),
          onSuccess: (result) => c.json(result),
        }),
      ),
    );
  });

  app.post("/v1/link-telegram/confirm", async (c) => {
    const { DB } = c.env;
    const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
    const parsed = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    const code = body.code;
    const telegramId = body.telegram_id;

    if (
      typeof code !== "string" ||
      code.length === 0 ||
      code.length > 128 ||
      typeof telegramId !== "string" ||
      telegramId.length === 0
    ) {
      return c.json({ error: "Code and telegram_id required" }, 400);
    }
    if (!/^\d+$/.test(telegramId)) {
      return c.json({ error: "Invalid telegram_id format. Must be numeric." }, 400);
    }

    const rateKey = `rate_limit:link_confirm:${clientIp}`;
    const withinLimit = await Effect.runPromise(
      rateLimitHit(DB, rateKey, LINK_CONFIRM_RATE_LIMIT_PER_HOUR),
    );
    if (!withinLimit) {
      return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
    }

    const linking = Effect.gen(function* () {
      const codeRow = yield* Effect.tryPromise(() =>
        DB.prepare(
          `SELECT user_id, expires_at, used_at, attempts
           FROM telegram_link_codes
           WHERE code = ?`,
        )
          .bind(code)
          .first(),
      );
      if (!codeRow) return c.json({ error: "Invalid code" }, 400);
      const attempts = typeof codeRow.attempts === "number" ? codeRow.attempts : 0;
      if (attempts >= LINK_CODE_MAX_ATTEMPTS) {
        return c.json({ error: "Too many attempts for this code" }, 429);
      }
      yield* Effect.tryPromise(() =>
        DB.prepare("UPDATE telegram_link_codes SET attempts = attempts + 1 WHERE code = ?")
          .bind(code)
          .run(),
      );
      if (codeRow.used_at) return c.json({ error: "Code already used" }, 400);
      const expiresAt = typeof codeRow.expires_at === "number" ? codeRow.expires_at : 0;
      if (expiresAt <= Math.floor(Date.now() / 1000)) {
        return c.json({ error: "Code expired" }, 400);
      }
      const userId = typeof codeRow.user_id === "string" ? codeRow.user_id : null;
      if (!userId) return c.json({ error: "Linking failed" }, 500);

      const linkBatch = yield* Effect.tryPromise(() =>
        DB.batch([
          DB.prepare(
            `UPDATE telegram_link_codes
             SET used_at = CURRENT_TIMESTAMP
             WHERE code = ? AND used_at IS NULL`,
          ).bind(code),
          DB.prepare("UPDATE users SET telegram_id = ? WHERE id = ?").bind(telegramId, userId),
        ]),
      );
      const [claimResult, linkResult] = linkBatch;
      if (!claimResult?.success || claimResult.meta.changes === 0) {
        return c.json({ error: "Code already used" }, 400);
      }
      if (!linkResult?.success || linkResult.meta.changes === 0) {
        return c.json({ error: "Linking failed" }, 500);
      }
      yield* logAudit(DB, userId, "telegram_link", { telegram_id: telegramId });
      return c.json({ success: true, user_id: userId });
    });

    return Effect.runPromise(
      linking.pipe(Effect.catch(() => Effect.succeed(c.json({ error: "Linking failed" }, 500)))),
    );
  });

  app.post("/v1/whoami-telegram", async (c) => {
    const { DB } = c.env;
    const parsed = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    const telegramId = body.telegram_id;
    if (typeof telegramId !== "string" || telegramId.length === 0) {
      return c.json({ error: "telegram_id required" }, 400);
    }
    if (!/^\d+$/.test(telegramId)) {
      return c.json({ error: "Invalid telegram_id format. Must be numeric." }, 400);
    }
    return Effect.runPromise(
      Effect.tryPromise(() =>
        DB.prepare("SELECT id, tier, telegram_id, created_at FROM users WHERE telegram_id = ?")
          .bind(telegramId)
          .first(),
      ).pipe(
        Effect.match({
          onFailure: () => c.json({ error: "Failed to fetch user" }, 500),
          onSuccess: (result) =>
            result
              ? c.json({
                  user_id: result.id,
                  tier: result.tier,
                  telegram_id: result.telegram_id,
                  created_at: result.created_at,
                })
              : c.json({ error: "User not found" }, 404),
        }),
      ),
    );
  });

  app.post("/v1/register-telegram", async (c) => {
    const { DB } = c.env;
    const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
    const parsed = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    const telegramId = body.telegram_id;
    const firstName = body.first_name;
    if (typeof telegramId !== "string" || telegramId.length === 0) {
      return c.json({ error: "telegram_id required" }, 400);
    }
    if (firstName !== undefined && typeof firstName !== "string") {
      return c.json({ error: "first_name must be a string" }, 400);
    }
    const rateKey = `rate_limit:register_telegram:${clientIp}`;
    const withinLimit = await Effect.runPromise(rateLimitHit(DB, rateKey, 5));
    if (!withinLimit) {
      return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
    }
    const registration = Effect.gen(function* () {
      const result = yield* registerTelegramHandler(DB, telegramId, firstName ?? "");
      yield* logAudit(DB, result.user_id, "register", { tier: "free", source: "telegram" });
      return c.json({ user_id: result.user_id, api_key: result.api_key, tier: "free" });
    });
    return Effect.runPromise(
      registration.pipe(
        Effect.match({
          onFailure: (cause) => {
            const message = causeMessage(cause);
            if (message.includes("already registered")) {
              return c.json({ error: message }, 409);
            }
            if (message.includes("Invalid telegram_id format")) {
              return c.json({ error: message }, 400);
            }
            return c.json({ error: "Registration failed" }, 500);
          },
          onSuccess: (response) => response,
        }),
      ),
    );
  });
}
