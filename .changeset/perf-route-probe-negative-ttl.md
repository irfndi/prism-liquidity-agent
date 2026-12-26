---
"prism-liquidity-agent": patch
---

Raise the negative route-probe cache cap from 10 to 30 minutes so definitive-unroutable mints are re-probed every three scan intervals at the default 10-minute cadence instead of every cycle.
