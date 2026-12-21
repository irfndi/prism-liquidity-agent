---
"prism-liquidity-agent": patch
---

BR 29: read live position marks from two minimal slices (1,192 B shares + 8 B range tail) in one JSON-RPC batch instead of the 7,920 B full-position slice, cutting per-mark wire bytes by ~75% with the same validation and SDK fallback. Owner validation is preserved on the batched slice path.
