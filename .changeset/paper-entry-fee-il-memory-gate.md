---
"prism-liquidity-agent": patch
---

Default-off, paper-only pool fee-vs-IL memory ENTRY veto (`PAPER_ENTRY_FEE_IL_MEMORY_ENABLED` / `PAPER_ENTRY_FEE_IL_COVERAGE_ENABLED`). Skips a paper ENTER through the audited quality-gate path when a prior close on the same pool (closed strictly before the entry, valid order) claimed fees and still lost more to the non-fee leg than those fees returned, or when the pool's prior decomposed closes together captured less in fees than the non-fee leg lost — the same causal rule as the PRIS-239 simulator (`engine/cohort-fee-il.ts`). Unknown history fails open, both flags default off, and the gate never fires when `PAPER_TRADING !== true`; live behavior is unchanged.
