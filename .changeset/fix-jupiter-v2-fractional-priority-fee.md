---
"prism-liquidity-agent": patch
---

Reject non-integer or unsafe v1 `transactionConfig.priorityFee` values as invalid instead of truncating them before the priority-fee cap check, closing a fractional-lamport cap bypass.
