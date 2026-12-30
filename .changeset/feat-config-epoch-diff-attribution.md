---
"prism-liquidity-agent": minor
---

Add persistent non-secret `config_epoch` key-by-key diff tracking and a read-only epoch attribution report (`engine/config-epoch-attribution.ts`) that attributes closed positions to deploy/config epochs with net PnL, gross fees, fee retention, exit-tag breakdown, and repeat-loser pool drag.
