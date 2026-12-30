import { Effect } from "effect";
import { Hono } from "hono";
import { isRecord, readJsonObjectBody } from "../../shared/http";
import type { ApiHonoEnv, Env } from "../env";
import {
  MAX_ERROR_BATCH_BODY_BYTES,
  MAX_FLEET_BODY_BYTES,
  MAX_JSON_BODY_BYTES,
  causeMessage,
  generateId,
  hashKey,
  isAdminAuthorized,
  rateLimitHit,
  type WaitUntilContext,
} from "../lib/core";
import {
  DEFAULT_EDGE_CACHE_TTL_MS,
  TtlCache,
  nonNegativeIntFromEnv,
} from "../lib/edge-guard";

const MAX_ERROR_MESSAGE_LENGTH = 4096;
const MAX_ERROR_TYPE_LENGTH = 128;
const MAX_STACK_TRACE_LENGTH = 8192;

const VALID_INSTALL_EVENTS = new Set(["install", "setup", "dev_start", "register"]);
const publicStatsCache = new TtlCache<string>(64);
const errorStatsCache = new TtlCache<string>(16);
const INSTALL_RUNTIMES = new Set(["ts-bun", "blood"]);
const INSTALL_MODES = new Set(["paper", "live"]);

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
      return yield* Effect.fail(new TelemetryValidationError("Each report must be a JSON object"));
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
    const fingerprint = yield* hashKey(`${rawErrorType}:${report.message.trim().toLowerCase()}`).pipe(
      Effect.mapError(() => new Error("Unable to fingerprint error report")),
    );
    return {
      id: report.id,
      agentId: rawAgentId ?? "engine",
      errorType: rawErrorType,
      message: report.message,
      prismVersion: rawPrismVersion,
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

function safeInstallId(raw: unknown): string | null {
  return typeof raw === "string" && raw.length >= 8 && raw.length <= 128 ? raw : null;
}

async function resolveErrorUserId(c: {
  get: (key: "optionalUser") => { readonly id: string } | undefined;
  req: { header: (name: string) => string | undefined };
}, body: Record<string, unknown>): Promise<string> {
  const user = c.get("optionalUser");
  if (user !== undefined) return user.id;
  const installId = safeInstallId(c.req.header("X-Install-Id")) ?? safeInstallId(body.installId);
  if (installId === null) return "anonymous";
  const hash = await Effect.runPromise(hashKey(installId));
  return `anon-${hash.slice(0, 32)}`;
}

// ─── Fleet telemetry validation / rollups (#896 Phase 1) ─────────────────────

const FLEET_CATEGORIES = new Set([
  "usage",
  "crashes",
  "pool-intel",
  "rpc-health",
  "systemone-calibration",
  "strategy-marketplace",
]);
const FLEET_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:(?:00|15|30|45):00\.000Z$/;
const FLEET_SOLANA_PUBKEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const FLEET_SAFE_TOKEN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const FLEET_FLAG = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const FLEET_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-z0-9.-]{1,32})?$/i;
const FLEET_BUCKET_LABELS = new Set([
  "<1m", "1-5m", "5-15m", "15-60m", "1-4h", "4-24h", ">=24h",
  "<5bps", "5-15bps", "15-50bps", "50-100bps", "100-300bps", ">=300bps",
  "<0.25", "0.25-0.5", "0.5-0.75", "0.75-1.0", "1.0-1.5", "1.5-2.0", ">=2.0",
  "<0.05", "0.05-0.1", "0.1-0.25", "0.25-0.5", "0.5-1.0", "1.0-2.0",
  "<0.2", "0.2-0.4", "0.4-0.6", "0.6-0.75", "0.75-0.9", "0.9-1.0",
  "<50ms", "50-100ms", "100-250ms", "250-500ms", "500-1000ms", "1000-3000ms", ">=3000ms",
  "0.0-0.1", "0.1-0.2", "0.2-0.3", "0.3-0.4", "0.4-0.5", "0.5-0.6", "0.6-0.7",
  "0.7-0.8", "0.8-0.9", "0.9-1.0", "unknown",
]);
const FLEET_POOL_SOURCES = new Set([
  "datapi", "geckoterminal", "heuristic", "unknown", "dexscreener",
  "dlmm-pro-api", "raydium-api-v3", "orca-api-v2",
]);
const FLEET_SYSTEMONE_QUESTIONS = new Set([
  "deposit_pick", "deposit_shape_clear", "toxic_flow", "recovery_hold",
  "oor_mean_revert", "drain_risk", "wash_manipulation", "spike_exhaustion",
  "rotation_worth_churn", "token_legit_ambiguous", "proposal_sanity", "alert_severity",
]);
const FLEET_FORBIDDEN_KEYS = new Set([
  "wallet", "walletaddress", "walletpubkey", "privatekey", "seed", "seedphrase",
  "mnemonic", "passphrase", "password", "secret", "secretkey", "rpcurl", "rpcendpoint",
  "apiurl", "apikey", "accesstoken", "refreshtoken", "authorization", "bearer",
  "balance", "amountusd", "pnlusd", "equityusd", "depositedusd", "hostname", "host",
  "path", "filepath", "token", "url", "endpoint",
]);
const FLEET_UNSAFE_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:https?|wss?|ftp|file|data):/i,
  /[/\\]/,
  /\bbearer\b/i,
  /\b(?:api[-_]?key|access[-_]?token|auth(?:orization)?|secret|password|passwd|token)\s*[:=]/i,
  /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|xyz|dev|app|co|ai|gg|so|tv|me|info|cloud|workers|invalid)\b/i,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i,
  /[A-Za-z0-9_-]{32,}/,
];

