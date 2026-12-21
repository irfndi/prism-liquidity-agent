---
"prism-liquidity-agent": patch
---

`prism forensics` now reports synthetic settlement recovery (`rollback:` failed-ENTRY rollbacks and `orphan:` stranded-token sweeps): confirmed job proceeds and swap spread (`execution_cost_usd`) plus rollback operation failure/retry counts, surfaced as a human section and additive JSON `syntheticSettlements` field so unbooked failed-entry recovery costs are visible without changing realized-PnL accounting.
