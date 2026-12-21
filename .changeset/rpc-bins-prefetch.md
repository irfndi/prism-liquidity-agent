---
"prism-liquidity-agent": patch
---

Cut free-tier RPC demand in the bin/mark hot reads without weakening freshness: stop clearing the immutable per-(pool, binId) bin-price cache on mutating transactions (active ids still re-read every cycle; only the immutable price survives invalidation); batch-prefetch the ±20 bin windows at cycle top — one JSON-RPC batch per ≤100 heterogeneous slices across the scan set plus one `getMultipleAccountsInfo` verify round — recording only verify-matching pools into the bins-around memo so moved/malformed pools fall back to the existing per-pool verified torn-window path unchanged; and read position marks with a single 7920 B slice instead of separate head/tail reads, decoded locally with identical validation, owner, and exact-total semantics (anomalies still fail closed to the SDK read).
