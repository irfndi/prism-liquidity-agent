---
"prism-liquidity-agent": patch
---

Make Cloudflare feedback dedupe atomic: unique `(user_id, agent_id, hash)` index plus `INSERT OR IGNORE` so concurrent or retried submissions cannot create duplicate rows or fail on a repeated id.
