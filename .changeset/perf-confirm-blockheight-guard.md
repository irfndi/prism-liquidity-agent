---
"prism-liquidity-agent": patch
---

Skip the block-height expiry probe on the first confirmation poll so a swap confirmation no longer issues an extra `getBlockHeight` RPC before the first status poll interval.
