---
"prism-liquidity-agent": patch
---

fix(accounting): persist event-time per-flow SOL valuation on claims, rewards, and exits

Migration v52 adds nullable per-flow SOL columns: `positions.cumulative_fees_claimed_sol` / `cumulative_rewards_claimed_sol`, `position_events.value_sol` / `fees_sol` / `sol_price_usd`, and `fee_claims.net_fees_usd` / `sol_price_usd` / `net_fees_sol`. Fee claims, reward claims, exit sweep fees/rewards, paper accruals, and exit withdrawals are valued at the validated dynamic SOL price observed for each flow (never the static `SOL_PRICE_USD` fallback); when that price is unavailable the SOL fields stay NULL. `realized_pnl_sol` consumes exact prior fee/reward SOL components when present (component-wise, with the existing exit-price conversion kept as the explicit legacy fallback), and settlement actualization, the cycle PnL audit, and overhead repair derive with the same components. `engine/lp-score.ts` SOL `fees`/`rewards`/`liquidityPnl` consume exact per-flow SOL when present and keep the explicit entry-price fallback for legacy rows without zero-filling unknown SOL. Legacy rows are never backfilled; no strategy/risk defaults or report schemas change.
