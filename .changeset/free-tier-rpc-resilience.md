---
"prism-liquidity-agent": patch
---

Improve free-tier RPC reliability and cut request demand without weakening safety or EXIT freedom: learn JSON-RPC batch-incapable endpoints (Pocket 400 `-32600`) without circuit strikes and route batches only to capable legs; raise the DLMM client LRU bound from 32 to 128 so an 80-pool active set stays warm across cycles; add a 60 s negative cache for failed mint-authority reads so outages do not retry the same mint per pool; add a cached safety-rejection fast path that skips `getPoolState` for positionless still-rejected pools while re-running the real safety screen and keeping held positions on the full path; add opt-in `RPC_POOL_STRATEGY=spread` to load-balance across independent free provider quotas (default stays `sticky`). Includes tests, docs, and the free-tier research note.
