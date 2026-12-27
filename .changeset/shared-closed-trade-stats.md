---
"prism-liquidity-agent": patch
---

Unify closed-trade win-rate arithmetic in one shared helper (wins / priced trades, flats stay neutrals in the denominator) across report analytics, the companion harness, deploy-epoch regression and the CLI portfolio so the harness no longer reports 66.7% where the portfolio reports 40%.
