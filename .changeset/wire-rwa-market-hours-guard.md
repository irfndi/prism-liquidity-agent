---
"prism-liquidity-agent": patch
---

Wire the opt-in RWA market-hours guard into the live decision loop: while the US equity session is closed (including the pre-close buffer and NYSE holidays/early closes), every ENTER path on a pool holding an `RWA_MINTS` leg is rejected with an audited `[rwa-market-closed]` decision (normal, launch/runner, hot-window, fallen-angel, idle-redeploy and applied agent proposals, paper and live) and every open position on that pool receives a deterministic confidence-1 EXIT independent of mark freshness. Disabled default stays fully inert; docs and notes now match the wired behavior.
