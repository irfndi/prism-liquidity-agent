---
"prism-liquidity-agent": patch
---

Write the pending-ENTER intent before the entry broadcast and clear it after the position row is saved (or on a definite pre-broadcast failure), so a crash after a confirmed entry reconciles with its real cost basis instead of zero-basis adoption.
