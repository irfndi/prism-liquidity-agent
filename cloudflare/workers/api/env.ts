export interface AlertQueueMessage {
  readonly alertId: string;
  readonly userId: string;
}

export interface Env {
  DB: D1Database;
  CACHE: KVNamespace;
  /** Durable Object namespace for the opt-in E2EE relay (absent = 503). */
  AGENT_RELAY?: DurableObjectNamespace;
  TELEMETRY_ARCHIVE?: R2Bucket;
  TELEMETRY_ANALYTICS?: AnalyticsEngineDataset;
  ALERT_QUEUE?: Queue<AlertQueueMessage>;
  ENVIRONMENT?: string;
  ADMIN_API_KEY?: string;
  // Shared secret the Telegram bot worker presents as X-Bot-Api-Secret for
  // telegram_id-keyed endpoints. Unset means those endpoints fail closed.
  BOT_API_SECRET?: string;
  // Optional dead-man's-switch watchdog destinations (env-only; never D1).
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  WATCHDOG_TELEGRAM_BOT_TOKEN?: string;
  WATCHDOG_TELEGRAM_CHAT_ID?: string;
  WATCHDOG_DISCORD_WEBHOOK_URL?: string;
  WATCHDOG_WEBHOOK_URL?: string;
  WATCHDOG_ALERT_WEBHOOK_URL?: string;
  WATCHDOG_STALE_MS?: string;
  WATCHDOG_COALESCE_MS?: string;
  WATCHDOG_MAX_ALERTS_PER_RUN?: string;
  // In-isolate edge guard knobs (see lib/edge-guard.ts).
  EDGE_RATE_LIMIT_MAX?: string;
  EDGE_RATE_LIMIT_WINDOW_MS?: string;
  EDGE_CACHE_TTL_MS?: string;
}

export interface AuthenticatedUser {
  readonly id: string;
  readonly tier: string;
  readonly telegram_id: string | null;
  readonly created_at: string | null;
}

export interface ApiVariables {
  apiKey: string;
  user: AuthenticatedUser;
  optionalUser?: AuthenticatedUser;
}

export type ApiHonoEnv = {
  Bindings: Env;
  Variables: ApiVariables;
};
