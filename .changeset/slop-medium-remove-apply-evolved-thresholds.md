---
"prism-liquidity-agent": patch
---

Remove the test-only `applyEvolvedThresholds` helper from the backtest replay config (it had no production caller; replay too deliberately withholds evolved thresholds from out-of-sample evaluation).
