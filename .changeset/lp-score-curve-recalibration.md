---
"prism-liquidity-agent": minor
---

Recalibrate the LP-score diagnostic profit, capital-efficiency, and fee-efficiency curves against the 2026-12-23 Fabriq month/week anchors (#726)

- `profit_earned` now scores positive net PnL (reference $50 / 0.5 SOL) instead of gross profit, so a net-negative month scores 0 rather than 27.5.
- `capital_efficiency` now uses gross profit / total deposited capital (reference 1.33%) instead of the churn-inflated time-weighted average-capital denominator that pinned at 100; time-weighted metrics stay reported as diagnostics plus an additive `capitalEfficiencyDepositReturnPct` metric.
- `fee_efficiency` now decays exponentially in the IL/fee burden ratio (`max(0, -liquidityPnl) / fees`, decay 0.65), preserving partial credit when liquidity losses reach or exceed fees instead of clamping to 0.
- Lever sensitivities and curve inversions in `engine/lp-score-levers.ts` differentiate the same recalibrated formulas; `docs/lp-score-diagnostic.md` documents the anchors and the two-snapshot fit limitation. Diagnostic-only (`official: false`) and JSON shapes stay additive.
