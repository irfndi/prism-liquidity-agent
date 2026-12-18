---
"prism-liquidity-agent": patch
---

BR 19/21: batch active-bin slice reads across the scan set, serve immutable cached bin prices without redundant slot reads, and fetch split bin-array windows in one JSON-RPC batch.
