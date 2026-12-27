---
"prism-liquidity-agent": patch
---

DLMM Pro live: enter SOL-quoted pools single-sided Y (below-market 100% SOL band) instead of a two-sided 50/50 deposit the SOL-funded wallet cannot fund; refuse underfunded entries with an actionable `[insufficient-balance]` before building a transaction or persisting an entry intent; log bounded, URL-redacted cycle warnings and stop web3.js 429 retry spam on the live hook's RPC connection.
