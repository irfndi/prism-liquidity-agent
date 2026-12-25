---
"prism-liquidity-agent": patch
---

The orphan-settlement sweep reuses the cycle's already-listed settlement jobs and reads only the attribution-window slice of the closed-position ledger instead of the full history.
