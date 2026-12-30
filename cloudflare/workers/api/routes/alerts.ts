import { Effect } from "effect";
import { Hono } from "hono";
import { isRecord, readJsonObjectBody } from "../../shared/http";
import type { ApiHonoEnv } from "../env";
import { MAX_JSON_BODY_BYTES, causeMessage, generateId, rateLimitHit } from "../lib/core";

const VALID_ALERT_TYPES = new Set([
  "position_out_of_range",
  "range_warning",
  "exit_executed",
  "exit_failed",
  "risk_rejection",
  "fee_milestone",
  "stablecoin_depeg",
  "liquidity_drain",
  "il_dominance",
  "daemon_offline",
  "engine_cycle_failed",
  "engine_heartbeat_stale",
  "safety_pause",
  "settlement_failed",
  "settlement_actualization_skipped",
  "pnl_audit",
]);
const VALID_ALERT_SEVERITIES = new Set(["info", "warning", "critical"]);
const MAX_ALERT_MESSAGE_LENGTH = 1000;
const MAX_ALERT_DATA_LENGTH = 4096;
const ALERT_RATE_LIMIT_PER_HOUR = 60;

export function registerAlertRoutes(app: Hono<ApiHonoEnv>): void {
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
          .bind(id, user.id, alertType, alertPoolAddress, alertSeverity, alertMessage, dataJson)
          .run(),
      );
      let queued = false;
      if (c.env.ALERT_QUEUE) {
        try {
          yield* Effect.tryPromise(() =>
            c.env.ALERT_QUEUE!.send({ alertId: id, userId: user.id }),
          );
          queued = true;
        } catch (cause) {
          console.error(
            JSON.stringify({
              message: "Failed to enqueue alert for delivery",
              alertId: id,
              error: causeMessage(cause),
            }),
          );
        }
      }
      return c.json({ id, delivered: false, queued });
    });

    return Effect.runPromise(
      storeAlert.pipe(
        Effect.catch(() => Effect.succeed(c.json({ error: "Failed to store alert" }, 500))),
      ),
    );
  });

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
}
