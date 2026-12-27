---
"prism-liquidity-agent": patch
---

Extend `check:migrations` into an additive-only SQL guard: fail new migrations that drop/rename tables or columns, alter column types, create indexes without `IF NOT EXISTS`, or add columns without a `hasColumn` guard.
