---
"prism-liquidity-agent": patch
---

fix(exit-settlement): add bounded `EXIT_SETTLEMENT_MAX_IMPACT_BPS` unwind ceiling (100–500 bps, default 100 = off) for post-close settlement sales after the standard 100 bps full + dyadic chunk quotes all fail with `price_impact_exceeded`, while keeping the 100 bps hard cap strict for entries/rebalances/normal swaps; treat `price_impact_exceeded` as transient for settlement retries within job expiry.
