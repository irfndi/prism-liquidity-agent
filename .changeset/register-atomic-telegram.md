---
"prism-liquidity-agent": patch
---

Make `/v1/register` create the user, API key, and free subscription in one transactional D1 batch with the telegram binding, so a duplicate telegram_id cannot leave orphan rows behind.
