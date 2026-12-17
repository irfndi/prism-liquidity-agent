---
"prism-liquidity-agent": patch
---

Preserve normal-lane TP ladders at the accepted `TRAILING_STOP_PCT` boundaries `0` and `1` (invalid stops still fail closed), keep breaker-denied DefiLlama chunks out of the request cache so a concurrently closed breaker can serve later requests, and record the credited priced partial reward sum on autonomous exit sweeps so settlement prior-reward subtraction matches the cumulative credit even when another swept reward was unpriced.
