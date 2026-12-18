---
"prism-liquidity-agent": patch
---

Add the paper-only Shadow Hedge & Net-After-Hedge Attribution overlay (`engine/hedge-model.ts`, `HEDGE_SHADOW_*` config): a pure simulated short sized to the actual token-X quantity held in each paper LP position, with funding drag, fee/slippage rebalance costs, metadata-persisted state, net-after-hedge attribution stamped on paper EXIT events (unhedged `realized_pnl_usd` baseline untouched), optional `shadowHedge` CLI JSON output, and a fail-closed config guard refusing `HEDGE_SHADOW_ENABLED=true` when `PAPER_TRADING=false`.
