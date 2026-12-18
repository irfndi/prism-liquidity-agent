import { Effect, Layer, Context } from "effect";
import { Hono } from "hono";
import { isRecord, readJsonObjectBody } from "../shared/http";
import { isValidSolanaPublicKey, timingSafeEqual } from "../shared/security";

export { timingSafeEqual };

// Environment bindings interface (matches alchemy.run.ts for the API worker).
export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  TELEMETRY_ARCHIVE?: R2Bucket;
  ENVIRONMENT?: string;
  FEE_WALLET_ADDRESS?: string;
  ADMIN_API_KEY?: string;
  // Shared secret the Telegram bot worker presents as X-Bot-Api-Secret for
  // telegram_id-keyed endpoints. Unset means those endpoints fail closed.
  BOT_API_SECRET?: string;
}

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_ERROR_BATCH_BODY_BYTES = 1024 * 1024;
const MAX_PLATFORM_FEE_RATE = 0.1;

// Telegram-bot shared-secret check. Fails closed: an unset server secret
// rejects everything, and comparison is constant-time over fixed-size digests.
async function isBotAuthorized(env: Env, headerSecret: string | undefined): Promise<boolean> {
  if (!env.BOT_API_SECRET || !headerSecret) return false;
  return timingSafeEqual(headerSecret, env.BOT_API_SECRET);
}

// Admin bearer-token check. Fails closed when ADMIN_API_KEY is unset.
async function isAdminAuthorized(env: Env, token: string | undefined): Promise<boolean> {
  if (!env.ADMIN_API_KEY || !token) return false;
  return timingSafeEqual(token, env.ADMIN_API_KEY);
}

const MAX_ERROR_MESSAGE_LENGTH = 4096;
const MAX_ERROR_TYPE_LENGTH = 128;
const MAX_STACK_TRACE_LENGTH = 8192;

const VALID_INSTALL_EVENTS = new Set(["install", "setup", "dev_start", "register"]);
const AUDIT_ACTIONS = new Set(["register", "telegram_link", "wallet_sync"]);

function causeMessage(cause: unknown): string {
  if (typeof cause === "object" && cause !== null) {
    if ("error" in cause) return causeMessage((cause as { error: unknown }).error);
    if ("cause" in cause) return causeMessage((cause as { cause: unknown }).cause);
  }
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

// Services
class DbService extends Context.Service<DbService, { readonly db: D1Database }>()("DbService") {}

class CacheService extends Context.Service<
  CacheService,
  { readonly cache: KVNamespace }
>()("CacheService") {}

// Service implementations
const DbLive = (db: D1Database) => Layer.succeed(DbService, { db });

const CacheLive = (cache: KVNamespace) => Layer.succeed(CacheService, { cache });

// Helper to generate IDs
const generateId = () => {
  const randomBytes = new Uint8Array(8);
  crypto.getRandomValues(randomBytes);
  return `${Date.now()}-${Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")}`;
};

// API keys are bearer credentials: 20 CSPRNG bytes (~160 bits), no timestamp
// component, so they cannot be predicted from registration time.
const generateApiKey = () => {
  const randomBytes = new Uint8Array(20);
  crypto.getRandomValues(randomBytes);
  return `sk-prism-${Array.from(randomBytes)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")}`;
};

const cacheGet = (cache: KVNamespace, key: string) => Effect.tryPromise(() => cache.get(key));

const cachePut = (
  cache: KVNamespace,
  key: string,
  value: string,
  options?: KVNamespacePutOptions,
) => Effect.tryPromise(() => cache.put(key, value, options));

// Atomic per-key rate-limit counter on D1. KV's get→check→put is a TOCTOU
// race under concurrency; this increments in one statement and returns the
// post-increment count, so a burst cannot all pass the check. Returns true
// when the request is within the limit (count <= max), false when exceeded.
// The one-hour window is anchored at the last ACCEPTED request: accepted
// increments refresh updated_at, rejected increments leave it untouched, so
// hammering rejected requests cannot slide the window forward. Counts reset
// one hour after the last accepted increment. The table is owned by migration
// 0016 — the hot path issues only the counter statement, never DDL.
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

// Helper to hash API keys
const hashKey = (key: string): Effect.Effect<string, unknown> =>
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

interface NormalizedErrorReport {
  readonly id: string;
  readonly agentId: string;
  readonly errorType: string;
  readonly message: string;
  readonly prismVersion: string;
  readonly stackTrace: string | null;
  readonly platform: string | null;
  readonly severity: string;
  readonly isRecoverable: number;
  readonly fingerprint: string;
}

class TelemetryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelemetryValidationError";
  }
}

function normalizeErrorReport(
  report: unknown,
  batchVersion?: string,
): Effect.Effect<NormalizedErrorReport, Error> {
  return Effect.gen(function* () {
    if (!isRecord(report)) {
      return yield* Effect.fail(
        new TelemetryValidationError("Each report must be a JSON object"),
      );
    }
    const rawErrorType = report.errorType ?? report.category;
    const rawPrismVersion = report.prismVersion ?? batchVersion ?? "unknown";
    if (
      typeof report.id !== "string" ||
      report.id.length === 0 ||
      typeof rawErrorType !== "string" ||
      rawErrorType.length === 0 ||
      typeof report.message !== "string" ||
      report.message.length === 0 ||
      typeof rawPrismVersion !== "string" ||
      rawPrismVersion.length === 0
    ) {
      return yield* Effect.fail(
        new TelemetryValidationError("Each report requires id, message, and error type/version"),
      );
    }
    if (report.message.length > MAX_ERROR_MESSAGE_LENGTH) {
      return yield* Effect.fail(
        new TelemetryValidationError(`message exceeds ${MAX_ERROR_MESSAGE_LENGTH} characters`),
      );
    }
    if (rawErrorType.length > MAX_ERROR_TYPE_LENGTH) {
      return yield* Effect.fail(
        new TelemetryValidationError(`error type exceeds ${MAX_ERROR_TYPE_LENGTH} characters`),
      );
    }

    const rawAgentId = report.agentId;
    if (rawAgentId !== undefined && typeof rawAgentId !== "string") {
      return yield* Effect.fail(new TelemetryValidationError("agentId must be a string"));
    }
    const rawPlatform = report.platform;
    if (rawPlatform !== undefined && rawPlatform !== null && typeof rawPlatform !== "string") {
      return yield* Effect.fail(new TelemetryValidationError("platform must be a string"));
    }
    const rawSeverity = report.severity;
    if (rawSeverity !== undefined && typeof rawSeverity !== "string") {
      return yield* Effect.fail(new TelemetryValidationError("severity must be a string"));
    }
    const rawIsRecoverable = report.isRecoverable;
    if (
      rawIsRecoverable !== undefined &&
      typeof rawIsRecoverable !== "number" &&
      typeof rawIsRecoverable !== "boolean"
    ) {
      return yield* Effect.fail(
        new TelemetryValidationError("isRecoverable must be a number or boolean"),
      );
    }

    const rawStack = report.stackTrace ?? report.stack ?? null;
    if (rawStack !== null && typeof rawStack !== "string") {
      return yield* Effect.fail(new TelemetryValidationError("stackTrace must be a string"));
    }

    const errorType = rawErrorType;
    const message = report.message;
    const prismVersion = rawPrismVersion;
    const fingerprint = yield* hashKey(`${errorType}:${message.trim().toLowerCase()}`).pipe(
      Effect.mapError(() => new Error("Unable to fingerprint error report")),
    );
    return {
      id: report.id,
      agentId: rawAgentId ?? "engine",
      errorType,
      message,
      prismVersion,
      stackTrace: rawStack === null ? null : rawStack.slice(0, MAX_STACK_TRACE_LENGTH),
      platform: rawPlatform ?? null,
      severity: rawSeverity ?? "error",
      isRecoverable: rawIsRecoverable ? 1 : 0,
      fingerprint,
    };
  });
}

