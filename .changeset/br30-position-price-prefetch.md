---
"prism-liquidity-agent": patch
---

BR 30: prefetch all tracked live-position leg mints in one batched Jupiter Price v3 request at the top of the pool loop, so per-position mark reads hit the price cache instead of issuing one 2-mint request (and one 2.5 s Jupiter pacer slot) per position.
