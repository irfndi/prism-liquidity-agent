---
"prism-liquidity-agent": patch
---

Fail rollback preflight when `prism.toml` exists and the target binary predates config v3, requiring `prism config migrate --rollback` before downgrading.