interface FleetTelemetryEventLike {
  readonly schemaVersion: 1;
  readonly type: string;
  readonly category: string;
  readonly [key: string]: unknown;
}

function hasForbiddenTelemetryShape(value: unknown, depth = 0): boolean {
  if (depth > 4) return true;
  if (value === null || typeof value === "boolean") return false;
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value === "string") {
    if (value.length > 256) return true;
    if (FLEET_SOLANA_PUBKEY.test(value)) return false;
    return FLEET_UNSAFE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
  }
  if (Array.isArray(value)) {
    return value.length > 64 || value.some((item) => hasForbiddenTelemetryShape(item, depth + 1));
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (key !== "poolAddress" && key !== "installId" && FLEET_FORBIDDEN_KEYS.has(normalized)) {
        return true;
      }
      if (hasForbiddenTelemetryShape(child, depth + 1)) return true;
    }
    return false;
  }
  return true;
}

function exactKeys(value: Record<string, unknown>, allowed: ReadonlyArray<string>): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(value).every((key) => allowedSet.has(key));
}

function validateFleetEvent(raw: unknown): FleetTelemetryEventLike | null {
  if (!isRecord(raw)) return null;
  if (raw.schemaVersion !== 1) return null;
  if (typeof raw.type !== "string" || typeof raw.category !== "string") return null;
  if (!FLEET_CATEGORIES.has(raw.category)) return null;
  if (raw.timestampBucket !== undefined) {
    if (typeof raw.timestampBucket !== "string" || !FLEET_TIMESTAMP_PATTERN.test(raw.timestampBucket)) {
      return null;
    }
  }
  if (hasForbiddenTelemetryShape(raw)) return null;
  switch (raw.type) {
    case "usage": {
      if (raw.category !== "usage") return null;
      if (!exactKeys(raw, ["schemaVersion", "type", "category", "timestampBucket", "version", "platform", "arch", "runtime", "mode", "activeVenues", "activeLanes"])) return null;
      if (typeof raw.version !== "string" || !FLEET_VERSION.test(raw.version)) return null;
      if (!["linux", "darwin", "win32", "other"].includes(String(raw.platform))) return null;
      if (!["x64", "arm64", "other"].includes(String(raw.arch))) return null;
      if (!["ts-bun", "blood"].includes(String(raw.runtime))) return null;
      if (!["paper", "live"].includes(String(raw.mode))) return null;
      if (!Number.isInteger(raw.activeVenues) || (raw.activeVenues as number) < 0 || (raw.activeVenues as number) > 32) return null;
      if (!Number.isInteger(raw.activeLanes) || (raw.activeLanes as number) < 0 || (raw.activeLanes as number) > 64) return null;
      return raw as FleetTelemetryEventLike;
    }
    case "rpc_health": {
      if (raw.category !== "rpc-health") return null;
      if (!exactKeys(raw, ["schemaVersion", "type", "category", "timestampBucket", "endpointClass", "statusClass", "latencyMsBucket", "windowMin"])) return null;
      if (!["helius", "triton", "public", "other"].includes(String(raw.endpointClass))) return null;
      if (!["429", "5xx", "timeout", "ok"].includes(String(raw.statusClass))) return null;
      if (typeof raw.latencyMsBucket !== "string" || !FLEET_BUCKET_LABELS.has(raw.latencyMsBucket)) return null;
      if (!Number.isInteger(raw.windowMin) || (raw.windowMin as number) < 1 || (raw.windowMin as number) > 1440) return null;
      return raw as FleetTelemetryEventLike;
    }
    case "pool_observation": {
      if (raw.category !== "pool-intel") return null;
      if (!exactKeys(raw, ["schemaVersion", "type", "category", "timestampBucket", "venue", "poolAddress", "statsSource", "metrics", "forensicsFlags"])) return null;
      if (typeof raw.venue !== "string" || !FLEET_SAFE_TOKEN.test(raw.venue)) return null;
      if (typeof raw.poolAddress !== "string" || !FLEET_SOLANA_PUBKEY.test(raw.poolAddress)) return null;
      if (typeof raw.statsSource !== "string" || !FLEET_POOL_SOURCES.has(raw.statsSource)) return null;
      if (!isRecord(raw.metrics) || Object.keys(raw.metrics).length > 24) return null;
      for (const [name, bucket] of Object.entries(raw.metrics)) {
        if (!/^[a-z][A-Za-z0-9]{0,47}$/.test(name)) return null;
        if (typeof bucket !== "string" || !FLEET_BUCKET_LABELS.has(bucket)) return null;
      }
      if (raw.forensicsFlags !== undefined) {
        if (!Array.isArray(raw.forensicsFlags) || raw.forensicsFlags.length > 16) return null;
        if (!raw.forensicsFlags.every((flag) => typeof flag === "string" && FLEET_FLAG.test(flag))) return null;
      }
      return raw as FleetTelemetryEventLike;
    }
    case "systemone_verdict_outcome": {
      if (raw.category !== "systemone-calibration") return null;
      if (!exactKeys(raw, ["schemaVersion", "type", "category", "timestampBucket", "model", "poolAddress", "question", "probabilityBucket", "outcome"])) return null;
      if (typeof raw.model !== "string" || !FLEET_SAFE_TOKEN.test(raw.model)) return null;
      if (typeof raw.poolAddress !== "string" || !FLEET_SOLANA_PUBKEY.test(raw.poolAddress)) return null;
      if (typeof raw.question !== "string" || !FLEET_SYSTEMONE_QUESTIONS.has(raw.question)) return null;
      if (typeof raw.probabilityBucket !== "string" || !FLEET_BUCKET_LABELS.has(raw.probabilityBucket)) return null;
      if (![0, 1, "win", "loss", "flat", "unknown"].includes(raw.outcome as string | number)) return null;
      return raw as FleetTelemetryEventLike;
    }
    default:
      return null;
  }
}

