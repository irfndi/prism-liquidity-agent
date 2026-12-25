/**
 * Alchemy composition root (Infrastructure-as-Effects) for the Prism
 * Cloudflare subproject. One typed program declares both Workers plus the
 * D1 / KV / R2 / Vectorize resources in the account.
 *
 * Docs (ground truth, v2 Effect line, npm `@alchemy.run/cloudflare@2.0.0-beta.88`):
 *  - Workers (async env prop): https://alchemy.run/cloudflare/compute/workers
 *  - D1:        https://alchemy.run/cloudflare/data/d1
 *  - KV:        https://alchemy.run/cloudflare/data/kv
 *  - R2:        https://alchemy.run/cloudflare/data/r2
 *  - Vectorize: https://alchemy.run/cloudflare/ai/vectorize
 *  - Secrets & env: https://alchemy.run/cloudflare/security/secrets-env
 *
 * ADOPTION: every resource below carries an EXPLICIT physical name/title
 * matching the resources already live in the Cloudflare account. On a first
 * deploy with empty state, each provider's `read` finds the live resource by
 * name and adopts it — no `--adopt` flag and no destructive create. Explicit
 * `name`/`title` also bypasses alchemy's `${app}-${stage}-${id}` physical-name
 * generator, so the `prod` stage never renames anything; the stage only scopes
 * the alchemy state keyspace. Renaming any of these would break adoption and,
 * for the immutable resources, trigger a destructive replace.
 *
 * SINGLE STAGE: this project deploys one production stack (`--stage prod`).
 * There are deliberately no per-PR preview stages — the shared production D1
 * must never be destroyed by a PR closing.
 */
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

// ---------------------------------------------------------------------------
// Data resources (shared physical identity — exact live names)
// ---------------------------------------------------------------------------

/**
 * D1: `prism-db`. Shared by BOTH workers via the `DB` binding.
 *
 * GUARDRAIL — do not change `name` / `jurisdiction` / `primaryLocationHint`
 * (or the account): each is creation-immutable, and editing it makes the
 * provider plan a destructive REPLACE (drop + recreate the production DB).
 * The wrangler-applied migrations are recognized through the wrangler-compatible
 * `d1_migrations` tracking table and skipped on adopt; new files apply on deploy.
 */
export const database = Cloudflare.D1.Database("database", {
  name: "prism-db",
  migrations: "../migrations",
});

/** KV: `prism-cache` (title is the adopted identity). Shared via the `CACHE` binding. */
export const cache = Cloudflare.KV.Namespace("cache", {
  title: "prism-cache",
});

/**
 * R2: `prism-backups`.
 *
 * NOTE: release/canary CI writes release bundles to this bucket OUT-OF-BAND
 * (`npx wrangler r2 object put` in release.yml / ci.yml). No Worker binds it;
 * it stays declared here so the adopted bucket remains under stack management —
 * never run `alchemy destroy` / a replace against it.
 */
export const backups = Cloudflare.R2.Bucket("backups", {
  name: "prism-backups",
});

/** R2: `prism-telemetry`, bound as `TELEMETRY_ARCHIVE` on the API Worker. */
export const telemetryArchive = Cloudflare.R2.Bucket("telemetryArchive", {
  name: "prism-telemetry",
});

/**
 * Vectorize: `prism-memory`.
 *
 * No Worker binds this index anymore; it stays declared so the adopted index
 * remains under stack management. `dimensions` and `metric` MUST match the
 * live index: a Vectorize index is immutable, and an adoption diff with either
 * omitted would plan a REPLACE (delete + recreate an EMPTY index, losing every
 * embedding).
 */
export const memory = Cloudflare.Vectorize.Index("memory", {
  name: "prism-memory",
  dimensions: 384,
  metric: "cosine",
});

/**
 * Workers Analytics Engine dataset for high-volume opt-in usage telemetry
 * (#896 Phase 1). No raw events/install ids: only bucketed counters.
 */
export const telemetryAnalytics = Cloudflare.AnalyticsEngine.Dataset("telemetryAnalytics", {
  dataset: "prism_telemetry_events",
});

/**
 * Cloudflare Queue for alert delivery (API → ALERT_QUEUE → Telegram bot
 * consumer), replacing the retired alert-flush GitHub Actions cron (#896
 * Phase 0). Failed deliveries dead-letter to a bounded DLQ.
 */
export const alertQueueResource = Cloudflare.Queues.Queue("alertQueue", {
  name: "prism-alert-queue",
});
export const alertDeadLetterQueue = Cloudflare.Queues.Queue("alertDeadLetterQueue", {
  name: "prism-alert-dlq",
});

// ---------------------------------------------------------------------------
// Workers — plain Hono modules, bound as async Workers. Secrets are
// `Config.Redacted("<NAME>")` values: resolved from CI env vars at deploy
// time and uploaded as Cloudflare `secret_text`.
//
// BUNDLING: `main` points at PREBUILT single-file ESM bundles
// (`bun run build:workers` at the workspace root, chained by `deploy`) and
// `bundle: false` makes Alchemy upload them byte-for-byte (Wrangler's
// `no_bundle` contract — no rolldown, no minification, no transformation).
// Deliberate: alchemy@2.0.0-beta.64's rolldown pipeline stripped the Hono
// route registrations from our entries in production deploys — uploads
// "succeeded" but workers answered 404 for every path. esbuild reproduces
// the wrangler-era bundling that ran production for months.
// ---------------------------------------------------------------------------

const compatibility = {
  date: "2026-07-20",
  flags: ["nodejs_compat"],
};

// Deploy-time environment (optional watchdog secrets are uploaded only when
// supplied); avoids requiring @types/node in the infra package.
const deployEnv =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

