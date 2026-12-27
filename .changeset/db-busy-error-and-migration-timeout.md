---
"prism-liquidity-agent": patch
---

Surface persistent SQLite lock contention during the schema guard as a distinct `DatabaseBusyError` instead of a schema-mismatch upgrade prompt, and raise the busy timeout while pending migrations run so a concurrent writer is not aborted after 5s.
