---
"prism-liquidity-agent": patch
---

Start the per-cycle bounded closed-ledger read at the small window its consumers actually need (trailing min-closed count or the streak window) instead of a flat 25 rows per pool; windows that are still ambiguous extend exactly as before.
