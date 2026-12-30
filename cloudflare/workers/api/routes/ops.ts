import { Effect } from "effect";
import { Hono } from "hono";
import { readJsonObjectBody } from "../../shared/http";
import type { ApiHonoEnv } from "../env";
import { MAX_JSON_BODY_BYTES, causeMessage } from "../lib/core";
import {
  DEFAULT_EDGE_CACHE_TTL_MS,
  TtlCache,
  nonNegativeIntFromEnv,
} from "../lib/edge-guard";

const AGENT_STATUS_CACHE_TTL_SEC = 30 * 60;
const auditCache = new TtlCache<string>(64);

function parseOptionalMode(value: unknown): "paper" | "live" {
  return value === "live" ? "live" : "paper";
}

async function recordHeartbeat(
  db: D1Database,
  instanceId: string,
  mode: "paper" | "live",
  status: "running" | "stopped",
  version: string | null,
): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO heartbeat_instances
         (instance_id, mode, status, version, last_seen_at_ms, first_seen_at_ms, last_alert_at_ms, alert_count)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0)
       ON CONFLICT(instance_id) DO UPDATE SET
         mode = excluded.mode,
         status = excluded.status,
         version = COALESCE(excluded.version, heartbeat_instances.version),
         last_seen_at_ms = excluded.last_seen_at_ms,
         last_alert_at_ms = NULL,
         updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(instanceId, mode, status, version, now, now)
    .run();
}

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
        return { status: parsed.status, positions: parsed.positions, pnl: parsed.pnl };
      } catch {
        // Malformed JSON — fall through to not_running.
      }
    }
    return { status: "not_running", positions: 0, pnl: 0 };
  });

export function registerOpsRoutes(app: Hono<ApiHonoEnv>): void {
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

  app.post("/v1/agent-status/report", async (c) => {
    const { CACHE, DB } = c.env;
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
    const mode = parseOptionalMode(body.mode);
    const instanceId =
      typeof body.instanceId === "string" && body.instanceId.length >= 8 && body.instanceId.length <= 128
        ? body.instanceId
        : `user:${user.id}`;
    const version = typeof body.version === "string" ? body.version.slice(0, 64) : null;

    return Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.tryPromise(() =>
          CACHE.put(
            `agent_status:${user.id}`,
            JSON.stringify({ status, positions, pnl, reportedAt: Date.now() }),
            { expirationTtl: AGENT_STATUS_CACHE_TTL_SEC },
          ),
        ).pipe(
          Effect.catch((err) =>
            Effect.sync(() =>
              console.error(
                JSON.stringify({
                  message: "agent-status KV write failed",
                  userId: user.id,
                  error: causeMessage(err),
                }),
              ),
            ),
          ),
        );
        try {
          yield* Effect.tryPromise(() =>
            recordHeartbeat(DB, instanceId, mode, status, version),
          ).pipe(Effect.catch(() => Effect.void));
        } catch {
          // Heartbeat recording is best-effort; status KV is the primary path.
        }
        return c.json({ ok: true });
      }),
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
    const ttlMs = nonNegativeIntFromEnv(c.env.EDGE_CACHE_TTL_MS, DEFAULT_EDGE_CACHE_TTL_MS);
    const cacheKey = `audit:${userId ?? ""}:${action ?? ""}:${limit}`;
    if (ttlMs > 0) {
      const cached = auditCache.get(cacheKey);
      if (cached !== undefined) {
        c.header("X-Prism-Cache", "HIT");
        return c.body(cached, 200, { "Content-Type": "application/json; charset=UTF-8" });
      }
    }
    const body = await Effect.runPromise(
      Effect.gen(function* () {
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
        return JSON.stringify({ events: result.results ?? [] });
      }).pipe(Effect.catch(() => Effect.succeed(null))),
    );
    if (body === null) return c.json({ error: "Failed to fetch audit events" }, 500);
    if (ttlMs > 0) auditCache.set(cacheKey, body, ttlMs);
    c.header("X-Prism-Cache", "MISS");
    return c.body(body, 200, { "Content-Type": "application/json; charset=UTF-8" });
  });
}
