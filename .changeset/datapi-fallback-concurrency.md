---
"prism-liquidity-agent": patch
---

Bound the Meteora Data API per-pool fallback fan-out to 16 concurrent detail fetches instead of serializing a failed 100-pool batch chunk one request at a time (measured 50 pools at 150 ms RTT: 7.79s -> 0.81s, ~9.6x).
