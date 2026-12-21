---
"prism-liquidity-agent": patch
---

Chunk bins-around prefetch JSON-RPC batches to four slices so free-tier RPC providers no longer return 429 and open the circuit breaker during a scan cycle.
