---
"prism-liquidity-agent": patch
---

Drop the dead `effective_min_benefit_cents` input from the rebalance-force Blood parity fixture force_ok rows (it never affected the force verdict), the generator and the parity schema.
