---
"prism-liquidity-agent": patch
---

Add a daily `prism-api` request-volume alert (#1251): a scheduled workflow measures the previous UTC day's Worker requests through Cloudflare analytics and opens one deduplicated issue when the total reaches 20,000/day.
