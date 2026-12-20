---
"prism-liquidity-agent": patch
---

Harden the frozen harness contracts and PnL card: close the SQLite handle and refuse newer schemas before any migration/PRAGMA write (corrupt versions fail closed), validate CLI/MCP error envelopes and optional fields, add `code`/`message` to the HTTP read-model 503 error, surface structured approve/reject failure envelopes, guard the PnL card/report against non-finite metrics, invalid or far-future timestamps, and broader secret/path/host/control-character redaction, and keep report analytics failures typed.
