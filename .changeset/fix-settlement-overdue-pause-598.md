---
"prism-liquidity-agent": patch
---

Fix a fail-open settlement pause: when persisting the `settlement_overdue` safety pause failed, the settlement phase's unconditional DB re-read overwrote the newly armed in-memory pause with the stale DB row, so the agent could submit ENTER/REBALANCE while settlements were stuck. The arm/resolve apply now tracks write success — a failed arm stays armed fail-closed in memory and retries the write next cycle, and a failed resolve reverts to armed instead of lifting the pause — with warning logs for both.
