import { Effect } from "effect";
import { Hono } from "hono";
import { readJsonObjectBody } from "../../shared/http";
import type { ApiHonoEnv, Env } from "../env";
import { MAX_JSON_BODY_BYTES, causeMessage, rateLimitHit } from "../lib/core";

export const DEFAULT_WATCHDOG_STALE_MS = 15 * 60 * 1000;
export const DEFAULT_WATCHDOG_COALESCE_MS = 60 * 60 * 1000;
export const DEFAULT_WATCHDOG_MAX_ALERTS_PER_RUN = 25;
const WATCHDOG_TIMEOUT_MS = 5_000;
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const VERSION_PATTERN = /^[0-9A-Za-z.+_-]{1,64}$/;

export interface HeartbeatBody {
  readonly instanceId: string;
  readonly mode: "paper" | "live";
  readonly status: "running" | "stopped";
  readonly version: string | null;
}

export interface WatchdogAlert {
  readonly type: "daemon_offline";
  readonly severity: "critical";
  readonly instanceId: string;
  readonly mode: "live";
  readonly version: string | null;
  readonly lastSeenAt: string;
  readonly staleForMs: number;
  readonly thresholdMs: number;
  readonly message: string;
}

export interface WatchdogResult {
  readonly ok: boolean;
  readonly skipped?: string;
  readonly checked: number;
  readonly stale: number;
  readonly alertsSent: number;
  readonly failed: number;
}

interface StaleHeartbeatRow {
  readonly instance_id?: string;
  readonly mode?: string;
  readonly version?: string | null;
  readonly last_seen_at_ms?: number;
  readonly last_alert_at_ms?: number | null;
}

interface AlertTarget {
  readonly kind: "telegram" | "discord" | "webhook";
  readonly send: (alert: WatchdogAlert) => Promise<void>;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatAlertText(alert: WatchdogAlert): string {
  const minutes = Math.max(1, Math.round(alert.staleForMs / 60_000));
  return (
    `🚨 Prism daemon offline\n` +
    `Instance ${escapeHtml(alert.instanceId)} has not heartbeated for ${minutes}m ` +
    `(threshold ${Math.round(alert.thresholdMs / 60_000)}m).\n` +
    `Last seen: ${alert.lastSeenAt}`
  );
}

function isSecureWebhookUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

function buildAlertTargets(env: Env): AlertTarget[] {
  const targets: AlertTarget[] = [];
  const telegramToken = (env.WATCHDOG_TELEGRAM_BOT_TOKEN ?? env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const telegramChatId = (env.WATCHDOG_TELEGRAM_CHAT_ID ?? env.TELEGRAM_CHAT_ID ?? "").trim();
  if (telegramToken.length > 0 && telegramChatId.length > 0) {
    const url = `https://api.telegram.org/bot${telegramToken}/sendMessage`;
    targets.push({
      kind: "telegram",
      send: async (alert) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: telegramChatId,
            text: formatAlertText(alert),
            parse_mode: "HTML",
          }),
          signal: AbortSignal.timeout(WATCHDOG_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`telegram HTTP ${response.status}`);
      },
    });
  }
  const discordUrl = (env.WATCHDOG_DISCORD_WEBHOOK_URL ?? "").trim();
  if (discordUrl.length > 0 && isSecureWebhookUrl(discordUrl)) {
    targets.push({
      kind: "discord",
      send: async (alert) => {
        const response = await fetch(discordUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: formatAlertText(alert) }),
          signal: AbortSignal.timeout(WATCHDOG_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`discord HTTP ${response.status}`);
      },
    });
  }
  const webhookUrl = (env.WATCHDOG_WEBHOOK_URL ?? env.WATCHDOG_ALERT_WEBHOOK_URL ?? "").trim();
  if (webhookUrl.length > 0 && isSecureWebhookUrl(webhookUrl)) {
    targets.push({
      kind: "webhook",
      send: async (alert) => {
        const response = await fetch(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(alert),
          signal: AbortSignal.timeout(WATCHDOG_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`webhook HTTP ${response.status}`);
      },
    });
  }
  return targets;
}

export function parseHeartbeatBody(body: Record<string, unknown>): HeartbeatBody | null {
  const instanceId = body.instanceId;
  if (typeof instanceId !== "string" || !INSTANCE_ID_PATTERN.test(instanceId)) return null;
  const rawMode = body.mode;
  if (rawMode !== undefined && rawMode !== "paper" && rawMode !== "live") return null;
  const rawStatus = body.status;
  if (rawStatus !== undefined && rawStatus !== "running" && rawStatus !== "stopped") return null;
  const rawVersion = body.version;
  if (rawVersion !== undefined && rawVersion !== null && (typeof rawVersion !== "string" || !VERSION_PATTERN.test(rawVersion))) {
    return null;
  }
  return {
    instanceId,
    mode: rawMode === "paper" ? "paper" : "live",
    status: rawStatus === "stopped" ? "stopped" : "running",
    version: typeof rawVersion === "string" ? rawVersion : null,
  };
}

async function upsertHeartbeat(db: D1Database, heartbeat: HeartbeatBody): Promise<void> {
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
    .bind(heartbeat.instanceId, heartbeat.mode, heartbeat.status, heartbeat.version, now, now)
    .run();
}

