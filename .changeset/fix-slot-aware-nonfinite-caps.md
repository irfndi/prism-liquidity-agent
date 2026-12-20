---
"prism-liquidity-agent": patch
---

Fail closed in `computeSlotAwareEntrySizeUsd`: non-finite TVL/allocation caps (NaN or -Infinity) now resolve to a 0 cap instead of being treated as unbounded, so invalid inputs cannot widen an entry past the configured caps. Absent and +Infinity caps keep their existing unbounded behavior.
