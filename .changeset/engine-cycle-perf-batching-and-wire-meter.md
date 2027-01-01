---
"prism-liquidity-agent": patch
---

Engine cycle performance: batch the candidate screener's per-pool Blood kernel round-trips (fee-rate band, volume-authenticity floor, bin-utilization) into one round-trip per phase, measure in-memory fetch request bodies without a WHATWG Request copy in the wire meter, and reuse the wire-bytes logger instead of rebuilding it every cycle. No behaviour changes.