interface RollupDimension {
  readonly dimension: string;
  readonly bucket: string;
}

const POOL_METRIC_DIMENSIONS: Readonly<Record<string, string>> = {
  oorDurationSecBucket: "oor_duration",
  exitImpactBpsBucket: "exit_impact",
  feeCaptureRatioBucket: "fee_capture",
  binConcentrationBucket: "bin_concentration",
  volumeAuthenticityBucket: "volume_auth",
};

function rollupDimensionsFor(event: FleetTelemetryEventLike): RollupDimension[] {
  const rows: RollupDimension[] = [];
  if (event.type === "usage") {
    rows.push({ dimension: "version", bucket: String(event.version) });
    rows.push({ dimension: "runtime", bucket: String(event.runtime) });
    rows.push({ dimension: "mode", bucket: String(event.mode) });
    rows.push({ dimension: "platform", bucket: String(event.platform) });
    rows.push({ dimension: "arch", bucket: String(event.arch) });
  } else if (event.type === "rpc_health") {
    rows.push({
      dimension: "rpc",
      bucket: `${String(event.endpointClass)}|${String(event.statusClass)}|${String(event.latencyMsBucket)}`,
    });
  } else if (event.type === "pool_observation") {
    rows.push({ dimension: "venue", bucket: String(event.venue) });
    rows.push({ dimension: "stats_source", bucket: String(event.statsSource) });
    const flags = Array.isArray(event.forensicsFlags) ? event.forensicsFlags : [];
    for (const flag of flags) rows.push({ dimension: "forensics_flag", bucket: String(flag) });
    if (isRecord(event.metrics)) {
      for (const [metricName, bucket] of Object.entries(event.metrics)) {
        const dimension = POOL_METRIC_DIMENSIONS[metricName];
        if (dimension !== undefined) rows.push({ dimension, bucket: String(bucket) });
      }
    }
  } else if (event.type === "systemone_verdict_outcome") {
    rows.push({
      dimension: "verdict",
      bucket: `${String(event.question)}|${String(event.probabilityBucket)}|${String(event.outcome)}`,
    });
  }
  return rows;
}

