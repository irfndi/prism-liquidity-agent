---
"prism-liquidity-agent": patch
---

bench: add `bench:public`, a re-runnable public-data benchmark that compares captured paper fees against the pool's own published fee APR, cross-checks 24h volume and TVL across Meteora, GeckoTerminal and DexScreener, and joins DefiLlama yields on the token-mint pair plus binStep. Measurement only — it reads the paper database and calls public APIs, and no engine behaviour changes.