function archiveErrorReports(
  archive: R2Bucket | undefined,
  userId: string,
  reports: ReadonlyArray<NormalizedErrorReport>,
): Effect.Effect<number, never> {
  if (!archive) return Effect.succeed(0);
  const uniqueReports = [
    ...new Map(reports.map((report) => [report.fingerprint, report])).values(),
  ];
  return Effect.forEach(
    uniqueReports,
    (report) => {
      const key = `telemetry/errors/${userId}/${report.fingerprint}.json`;
      return Effect.tryPromise({
        try: () =>
          archive.put(key, JSON.stringify({ ...report, archivedAt: new Date().toISOString() }), {
            httpMetadata: { contentType: "application/json" },
          }),
        catch: (cause) => cause,
      }).pipe(
        Effect.map(() => 1),
        Effect.catch((cause) => {
          console.error(
            JSON.stringify({
              message: "Failed to archive error summary",
              key,
              error: causeMessage(cause),
            }),
          );
          return Effect.succeed(0);
        }),
        Effect.timeout("5 seconds"),
        Effect.catch(() => Effect.succeed(0)),
      );
    },
    { concurrency: 4 },
  ).pipe(
    Effect.map((results) => results.reduce((sum, count) => sum + count, 0)),
    Effect.catch(() => Effect.succeed(0)),
  );
}
function upsertErrorReports(
  db: D1Database,
  archive: R2Bucket | undefined,
  userId: string,
  reports: ReadonlyArray<NormalizedErrorReport>,
): Effect.Effect<
  { readonly inserted: number; readonly duplicates: number; readonly archived: number },
  unknown
