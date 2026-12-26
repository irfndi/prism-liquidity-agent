---
"prism-liquidity-agent": patch
---

Spread GeckoTerminal OHLCV cache expiry across each series' TTL window (deterministic per-pool jitter) and coalesce concurrent same-key OHLCV requests into a single fetch, so warm TA caches no longer re-burst every pool through the shared 2.1 s pacer in one cycle.
