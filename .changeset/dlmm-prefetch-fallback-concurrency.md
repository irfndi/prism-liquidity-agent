---
"prism-liquidity-agent": patch
---

Bound DLMM client-prefetch fallback fan-out to 16 concurrent per-pool `DLMM.create` calls when `DLMM.createMultiple` fails, instead of serializing a whole chunk one create at a time (measured 32 pools at 150 ms RTT: 5.26s -> 0.71s, ~7.5x; a full 128-pool chunk scales further).