> {
  const STATEMENTS_PER_REPORT = 3;
  // Receipts exist only to deduplicate the client retry window; older rows can
  // never be re-sent by a retrying client, so prune them opportunistically on
  // every report write to keep the table bounded (the received_at index exists
  // for exactly this cleanup).
  const RECEIPT_RETENTION_DAYS = 7;
  return Effect.gen(function* () {
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `DELETE FROM error_report_receipts
           WHERE received_at < datetime('now', ?)`,
        )
        .bind(`-${RECEIPT_RETENTION_DAYS} days`),
    ];
    for (const report of reports) {
      // Server-derived row id scoped to the user so a client-supplied report id
      // can never collide across users on the error_logs primary key. The id
      // is a hash of the full userId + fingerprint so two users sharing a
      // truncated id prefix cannot collide. The client report id is preserved
      // in last_report_id and the receipts row.
      const rowId = `err-${(yield* hashKey(`${userId}:${report.fingerprint}`)).slice(0, 64)}`;
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO error_report_receipts (user_id, report_id)
             VALUES (?, ?)`,
          )
          .bind(userId, report.id),
        db
          .prepare(
            `INSERT INTO error_logs
              (id, user_id, agent_id, error_type, message, stack_trace, prism_version, platform, severity, is_recoverable, fingerprint, first_seen_at, last_seen_at, occurrence_count, last_report_id)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1, ?
             WHERE EXISTS (
               SELECT 1 FROM error_report_receipts
               WHERE user_id = ? AND report_id = ? AND summary_applied = 0
             )
             ORDER BY true
             ON CONFLICT(user_id, fingerprint) DO UPDATE SET
               agent_id = excluded.agent_id,
               error_type = excluded.error_type,
               message = excluded.message,
               stack_trace = excluded.stack_trace,
               prism_version = excluded.prism_version,
               platform = excluded.platform,
               severity = excluded.severity,
               is_recoverable = excluded.is_recoverable,
               last_seen_at = CURRENT_TIMESTAMP,
               occurrence_count = error_logs.occurrence_count + 1,
               last_report_id = excluded.last_report_id
             WHERE EXISTS (
               SELECT 1 FROM error_report_receipts
               WHERE user_id = ? AND report_id = ? AND summary_applied = 0
             )`,
          )
          .bind(
            rowId,
            userId,
            report.agentId,
            report.errorType,
            report.message,
            report.stackTrace,
            report.prismVersion,
            report.platform,
            report.severity,
            report.isRecoverable,
            report.fingerprint,
            report.id,
            userId,
            report.id,
            userId,
            report.id,
          ),
        db
          .prepare(
            `UPDATE error_report_receipts
             SET summary_applied = 1
             WHERE user_id = ? AND report_id = ? AND summary_applied = 0`,
          )
          .bind(userId, report.id),
      );
    }
    const results = yield* Effect.tryPromise(() => db.batch(statements));
    const appliedReports = reports.filter((_report, index) => {
      const changes = results[1 + index * STATEMENTS_PER_REPORT]?.meta.changes;
      return typeof changes === "number" && changes > 0;
    });
    const inserted = appliedReports.length;
    const archived = yield* archiveErrorReports(archive, userId, appliedReports);
    return { inserted, duplicates: reports.length - inserted, archived };
  });
}

// Helper to generate referral codes. Referral codes can grant bonuses, so use
// a CSPRNG (not Math.random) to prevent prediction/forgery.
function generateReferralCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const randBytes = new Uint8Array(8);
  crypto.getRandomValues(randBytes);
  let code = "";
  for (let i = 0; i < 8; i++) {
    const byte = randBytes[i];
    if (byte !== undefined) code += chars[byte % chars.length];
  }
  return code;
}

// Audit logging helper
function logAudit(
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

// Helper to create a free subscription (used by both registration paths)
function createFreeSubscription(db: D1Database, userId: string): Effect.Effect<void, never> {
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

// Tier configuration - must match engine/revenue.ts
const TIERS: Record<string, { platformFeeRate: number }> = {
  free: { platformFeeRate: 0 },
  pro: { platformFeeRate: 0.05 },
  fund: { platformFeeRate: 0.1 },
};

// Register handler
const registerHandler = (db: D1Database) =>
  Effect.gen(function* () {
    const userId = generateId();
    const apiKey = generateApiKey();
    const keyHash = yield* hashKey(apiKey);

    yield* Effect.tryPromise(() =>
      db.prepare("INSERT INTO users (id, tier) VALUES (?, ?)").bind(userId, "free").run(),
    );

    yield* Effect.tryPromise(() =>
      db
        .prepare("INSERT INTO api_keys (key_hash, user_id) VALUES (?, ?)")
        .bind(keyHash, userId)
        .run(),
    );

    yield* createFreeSubscription(db, userId);

    return { userId, apiKey };
  });

interface AuthenticatedUser {
  readonly id: string;
  readonly tier: string;
  readonly telegram_id: string | null;
  readonly created_at: string | null;
}

const LAST_USED_UPDATE_INTERVAL_MS = 60_000;

interface WaitUntilContext {
  waitUntil(promise: Promise<unknown>): void;
}

// last_used_at is telemetry, not auth: schedule it after the response so
// authenticated reads never block on a D1 write. The SQL clause also skips
// rows touched within the last minute, bounding write amplification.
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

function authenticateUser(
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

// Link Telegram start handler. Codes carry 64 bits of CSPRNG entropy and a
// unixepoch expiry; requesting a new code burns the user's outstanding ones.
const linkTelegramStartHandler = (db: D1Database, userId: string) =>
  Effect.gen(function* () {
    const randomBytes = new Uint8Array(8);
    crypto.getRandomValues(randomBytes);
    const code = `LINK-${Array.from(randomBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()}`;
    const expiresAtEpoch = Math.floor(Date.now() / 1000) + 10 * 60; // 10 minutes

    // Invalidate-then-create must be atomic: a failed second statement would
    // otherwise leave the user with no valid link code. D1 batch is a single
    // transaction.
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

    // expiresAt stays an ISO string in the API response — the CLI parses it
    // with new Date() to display the remaining time.
    return { code, expiresAt: new Date(expiresAtEpoch * 1000).toISOString() };
  });

// Health check
const healthHandler = () => Effect.succeed({ status: "ok", timestamp: new Date().toISOString() });

// Register via Telegram (called by the Telegram bot)
const registerTelegramHandler = (db: D1Database, telegramId: string, firstName: string) =>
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

// Agent status (called by the Telegram bot). Query KV for the latest engine
// status reported by the live agent runtime. Returns the stored status when
// fresh (within the KV TTL, approximately 2× the scan interval); falls back
// to not_running when no recent heartbeat exists or when KV is unavailable.
const AGENT_STATUS_CACHE_TTL_SEC = 30 * 60; // 30 minutes

const agentStatusHandler = (db: D1Database, cache: KVNamespace, telegramId: string) =>
  Effect.gen(function* () {
    const result = yield* Effect.tryPromise(() =>
      db.prepare("SELECT id FROM users WHERE telegram_id = ?").bind(telegramId).first(),
    );

    if (!result) {
      return yield* Effect.fail(new Error("User not found"));
    }

    const userId = typeof result.id === "string" ? result.id : null;
    if (!userId) {
      return { status: "not_running", positions: 0, pnl: 0 };
    }

    // Try KV first for the latest engine heartbeat.
    const cached = yield* Effect.tryPromise(() => cache.get(`agent_status:${userId}`)).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );

    if (cached) {
      try {
        const parsed = JSON.parse(cached) as {
          status: string;
          positions: number;
          pnl: number;
          reportedAt: number;
        };
        return {
          status: parsed.status,
          positions: parsed.positions,
          pnl: parsed.pnl,
        };
      } catch {
        // Malformed JSON — fall through to not_running.
      }
    }

    return { status: "not_running", positions: 0, pnl: 0 };
  });

// Engine status report (called by the engine itself via its API key).
// Stores the engine's live state in KV so the Telegram bot can query it.
const agentStatusReportHandler = (userId: string, cache: KVNamespace) => ({
  userId,
  storeStatus: (status: string, positions: number, pnl: number) =>
    Effect.tryPromise(() =>
      cache.put(
        `agent_status:${userId}`,
        JSON.stringify({ status, positions, pnl, reportedAt: Date.now() }),
        { expirationTtl: AGENT_STATUS_CACHE_TTL_SEC },
      ),
    ).pipe(
      Effect.catch((err) =>
        Effect.sync(() =>
          console.error(
            JSON.stringify({
              message: "agent-status KV write failed",
              userId,
              error: causeMessage(err),
            }),
          ),
        ),
      ),
    ),
});

// Main app
const app = new Hono<{
  Bindings: Env;
  Variables: { apiKey: string; user: AuthenticatedUser };
}>();

// Explicit authentication policy for /v1 routes. Anything not listed here
// falls through to the fail-closed API-key gate below, so a new route cannot
// accidentally skip authentication.
const PUBLIC_V1_ROUTES = new Set([
  "POST /v1/register",
  "POST /v1/link-telegram/confirm",
  "GET /v1/fee-wallet",
  "POST /v1/installs/ping",
]);
const BOT_AUTH_V1_ROUTES = new Set([
  "POST /v1/whoami-telegram",
  "POST /v1/register-telegram",
  "POST /v1/agent-status",
  "POST /v1/alerts/preferences",
]);
const ADMIN_AUTH_V1_ROUTES = new Set([
  "GET /v1/feedback",
  "GET /v1/audit",
  "GET /v1/errors/stats",
  "PUT /v1/fee-wallet",
  "GET /v1/revenue",
]);

app.use("/v1/*", async (c, next) => {
  const authHeader = c.req.header("Authorization");
  const match = authHeader?.match(/^Bearer\s+(.+)$/);
  const token = match?.[1];
  if (token) {
    c.set("apiKey", token);
  }

  const routeKey = `${c.req.method.toUpperCase()} ${c.req.path}`;
  if (PUBLIC_V1_ROUTES.has(routeKey)) {
    await next();
    return;
  }
  if (BOT_AUTH_V1_ROUTES.has(routeKey)) {
    if (!(await isBotAuthorized(c.env, c.req.header("X-Bot-Api-Secret")))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
    return;
  }
  if (ADMIN_AUTH_V1_ROUTES.has(routeKey)) {
    if (!(await isAdminAuthorized(c.env, token))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
    return;
  }

  // Default: require a valid API key.
  if (!token) {
    return c.json({ error: "API key required" }, 401);
  }
  let ctx: WaitUntilContext | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  const user = await Effect.runPromise(authenticateUser(c.env.DB, token, ctx));
  if (!user) {
    return c.json(
      { error: routeKey === "POST /v1/login" ? "Invalid API key" : "Unauthorized" },
      401,
    );
  }
  c.set("user", user);
  await next();
});

// Routes
app.get("/health", async (c) => {
  const result = await Effect.runPromise(healthHandler());
  return c.json(result);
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

  // Binding a telegram_id to a fresh account is a bot-only flow — without the
  // shared secret anyone could squat arbitrary Telegram identities. Verify the
  // secret AND telegram_id format BEFORE creating the account so a bad request
  // leaves no orphaned user.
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

const LINK_CONFIRM_RATE_LIMIT_PER_HOUR = 10;
const LINK_CODE_MAX_ATTEMPTS = 5;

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

  // Brute-force defense: every attempt counts against the per-IP budget,
  // not just successful ones, so guessing codes is capped at 10/hour.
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

    // 5-strike burn: a code that absorbs too many confirm attempts is dead.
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

    // Atomic link: claim the code AND bind the telegram_id in ONE D1 batch
    // (a single transaction). Claim-then-link used to be separate statements;
    // a transient D1 failure between them burnt the code without linking the
    // account, stranding the user with a dead code (observed in production:
    // the bot's second confirm hit 500 mid-link and the code was unusable).
    // In one batch, a failure rolls BOTH statements back and the code stays
    // usable; a lost claim race (concurrent confirm) surfaces as "already used".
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

  // Same 5/hour/IP rate limit as /v1/register.
  const rateKey = `rate_limit:register_telegram:${clientIp}`;
  const withinLimit = await Effect.runPromise(rateLimitHit(DB, rateKey, 5));
  if (!withinLimit) {
    return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  const registration = Effect.gen(function* () {
    const result = yield* registerTelegramHandler(DB, telegramId, firstName ?? "");
    yield* logAudit(DB, result.user_id, "register", { tier: "free", source: "telegram" });
    return c.json({
      user_id: result.user_id,
      api_key: result.api_key,
      tier: "free",
    });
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

app.post("/v1/agent-status", async (c) => {
  const { DB, CACHE } = c.env;
  const parsed = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
  const body = parsed.body;
  const telegramId = body.telegram_id;

  if (typeof telegramId !== "string" || telegramId.length === 0) {
    return c.json({ error: "telegram_id required" }, 400);
  }

  return Effect.runPromise(
    agentStatusHandler(DB, CACHE, telegramId).pipe(
      Effect.match({
        onFailure: (cause) => {
          const message = causeMessage(cause);
          return message.includes("not found")
            ? c.json({ error: "User not found" }, 404)
            : c.json({ error: "Status unavailable" }, 500);
        },
        onSuccess: (result) => c.json(result),
      }),
    ),
  );
});

// Engine status report endpoint — called periodically by the running engine to
// report its live state (running, positions, P&L). Authenticated via Bearer
// API key. Stored in KV with a 30-minute TTL; the bot-facing /v1/agent-status
// endpoint reads it to serve the Telegram /status command.
app.post("/v1/agent-status/report", async (c) => {
  const { CACHE } = c.env;
  const user = c.get("user");
  const parsed = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
  const body = parsed.body;

  const status = body.status;
  if (status !== "running" && status !== "stopped") {
    return c.json({ error: "status must be 'running' or 'stopped'" }, 400);
  }
  const rawPositions = body.positions;
  if (
    typeof rawPositions !== "number" ||
    !Number.isFinite(rawPositions) ||
    rawPositions < 0
  ) {
    return c.json({ error: "positions must be a non-negative number" }, 400);
  }
  const positions = Math.floor(rawPositions);
  const rawPnl = body.pnl;
  if (typeof rawPnl !== "number" || !Number.isFinite(rawPnl)) {
    return c.json({ error: "pnl must be a finite number" }, 400);
  }
  const pnl = rawPnl;

  return Effect.runPromise(
    Effect.gen(function* () {
      yield* agentStatusReportHandler(user.id, CACHE).storeStatus(status, positions, pnl);
      return c.json({ ok: true });
    }),
  );
});

const VALID_FEEDBACK_CATEGORIES = new Set(["friction", "suggestion", "observation", "praise"]);
const VALID_FEEDBACK_SEVERITIES = new Set(["low", "medium", "high"]);

interface FeedbackContextPayload {
  prismVersion?: string;
  platform?: string;
  installMethod?: string;
  runtime?: string;
}

function parseFeedbackContext(
  value: unknown,
): { readonly ok: true; readonly context: FeedbackContextPayload } | { readonly ok: false } {
  if (value === undefined || value === null) return { ok: true, context: {} };
  if (!isRecord(value)) return { ok: false };
  const context: FeedbackContextPayload = {};
  const fields = ["prismVersion", "platform", "installMethod", "runtime"] as const;
  for (const field of fields) {
    const entry = value[field];
    if (entry === undefined) continue;
    if (typeof entry !== "string") return { ok: false };
    context[field] = entry;
  }
  return { ok: true, context };
}

interface FeedbackStoreInput {
  id: string;
  userId: string;
  agentId: string;
  category: string;
  severity: string;
  summary: string;
  details?: string | undefined;
  relatedFiles?: string[] | undefined;
  context: FeedbackContextPayload;
  hash: string;
  reportedAt: number;
}

const storeFeedback = (
  db: D1Database,
  input: FeedbackStoreInput,
): Effect.Effect<{ id: string; duplicate: boolean }, unknown> =>
  Effect.gen(function* () {
    const existing = yield* Effect.tryPromise(() =>
      db
        .prepare(
          `SELECT id FROM feedback
           WHERE user_id = ? AND agent_id = ? AND hash = ?
           ORDER BY reported_at DESC LIMIT 1`,
        )
        .bind(input.userId, input.agentId, input.hash)
        .first(),
    );
    if (existing && typeof existing.id === "string") {
      return { id: existing.id, duplicate: true };
    }

    yield* Effect.tryPromise(() =>
      db
        .prepare(
          `INSERT INTO feedback (
            id, user_id, agent_id, category, severity, summary, details, related_files,
            context_json, prism_version, platform, install_method, runtime,
            hash, reported_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          input.id,
          input.userId,
          input.agentId,
          input.category,
          input.severity,
          input.summary,
          input.details ?? null,
          input.relatedFiles ? JSON.stringify(input.relatedFiles) : null,
          JSON.stringify(input.context),
          input.context.prismVersion ?? null,
          input.context.platform ?? null,
          input.context.installMethod ?? null,
          input.context.runtime ?? null,
          input.hash,
          input.reportedAt,
        )
        .run(),
    );

    return { id: input.id, duplicate: false };
  });

