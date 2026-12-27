---
"prism-liquidity-agent": patch
---

Make settlement-job saves monotonic (no terminal revival, no submitted regression, no signature clearing, no finalize-marker rewrite) and latch `finalizeSettlementGroup` on unfinalized confirmed jobs so duplicate finalization cannot double-book.
