import { Effect } from "effect";
import { timingSafeEqual } from "../../shared/security";
import type { AuthenticatedUser, Env } from "../env";

export const MAX_JSON_BODY_BYTES = 64 * 1024;
export const MAX_ERROR_BATCH_BODY_BYTES = 1024 * 1024;
export const MAX_FLEET_BODY_BYTES = 256 * 1024;

export function causeMessage(cause: unknown): string {
  if (typeof cause === "object" && cause !== null) {
    if ("error" in cause) return causeMessage((cause as { error: unknown }).error);
    if ("cause" in cause) return causeMessage((cause as { cause: unknown }).cause);
  }
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

export async function isBotAuthorized(
  env: Env,
  headerSecret: string | undefined,
): Promise<boolean> {
  if (!env.BOT_API_SECRET || !headerSecret) return false;
  return timingSafeEqual(headerSecret, env.BOT_API_SECRET);
}

export async function isAdminAuthorized(env: Env, token: string | undefined): Promise<boolean> {
  if (!env.ADMIN_API_KEY || !token) return false;
  return timingSafeEqual(token, env.ADMIN_API_KEY);
}

export const generateId = (): string => {
  const randomBytes = new Uint8Array(8);
  crypto.getRandomValues(randomBytes);
  return `${Date.now()}-${Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")}`;
};

export const generateApiKey = (): string => {
  const randomBytes = new Uint8Array(20);
  crypto.getRandomValues(randomBytes);
  return `sk-prism-${Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")}`;
};

export const cacheGet = (cache: KVNamespace, key: string) =>
  Effect.tryPromise(() => cache.get(key));

export const cachePut = (
  cache: KVNamespace,
  key: string,
  value: string,
  options?: KVNamespacePutOptions,
) => Effect.tryPromise(() => cache.put(key, value, options));

export const rateLimitHit = (
  db: D1Database,
  key: string,
  max: number,
): Effect.Effect<boolean, unknown> =>
  Effect.tryPromise(async () => {
    const { results } = await db
      .prepare(
        `INSERT INTO rate_limits (key, count, updated_at) VALUES (?, 1, unixepoch())
         ON CONFLICT (key) DO UPDATE SET
           count = CASE
             WHEN updated_at < unixepoch() - 3600 THEN 1
             ELSE count + 1
           END,
           updated_at = CASE
             WHEN updated_at < unixepoch() - 3600 THEN unixepoch()
             WHEN count < ? THEN unixepoch()
             ELSE updated_at
           END
         RETURNING count`,
      )
      .bind(key, max)
      .all<{ count: number }>();
    const count = results[0]?.count ?? 1;
    return count <= max;
  });

export const hashKey = (key: string): Effect.Effect<string, unknown> =>
  Effect.tryPromise(() => {
    const encoder = new TextEncoder();
    const data = encoder.encode(key);
    return crypto.subtle.digest("SHA-256", data);
  }).pipe(
    Effect.map((hashBuffer) => {
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
    }),
  );

export interface WaitUntilContext {
  waitUntil(promise: Promise<unknown>): void;
}

const LAST_USED_UPDATE_INTERVAL_MS = 60_000;

function scheduleLastUsedAtUpdate(
  db: D1Database,
  keyHash: string,
  ctx: WaitUntilContext | undefined,
): void {
  if (!ctx) return;
  const update = db
    .prepare(
      `UPDATE api_keys
       SET last_used_at = CURRENT_TIMESTAMP
       WHERE key_hash = ?
         AND (last_used_at IS NULL OR last_used_at < datetime('now', ?))`,
    )
    .bind(keyHash, `-${Math.floor(LAST_USED_UPDATE_INTERVAL_MS / 1000)} seconds`)
    .run()
    .catch((cause: unknown) => {
      console.error(
        JSON.stringify({
          message: "Failed to update api_keys.last_used_at",
          error: causeMessage(cause),
        }),
      );
    });
  ctx.waitUntil(update);
}

export function authenticateUser(
  db: D1Database,
  apiKey: string | undefined,
  ctx?: WaitUntilContext,
): Effect.Effect<AuthenticatedUser | null, never> {
  if (!apiKey) return Effect.succeed(null);
  return Effect.gen(function* () {
    const keyHash = yield* hashKey(apiKey);
    const result = yield* Effect.tryPromise(() =>
      db
        .prepare(
          `SELECT u.id, u.tier, u.telegram_id, u.created_at, ak.last_used_at
           FROM users u
           JOIN api_keys ak ON u.id = ak.user_id
           WHERE ak.key_hash = ?`,
        )
        .bind(keyHash)
        .first(),
    );
    if (!result || typeof result !== "object") return null;
    const row = result as {
      id?: unknown;
      tier?: unknown;
      telegram_id?: unknown;
      created_at?: unknown;
      last_used_at?: unknown;
    };
    if (typeof row.id !== "string") return null;
    const lastUsedMs =
      typeof row.last_used_at === "string"
        ? Date.parse(`${row.last_used_at.replace(" ", "T")}Z`)
        : Number.NaN;
    if (!Number.isFinite(lastUsedMs) || Date.now() - lastUsedMs >= LAST_USED_UPDATE_INTERVAL_MS) {
      scheduleLastUsedAtUpdate(db, keyHash, ctx);
    }
    return {
      id: row.id,
      tier: typeof row.tier === "string" ? row.tier : "free",
      telegram_id: typeof row.telegram_id === "string" ? row.telegram_id : null,
      created_at: typeof row.created_at === "string" ? row.created_at : null,
    };
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

export function executionCtxOf(c: unknown): WaitUntilContext | undefined {
  try {
    return (c as { executionCtx?: WaitUntilContext }).executionCtx;
  } catch {
    return undefined;
  }
}

export const AUDIT_ACTIONS = new Set(["register", "telegram_link", "wallet_sync"]);

export function logAudit(
  db: D1Database,
  userId: string,
  action: string,
  details?: Record<string, unknown>,
): Effect.Effect<void, never> {
  if (!AUDIT_ACTIONS.has(action)) return Effect.void;
  return Effect.gen(function* () {
    const detailsJson = details ? JSON.stringify(details) : null;
    const eventKey = (yield* hashKey(`${action}:${detailsJson ?? ""}`)).slice(0, 32);
    const summaryWrite = Effect.tryPromise(() =>
      db
        .prepare(
          `INSERT INTO audit_event_summary
            (user_id, action, event_key, details, first_seen_at, last_seen_at, occurrence_count)
           VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)
           ON CONFLICT(user_id, action, event_key) DO UPDATE SET
             details = excluded.details,
             last_seen_at = CURRENT_TIMESTAMP,
             occurrence_count = audit_event_summary.occurrence_count + 1`,
        )
        .bind(userId, action, eventKey, detailsJson)
        .run(),
    ).pipe(
      Effect.catch((summaryError: unknown) =>
        Effect.tryPromise(() =>
          db
            .prepare("INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)")
            .bind(userId, action, detailsJson)
            .run(),
        ).pipe(
          Effect.catch((fallbackError: unknown) =>
            Effect.sync(() =>
              console.error(
                JSON.stringify({
                  message: "Failed to log audit entry",
                  error: causeMessage(summaryError),
                  fallbackError: causeMessage(fallbackError),
                }),
              ),
            ),
          ),
          Effect.asVoid,
        ),
      ),
      Effect.asVoid,
    );
    yield* summaryWrite;
  }).pipe(Effect.catch(() => Effect.void));
}

export function createFreeSubscription(db: D1Database, userId: string): Effect.Effect<void, never> {
  return Effect.tryPromise(() =>
    db
      .prepare(
        "INSERT INTO subscriptions (id, user_id, tier, period_start, period_end) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(
        generateId(),
        userId,
        "free",
        new Date().toISOString(),
        new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      )
      .run(),
  ).pipe(
    Effect.catch((err) =>
      Effect.sync(() =>
        console.error(
          JSON.stringify({
            message: "Failed to create free subscription",
            userId,
            error: causeMessage(err),
          }),
        ),
      ),
    ),
    Effect.asVoid,
  );
}

export const registerHandler = (db: D1Database, telegramId?: string) =>
  Effect.gen(function* () {
    const userId = generateId();
    const apiKey = generateApiKey();
    const keyHash = yield* hashKey(apiKey);
    const subscriptionId = generateId();
    const periodStart = new Date();
    const periodEnd = new Date(periodStart.getTime() + 30 * 24 * 60 * 60 * 1000);
    const userInsert =
      telegramId === undefined
        ? db.prepare("INSERT INTO users (id, tier) VALUES (?, ?)").bind(userId, "free")
        : db
            .prepare("INSERT INTO users (id, tier, telegram_id) VALUES (?, ?, ?)")
            .bind(userId, "free", telegramId);
    yield* Effect.tryPromise(() =>
      db.batch([
        userInsert,
        db.prepare("INSERT INTO api_keys (key_hash, user_id) VALUES (?, ?)").bind(keyHash, userId),
        db
          .prepare(
            "INSERT INTO subscriptions (id, user_id, tier, period_start, period_end) VALUES (?, ?, ?, ?, ?)",
          )
          .bind(subscriptionId, userId, "free", periodStart.toISOString(), periodEnd.toISOString()),
      ]),
    );

    return { userId, apiKey };
  });

export const registerTelegramHandler = (db: D1Database, telegramId: string, firstName: string) =>
  Effect.gen(function* () {
    if (!/^\d+$/.test(telegramId)) {
      return yield* Effect.fail(new Error("Invalid telegram_id format. Must be numeric."));
    }

    const existing = yield* Effect.tryPromise(() =>
      db
        .prepare("SELECT id, tier, telegram_id FROM users WHERE telegram_id = ?")
        .bind(telegramId)
        .first(),
    );

    if (existing) {
      return yield* Effect.fail(new Error("Telegram account already registered"));
    }

    const userId = generateId();
    const apiKey = generateApiKey();
    const keyHash = yield* hashKey(apiKey);

    yield* Effect.tryPromise(() =>
      db
        .prepare("INSERT INTO users (id, tier, telegram_id) VALUES (?, ?, ?)")
        .bind(userId, "free", telegramId)
        .run(),
    );

    yield* Effect.tryPromise(() =>
      db
        .prepare("INSERT INTO api_keys (key_hash, user_id) VALUES (?, ?)")
        .bind(keyHash, userId)
        .run(),
    );

    yield* createFreeSubscription(db, userId);

    return { user_id: userId, api_key: apiKey, first_name: firstName };
  });

export const linkTelegramStartHandler = (db: D1Database, userId: string) =>
  Effect.gen(function* () {
    const randomBytes = new Uint8Array(8);
    crypto.getRandomValues(randomBytes);
    const code = `LINK-${Array.from(randomBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()}`;
    const expiresAtEpoch = Math.floor(Date.now() / 1000) + 10 * 60;

    yield* Effect.tryPromise(() =>
      db.batch([
        db
          .prepare(
            `UPDATE telegram_link_codes
             SET used_at = CURRENT_TIMESTAMP
             WHERE user_id = ? AND used_at IS NULL`,
          )
          .bind(userId),
        db
          .prepare("INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)")
          .bind(code, userId, expiresAtEpoch),
      ]),
    );

    return { code, expiresAt: new Date(expiresAtEpoch * 1000).toISOString() };
  });
