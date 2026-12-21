---
"prism-liquidity-agent": patch
---

Extend `prism audit-pnl` with SOL dual-PnL parity and settlement-actualization provenance checks: a stored `realized_pnl_sol` that disagrees with the entry/exit SOL prices, or a realized USD/SOL figure that disagrees with the EXIT event's `settlementActualized` provenance, is now reported as ledger drift.
