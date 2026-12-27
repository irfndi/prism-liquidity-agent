---
"prism-liquidity-agent": patch
---

Write a restorable pre-migration SQLite snapshot beside the database before pending migrations run, so a binary rollback after a schema bump has a previous-schema restore point without relying on a manual pre-deploy backup.
