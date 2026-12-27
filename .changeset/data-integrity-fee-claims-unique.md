---
"prism-liquidity-agent": patch
---

Enforce one `fee_claims` row per non-empty transaction signature (deduplicating legacy rows), make fee-claim inserts idempotent, and give exit-sweep claims a deterministic id so retries do not double-count proceeds.
