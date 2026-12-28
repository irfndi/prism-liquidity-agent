---
"prism-liquidity-agent": patch
---

Multi-venue seam: add `venue`/`chain_id` identity columns on the positions, snapshots and paper tables (migration v63, backfilled to `meteora-dlmm` / `solana`) and fold the capability table and execution registry into a single venue descriptor in `engine/venue.ts` (chain, pool kind, capabilities, quoting entry point, execution spec) with the legacy readers kept as projections and unchanged capabilities.
