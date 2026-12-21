---
"prism-liquidity-agent": patch
---

Refactor Helius asset caching to construct `Effect.cachedInvalidateWithTTL` inside the Effect service instead of calling `Effect.runSync` from `prices-and-metadata.ts`; behavior unchanged.
