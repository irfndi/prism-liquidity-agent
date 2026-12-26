---
"prism-liquidity-agent": minor
---

Add the opt-in per-token open-position cap `MAX_POSITIONS_PER_TOKEN` (default `0` = off). When enabled, a non-major base/meme token may back at most that many open positions across DIFFERENT pools, so `TOKEN/SOL` bin-step variants or `TOKEN/USDC` can no longer stack one token's failure mode into several slots. SOL and `STABLECOIN_MINTS` are exempt; the gate is ENTER-only (EXIT and REBALANCE are never blocked) and rejections carry a `[token-position-cap]` audit row naming the blocked mint and `openCount/cap`.
