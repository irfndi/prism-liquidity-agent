---
"prism-liquidity-agent": patch
---

Make TA exhaustion exits profit-only, and anchor rebalance interval/grace-floor/cooldown gates on the later of entry time and last rebalance so fresh positions cannot bypass them.
