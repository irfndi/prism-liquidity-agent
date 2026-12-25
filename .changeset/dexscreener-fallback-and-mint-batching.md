---
"prism-liquidity-agent": patch
---

perf(scan): batch cold-path DexScreener/GeckoTerminal stats fallbacks and mint-authority lookups per cycle — replacing serial per-pool single GETs and per-mint RPCs with multi-pool / multi-account batches while keeping fail-open nulls, provider breakers, statsSource tagging, and the 1h mint-authority cache intact.
