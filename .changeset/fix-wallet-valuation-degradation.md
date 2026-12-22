---
"prism-liquidity-agent": patch
---

Never degrade wallet valuation to native SOL only when SPL token enumeration fails: propagate the read failure so the cycle reuses its last measured balance, block new live entries, and skip daily-drawdown evaluation when this cycle's wallet valuation is unmeasured. Treat RPC providers that exclude token-account secondary indexes as capability failures so reads rotate to the next endpoint instead of fabricating a portfolio collapse and safety pause.
