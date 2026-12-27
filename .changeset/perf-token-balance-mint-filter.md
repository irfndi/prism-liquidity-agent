---
"prism-liquidity-agent": patch
---

Token balance reads on the entry/settlement path query the wallet's token accounts filtered by mint in one RPC call instead of two program-wide scans, falling back to the per-program scan on RPC error.