app.post("/v1/issue", async (c) => {
  const { DB } = c.env;
  const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
  const user = c.get("user");
  const parsedBody = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;
  const rawTitle = body.title;
  if (typeof rawTitle !== "string" || rawTitle.length === 0) {
    return c.json({ error: "Title required" }, 400);
  }
  const rawDetails = body.body;
  if (rawDetails !== undefined && typeof rawDetails !== "string") {
    return c.json({ error: "body must be a string" }, 400);
  }
  const rawAgentId = body.agentId;
  if (rawAgentId !== undefined && typeof rawAgentId !== "string") {
    return c.json({ error: "agentId must be a string" }, 400);
  }
  const parsedContext = parseFeedbackContext(body.context);
  if (!parsedContext.ok) {
    return c.json({ error: "context must be an object of strings" }, 400);
  }
  const title = rawTitle;

  const withinLimit = await Effect.runPromise(
    rateLimitHit(DB, `rate_limit:feedback:${clientIp}`, 10),
  );
  if (!withinLimit) return c.json({ error: "Rate limit exceeded. Try again later." }, 429);

  const issue = Effect.gen(function* () {
    const details = rawDetails ?? "";
    const hash = (yield* hashKey(`issue:${title}:${details}`)).slice(0, 16);
    const result = yield* storeFeedback(DB, {
      id: generateId(),
      userId: user.id,
      agentId: rawAgentId ?? "cli",
      category: "friction",
      severity: "high",
      summary: title,
      details,
      context: parsedContext.context,
      hash,
      reportedAt: Date.now(),
    });
    return c.json(result);
  });

  return Effect.runPromise(
    issue.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to store issue" }, 500))),
    ),
  );
});

app.post("/v1/feedback", async (c) => {
  const { DB } = c.env;
  const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
  const user = c.get("user");
  const parsedBody = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;

  const rawId = body.id;
  if (typeof rawId !== "string" || rawId.length === 0) {
    return c.json({ error: "id is required" }, 400);
  }
  const rawAgentId = body.agentId;
  if (typeof rawAgentId !== "string" || rawAgentId.length === 0) {
    return c.json({ error: "agentId is required" }, 400);
  }
  const rawCategory = body.category;
  if (typeof rawCategory !== "string" || !VALID_FEEDBACK_CATEGORIES.has(rawCategory)) {
    return c.json(
      { error: "category must be one of: friction, suggestion, observation, praise" },
      400,
    );
  }
  const rawSeverity = body.severity;
  if (typeof rawSeverity !== "string" || !VALID_FEEDBACK_SEVERITIES.has(rawSeverity)) {
    return c.json({ error: "severity must be one of: low, medium, high" }, 400);
  }
  const rawSummary = body.summary;
  if (typeof rawSummary !== "string" || rawSummary.length === 0) {
    return c.json({ error: "summary is required" }, 400);
  }
  const rawHash = body.hash;
  if (typeof rawHash !== "string" || rawHash.length === 0) {
    return c.json({ error: "hash is required" }, 400);
  }
  const rawDetails = body.details;
  if (rawDetails !== undefined && typeof rawDetails !== "string") {
    return c.json({ error: "details must be a string" }, 400);
  }
  const rawRelatedFiles = body.relatedFiles;
  let relatedFiles: string[] | undefined;
  if (rawRelatedFiles !== undefined) {
    if (
      !Array.isArray(rawRelatedFiles) ||
      !rawRelatedFiles.every((entry): entry is string => typeof entry === "string")
    ) {
      return c.json({ error: "relatedFiles must be an array of strings" }, 400);
    }
    relatedFiles = rawRelatedFiles;
  }
  const parsedContext = parseFeedbackContext(body.context);
  if (!parsedContext.ok) {
    return c.json({ error: "context must be an object of strings" }, 400);
  }
  const rawReportedAt = body.reportedAt;
  if (
    rawReportedAt !== undefined &&
    (typeof rawReportedAt !== "number" || !Number.isFinite(rawReportedAt))
  ) {
    return c.json({ error: "reportedAt must be a finite number" }, 400);
  }

  // The id is client-supplied and used as the PK in the shared feedback table.
  // Namespace it with the authenticated user so a client can never collide
  // with (or overwrite) another user's row while keeping per-user idempotency.
  const feedbackId = `${user.id}:${rawId}`;

  const withinLimit = await Effect.runPromise(
    rateLimitHit(DB, `rate_limit:feedback:${clientIp}`, 10),
  );
  if (!withinLimit) return c.json({ error: "Rate limit exceeded. Try again later." }, 429);

  const feedback = Effect.gen(function* () {
    const result = yield* storeFeedback(DB, {
      id: feedbackId,
      userId: user.id,
      agentId: rawAgentId,
      category: rawCategory,
      severity: rawSeverity,
      summary: rawSummary,
      details: rawDetails,
      relatedFiles,
      context: parsedContext.context,
      hash: rawHash,
      reportedAt: rawReportedAt ?? Date.now(),
    });

    return c.json(result);
  });

  return Effect.runPromise(
    feedback.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to store feedback" }, 500))),
    ),
  );
});

