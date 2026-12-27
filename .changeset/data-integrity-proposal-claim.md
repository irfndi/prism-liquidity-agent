---
"prism-liquidity-agent": patch
---

Atomically claim an approved supervised proposal (`approved` -> `executing`) before dispatch and release the claim on a definite pre-execution failure, so concurrent workers or crash-retries cannot double-execute it.
