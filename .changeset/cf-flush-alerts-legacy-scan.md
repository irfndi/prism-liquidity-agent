---
"prism-liquidity-agent": patch
---

Remove the legacy `delivered_at LIKE 'claim:%'` straggler UPDATE from the Telegram bot worker's `/internal/flush-alerts` endpoint; migration 0017 moved every legacy claim into `claim_token`/`claimed_at`, so the unindexed scan matched no row.
