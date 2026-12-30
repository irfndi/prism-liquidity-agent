---
"prism-liquidity-agent": patch
---

Classify Jupiter v6 simulation slippage (`Custom: 6001` / `0x1771`) and transient simulation RPC state errors (`BlockhashNotFound`, node-behind) as retryable so settlement jobs re-quote within `expiresAt` instead of terminalizing.
