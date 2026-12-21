---
"prism-liquidity-agent": patch
---

Close lane audit gaps: warn at config load when `RWA_MARKET_HOURS_GUARD_ENABLED=true` with an empty `RWA_MINTS` list (the guard is inert; no default RWA mints are invented), refuse `prism backtest --source replay` when the effective config enables unmodeled opt-in lanes (fallen-angel, support-range, sol-bid, bidask flip, bonus stage, TP re-arm, rotation) with an actionable message and warn on synthetic runs, and document that the System One stress-halve applies only to the in-slot normal-lane ENTER (never idle-redeploy).
