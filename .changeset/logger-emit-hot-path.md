---
"prism-liquidity-agent": patch
---

Trim the logger emit hot path: redact a logger's `component` once at `createLogger` instead of on every line, short-circuit `redactSecrets` for sub-8-char identifier text (all configured secret candidates are >= 8 chars and URL-credential shapes require `=` or `://`), and skip the duplicate `getAuditFd` call when no rotation is due. Emit cost on the audit device drops from 13.66 us to 7.42 us per `info` line with data and from 7.25 us to 4.28 us per bare `debug` line (best-of-interleaved A/B), with identical redaction output.