app.get("/v1/feedback", async (c) => {
  const { DB } = c.env;

  const category = c.req.query("category");
  const agentId = c.req.query("agentId");
  const rawLimit = c.req.query("limit");
  let limit = rawLimit ? Number.parseInt(rawLimit, 10) : 50;
  if (!Number.isFinite(limit) || limit < 1) limit = 50;
  if (limit > 200) limit = 200;

  const query = Effect.gen(function* () {
    let sql = "SELECT * FROM feedback WHERE 1=1";
    const params: (string | number)[] = [];

    if (category) {
      sql += " AND category = ?";
      params.push(category);
    }
    if (agentId) {
      sql += " AND agent_id = ?";
      params.push(agentId);
    }
    sql += " ORDER BY reported_at DESC LIMIT ?";
    params.push(limit);

    const result = yield* Effect.tryPromise(() =>
      DB.prepare(sql)
        .bind(...params)
        .all(),
    );
    return c.json({ feedback: result.results ?? [] });
  });

  return Effect.runPromise(
    query.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to fetch feedback" }, 500))),
    ),
  );
});

app.get("/v1/audit", async (c) => {
  const { DB } = c.env;

  const userId = c.req.query("userId");
  const action = c.req.query("action");
  const rawLimit = c.req.query("limit");
  let limit = rawLimit ? Number.parseInt(rawLimit, 10) : 100;
  if (!Number.isFinite(limit) || limit < 1) limit = 100;
  if (limit > 500) limit = 500;

  const query = Effect.gen(function* () {
    let sql = "SELECT * FROM audit_event_summary WHERE 1=1";
    const params: (string | number)[] = [];
    if (userId) {
      sql += " AND user_id = ?";
      params.push(userId);
    }
    if (action) {
      sql += " AND action = ?";
      params.push(action);
    }
    sql += " ORDER BY last_seen_at DESC LIMIT ?";
    params.push(limit);
    const result = yield* Effect.tryPromise(() =>
      DB.prepare(sql)
        .bind(...params)
        .all(),
    );
    return c.json({ events: result.results ?? [] });
  });

  return Effect.runPromise(
    query.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to fetch audit events" }, 500))),
    ),
  );
});

