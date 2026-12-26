---
"prism-liquidity-agent": patch
---

Cache validated address lookup table contents for 60 s in the swap adapter so the prepare decode and simulate key expansion read each table once per swap instead of twice.
