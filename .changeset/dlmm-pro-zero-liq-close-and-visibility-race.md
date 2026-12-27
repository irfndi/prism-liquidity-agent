---
"prism-liquidity-agent": patch
---

Fix live DLMM Pro ENTER recovery and cleanup:

- `closePosition` now closes zero-liquidity orphans (open landed, `addLiquidity` failed) by deriving `tickRanges` from every initialized slot instead of the empty funded set, so the SDK no longer throws `PoolError 6037`; `removeLiquidity` still runs only over funded slots.
- `cleanupEntryIntent` logs a redacted structured warning when the orphan close fails instead of silently returning `null`.
- `openPosition`/`openMultiRangePosition` wait (bounded polling, confirmed commitment) until the new position account is owned by the DLMM Pro program before sending `addLiquidity`, and retry once after a preflight-only `AccountOwnedByWrongProgram` (3007 / 0xbbf) simulation failure — never after a broadcast.
