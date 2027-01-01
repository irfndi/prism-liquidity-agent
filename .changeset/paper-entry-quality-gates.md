---
"prism-liquidity-agent": patch
---

Add two default-off, paper-only ENTRY quality gates from the loss-anatomy study (`PAPER_ENTRY_FEE_IL_FLOOR_ENABLED` / `PAPER_ENTRY_FEE_IL_FLOOR_MIN`, `PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED` / `PAPER_ENTRY_CONFIDENCE_FLOOR_MIN`). Live entries, exits and every risk/safety gate are untouched; the fee/IL gate fails open when fees are unmeasured.
