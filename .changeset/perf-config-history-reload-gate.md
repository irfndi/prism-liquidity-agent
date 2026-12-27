---
"prism-liquidity-agent": patch
---

Hot-reload config history is recorded only when a SIGHUP reload actually applied, instead of replaying and decoding the whole config-history ledger on every scan cycle.
