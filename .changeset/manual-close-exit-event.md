---
"prism-liquidity-agent": patch
---

fix(close): make manual `prism close` reconcile-safe and record the full exit ledger. The manual close path booked realized PnL on the position row but skipped the EXIT event, so `audit-pnl` classified the row as `unpriced` (no trusted withdrawal) and excluded it from trusted totals, and forensics/report analytics lost the withdrawal/modeled-cost provenance. The CLI now appends the same EXIT event (withdrawal USD/SOL, modeled costs, overhead, tx signatures, pricing provenance, and reason) as the autonomous exit path, and credits swept exit fees/rewards into the position cumulatives plus `fee_claims` and CLAIM events (`exit_sweep` / `exit_sweep_reward`). Closing is now single-shot: `closePosition` refuses to overwrite an already-closed row, and chain-absent reconciliation skips rows that are already closed, so a running daemon cycle cannot replace a manual close's booked realized PnL with NULL.
