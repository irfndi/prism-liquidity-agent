---
"prism-liquidity-agent": minor
---

Make the Blood `capital` (stop-loss + trailing drawdown) and `tvl-threshold` families primary at their live call sites. The live stop-loss risk gate, trailing-drawdown exit, pre-filter/candidate/hot-window TVL gates and market-gate TVL floor/ceiling dispatch through the shared primary entry batch with no TypeScript fallback; the deleted mirrored predicates stay in the frozen replay/parity oracle and the synchronous offline replay core. Worker-absent policy: stop-loss fails closed (treats the position as breached), trailing-drawdown fails safe (no exit), and every TVL gate fails closed (reject). Committed fixtures, parity and Lean laws are unchanged.
