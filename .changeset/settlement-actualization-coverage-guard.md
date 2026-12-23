---
"prism-liquidity-agent": patch
---

Prevent settlement actualization from overwriting a booked spot close with a phantom loss when surviving settlement job sales cover less than half of the exit's non-direct withdrawn token leg. Orphan-revived jobs clamped to residual wallet dust (or after manual operator sweeps / shared-mint wallet clamping) could confirm a tiny sale ($0.33 against a $27 token leg), be treated as a fully priced group, and rewrite `realized_pnl_usd` to a fabricated loss with a huge synthetic `modeledCostsUsd` residual — polluting PnL, SOL rolling halt inputs and `audit-pnl` drift. Such groups now finalize with the booked spot realized preserved.
