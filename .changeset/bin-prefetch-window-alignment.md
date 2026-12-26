---
"prism-liquidity-agent": patch
---

Fix batched bin prefetch decoding so a target whose window fails to decode still consumes all of its query slots, keeping the next pool's windows aligned with its own bytes.
