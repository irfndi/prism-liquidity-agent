---
"prism-liquidity-agent": patch
---

perf(systemone): context-scope batch questions (core regime set only; OOR/freeze-token/rotation/proposal/alert questions requested only when relevant), compact wire state by omitting null optional fields with units only for present fields, use regime-meaningful drift/volatility cache buckets, hydrate unexpired ok verdicts on startup, and add an opt-in fail-open cross-profile shared verdict cache (`SYSTEMONE_SHARED_CACHE_PATH`).
