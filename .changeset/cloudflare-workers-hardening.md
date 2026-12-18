---
"prism-liquidity-agent": patch
---

Harden the Cloudflare workers: least-privilege bindings (remove unused `BACKUPS`/`MEMORY`/`TELEGRAM_BOT_TOKEN`/dead bot URL env from the API worker, add `TELEMETRY_ARCHIVE` to generated test bindings, use `satisfies ExportedHandler<Env>` with `ExecutionContext`), bounded JSON request bodies (413 on oversized Content-Length or streamed payloads), payload validation for error telemetry/feedback/revenue/installs/fee-wallet, strict 32-byte base58 Solana address and `platformFeeRate` (≤10%) validation, fail-closed `/v1` auth middleware with explicit public/admin/bot-secret allowlists, SHA-256 digest `crypto.subtle.timingSafeEqual` secret comparisons, no runtime DDL in `rateLimitHit`, deferred sampled `api_keys.last_used_at` writes via `ctx.waitUntil`, structured JSON logging with redacted URLs/tokens, and Workers Observability logs/traces enablement.
