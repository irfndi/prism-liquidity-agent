---
"prism-liquidity-agent": patch
---

Wire the `quote_impact` Blood kernel into the production swap quote impact-cap path (`engine/adapter/live/swaps-and-quotes.ts` via `engine/quote-impact-cap.ts`), deleting the mirrored TypeScript cap arithmetic and refusal comparator; both impact gates fail closed when the kernel is unavailable.
