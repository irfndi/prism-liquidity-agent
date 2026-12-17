---
"prism-liquidity-agent": patch
---

Fix four stateful guard bugs surfaced by Tear models: stale in-flight fetches no longer repopulate `BoundedTtlCache` or evict newer fetches after `clear()`, future-dated copy-signal observations are pruned instead of bypassing retention, bid-ask flips fail closed when the 24h price change is unknown, and `PublicProviderBreaker` admits only one concurrent half-open trial.
