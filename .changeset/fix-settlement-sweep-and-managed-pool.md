---
"prism-liquidity-agent": patch
---

Settlement finalization no longer double-counts exit-swept fees or LM rewards: sale-derived realized PnL and actualization residuals now use pre-sweep cumulative fees/rewards because the sweep proceeds are already inside the settlement withdrawal/sale total. Held-position pools also count as managed pools for the ENTER guard, so a second position up to `MAX_POSITIONS_PER_POOL` is no longer skipped as unmanaged.
