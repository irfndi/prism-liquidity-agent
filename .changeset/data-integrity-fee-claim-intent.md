---
"prism-liquidity-agent": patch
---

Persist a write-ahead fee-claim intent (updated with the confirmed signature) before broadcasting a swap-fee claim and recover it on the next cycle, so a crash between claim confirmation and the ledger writes no longer loses the claim.
