---
"prism-liquidity-agent": patch
---

Add a SQLite migration version guard (`scripts/check-migrations.ts`) that validates the live migration list in `engine/db.ts` and `engine/db/*.ts` for duplicates, gaps, and non-integer versions, keeps `MAX_SUPPORTED_DB_MIGRATION_VERSION` in sync with the highest migration, and fails when a branch adds a migration version already taken on `origin/main`. Covered by `bench/check-migrations.test.ts`, including a check against the real repository migration files.
