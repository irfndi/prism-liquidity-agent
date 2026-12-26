---
"prism-liquidity-agent": patch
---

Remove the retired `/internal/deliver-alert` push endpoint from the Telegram bot worker; alerts are delivered through the `ALERT_QUEUE` consumer with `/internal/flush-alerts` as the fail-closed recovery path.
