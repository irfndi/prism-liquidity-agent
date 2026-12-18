---
"prism-liquidity-agent": patch
---

Fix live accounting-truth, pool-discovery depth, and hot-window freshness bugs: keep healthy per-axis universe depth with a server-side TVL floor, persist position leg mints and direct-leg atomics, attribute orphan settlement sweeps back to recently closed positions, use authoritative adapter mints on scan disagreement, reprice unpriced direct legs at finalization, ignore unused zero-amount legs in exit pricing, hold settlement groups unconfirmed when a chunk-remainder persist fails, capture partial-close deltas, surface empty hot-window depth bands as config conflicts, refresh stale hot-window candidate stats, and guard volatility exits against blind/stale reads while adding bounded retry on post-close delta reads.
