---
"prism-liquidity-agent": patch
---

Harden the Rust `prismd` host (kill/reap + breaker + env-scrubbed Lean subprocesses, centralized SQLite WAL/permission/retention policy, secret URL redaction in every error path, bounded HTTP bodies, RPC commitment/`error: null`/Jupiter batching, bin-history lock/prune and status-listener timeouts, zero clippy warnings) and formally verify the Shadow Hedge (`#493`) plus merged `#490`/`#491` invariants in Lean 4 with universal theorems and TS differential parity vectors.