// Workers Observability: logs and traces enabled. Every invocation is logged;
// traces are head-sampled at 10% to keep telemetry volume and cost bounded.
// Field names are the Cloudflare API camelCase.
const observability = {
  enabled: true,
  headSamplingRate: 1,
  logs: {
    enabled: true,
    headSamplingRate: 1,
    persist: true,
    invocationLogs: true,
  },
  traces: {
    enabled: true,
    headSamplingRate: 0.1,
    persist: true,
  },
};

/** API worker — `prism-api.irfndi.workers.dev`. */
// Legacy FEE_WALLET_ADDRESS is intentionally no longer bound (#896/#892).
export const api = Cloudflare.Worker("api", {
  name: "prism-api",
  main: "../dist/api/index.mjs",
  bundle: false,
  compatibility,
  observability,
  // Dead-man's-switch watchdog (#896 Phase 1): Cron Trigger checks stale live
  // heartbeats every 5 minutes.
  crons: ["*/5 * * * *"],
  env: {
    // Native Cloudflare bindings (least privilege: only what the API uses).
    DB: database,
    CACHE: cache,
    TELEMETRY_ARCHIVE: telemetryArchive,
    TELEMETRY_ANALYTICS: telemetryAnalytics,
    ALERT_QUEUE: alertQueueResource,
    // Plain vars (literal string -> `plain_text`).
    ENVIRONMENT: "production",
    WATCHDOG_STALE_MS: "900000",
    WATCHDOG_COALESCE_MS: "3600000",
    WATCHDOG_MAX_ALERTS_PER_RUN: "25",
    // Secrets (Config.Redacted -> `secret_text`, read from CI env at deploy).
    BOT_API_SECRET: Config.Redacted("BOT_API_SECRET"),
    ADMIN_API_KEY: Config.Redacted("ADMIN_API_KEY"),
    // Optional watchdog destinations: uploaded only when supplied at deploy
    // time (secrets remain env-only, never D1).
    ...(deployEnv.TELEGRAM_BOT_TOKEN
      ? { TELEGRAM_BOT_TOKEN: Config.Redacted("TELEGRAM_BOT_TOKEN") }
      : {}),
    ...(deployEnv.WATCHDOG_TELEGRAM_CHAT_ID
      ? { WATCHDOG_TELEGRAM_CHAT_ID: Config.Redacted("WATCHDOG_TELEGRAM_CHAT_ID") }
      : {}),
    ...(deployEnv.WATCHDOG_DISCORD_WEBHOOK_URL
      ? { WATCHDOG_DISCORD_WEBHOOK_URL: Config.Redacted("WATCHDOG_DISCORD_WEBHOOK_URL") }
      : {}),
    ...(deployEnv.WATCHDOG_WEBHOOK_URL
      ? { WATCHDOG_WEBHOOK_URL: Config.Redacted("WATCHDOG_WEBHOOK_URL") }
      : {}),
  },
});

/** Telegram bot worker — `prism-telegram-bot.irfndi.workers.dev`. */
export const telegramBot = Cloudflare.Worker("telegramBot", {
  name: "prism-telegram-bot",
  main: "../dist/telegram-bot/index.mjs",
  bundle: false,
  compatibility,
  observability,
  env: {
    // Shares the SAME database and KV namespace as the API worker.
    DB: database,
    CACHE: cache,
    // Plain var: the workers.dev HTTPS URL the bot calls (NOT a service binding).
    API_BASE_URL: "https://prism-api.irfndi.workers.dev",
    // Service binding to the API worker. Cloudflare rejects worker->worker
    // fetches over the same-zone workers.dev hostname (error 1042); the
    // binding is the sanctioned transport. `api` is declared above, so no TDZ.
    API_SERVICE: api,
    // Secrets.
    TELEGRAM_BOT_TOKEN: Config.Redacted("TELEGRAM_BOT_TOKEN"),
    TELEGRAM_WEBHOOK_SECRET: Config.Redacted("TELEGRAM_WEBHOOK_SECRET"),
    BOT_API_SECRET: Config.Redacted("BOT_API_SECRET"),
  },
});

// ---------------------------------------------------------------------------
// Stack
// ---------------------------------------------------------------------------

export default Alchemy.Stack(
  "prism",
  {
    providers: Cloudflare.providers(),
    // Remote state store (worker + Durable Object, account-level Secrets
    // Store). REQUIRED for CI runners (no local disk state). One-time
    // bootstrap: `bun alchemy cloudflare bootstrap` (or the interactive
    // prompt on first `alchemy deploy`). In CI, `CI=true` (auto in GitHub
    // Actions) resolves the store credentials from the Secrets Store.
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // Deploy data resources FIRST so the D1 migration tracking / adoption
    // resolves (and pending migrations apply) before the Workers that bind
    // them.
    const db = yield* database;
    yield* cache;
    yield* backups;
    yield* telemetryArchive;
    yield* memory;
    yield* telemetryAnalytics;
    const alertQueue = yield* alertQueueResource;
    const alertDlq = yield* alertDeadLetterQueue;

    const apiWorker = yield* api;
    const botWorker = yield* telegramBot;

    // Alert queue consumer: the Telegram bot worker consumes ALERT_QUEUE
    // messages and dead-letters after bounded retries.
    yield* Cloudflare.Queues.Consumer("alertConsumer", {
      queueId: alertQueue.queueId,
      scriptName: botWorker.workerName,
      deadLetterQueue: alertDlq.queueName,
      settings: {
        batchSize: 10,
        maxConcurrency: 1,
        maxRetries: 5,
        maxWaitTimeMs: 5000,
        retryDelay: 30,
      },
    });

    return {
      databaseName: db.databaseName,
      apiWorkerUrl: apiWorker.url,
      botWorkerUrl: botWorker.url,
    };
  }),
);
