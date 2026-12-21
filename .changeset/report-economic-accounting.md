---
"prism-liquidity-agent": patch
---

Add an additive `economicAccounting` block to `prism report`: reports closed-trade net realized PnL alongside synthetic settlement recovery (`rollback:` / `orphan:` confirmed jobs, recovered proceeds, and unbooked `execution_cost_usd` swap spread) with explicit provenance and an `economicNetIncludingSettlementSpreadUsd` adjusted-net field. Closed-trade performance cohorts and the Fabriq/LP-score diagnostic are unchanged.
