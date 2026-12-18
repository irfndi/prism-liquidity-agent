---
"prism-liquidity-agent": patch
---

Paper & backtest live-fidelity calibration (W3-FIDELITY): shared execution-reality + fidelity-calibration modules; paper entry overhead and refundable rent-lock cash accounting; non-major exit settlement shortfall with dyadic chunking; conditional fee-conversion cost; conservative stable-window measured fee basis and zero tick-0 accrual; distribution-aware/current-value paper fee share with separate farm-reward accrual; fixed `applyEconomicRebalance` equity conservation (B1), capped legacy replay fee share (B2), removed invented drift re-entry (B11), AppConfig-driven risk/range defaults (B4), walk-forward train/test splits with no-lookahead config selection (B6), block-bootstrap CIs and a 3×3 slippage × fee-haircut stress grid (B10), 4-part LVR PnL decomposition in paper exits and backtest output (`--json`), and the `prism audit-replay` live-cohort calibration CLI.
