---
"prism-liquidity-agent": minor
---

Render the venue paper-book reports in Blood from one shared frame

`prism dlmm-pro-paper status|list|history`, `prism orca-paper` and `prism raydium-paper` now render their human text reports through the Blood binary (`native/blood/venue_paper_frame.blood`), pinning per-venue golden frames before deleting the TypeScript formatters. `--json` is unchanged and needs no binary; with no Blood binary or a failing one, the text mode exits 1 with an actionable message pointing at `--json`.
