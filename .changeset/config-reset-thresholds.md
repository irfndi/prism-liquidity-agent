---
"prism-liquidity-agent": minor
---

Add `prism config reset-thresholds` to clear persisted evolved thresholds (global keys, every lane row, and the evolution counter) so a restart re-seeds gates from `config.toml`/env. Startup now emits a warning when persisted evolved thresholds override configured values, and a cleared database re-seeds cleanly without writing stale values back.
