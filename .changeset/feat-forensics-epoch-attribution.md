---
"prism-liquidity-agent": minor
---

Add read-only `prism forensics --epoch-attribution [--json]` over the existing `config_history:` and `deploy_epoch:` metadata journals: deploy epochs and applied config epochs (folded by `configHash`) attribute closed-position PnL, gross fees, fee retention, exit tags and repeat-loser pools by close time, with explicit pre-marker buckets and no fabricated `$0.00` for unpriced closes.
