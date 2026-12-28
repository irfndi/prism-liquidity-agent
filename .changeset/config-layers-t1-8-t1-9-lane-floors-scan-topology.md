---
"prism-liquidity-agent": minor
---

Derive Tier 1 T1-8 per-lane TVL floors from the Tier 0 `risk.min_pool_tvl_usd` safety floor and T1-9 scan topology (`MARKET_SCAN_TOP_K`, `MARKET_SCAN_UNIVERSE_PAGE_SIZE`, `SCAN_CYCLE_BUDGET_MS`) from `risk.max_open_positions` when `prism.toml` is active; explicit overrides win and profiles without Tier 0 stay byte-identical.
