---
"prism-liquidity-agent": patch
---

Settlement actualization skips on a confirmed sale now emit an informational `settlement_actualization_skipped` notice with the sale coverage percentage and reason, instead of a critical `settlement_failed` alert. Genuine settlement failures keep the critical alert.
