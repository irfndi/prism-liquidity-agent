---
"prism-liquidity-agent": patch
---

Treat an unset `PRISM_API_URL` as a silent no-op in engine status reporting so the local-first default stops warning and retrying every cycle.
