---
"prism-liquidity-agent": minor
---

Live SOL/stable/token pricing is now fully dynamic: the static `SOL_PRICE_USD` config fallback no longer prices any live path (SOL-funded budget reserves, gas-aware gates, slot-aware sizing reserve, scale-in reservations, gas top-ups, and rebalance-simulation rent all price at the validated live cycle SOL price and fail closed when it is unavailable), the adapter price chain no longer assumes $1 par for stablecoins (USDC/USDT/USDS price from live providers or resolve to 0), idle-capital valuation prices USDC dynamically, and entry-prep USDC receipts price at the dynamic USDC print (null when unavailable). `SOL_PRICE_USD` remains only as an explicit paper/offline fixture for walletless paper modeling. EXIT paths are unchanged and never blocked by a missing price; SOL-denominated realized PnL stays NULL when no dynamic price resolves.
