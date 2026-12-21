---
"prism-liquidity-agent": patch
---

Keep a previously booked `realized_pnl_sol` when settlement finalization or actualization runs without a live SOL price (`realizedPnlSol: null`): both UPDATE branches now use `COALESCE(?, realized_pnl_sol)`. Previously a missing cycle SOL price wiped a valid exit-time SOL figure to NULL on re-finalization/actualization; measured non-null SOL figures still replace the old value. Regression test added.
