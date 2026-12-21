---
"prism-liquidity-agent": patch
---

Attribute System One report metrics per provider/model so a discontinued provider's history no longer hides the active provider's health: additive `providers` breakdowns (by provider and by provider/model: total/ok/failed/localSkips/failureRate/cacheHits/coverage/halve/spend) plus `filter`, `configured`, and `cache` note fields on the report; new `prism systemone report --provider/--model` filters applied consistently in the SQL loaders (reservations attributed via the shared request id) and the pure builder; human CLI output shows the configured provider/model and breakdown lines. Also scope shared verdict-cache hydration to the requested provider/model prefix (foreign entries no longer occupy the LRU), and scope `getSystemOneDailyStats` (status calls/spend) by the configured provider/model. Shadow-only authority unchanged.
