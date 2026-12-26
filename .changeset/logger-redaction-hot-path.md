---
"prism-liquidity-agent": patch
---

Logger emits validate the configured-secret env cache once per line, skip re-redacting already-sanitized echo/stdout chunks inside the emit scope, and serialize the sanitized audit entry without the bigint replacer, cutting the redaction hot path roughly 4x without changing log output or redaction guarantees.
