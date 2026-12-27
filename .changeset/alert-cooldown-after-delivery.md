---
"prism-liquidity-agent": patch
---

Stamp the alert cooldown only after a sink actually accepts the alert, so a failed alert delivery is retried on the next cycle instead of being suppressed for the full cooldown window; report severity-filtered sinks as skipped instead of PASS in `prism alert test`.
