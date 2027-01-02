---
"prism-liquidity-agent": minor
---

feat(venues): add the TS → Lean → Blood venue allocation capital router.

The read-only venue allocation framework now owns a fixed-point integer capital
router (`engine/venue-allocation-router.ts`) with a Lean twin
(`venue_allocation_promoted` / `venue_allocation_weight_bps`) and a Blood
`venue-allocation-router` kernel family:

- Promotion requires the master switch, at least 50 priced closes, a 7-day
  observation window and a strictly positive net-EV lower confidence bound
  (basis points); any single miss routes zero.
- Capital splits 10,000 bps equally across promoted venues under each venue's
  ceiling, so the batch never allocates past 100% and no venue exceeds its cap.
- The router takes no position, mark or exit state: EXIT sovereignty is
  structural and proven as a Lean law.
- `prism forensics --venue-allocation` gains an additive `router` diagnostic
  block (`applied: false`) and an opt-in `PRISM_BLOOD_VENUE_ROUTER=shadow|primary`
  seam; unset keeps the report byte-identical, and the TypeScript oracle remains
  the fallback/parity reference.

No database migration, no config change and no live routing consumer.
