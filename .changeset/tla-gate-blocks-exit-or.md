---
"prism-liquidity-agent": patch
---

Strengthen the W15 fast-exit TLA+ model: the `GateBlocksExit` defect now suppresses an EXIT when either the ENTER gate or the cooldown is active, so regressions where one alone blocks an EXIT are detected.

Also refresh the tla-blood canary's expected distinct-state counts for the two Cooldown negative controls after the Cooldown spec changes on main.
