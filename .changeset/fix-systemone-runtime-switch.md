---
"prism-liquidity-agent": patch
---

Isolate System One breaker/budget state per provider:model so a hot provider switch (e.g. Clef-2 → OpenCode Go Gemini) never inherits the previous provider's cooldown; persist per-day local-skip counts (`localSkipsToday` in `prism status`); account OpenCode Go `usage.list_cost`/`cost` instead of fictitious list pricing; isolate batch answers per pool, add one transient retry and 429 diagnostics; coalesce shared-cache writes per batch with per-prefix caps.
