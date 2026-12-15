---
"prism-liquidity-agent": patch
---

Make the TX-history backfill sweep work with zero paid keys: it now rotates over the same deduped multi-RPC pool as the adapter (`parseRpcPoolUrls(primary, fallback)` — a 429-exhausted Helius leg parks and fails over to the keyless public legs instead of wedging the watermark), and when no Helius host/key is configured (or the enhanced fetch fails) it falls back to a keyless standard-RPC scan — DLMM candidate detection by instruction decode and wallet token deltas from `getTransaction` pre/post token balances. Helius enhanced is now optional. Watermark semantics are unchanged: it still advances only on a complete sweep.
