---
"prism-liquidity-agent": patch
---

feat(rpc): coalesce concurrent identical account/pool/quote reads, add bounded provider negative caching and per-endpoint breaker metrics.

- In-flight single-flight dedup for concurrent identical `getAccountInfo` / `getMultipleAccounts` reads at the adapter Connection boundary, GeckoTerminal and Data API single-pool stats, and Jupiter quote requests.
- Bounded negative cache (404/410 for 5 minutes, 403 for 60 seconds, 512-key cap) for persistent missing provider pools; transient 429/5xx stay on the breaker/backoff path.
- Jittered exponential backoff shared with the RPC retry loop, with provider `Retry-After` honoured on Data API 429 responses.
- Strict per-endpoint circuit-breaker metrics exposed through `getRpcPoolMetrics()`.
- Measured in `bench/rpc-scale-resilience.test.ts`: 12 concurrent identical reads against a 429 primary drop from 24 wire dispatches / 12 429s / 12 fallback rotations to 2 dispatches / 1 429 / 1 rotation.
