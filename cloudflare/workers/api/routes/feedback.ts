import { Effect } from "effect";
import { Hono } from "hono";
import { isRecord, readJsonObjectBody } from "../../shared/http";
import type { ApiHonoEnv } from "../env";
import { MAX_JSON_BODY_BYTES, generateId, hashKey, rateLimitHit } from "../lib/core";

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
    // Atomic dedupe: the unique (user_id, agent_id, hash) index rejects a
    // concurrent or retried insert in the same statement as the write, so two
    // requests can never both store (and return distinct ids for) one hash.
    const inserted = yield* Effect.tryPromise(() =>
      db
        .prepare(
          `INSERT OR IGNORE INTO feedback (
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
    const changes = (inserted as { meta?: { changes?: number } }).meta?.changes ?? 0;
    if (changes > 0) return { id: input.id, duplicate: false };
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
    return { id: input.id, duplicate: true };
  });

export function registerFeedbackRoutes(app: Hono<ApiHonoEnv>): void {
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
      issue.pipe(Effect.catch(() => Effect.succeed(c.json({ error: "Failed to store issue" }, 500)))),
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
}
