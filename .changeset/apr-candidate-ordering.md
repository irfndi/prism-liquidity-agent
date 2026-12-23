---
"prism-liquidity-agent": patch
---

Order the positionless candidate tail by measured fee APR

A cycle evaluates its candidate tail in discovery order and a 3-slot book
fills from the first three admissible rows, so a measured-hot pool further
down the tail is never reached: measured 2026-12-23, a 746.7 % APR pool was
refused 59 times in 20 minutes by `[alloc-gate] Max open positions reached
(3/3)` while the book held three lower-yield normal positions.

`engine/scan-set.ts` now owns the ordering rule end to end: `buildActiveScanSet`
takes the per-pool fee observations (`feeAprByPool`) and ranks the tail
descending by the last **measured** fee APR. Provenance lives in the module
(`rankableMeasuredApr`), so no call site can rank a modeled (gecko/DexScreener)
or fabricated (heuristic) APR, and a non-finite print is unknown. Pools with no
rankable print keep their discovery order at the END — an unmeasured value never
outranks a measured one — and ties fall back to discovery index, so the order is
deterministic.

The cycle-budget resume is now by POOL IDENTITY, not by index: a
`SCAN_CYCLE_BUDGET_MS`-truncated sweep records its unvisited remainder
(`positionlessPendingTail`) and the next rebuild leads with it. A positional
cursor was only a stable resume point while the tail was discovery-ordered —
with a tail re-sorted each cycle the same index names a different pool, which
can leave a skipped candidate unevaluated indefinitely (measured failure mode:
a one-evaluation budget re-evaluating `A,B,C,C,A,C,C…` and starving `B`).

Held pools still scan first. Ordering only — no lane gains a size or a posture
change.