app.post("/v1/errors/report", async (c) => {
  const { DB } = c.env;
  const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
  const user = c.get("user");
  const parsedBody = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;

  const requiredFields = ["id", "agentId", "errorType", "message", "prismVersion"] as const;
  for (const field of requiredFields) {
    const value = body[field];
    if (typeof value !== "string" || value.length === 0) {
      return c.json(
        { error: "Missing required fields: id, agentId, errorType, message, prismVersion" },
        400,
      );
    }
  }
  if ((body.message as string).length > MAX_ERROR_MESSAGE_LENGTH) {
    return c.json({ error: `message exceeds ${MAX_ERROR_MESSAGE_LENGTH} characters` }, 400);
  }

  // Rate limit: 100 reports per IP per hour
  const withinLimit = await Effect.runPromise(
    rateLimitHit(DB, `rate_limit:error_report:${clientIp}`, 100),
  );
  if (!withinLimit) {
    return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  const report = normalizeErrorReport(body).pipe(
    Effect.flatMap((normalized) =>
      upsertErrorReports(DB, c.env.TELEMETRY_ARCHIVE, user.id, [normalized]).pipe(
        Effect.map((result) => c.json({ id: normalized.id, archived: result.archived > 0 })),
      ),
    ),
  );

  return Effect.runPromise(
    report.pipe(
      Effect.catch((cause) => {
        console.error(
          JSON.stringify({
            message: "Failed to store error report",
            error: causeMessage(cause),
          }),
        );
        return Effect.succeed(
          cause instanceof TelemetryValidationError
            ? c.json({ error: cause.message }, 400)
            : c.json({ error: "Failed to store error report" }, 500),
        );
      }),
    ),
  );
});

app.post("/v1/errors/batch", async (c) => {
  const { DB } = c.env;
  const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
  const user = c.get("user");
  const parsedBody = await readJsonObjectBody(c.req.raw, MAX_ERROR_BATCH_BODY_BYTES);
  if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;

  const rawVersion = body.version;
  if (rawVersion !== undefined && rawVersion !== null && typeof rawVersion !== "string") {
    return c.json({ error: "version must be a string" }, 400);
  }
  const batchVersion = typeof rawVersion === "string" ? rawVersion : undefined;

  const rawReports = body.reports;
  if (!Array.isArray(rawReports)) {
    return c.json({ error: "reports must be an array" }, 400);
  }
  const reports: unknown[] = rawReports;

  if (reports.length === 0) {
    return c.json({ error: "No reports provided" }, 400);
  }

  if (reports.length > 50) {
    return c.json({ error: "Batch size exceeds maximum of 50" }, 400);
  }

  // Rate limit: 50 batches per IP per hour
  const withinLimit = await Effect.runPromise(
    rateLimitHit(DB, `rate_limit:error_batch:${clientIp}`, 50),
  );
  if (!withinLimit) {
    return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  const batch = Effect.gen(function* () {
    const validReports: NormalizedErrorReport[] = [];
    const rejected: Array<{ id: string; error: string }> = [];
    for (const report of reports) {
      const rawId =
        isRecord(report) && typeof report.id === "string" ? report.id : "missing id";
      const outcome = yield* Effect.result(
        normalizeErrorReport(report, batchVersion).pipe(
          Effect.mapError(
            (error) => new TelemetryValidationError(`${error.message} (${rawId})`),
          ),
        ),
      );
      if (outcome._tag === "Failure") {
        rejected.push({ id: rawId, error: outcome.failure.message });
        continue;
      }
      validReports.push(outcome.success);
    }
    if (validReports.length === 0 && rejected.length > 0) {
      return c.json({ error: "No valid reports", rejected }, 400);
    }
    const result = yield* upsertErrorReports(DB, c.env.TELEMETRY_ARCHIVE, user.id, validReports);
    return c.json({ ...result, rejected });
  });

  return Effect.runPromise(
    batch.pipe(
      Effect.catch((cause) => {
        console.error(
          JSON.stringify({
            message: "Failed to store error batch",
            error: causeMessage(cause),
          }),
        );
        return Effect.succeed(
          cause instanceof TelemetryValidationError
            ? c.json({ error: cause.message }, 400)
            : c.json({ error: "Failed to store error reports" }, 500),
        );
      }),
    ),
  );
});

app.get("/v1/errors/stats", async (c) => {
  const { DB } = c.env;

  const stats = Effect.tryPromise(() =>
    DB.prepare(
      `SELECT error_type, SUM(occurrence_count) as count, COUNT(*) as signatures,
               MIN(first_seen_at) as first_seen_at, MAX(last_seen_at) as last_seen_at
        FROM error_logs
        WHERE first_seen_at >= datetime('now', '-1 day')
        GROUP BY error_type
       ORDER BY count DESC`,
    ).all(),
  ).pipe(
    Effect.map((result) => c.json({ stats: result.results ?? [] })),
    Effect.catch(() => Effect.succeed(c.json({ error: "Failed to fetch stats" }, 500))),
  );

  return Effect.runPromise(stats);
});

// ── Proactive Telegram alerts (Wave 5) ──────────────────────────────────────
// Engine POSTs alert events with its API key. Every alert is persisted
// (delivered_at NULL). Delivery is handled by the telegram-bot worker POLLING
// D1 via its /internal/flush-alerts endpoint, triggered by an external GitHub
// Actions cron: Cloudflare rejects API->bot worker->worker fetches over the
// same workers.dev zone (error 1042) and the alchemy beta has no scheduled-
// trigger support for workers. The API only stores; the cron marks delivered_at.

const VALID_ALERT_TYPES = new Set([
  "position_out_of_range",
  "range_warning",
  "exit_executed",
  "risk_rejection",
  "fee_milestone",
  "stablecoin_depeg",
  "liquidity_drain",
  "il_dominance",
]);
const VALID_ALERT_SEVERITIES = new Set(["info", "warning", "critical"]);
const MAX_ALERT_MESSAGE_LENGTH = 1000;
const MAX_ALERT_DATA_LENGTH = 4096;
const ALERT_RATE_LIMIT_PER_HOUR = 60;

app.post("/v1/alerts", async (c) => {
  const { DB } = c.env;
  const user = c.get("user");
  const parsedBody = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;

  const rawType = body.type;
  if (typeof rawType !== "string" || !VALID_ALERT_TYPES.has(rawType)) {
    return c.json(
      { error: `type must be one of: ${Array.from(VALID_ALERT_TYPES).join(", ")}` },
      400,
    );
  }
  const rawSeverity = body.severity;
  if (typeof rawSeverity !== "string" || !VALID_ALERT_SEVERITIES.has(rawSeverity)) {
    return c.json({ error: "severity must be one of: info, warning, critical" }, 400);
  }
  const rawMessage = body.message;
  if (typeof rawMessage !== "string" || rawMessage.length === 0) {
    return c.json({ error: "message is required" }, 400);
  }
  if (rawMessage.length > MAX_ALERT_MESSAGE_LENGTH) {
    return c.json({ error: `message exceeds ${MAX_ALERT_MESSAGE_LENGTH} characters` }, 400);
  }
  const rawPoolAddress = body.poolAddress;
  if (
    rawPoolAddress !== undefined &&
    (typeof rawPoolAddress !== "string" || rawPoolAddress.length > 64)
  ) {
    return c.json({ error: "poolAddress must be a string of at most 64 characters" }, 400);
  }
  let dataJson: string | null = null;
  if (body.data !== undefined && body.data !== null) {
    if (!isRecord(body.data)) {
      return c.json({ error: "data must be a JSON object" }, 400);
    }
    dataJson = JSON.stringify(body.data);
    if (dataJson.length > MAX_ALERT_DATA_LENGTH) {
      return c.json({ error: `data exceeds ${MAX_ALERT_DATA_LENGTH} characters` }, 400);
    }
  }

  // Per-user (not per-IP) cap: an engine bug must not spam a user's Telegram.
  const withinLimit = await Effect.runPromise(
    rateLimitHit(DB, `rate_limit:alerts:${user.id}`, ALERT_RATE_LIMIT_PER_HOUR),
  );
  if (!withinLimit) {
    return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  const alertType = rawType;
  const alertSeverity = rawSeverity;
  const alertMessage = rawMessage;
  const alertPoolAddress = typeof rawPoolAddress === "string" ? rawPoolAddress : null;

  const storeAlert = Effect.gen(function* () {
    const id = generateId();
    yield* Effect.tryPromise(() =>
      DB.prepare(
        `INSERT INTO alerts (id, user_id, type, pool_address, severity, message, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          id,
          user.id,
          alertType,
          alertPoolAddress,
          alertSeverity,
          alertMessage,
          dataJson,
        )
        .run(),
    );

    // Delivery happens via the bot's /internal/flush-alerts poll (GitHub
    // Actions cron), not here: Cloudflare rejects API->bot worker->worker
    // fetches over the same workers.dev zone (error 1042). delivered:false
    // until the cron marks delivered_at.
    return c.json({ id, delivered: false });
  });

  return Effect.runPromise(
    storeAlert.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to store alert" }, 500))),
    ),
  );
});

// Bot-authenticated preference toggle backing the `/alerts on|off` command.
app.post("/v1/alerts/preferences", async (c) => {
  const { DB } = c.env;
  const parsed = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
  const body = parsed.body;

  const telegramId = body.telegram_id;
  if (typeof telegramId !== "string" || !/^\d+$/.test(telegramId)) {
    return c.json({ error: "telegram_id required (numeric)" }, 400);
  }
  if (typeof body.enabled !== "boolean") {
    return c.json({ error: "enabled must be a boolean" }, 400);
  }
  const enabled = body.enabled;

  return Effect.runPromise(
    Effect.tryPromise(() =>
      DB.prepare("UPDATE users SET alerts_enabled = ? WHERE telegram_id = ?")
        .bind(enabled ? 1 : 0, telegramId)
        .run(),
    ).pipe(
      Effect.match({
        onFailure: () => c.json({ error: "Failed to update preferences" }, 500),
        onSuccess: (result) =>
          result.meta.changes === 0
            ? c.json({ error: "User not found" }, 404)
            : c.json({ success: true, alerts_enabled: enabled }),
      }),
    ),
  );
});

// ── Fee Wallet ───────────────────────────────────────────────────────────────

function parsePlatformFeeRate(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 && value <= MAX_PLATFORM_FEE_RATE ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^0(?:\.\d+)?$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_PLATFORM_FEE_RATE ? parsed : null;
  }
  return null;
}

const resolvePlatformFeeRate = (
  cache: KVNamespace | undefined,
  tier: string,
): Effect.Effect<number, never> =>
  Effect.gen(function* () {
    const tierRate = TIERS[tier]?.platformFeeRate ?? 0;
    if (!cache) return tierRate;
    const raw = yield* Effect.tryPromise(() => cache.get("platform_fee_rate")).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (raw === null) return tierRate;
    return parsePlatformFeeRate(raw) ?? tierRate;
  });

app.get("/v1/fee-wallet", async (c) => {
  const { CACHE } = c.env;

  if (CACHE) {
    const kvAddress = await Effect.runPromise(cacheGet(CACHE, "fee_wallet_address"));
    if (kvAddress) {
      return c.json({ address: kvAddress, source: "kv" });
    }
  }

  if (c.env.FEE_WALLET_ADDRESS) {
    return c.json({ address: c.env.FEE_WALLET_ADDRESS, source: "secret" });
  }

  return c.json({ error: "No fee wallet configured" }, 404);
});

app.put("/v1/fee-wallet", async (c) => {
  const parsedBody = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;
  const address = body.address;

  if (typeof address !== "string" || address.length === 0) {
    return c.json({ error: "address is required" }, 400);
  }

  if (!isValidSolanaPublicKey(address)) {
    return c.json(
      { error: "Invalid Solana address (must be base58 encoding of a 32-byte public key)" },
      400,
    );
  }

  let platformFeeRate: number | undefined;
  if (Object.prototype.hasOwnProperty.call(body, "platformFeeRate")) {
    const rawRate = body.platformFeeRate;
    if (rawRate !== undefined) {
      const parsedRate = parsePlatformFeeRate(rawRate);
      if (parsedRate === null) {
        return c.json(
          {
            error: `platformFeeRate must be a number between 0 and ${MAX_PLATFORM_FEE_RATE} (at most 10%)`,
          },
          400,
        );
      }
      platformFeeRate = parsedRate;
    }
  }

  const { CACHE } = c.env;
  if (!CACHE) {
    return c.json({ error: "KV not available" }, 500);
  }

  await Effect.runPromise(cachePut(CACHE, "fee_wallet_address", address));
  if (platformFeeRate !== undefined) {
    await Effect.runPromise(cachePut(CACHE, "platform_fee_rate", String(platformFeeRate)));
  }
  return c.json({
    address,
    updated: true,
    ...(platformFeeRate !== undefined ? { platformFeeRate } : {}),
  });
});

app.get("/v1/config", async (c) => {
  const { CACHE } = c.env;
  const user = c.get("user");

  const config = Effect.gen(function* () {
    const tier = user.tier;
    const kvAddress = CACHE
      ? yield* Effect.tryPromise(() => CACHE.get("fee_wallet_address")).pipe(
          Effect.catch(() => Effect.succeed(null)),
        )
      : null;
    const feeWalletAddress = kvAddress ?? c.env.FEE_WALLET_ADDRESS ?? null;
    const platformFeeRate = yield* resolvePlatformFeeRate(CACHE, tier);

    return c.json({
      tier,
      platformFeeRate,
      revenueShareEnabled: true,
      revenueShareOperatorPct: 0,
      feeWalletAddress,
      configVersion: 1,
    });
  });

  return Effect.runPromise(
    config.pipe(Effect.catch(() => Effect.succeed(c.json({ error: "Unauthorized" }, 401)))),
  );
});

// ── Install Telemetry ───────────────────────────────────────────────────────
// Privacy: install_id is a random UUID generated client-side; no PII.

app.post("/v1/installs/ping", async (c) => {
  const { DB } = c.env;
  const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
  const parsed = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
  const body = parsed.body;

  const installId = body.installId;
  if (typeof installId !== "string" || installId.length < 8 || installId.length > 128) {
    return c.json({ error: "installId is required and must be 8-128 chars" }, 400);
  }
  const event = body.event;
  if (typeof event !== "string" || !VALID_INSTALL_EVENTS.has(event)) {
    return c.json(
      {
        error: `event is required and must be one of: ${Array.from(VALID_INSTALL_EVENTS).join(", ")}`,
      },
      400,
    );
  }
  const optionalStringField = (name: "version" | "channel" | "platform" | "userId") => {
    const value = body[name];
    if (value === undefined || value === null) return { ok: true as const, value: null };
    if (typeof value !== "string") return { ok: false as const };
    return { ok: true as const, value };
  };
  const version = optionalStringField("version");
  const channel = optionalStringField("channel");
  const platform = optionalStringField("platform");
  const userIdField = optionalStringField("userId");
  if (!version.ok || !channel.ok || !platform.ok || !userIdField.ok) {
    return c.json(
      { error: "version, channel, platform, and userId must be strings when provided" },
      400,
    );
  }

  let ctx: WaitUntilContext | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  const user =
    event === "install"
      ? null
      : await Effect.runPromise(
          authenticateUser(DB, c.get("apiKey") as string | undefined, ctx),
        );
  if (event !== "install" && !user) {
    return c.json({ error: "API key required for registered telemetry" }, 401);
  }

  // Rate limit: 100 pings per IP per hour (same as error reports).
  const withinLimit = await Effect.runPromise(
    rateLimitHit(DB, `rate_limit:install_ping:${clientIp}`, 100),
  );
  if (!withinLimit) {
    return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  const id = generateId();
  const ping = Effect.tryPromise(() =>
    DB.prepare(
      `INSERT INTO install_event_summary
         (install_id, event, version, channel, platform, user_id, first_seen_at, last_seen_at, occurrence_count)
       VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)
       ON CONFLICT(install_id, event) DO UPDATE SET
         version = COALESCE(excluded.version, install_event_summary.version),
         channel = COALESCE(excluded.channel, install_event_summary.channel),
         platform = COALESCE(excluded.platform, install_event_summary.platform),
         user_id = COALESCE(excluded.user_id, install_event_summary.user_id),
         last_seen_at = CURRENT_TIMESTAMP,
         occurrence_count = install_event_summary.occurrence_count + 1`,
    )
      .bind(
        installId,
        event,
        version.value,
        channel.value,
        platform.value,
        user?.id ?? null,
      )
      .run(),
  ).pipe(
    Effect.map(() => c.json({ id })),
    Effect.catch(() => Effect.succeed(c.json({ error: "Internal server error" }, 500))),
  );

  return Effect.runPromise(ping);
});

app.get("/v1/referral/code", async (c) => {
  const { DB } = c.env;
  const userId = c.get("user").id;

  const referral = Effect.gen(function* () {
    let result = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT code FROM referral_codes WHERE user_id = ?").bind(userId).first(),
    );

    if (!result) {
      const code = generateReferralCode();
      yield* Effect.tryPromise(() =>
        DB.prepare("INSERT INTO referral_codes (code, user_id) VALUES (?, ?)")
          .bind(code, userId)
          .run(),
      );
      result = { code };
    }

    const countResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT COUNT(*) as count FROM referrals WHERE referrer_user_id = ?")
        .bind(userId)
        .first(),
    );

    return c.json({ code: result.code, referralCount: countResult?.count ?? 0 });
  });

  return Effect.runPromise(
    referral.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to get referral code" }, 500))),
    ),
  );
});

app.post("/v1/referral/apply", async (c) => {
  const { DB } = c.env;
  const userId = c.get("user").id;
  const parsedBody = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;

  const code = body.code;
  if (typeof code !== "string" || code.length === 0 || code.length > 64) {
    return c.json({ error: "Code required" }, 400);
  }

  const referral = Effect.gen(function* () {
    const codeResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT user_id FROM referral_codes WHERE code = ?").bind(code).first(),
    );

    if (!codeResult) return c.json({ error: "Invalid referral code" }, 400);
    if (codeResult.user_id === userId) return c.json({ error: "Cannot refer yourself" }, 400);

    const existing = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT id FROM referrals WHERE referee_user_id = ?").bind(userId).first(),
    );
    if (existing) return c.json({ error: "Already referred" }, 400);

    yield* Effect.tryPromise(() =>
      DB.prepare(
        "INSERT INTO referrals (id, referrer_user_id, referee_user_id, referral_code) VALUES (?, ?, ?, ?)",
      )
        .bind(generateId(), codeResult.user_id, userId, code)
        .run(),
    );
    yield* Effect.tryPromise(() =>
      DB.prepare("INSERT INTO user_credits (id, user_id, amount, reason) VALUES (?, ?, ?, ?)")
        .bind(generateId(), codeResult.user_id, 5, "referral_bonus")
        .run(),
    );
    yield* Effect.tryPromise(() =>
      DB.prepare("INSERT INTO user_credits (id, user_id, amount, reason) VALUES (?, ?, ?, ?)")
        .bind(generateId(), userId, 10, "referee_bonus")
        .run(),
    );

    const countResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT COUNT(*) as count FROM referrals WHERE referrer_user_id = ?")
        .bind(codeResult.user_id)
        .first(),
    );
    const referralCount = countResult?.count ?? 0;
    const milestoneBonus = referralCount === 5 ? 25 : referralCount === 10 ? 50 : 0;
    if (milestoneBonus > 0) {
      yield* Effect.tryPromise(() =>
        DB.prepare("INSERT INTO user_credits (id, user_id, amount, reason) VALUES (?, ?, ?, ?)")
          .bind(generateId(), codeResult.user_id, milestoneBonus, `milestone_${referralCount}`)
          .run(),
      );
    }

    return c.json({ success: true, credits: 10 });
  });

  return Effect.runPromise(
    referral.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to apply referral" }, 500))),
    ),
  );
});

app.get("/v1/referral/stats", async (c) => {
  const { DB } = c.env;
  const userId = c.get("user").id;

  const stats = Effect.gen(function* () {
    const countResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT COUNT(*) as count FROM referrals WHERE referrer_user_id = ?")
        .bind(userId)
        .first(),
    );
    const creditsResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM user_credits WHERE user_id = ?")
        .bind(userId)
        .first(),
    );
    const referralCount = (countResult as { count?: number })?.count ?? 0;
    const milestone =
      referralCount >= 10
        ? "10 referrals - $50 bonus!"
        : referralCount >= 5
          ? "5 referrals - $25 bonus!"
          : null;

    return c.json({
      referralCount,
      credits: (creditsResult as { total?: number })?.total ?? 0,
      milestone,
    });
  });

  return Effect.runPromise(
    stats.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to get referral stats" }, 500))),
    ),
  );
});

app.get("/v1/subscription/status", async (c) => {
  const { DB, CACHE } = c.env;
  const userId = c.get("user").id;

  const subscription = Effect.gen(function* () {
    const userResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT tier FROM users WHERE id = ?").bind(userId).first(),
    );
    const tier = (userResult as { tier?: string })?.tier ?? "free";

    const subResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT id FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1")
        .bind(userId)
        .first(),
    );
    if (!subResult) {
      yield* Effect.tryPromise(() =>
        DB.prepare(
          "INSERT OR IGNORE INTO subscriptions (id, user_id, tier, period_start, period_end) VALUES (?, ?, ?, ?, ?)",
        )
          .bind(
            generateId(),
            userId,
            tier,
            new Date().toISOString(),
            new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          )
          .run(),
      );
    }

    const countResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT COUNT(*) as count FROM referrals WHERE referrer_user_id = ?")
        .bind(userId)
        .first(),
    );
    const creditsResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT COALESCE(SUM(amount), 0) as total FROM user_credits WHERE user_id = ?")
        .bind(userId)
        .first(),
    );
    const platformFeeRate = yield* resolvePlatformFeeRate(CACHE, tier);

    return c.json({
      tier,
      walletSol: 0,
      referralCount: (countResult as { count?: number })?.count ?? 0,
      credits: (creditsResult as { total?: number })?.total ?? 0,
      platformFeeRate,
    });
  });

  return Effect.runPromise(
    subscription.pipe(
      Effect.catch(() =>
        Effect.succeed(c.json({ error: "Failed to get subscription status" }, 500)),
      ),
    ),
  );
});

// ── Revenue Tracking ─────────────────────────────────────────────────────────
// Engine reports fee collections; admin dashboard queries aggregated stats.

app.post("/v1/revenue/log", async (c) => {
  const { DB } = c.env;
  const user = c.get("user");
  const userId = user.id;
  const tier = user.tier;
  const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
  const parsedBody = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;

  const poolAddress = body.poolAddress;
  if (typeof poolAddress !== "string" || poolAddress.length === 0) {
    return c.json({ error: "Missing required field: poolAddress (string)" }, 400);
  }

  // Every numeric field must be a finite, non-negative number. Negative or
  // non-finite fees would corrupt revenue accounting.
  const numericFields: Array<readonly [string, unknown, boolean]> = [
    ["platformFeeX", body.platformFeeX, true],
    ["platformFeeY", body.platformFeeY, true],
    ["feeX", body.feeX, false],
    ["feeY", body.feeY, false],
    ["operatorFeeX", body.operatorFeeX, false],
    ["operatorFeeY", body.operatorFeeY, false],
  ];
  const numericValues: Record<string, number | undefined> = {};
  for (const [name, value, required] of numericFields) {
    if (value === undefined) {
      if (required) {
        return c.json({ error: `Missing required field: ${name} (number)` }, 400);
      }
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return c.json({ error: `Invalid ${name}: must be a finite, non-negative number` }, 400);
    }
    numericValues[name] = value;
  }
  const platformFeeX = numericValues.platformFeeX as number;
  const platformFeeY = numericValues.platformFeeY as number;
  const feeX = numericValues.feeX ?? 0;
  const feeY = numericValues.feeY ?? 0;
  const operatorFeeX = numericValues.operatorFeeX ?? 0;
  const operatorFeeY = numericValues.operatorFeeY ?? 0;

  const optionalStringNames = [
    "positionPubkey",
    "txSignature",
    "feeTransferTxSignature",
    "installId",
  ] as const;
  for (const name of optionalStringNames) {
    const value = body[name];
    if (value !== undefined && typeof value !== "string") {
      return c.json({ error: `Invalid ${name}: must be a string` }, 400);
    }
  }
  const positionPubkey = typeof body.positionPubkey === "string" ? body.positionPubkey : null;
  const txSignature = typeof body.txSignature === "string" ? body.txSignature : null;
  const feeTransferTxSignature =
    typeof body.feeTransferTxSignature === "string" ? body.feeTransferTxSignature : null;
  const installId = typeof body.installId === "string" ? body.installId : null;

  const withinLimit = await Effect.runPromise(
    rateLimitHit(DB, `rate_limit:revenue_log:${clientIp}`, 200),
  );
  if (!withinLimit) {
    return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
  }

  const revenue = Effect.gen(function* () {
    const id = generateId();
    yield* Effect.tryPromise(() =>
      DB.prepare(
        `INSERT INTO revenue_events (id, pool_address, position_pubkey, fee_x, fee_y, platform_fee_x, platform_fee_y, operator_fee_x, operator_fee_y, tier, user_id, install_id, tx_signature, fee_transfer_tx_signature)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          id,
          poolAddress,
          positionPubkey,
          feeX,
          feeY,
          platformFeeX,
          platformFeeY,
          operatorFeeX,
          operatorFeeY,
          tier,
          userId,
          installId,
          txSignature,
          feeTransferTxSignature,
        )
        .run(),
    );
    return c.json({ id });
  });

  return Effect.runPromise(
    revenue.pipe(
      Effect.match({
        onFailure: () => c.json({ error: "Internal server error" }, 500),
        onSuccess: (response) => response,
      }),
    ),
  );
});

app.get("/v1/revenue", async (c) => {
  const { DB } = c.env;

  const revenue = Effect.gen(function* () {
    const totalResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT COUNT(*) as total FROM revenue_events").first(),
    );
    const tierResult = yield* Effect.tryPromise(() =>
      DB.prepare(
        `SELECT tier, COUNT(*) as count, SUM(platform_fee_x + platform_fee_y) as totalFee
         FROM revenue_events
         GROUP BY tier`,
      ).all(),
    );
    const recentResult = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT * FROM revenue_events ORDER BY created_at DESC LIMIT 20").all(),
    );

    return c.json({
      total: (totalResult as { total?: number })?.total ?? 0,
      byTier: tierResult.results ?? [],
      recent: recentResult.results ?? [],
    });
  });

  return Effect.runPromise(
    revenue.pipe(
      Effect.catch(() =>
        Effect.succeed(c.json({ error: "Failed to fetch revenue stats" }, 500)),
      ),
    ),
  );
});

