---
"prism-liquidity-agent": patch
---

Reserve the tail of the daily RPC allowance for held positions

A profile's daily RPC allowance (`RPC_REQUESTS_PER_DAY`) was spent first-come:
by the time a later cycle in the same 24h window needed to read a held pool's
state, every leg's allowance was gone and the dispatch failed closed — so the
capital-protection path went blind while new-pool scanning had used the last
of the budget.

`RPC_HELD_RESERVE_PCT` (percent of the daily allowance, `0` = off, the
default) keeps a share for held pools. Once the read pool's remaining share of
its allowance drops to that percentage, NEW-pool evaluations stop for the
cycle and one `[rpc-budget]` log records the skip (`rpcReserveSkipped` on the
scan-cycle line, `poolsRpcReserveSkipped` on the cycle). Held pools are never
skipped, the pending-tail bookkeeping still leads the next cycle with the
skipped pools, and with nothing held the reserve sheds nothing. The share is
read from the live per-endpoint budget state (`engine/rpc-endpoint-budget.ts`
`poolRemainingBudgetFraction`), so a hot-reloaded allowance takes effect
without a restart. No behaviour changes at the default `0`.
