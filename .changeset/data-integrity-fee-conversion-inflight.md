---
"prism-liquidity-agent": patch
---

Add a claim lease and persisted broadcast signature to the fee-conversion retry queue so retries resolve an already-broadcast swap instead of re-selling the same tokens, and keep a confirmed swap when output pricing fails.
