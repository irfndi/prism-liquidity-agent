---
"prism-liquidity-agent": patch
---

Make manual `prism close` refuse while the daemon lock is active and write a durable close-pending marker before the on-chain exit (cleared on a pre-close failure), so a crash after withdrawal reconciles instead of losing the close.
