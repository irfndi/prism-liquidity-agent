---
"prism-liquidity-agent": patch
---

Fix public-provider breaker denials being cached as definitive reads in the Orca, Raydium, and DLMM Pro market services (#603, #604, #605): breaker denials now return `cacheable: false` (mirroring DefiLlama) so the same key retries immediately once the breaker closes, while real provider failures keep their existing negative caching. Also bound a claimed half-open trial in `PublicProviderBreaker` (30s default) so a caller that returns or throws before recording an outcome cannot wedge the breaker forever, and fall back to the default endpoint when `DEXSCREENER_TOKEN_API_URL` is set to an empty string.
