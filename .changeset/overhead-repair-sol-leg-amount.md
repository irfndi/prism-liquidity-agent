---
"prism-liquidity-agent": patch
---

Fail closed in `audit-pnl --apply-overhead-repair` when a SOL-leg position has no recorded SOL deposit USD amount: previously the SOL deposit leg defaulted to 0, so the confirmed entry transaction's full native SOL spend (including the deposit) could be misclassified as entry overhead.
