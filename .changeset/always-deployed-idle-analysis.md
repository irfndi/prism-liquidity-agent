---
"prism-liquidity-agent": patch
---

Add a read-only idle-book deployment report (`bun run idle-book` / `engine/deployment-cadence.ts`) that measures flat-book share and attributes each flat gap's ENTER rejections by gate and category, plus the always-deployed cadence policy note with the measured live evidence and exact opt-in knobs. No strategy defaults, risk gates, or live behaviour change.
