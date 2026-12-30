---
"prism-liquidity-agent": patch
---

Split the legacy v1..v57 schema migrations out of `engine/db.ts` into `engine/db/migrations/` (migration runner and chain behavior unchanged, MAX_SUPPORTED_DB_MIGRATION_VERSION stays 64), slim the opt-in-only zero-fee `RevenueConfigService` fetch/cache path, and record the `cloudflare/` cold-archive ADR (never delete D1/KV/R2/Vectorize data before a verified export).
