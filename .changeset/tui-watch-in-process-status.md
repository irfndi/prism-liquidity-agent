---
"prism-liquidity-agent": patch
---

perf(cli): read status in-process for `prism watch` and `prism tui` and keep `prism status --offline` off the adapter/Solana SDK graph — per-refresh status reads drop from a full CLI spawn (~1.2s) to ~15ms on a 50k-row DB, and `prism status --json --offline` runs without importing the adapter layer. Online `prism status --json` keeps its live wallet/SOL reads, now run concurrently under one 1.5s bound (null = unknown).
