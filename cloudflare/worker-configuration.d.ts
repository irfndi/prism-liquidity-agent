// Augments Cloudflare.Env with project bindings so `import { env } from "cloudflare:test"`
// exposes DB, CACHE, TELEMETRY_ARCHIVE and the configured vars/secrets.
// This is the same effect as `wrangler types` generating a worker-configuration.d.ts.
declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    CACHE: KVNamespace;
    TELEMETRY_ARCHIVE: R2Bucket;
    ENVIRONMENT: string;
    API_BASE_URL: string;
    API_SERVICE?: Fetcher;
    FEE_WALLET_ADDRESS?: string;
    TELEGRAM_BOT_TOKEN: string;
    TELEGRAM_WEBHOOK_SECRET?: string;
    ADMIN_API_KEY?: string;
    BOT_API_SECRET?: string;
  }
}
