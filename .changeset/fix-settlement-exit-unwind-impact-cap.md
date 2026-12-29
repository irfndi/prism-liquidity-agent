---
"prism-liquidity-agent": patch
---

Prevent post-close exit remainders from being stranded by the static 100bps swap price-impact cap: add the opt-in bounded `EXIT_SETTLEMENT_MAX_IMPACT_BPS` (100–500, default 100 inert) used only after the 100bps full + dyadic chunk probes fail with `price_impact_exceeded`, keep entry/rebalance swaps at the 100bps cap, and treat `price_impact_exceeded` as retryable within the settlement job expiry instead of terminalizing on the first attempt.
