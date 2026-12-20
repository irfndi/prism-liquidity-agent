---
"prism-liquidity-agent": patch
---

Harden public read-only providers (Orca, Raydium, DLMM Pro, DexScreener) against stale breaker denials and wedged half-open trials:

- Breaker denials are no longer cached as provider results in the Orca/Raydium/DLMM Pro/DexScreener request caches (outcome `cacheable: false`, mirroring DeFiLlama), and DexScreener enrichment caches skip maps produced under a breaker denial, so a recovered provider is retried immediately instead of after the request-cache TTL.
- `PublicProviderBreaker` half-open trials now carry a bounded lease (30s default): an abandoned trial (caller threw or returned without recording an outcome) is reclaimed by the next probe after the lease instead of wedging the breaker until restart; added `releaseTrial()` for outcome-free release. Call sites also now pace inside their try/catch outcome recording.
- Empty `DEXSCREENER_TOKEN_API_URL` now falls back to the default token endpoint via the shared base-URL resolver, matching the pool-stats path. No token-price cache was added: the adapter price cache already dedupes to missing mints before calling.
- Tear model strengthened with a mirror oracle (post-cooldown liveness + abandoned-trial lease expiry) and service-level denial-not-cached tests for Raydium, Orca, and DLMM Pro.