const MAX_PER_INSTALL_ROLLUP_WEIGHT = 5;
const K_ANONYMITY_THRESHOLD = 5;

async function storeFleetEvents(
  db: D1Database,
  installId: string,
  events: ReadonlyArray<FleetTelemetryEventLike>,
): Promise<{ accepted: number; duplicates: number }> {
  let accepted = 0;
  let duplicates = 0;
  for (const event of events) {
    const eventJson = JSON.stringify(event);
    const eventKey = (await Effect.runPromise(hashKey(eventJson))).slice(0, 64);
    const insert = await db
      .prepare(
        `INSERT OR IGNORE INTO fleet_telemetry_events
          (id, install_id, category, event_type, event_key, event_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(generateId(), installId, event.category, event.type, eventKey, eventJson)
      .run();
    if ((insert.meta.changes ?? 0) === 0) {
      duplicates += 1;
      continue;
    }
    accepted += 1;
    const rollups = rollupDimensionsFor(event);
    if (rollups.length > 0) {
      await db.batch(
        rollups.map((rollup) =>
          db
            .prepare(
              `INSERT INTO fleet_telemetry_rollups
                (category, event_type, dimension, bucket, install_id, event_count)
               VALUES (?, ?, ?, ?, ?, 1)
               ON CONFLICT(category, event_type, dimension, bucket, install_id) DO UPDATE SET
                 event_count = CASE
                   WHEN event_count < ? THEN event_count + 1
                   ELSE ?
                 END,
                 updated_at = CURRENT_TIMESTAMP`,
            )
            .bind(
              event.category,
              event.type,
              rollup.dimension,
              rollup.bucket,
              installId,
              MAX_PER_INSTALL_ROLLUP_WEIGHT,
              MAX_PER_INSTALL_ROLLUP_WEIGHT,
            ),
        ),
      );
    }
  }
  return { accepted, duplicates };
}

async function archiveFleetBatch(
  archive: R2Bucket | undefined,
  installId: string,
  events: ReadonlyArray<FleetTelemetryEventLike>,
): Promise<void> {
  if (!archive) return;
  try {
    const installHash = (await Effect.runPromise(hashKey(installId))).slice(0, 24);
    const day = new Date().toISOString().slice(0, 10);
    const key = `telemetry/fleet/${day}/${installHash}-${crypto.randomUUID()}.json`;
    await archive.put(
      key,
      JSON.stringify({ schemaVersion: 1, installIdHash: installHash, events }),
      { httpMetadata: { contentType: "application/json" } },
    );
  } catch (cause) {
    console.error(
      JSON.stringify({ message: "Failed to archive fleet telemetry batch", error: causeMessage(cause) }),
    );
  }
}

interface RollupRow {
  readonly category?: string;
  readonly event_type?: string;
  readonly dimension?: string;
  readonly bucket?: string;
  readonly events?: number;
  readonly installs?: number;
}

async function safeAll<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  try {
    const result = await db
      .prepare(sql)
      .bind(...params)
      .all<T>();
    return (result.results ?? []) as T[];
  } catch {
    return [];
  }
}

async function buildPublicStats(db: D1Database): Promise<Record<string, unknown>> {
  const installVersions = await safeAll<{ version?: string; installs?: number }>(
    db,
    `SELECT COALESCE(version, 'unknown') as version, COUNT(DISTINCT install_id) as installs
     FROM install_event_summary GROUP BY COALESCE(version, 'unknown')`,
  );
  const installRuntimes = await safeAll<{ runtime?: string; installs?: number }>(
    db,
    `SELECT COALESCE(runtime, 'unknown') as runtime, COUNT(DISTINCT install_id) as installs
     FROM install_event_summary GROUP BY COALESCE(runtime, 'unknown')`,
  );
  const usageRollups = await safeAll<RollupRow>(
    db,
    `SELECT dimension, bucket, SUM(event_count) as events, COUNT(DISTINCT install_id) as installs
     FROM fleet_telemetry_rollups WHERE category = 'usage'
     GROUP BY dimension, bucket`,
  );
  const rpcRows = await safeAll<RollupRow>(
    db,
    `SELECT bucket, SUM(event_count) as events, COUNT(DISTINCT install_id) as installs
     FROM fleet_telemetry_rollups WHERE category = 'rpc-health' AND dimension = 'rpc'
     GROUP BY bucket ORDER BY events DESC LIMIT 100`,
  );
  const poolRows = await safeAll<RollupRow>(
    db,
    `SELECT dimension, bucket, SUM(event_count) as events, COUNT(DISTINCT install_id) as installs
     FROM fleet_telemetry_rollups
     WHERE category = 'pool-intel'
     GROUP BY dimension, bucket
     HAVING COUNT(DISTINCT install_id) >= ?
     ORDER BY events DESC LIMIT 200`,
    K_ANONYMITY_THRESHOLD,
  );
  const systemoneRows = await safeAll<RollupRow>(
    db,
    `SELECT dimension, bucket, SUM(event_count) as events, COUNT(DISTINCT install_id) as installs
     FROM fleet_telemetry_rollups
     WHERE category = 'systemone-calibration'
     GROUP BY dimension, bucket
     HAVING COUNT(DISTINCT install_id) >= ?
     ORDER BY events DESC LIMIT 100`,
    K_ANONYMITY_THRESHOLD,
  );

  const versionMap = new Map<string, number>();
  for (const row of installVersions) {
    if (typeof row.version === "string") versionMap.set(row.version, Number(row.installs ?? 0));
  }
  for (const row of usageRollups) {
    if (row.dimension !== "version" || typeof row.bucket !== "string") continue;
    const installs = Number(row.installs ?? 0);
    versionMap.set(row.bucket, Math.max(versionMap.get(row.bucket) ?? 0, installs));
  }
  const versionTotal = [...versionMap.values()].reduce((sum, n) => sum + n, 0);
  const versionAdoption = [...versionMap.entries()]
    .map(([version, installs]) => ({
      version,
      installs,
      sharePct: versionTotal > 0 ? Math.round((installs / versionTotal) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.installs - a.installs || a.version.localeCompare(b.version))
    .slice(0, 50);

  const runtimeMap = new Map<string, number>();
  for (const row of installRuntimes) {
    if (typeof row.runtime === "string") runtimeMap.set(row.runtime, Number(row.installs ?? 0));
  }
  for (const row of usageRollups) {
    if (row.dimension !== "runtime" || typeof row.bucket !== "string") continue;
    const installs = Number(row.installs ?? 0);
    runtimeMap.set(row.bucket, Math.max(runtimeMap.get(row.bucket) ?? 0, installs));
  }
  const tsBun = runtimeMap.get("ts-bun") ?? 0;
  const blood = runtimeMap.get("blood") ?? 0;
  const runtimeTotal = [...runtimeMap.values()].reduce((sum, n) => sum + n, 0);
  const runtimeShare = {
    total: runtimeTotal,
    tsBun,
    blood,
    tsBunPct: runtimeTotal > 0 ? Math.round((tsBun / runtimeTotal) * 1000) / 10 : 0,
    bloodPct: runtimeTotal > 0 ? Math.round((blood / runtimeTotal) * 1000) / 10 : 0,
  };

  const rpcScorecards = rpcRows.map((row) => {
    const [endpointClass = "unknown", statusClass = "unknown", latencyMsBucket = "unknown"] =
      String(row.bucket ?? "unknown").split("|");
    return {
      endpointClass,
      statusClass,
      latencyMsBucket,
      events: Number(row.events ?? 0),
      installs: Number(row.installs ?? 0),
    };
  });
  const poolIntelPriors = poolRows.map((row) => ({
    dimension: String(row.dimension ?? "unknown"),
    bucket: String(row.bucket ?? "unknown"),
    events: Number(row.events ?? 0),
    installs: Number(row.installs ?? 0),
  }));
  const systemoneCalibration = systemoneRows.map((row) => ({
    dimension: String(row.dimension ?? "unknown"),
    bucket: String(row.bucket ?? "unknown"),
    events: Number(row.events ?? 0),
    installs: Number(row.installs ?? 0),
  }));

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    cacheSeconds: 300,
    kAnonymityThreshold: K_ANONYMITY_THRESHOLD,
    versionAdoption,
    runtimeShare,
    bloodShare: runtimeShare,
    rpcScorecards,
    poolIntelPriors,
    systemoneCalibration,
  };
}

export function registerTelemetryRoutes(app: Hono<ApiHonoEnv>): void {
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
    const optionalStringField = (name: "version" | "channel" | "platform" | "userId" | "arch") => {
      const value = body[name];
      if (value === undefined || value === null) return { ok: true as const, value: null };
      if (typeof value !== "string") return { ok: false as const };
      return { ok: true as const, value: value.slice(0, 128) };
    };
    const version = optionalStringField("version");
    const channel = optionalStringField("channel");
    const platform = optionalStringField("platform");
    const userIdField = optionalStringField("userId");
    const arch = optionalStringField("arch");
    if (!version.ok || !channel.ok || !platform.ok || !userIdField.ok || !arch.ok) {
      return c.json(
        { error: "version, channel, platform, arch, and userId must be strings when provided" },
        400,
      );
    }
    const runtimeRaw = body.runtime;
    const runtime =
      runtimeRaw === undefined || runtimeRaw === null
        ? null
        : typeof runtimeRaw === "string" && INSTALL_RUNTIMES.has(runtimeRaw)
          ? runtimeRaw
          : "invalid";
    const modeRaw = body.mode;
    const mode =
      modeRaw === undefined || modeRaw === null
        ? null
        : typeof modeRaw === "string" && INSTALL_MODES.has(modeRaw)
          ? modeRaw
          : "invalid";
    if (runtime === "invalid" || mode === "invalid") {
      return c.json({ error: "runtime must be ts-bun|blood and mode must be paper|live" }, 400);
    }

    const user = c.get("optionalUser");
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
           (install_id, event, version, channel, platform, runtime, arch, mode, user_id, first_seen_at, last_seen_at, occurrence_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1)
         ON CONFLICT(install_id, event) DO UPDATE SET
           version = COALESCE(excluded.version, install_event_summary.version),
           channel = COALESCE(excluded.channel, install_event_summary.channel),
           platform = COALESCE(excluded.platform, install_event_summary.platform),
           runtime = COALESCE(excluded.runtime, install_event_summary.runtime),
           arch = COALESCE(excluded.arch, install_event_summary.arch),
           mode = COALESCE(excluded.mode, install_event_summary.mode),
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
          runtime,
          arch.value,
          mode,
          user?.id ?? null,
        )
        .run(),
    ).pipe(
      Effect.map(() => {
        try {
          c.env.TELEMETRY_ANALYTICS?.writeDataPoint({
            indexes: [`install:${event}`],
            blobs: [event, version.value ?? "unknown", channel.value ?? "unknown", platform.value ?? "unknown", runtime ?? "unknown", mode ?? "unknown"],
            doubles: [1],
          });
        } catch {
          // Analytics Engine is best-effort observability only.
        }
        return c.json({ id });
      }),
      Effect.catch(() => Effect.succeed(c.json({ error: "Internal server error" }, 500))),
    );

    return Effect.runPromise(ping);
  });

  app.post("/v1/telemetry/fleet", async (c) => {
    const { DB } = c.env;
    const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
    const parsed = await readJsonObjectBody(c.req.raw, MAX_FLEET_BODY_BYTES);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.body;
    const installId = body.installId;
    if (
      typeof installId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(installId)
    ) {
      return c.json({ error: "installId must be a UUID" }, 400);
    }
    const rawEvents = body.events;
    if (!Array.isArray(rawEvents) || rawEvents.length === 0 || rawEvents.length > 200) {
      return c.json({ error: "events must be an array of 1-200 events" }, 400);
    }
    const events: FleetTelemetryEventLike[] = [];
    for (const raw of rawEvents) {
      const valid = validateFleetEvent(raw);
      if (valid === null) {
        return c.json({ error: "Invalid fleet telemetry event (schema/privacy fail-closed)" }, 400);
      }
      events.push(valid);
    }
    const withinLimit = await Effect.runPromise(
      rateLimitHit(DB, `rate_limit:fleet_upload:${clientIp}`, 60),
    );
    if (!withinLimit) {
      return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
    }
    try {
      const stored = await storeFleetEvents(DB, installId, events);
      await archiveFleetBatch(c.env.TELEMETRY_ARCHIVE, installId, events);
      try {
        c.env.TELEMETRY_ANALYTICS?.writeDataPoint({
          indexes: ["fleet:upload"],
          blobs: [events[0]?.category ?? "unknown", events[0]?.type ?? "unknown"],
          doubles: [stored.accepted, stored.duplicates],
        });
      } catch {
        // Analytics Engine is best-effort observability only.
      }
      return c.json({ ok: true, accepted: stored.accepted, duplicates: stored.duplicates, rejected: 0 });
    } catch (cause) {
      console.error(
        JSON.stringify({ message: "Failed to store fleet telemetry", error: causeMessage(cause) }),
      );
      return c.json({ error: "Failed to store fleet telemetry" }, 500);
    }
  });

  app.get("/v1/stats/public", async (c) => {
    const ttlMs = nonNegativeIntFromEnv(c.env.EDGE_CACHE_TTL_MS, DEFAULT_EDGE_CACHE_TTL_MS);
    const cacheKey = "stats:public";
    c.header("Cache-Control", "public, max-age=300, s-maxage=300");
    if (ttlMs > 0) {
      const cached = publicStatsCache.get(cacheKey);
      if (cached !== undefined) {
        c.header("X-Prism-Cache", "HIT");
        return c.body(cached, 200, { "Content-Type": "application/json; charset=UTF-8" });
      }
    }
    const stats = await buildPublicStats(c.env.DB);
    const body = JSON.stringify(stats);
    if (ttlMs > 0) publicStatsCache.set(cacheKey, body, ttlMs);
    c.header("X-Prism-Cache", "MISS");
    return c.body(body, 200, { "Content-Type": "application/json; charset=UTF-8" });
  });

  app.post("/v1/errors/report", async (c) => {
    const { DB } = c.env;
    const clientIp = c.req.header("CF-Connecting-IP") || "unknown";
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
    const withinLimit = await Effect.runPromise(
      rateLimitHit(DB, `rate_limit:error_report:${clientIp}`, 100),
    );
    if (!withinLimit) {
      return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
    }
    const userId = await resolveErrorUserId(c, body);
    const report = normalizeErrorReport(body).pipe(
      Effect.flatMap((normalized) =>
        upsertErrorReports(DB, c.env.TELEMETRY_ARCHIVE, userId, [normalized]).pipe(
          Effect.map((result) => c.json({ id: normalized.id, archived: result.archived > 0 })),
        ),
      ),
    );
    return Effect.runPromise(
      report.pipe(
        Effect.catch((cause) => {
          console.error(
            JSON.stringify({ message: "Failed to store error report", error: causeMessage(cause) }),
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
    const withinLimit = await Effect.runPromise(
      rateLimitHit(DB, `rate_limit:error_batch:${clientIp}`, 50),
    );
    if (!withinLimit) {
      return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
    }
    const userId = await resolveErrorUserId(c, body);
    const batch = Effect.gen(function* () {
      const validReports: NormalizedErrorReport[] = [];
      const rejected: Array<{ id: string; error: string }> = [];
      for (const report of reports) {
        const rawId = isRecord(report) && typeof report.id === "string" ? report.id : "missing id";
        const outcome = yield* Effect.result(
          normalizeErrorReport(report, batchVersion).pipe(
            Effect.mapError((error) => new TelemetryValidationError(`${error.message} (${rawId})`)),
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
      const result = yield* upsertErrorReports(DB, c.env.TELEMETRY_ARCHIVE, userId, validReports);
      return c.json({ ...result, rejected });
    });
    return Effect.runPromise(
      batch.pipe(
        Effect.catch((cause) => {
          console.error(
            JSON.stringify({ message: "Failed to store error batch", error: causeMessage(cause) }),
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
    const adminToken = c.req.header("Authorization")?.match(/^Bearer\s+(.+)$/)?.[1];
    if (!(await isAdminAuthorized(c.env, adminToken))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const ttlMs = nonNegativeIntFromEnv(c.env.EDGE_CACHE_TTL_MS, DEFAULT_EDGE_CACHE_TTL_MS);
    const cacheKey = "errors:stats";
    if (ttlMs > 0) {
      const cached = errorStatsCache.get(cacheKey);
      if (cached !== undefined) {
        c.header("X-Prism-Cache", "HIT");
        return c.body(cached, 200, { "Content-Type": "application/json; charset=UTF-8" });
      }
    }
    const body = await Effect.runPromise(
      Effect.tryPromise(() =>
        DB.prepare(
          `SELECT error_type, SUM(occurrence_count) as count, COUNT(*) as signatures,
                   MIN(first_seen_at) as first_seen_at, MAX(last_seen_at) as last_seen_at
            FROM error_logs
            WHERE first_seen_at >= datetime('now', '-1 day')
            GROUP BY error_type
           ORDER BY count DESC`,
        ).all(),
      ).pipe(
        Effect.map((result) => JSON.stringify({ stats: result.results ?? [] })),
        Effect.catch(() => Effect.succeed(null)),
      ),
    );
    if (body === null) return c.json({ error: "Failed to fetch stats" }, 500);
    if (ttlMs > 0) errorStatsCache.set(cacheKey, body, ttlMs);
    c.header("X-Prism-Cache", "MISS");
    return c.body(body, 200, { "Content-Type": "application/json; charset=UTF-8" });
  });
}

export type { Env, WaitUntilContext };
