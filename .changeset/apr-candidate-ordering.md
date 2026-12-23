---
"prism-liquidity-agent": patch
---

Order the positionless candidate tail by measured fee APR

A cycle evaluates its candidate tail in discovery order and a 3-slot book
fills from the first three admissible rows, so a measured-hot pool further
down the tail is never reached: measured 2026-12-23, a 746.7 % APR pool was
refused 59 times in 20 minutes by `[alloc-gate] Max open positions reached
(3/3)` while the book held three lower-yield normal positions.

`orderCandidatesByMeasuredApr` (`engine/scan-set.ts`, pure) sorts the tail
descending by the pool's last Data-API-measured fee APR; pools with no
measured print keep their discovery order at the END so an unmeasured entrant
can never outrank a measured hot pool and a cold starter still gets evaluated.
Modeled (gecko) and fabricated (heuristic) fees never rank a candidate, the
same provenance rule the runner lane applies. Held pools still scan first and
the cycle-budget rotation still applies to the ordered tail, so a
budget-truncated cycle resumes where it stopped. Ordering only — no lane
gains a size or a posture change.
