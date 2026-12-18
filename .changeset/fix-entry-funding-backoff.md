---
"prism-liquidity-agent": patch
---

Treat pre-chain `SWAP_QUOTE_FAILED` entry-prep failures as entry funding conditions: in SOL-funded mode they no longer count as pool failures or arm the `execution_failures` safety pause, and they now arm the existing 30min–6h per-pool entry-failure backoff so an unfillable quote (e.g. guaranteed output below the token deficit) cannot retry every cycle and stall the scan loop.
