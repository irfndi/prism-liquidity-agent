---
"prism-liquidity-agent": patch
---

Fix a cooldown horizon-shrink bug: when the existing pool-cooldown read fails transiently at an arm site (trailing-sum kill switch, consecutive-loss breaker, exit cooldown), the arm now defers and latches the fail-closed ENTER block instead of treating the unreadable row as empty and INSERT OR REPLACE-ing a shorter desired horizon over a longer active one.
