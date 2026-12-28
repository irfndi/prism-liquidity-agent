---
"prism-liquidity-agent": patch
---

Config layers T1-7: `lanes.ladder = true` derives `MAX_POSITIONS_PER_POOL = 2` when the key is unset (static fallback 1, explicit override wins), with `prism config show` derived provenance.
