---
"prism-liquidity-agent": patch
---

The per-cycle sentinel audit rows (`[capital-policy]`, `[derived-money]`, `[market-stage]`) are written to the ledger at most hourly while their content is unchanged, instead of every cycle.
