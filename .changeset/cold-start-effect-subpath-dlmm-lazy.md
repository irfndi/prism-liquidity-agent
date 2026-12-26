---
"prism-liquidity-agent": patch
---

Cut engine and CLI cold start by importing Effect modules through their subpaths (`effect/Effect`, `effect/Layer`, etc.) instead of the barrel and loading `@meteora-ag/dlmm` lazily on first adapter use.
