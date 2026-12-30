---
"prism-liquidity-agent": patch
---

Adapter RPC pool: with more than one configured leg, a 429 now trips the endpoint's cooldown and rotates on the first refusal instead of letting web3.js serially retry the throttled endpoint five times.
