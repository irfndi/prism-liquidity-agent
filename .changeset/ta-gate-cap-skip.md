---
"prism-liquidity-agent": patch
---

Skip the GeckoTerminal daily OHLCV fetch when the open-position cap leaves no room for a normal-lane entry and normal-lane rotation is disabled; the pool still records its normal-lane rejection, and rotation-enabled configs keep the TA signal.
