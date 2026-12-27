---
"prism-liquidity-agent": patch
---

Close dangling entry `execution_operations` on both early-return branches (fail on planned-bounds error, mark submitted on an on-chain position with bounds failure) and age-bound active entry mints so stale operations stop pinning ATA rent forever.
