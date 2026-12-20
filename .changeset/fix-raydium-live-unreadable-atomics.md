---
"prism-liquidity-agent": patch
---

Harden the Raydium CLMM live seam: an unreadable position liquidity or owed-balance atomic now fails closed before any decrease/close/claim transaction, instead of treating unreadable liquidity as zero and burning the position NFT without a full-liquidity decrease.