/**
 * Edge Cron Trigger watchdog: find running live instances whose last heartbeat
 * is older than the threshold and alert every configured destination. Bounded
 * per run and coalesced per instance; one failing destination never blocks
 * another. Missing alert configuration is a no-op, never an error.
 */
export async function runHeartbeatWatchdog(
  env: Env,
  options: { readonly nowMs?: number; readonly staleMs?: number; readonly coalesceMs?: number; readonly maxAlerts?: number } = {},
): Promise<WatchdogResult> {
  const nowMs = options.nowMs ?? Date.now();
  const staleMs =
    options.staleMs ?? parsePositiveInt(env.WATCHDOG_STALE_MS, DEFAULT_WATCHDOG_STALE_MS);
  const coalesceMs =
    options.coalesceMs ?? parsePositiveInt(env.WATCHDOG_COALESCE_MS, DEFAULT_WATCHDOG_COALESCE_MS);
  const maxAlerts =
    options.maxAlerts ??
    parsePositiveInt(env.WATCHDOG_MAX_ALERTS_PER_RUN, DEFAULT_WATCHDOG_MAX_ALERTS_PER_RUN);
  const targets = buildAlertTargets(env);
  const cutoff = nowMs - staleMs;
  const coalesceCutoff = nowMs - coalesceMs;
  let staleCount = 0;
  try {
    const countRow = await env.DB.prepare(
      `SELECT COUNT(*) as n FROM heartbeat_instances
       WHERE status = 'running' AND mode = 'live' AND last_seen_at_ms < ?`,
    )
      .bind(cutoff)
      .first<{ n?: number }>();
    staleCount = typeof countRow?.n === "number" ? countRow.n : 0;
  } catch {
    staleCount = 0;
  }
  if (targets.length === 0) {
    return { ok: true, skipped: "no_alert_destination", checked: staleCount, stale: staleCount, alertsSent: 0, failed: 0 };
  }
  let rows: StaleHeartbeatRow[] = [];
  try {
    const result = await env.DB.prepare(
      `SELECT instance_id, mode, version, last_seen_at_ms, last_alert_at_ms
       FROM heartbeat_instances
       WHERE status = 'running'
         AND mode = 'live'
         AND last_seen_at_ms < ?
         AND (last_alert_at_ms IS NULL OR last_alert_at_ms <= ?)
       ORDER BY last_seen_at_ms ASC
       LIMIT ?`,
    )
      .bind(cutoff, coalesceCutoff, maxAlerts)
      .all<StaleHeartbeatRow>();
    rows = (result.results ?? []) as StaleHeartbeatRow[];
  } catch (cause) {
    console.error(JSON.stringify({ message: "Watchdog heartbeat query failed", error: causeMessage(cause) }));
    return { ok: false, checked: 0, stale: staleCount, alertsSent: 0, failed: 0 };
  }
  let alertsSent = 0;
  let failed = 0;
  for (const row of rows) {
    const instanceId = typeof row.instance_id === "string" ? row.instance_id : null;
    const lastSeen = typeof row.last_seen_at_ms === "number" ? row.last_seen_at_ms : 0;
    if (instanceId === null) continue;
    const alert: WatchdogAlert = {
      type: "daemon_offline",
      severity: "critical",
      instanceId,
      mode: "live",
      version: typeof row.version === "string" ? row.version : null,
      lastSeenAt: new Date(lastSeen).toISOString(),
      staleForMs: nowMs - lastSeen,
      thresholdMs: staleMs,
      message: `Live Prism instance ${instanceId} stopped heartbeating`,
    };
    const results = await Promise.allSettled(targets.map((target) => target.send(alert)));
    let anySent = false;
    for (const result of results) {
      if (result.status === "fulfilled") anySent = true;
      else failed += 1;
    }
    if (anySent) alertsSent += 1;
    try {
      await env.DB.prepare(
        `UPDATE heartbeat_instances
         SET last_alert_at_ms = ?, alert_count = alert_count + 1, updated_at = CURRENT_TIMESTAMP
         WHERE instance_id = ?`,
      )
        .bind(nowMs, instanceId)
        .run();
    } catch (cause) {
      console.error(JSON.stringify({ message: "Watchdog alert state update failed", error: causeMessage(cause) }));
    }
  }
  return { ok: true, checked: staleCount, stale: staleCount, alertsSent, failed };
}

export function registerHeartbeatRoutes(app: Hono<ApiHonoEnv>): void {
  app.post("/v1/heartbeat", async (c) => {
    const { DB } = c.env;
    const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
    const parsed = await readJsonObjectBody(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const heartbeat = parseHeartbeatBody(parsed.body);
    if (heartbeat === null) {
      return c.json({ error: "Invalid heartbeat payload" }, 400);
    }
    const withinLimit = await Effect.runPromise(
      rateLimitHit(DB, `rate_limit:heartbeat:${clientIp}`, 240),
    );
    if (!withinLimit) {
      return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
    }
    try {
      await upsertHeartbeat(DB, heartbeat);
      return c.json({ ok: true });
    } catch (cause) {
      console.error(JSON.stringify({ message: "Heartbeat write failed", error: causeMessage(cause) }));
      return c.json({ error: "Failed to record heartbeat" }, 500);
    }
  });
}
