---
"prism-liquidity-agent": patch
---

Make the safety-pause upsert conditional so a stale arm cannot reopen a resolved pause, a resolution lands once, and a newer arm can still re-arm it.
