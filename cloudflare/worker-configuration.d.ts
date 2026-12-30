// Augments Cloudflare.Env with project bindings so `import { env } from "cloudflare:test"`
// exposes DB, CACHE, TELEMETRY_ARCHIVE and the configured vars/secrets.
// This is the same effect as `wrangler types` generating a worker-configuration.d.ts.
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    CACHE: KVNamespace;
    AGENT_RELAY?: DurableObjectNamespace;
    TELEMETRY_ARCHIVE: R2Bucket;
    TELEMETRY_ANALYTICS?: AnalyticsEngineDataset;
    ALERT_QUEUE?: Queue<{ alertId: string; userId: string }>;
    ENVIRONMENT: string;
    API_BASE_URL: string;
    API_SERVICE?: Fetcher;
    TELEGRAM_BOT_TOKEN: string;
    TELEGRAM_CHAT_ID?: string;
    TELEGRAM_WEBHOOK_SECRET?: string;
    ADMIN_API_KEY?: string;
    BOT_API_SECRET?: string;
    WATCHDOG_TELEGRAM_BOT_TOKEN?: string;
    WATCHDOG_TELEGRAM_CHAT_ID?: string;
    WATCHDOG_DISCORD_WEBHOOK_URL?: string;
    WATCHDOG_WEBHOOK_URL?: string;
    WATCHDOG_ALERT_WEBHOOK_URL?: string;
    WATCHDOG_STALE_MS?: string;
    WATCHDOG_COALESCE_MS?: string;
    WATCHDOG_MAX_ALERTS_PER_RUN?: string;
    EDGE_RATE_LIMIT_MAX?: string;
    EDGE_RATE_LIMIT_WINDOW_MS?: string;
    EDGE_CACHE_TTL_MS?: string;
  }
}
