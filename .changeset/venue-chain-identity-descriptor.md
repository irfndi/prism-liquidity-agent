---
"prism-liquidity-agent": patch
---

Multi-venue seam: add `venue`/`chain_id` identity columns on the positions, snapshots and paper tables (migration v63, backfilled to `meteora-dlmm` / `solana`) and fold `engine/venue.ts` + `engine/venues/registry.ts` into a single venue descriptor (chain, pool kind, capabilities, quoting entry point, execution spec) with the legacy readers kept as projections and unchanged capabilities.