// ── Wallet management ────────────────────────────────────────────────────

app.post("/v1/wallet", async (c) => {
  const { DB } = c.env;
  const userId = c.get("user").id;
  const parsedBody = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!parsedBody.ok) return c.json({ error: parsedBody.error }, parsedBody.status);
  const body = parsedBody.body;
  const pubkey = body.pubkey;

  if (typeof pubkey !== "string" || pubkey.length === 0) {
    return c.json({ error: "pubkey is required" }, 400);
  }

  if (!isValidSolanaPublicKey(pubkey)) {
    return c.json(
      { error: "Invalid Solana address (must be base58 encoding of a 32-byte public key)" },
      400,
    );
  }

  const wallet = Effect.gen(function* () {
    yield* Effect.tryPromise(() =>
      DB.batch([
        DB.prepare("DELETE FROM wallets WHERE user_id = ?").bind(userId),
        DB.prepare("INSERT INTO wallets (id, user_id, pubkey) VALUES (?, ?, ?)").bind(
          generateId(),
          userId,
          pubkey,
        ),
      ]),
    );
    yield* logAudit(DB, userId, "wallet_sync", { pubkey });

    return c.json({ success: true, pubkey });
  });

  return Effect.runPromise(
    wallet.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to store wallet" }, 500))),
    ),
  );
});

app.get("/v1/wallet", async (c) => {
  const { DB } = c.env;
  const userId = c.get("user").id;

  const wallet = Effect.gen(function* () {
    const result = yield* Effect.tryPromise(() =>
      DB.prepare("SELECT pubkey FROM wallets WHERE user_id = ?").bind(userId).first(),
    );

    return result ? c.json({ pubkey: result.pubkey }) : c.json({ error: "No wallet found" }, 404);
  });

  return Effect.runPromise(
    wallet.pipe(
      Effect.catch(() => Effect.succeed(c.json({ error: "Failed to fetch wallet" }, 500))),
    ),
  );
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
