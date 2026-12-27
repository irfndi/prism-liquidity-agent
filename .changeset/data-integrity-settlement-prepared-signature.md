---
"prism-liquidity-agent": patch
---

Persist the signed prepared-swap signature on the `prepared` settlement job row so a crash at broadcast can be resolved on-chain instead of expiring to operator reconciliation.
