---
"prism-liquidity-agent": patch
---

Fix SOL-denominated live realized PnL pricing (#620): `entry_sol_price_usd` and the exit SOL price now use the full validated live cycle SOL price at every live close site — ledger exits, attributed settlement stamps/finalization, launch SOL take-profit denomination, and manual `prism close` — in USDC-funded mode too. Previously the price was only resolved in SOL-funded mode, capped at `min(config, live)` for the reserve estimate, and otherwise fell back to the `SOL_PRICE_USD` config price, so the SOL twin was denominated at a stale/config price whenever the live price exceeded config. The budget-capped estimate still drives the SOL-reserve gate only; an unavailable/non-positive live price now leaves `realized_pnl_sol` NULL while USD realized books unchanged.
