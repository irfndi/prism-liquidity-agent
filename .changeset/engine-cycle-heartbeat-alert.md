---
"prism-liquidity-agent": patch
---

Alert critically when an engine cycle fails (scheduled or initial) and when the persisted cycle heartbeat goes stale past three scan intervals, so a hung or repeatedly crashing loop is visible on push channels.
