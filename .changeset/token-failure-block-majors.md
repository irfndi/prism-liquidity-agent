---
"prism-liquidity-agent": patch
---

Fix the live EXIT execution-failure token breaker (`armTokenFailureBlock`): it now blocks only the non-major legs (like the rug-block path), never native SOL or allowlisted stablecoins. A single failed exit on an X/SOL pool previously wrote `token_block:<SOL>` and rejected every SOL-paired ENTER market-wide for the block window (observed: 220 ENTER rejects in 7 days citing the SOL mint). Unit coverage added for SOL/stablecoin/ordinary-leg combinations.
