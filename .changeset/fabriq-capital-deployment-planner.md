---
"prism-liquidity-agent": minor
---

Add a pure, diagnostic-only capital deployment planner: `prism status` now reports the binding per-ticket cap, structural max deployed at full slots, idle capital under caps, and TVL required for the configured max ticket; `prism doctor` gains a `capital-deployment` check for structural under-deployment and the ticket-band/TVL mismatch. Also corrects stale profile comments about the entry-size TVL fraction and the dual-axis market-scan fetch. No sizing defaults, risk gates, or execution behavior change.
