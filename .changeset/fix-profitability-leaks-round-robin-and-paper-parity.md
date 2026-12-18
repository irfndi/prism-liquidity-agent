---
"prism-liquidity-agent": patch
---

Fix profitability, execution-capacity, and paper-parity leaks: six-window stable expected-profit fees with single-charged swap cost, hot-window churn-guard exemption, SOL budget reservation committed only after the exit-impact gate, paper mark leg-share preservation across rebalance, round-robin positionless pool rotation under `SCAN_CYCLE_BUDGET_MS` plus TVL-drop pool-state reuse, bounded post-entry wallet-delta snapshot retry, `TA_EXHAUSTION_MIN_NET_USD` buffer, and doctor surfacing invalid config fallbacks.
