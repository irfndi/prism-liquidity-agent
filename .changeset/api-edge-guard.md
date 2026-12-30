---
"prism-liquidity-agent": patch
---

Harden the Cloudflare `prism-api` worker against request spikes (#1251): add a fast in-isolate per-IP 429 rate limiter ahead of auth/D1, cache hot GET responses (`/v1/stats/public`, `/v1/audit`, `/v1/errors/stats`), and pin single-attempt local API client behavior with tests.
