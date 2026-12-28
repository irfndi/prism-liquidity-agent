---
"prism-liquidity-agent": patch
---

Multi-venue seam: add the bps-normalized `PoolFacts` projection (`engine/pool-facts.ts`) with capability-gated bin/tick fields, move `quoteEnter`/`quoteExit` returning `VenueQuote` onto the venue descriptor and route the exit-impact and settlement-shortfall guards through it, and persist `chainId` from the descriptor into position writes.
