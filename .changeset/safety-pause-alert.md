---
"prism-liquidity-agent": patch
---

Send a critical `safety_pause` alert when the wallet safety pause arms or resolves, instead of only persisting the row and emitting on the companion event bus.
