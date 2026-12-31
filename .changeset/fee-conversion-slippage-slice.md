---
"prism-liquidity-agent": patch
---

Fee-conversion retries now slice a failing chunk down the dyadic ladder (full → 50% → 25%) on Jupiter's 6001/0x1771 slippage failures and the adapter's simulated min-out mismatch, not only on the 100 bps price-impact cap, so a small illiquid sale re-quotes a smaller chunk instead of terminalizing after six identical failures. Merging a newly claimed amount into a pending row also revives its retry budget (attempts reset, next retry back to the base backoff) instead of inheriting attempts spent on an earlier dust amount.
