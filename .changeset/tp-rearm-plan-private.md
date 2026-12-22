---
"prism-liquidity-agent": patch
---

Keep `TpRearmPlan` module-private. The dead-export purge (#764) regenerated the ledger shrink-only, and this row — seeded because the interface had no production importer outside its own module — was dropped when the regeneration ran, leaving one unledgered dead type behind. Making the interface private restores the type-side ledger to exactly the entries it had before the purge: no export loses an importer, and no behavior changes.
