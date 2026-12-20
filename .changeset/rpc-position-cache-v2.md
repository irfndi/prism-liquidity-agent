---
"prism-liquidity-agent": patch
---

Cache and deduplicate wallet position/token-account RPC reads and use Helius `getProgramAccountsV2` (1 credit/page) for wallet position discovery, cutting free-tier RPC credits without changing position, exit, or reclaim safety.
