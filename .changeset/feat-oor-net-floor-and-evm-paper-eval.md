---
"prism-liquidity-agent": minor
---

Add a paper-only fee-included net-PnL floor for the discretionary `[oor-above-profit-lock]` exit (`SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD`, default `0` = off, live-guarded to `0`) so single-sided positions are not clipped below entry overhead; unknown valuation/overhead fails safe and sovereign exits are untouched. Also add a pure, zero-IO read-only BSC/Base EVM CLMM 3-rung below-spot ladder paper evaluator (`engine/venues/evm-clmm-paper-eval.ts`) with measured fee accrual, gas overhead vs Solana comparison, stop-loss and fail-closed unmeasured fees.
