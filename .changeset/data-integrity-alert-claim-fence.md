---
"prism-liquidity-agent": patch
---

Fence the Telegram alert queue consumer with the same atomic claim token as the flush endpoint so redelivery or a concurrent flush cannot send duplicate messages.
