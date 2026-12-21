---
"prism-liquidity-agent": patch
---

Make System One promotion measurement sound: observed-event labels (drain/wash/spike derived from pool snapshots at close, migration v51) now stamp verdict rows so Brier scores pair predictions with events that actually happened; every executed ENTER lane (normal/runner/launch/hot/cache-hit/idle-redeploy) links its verdict to the position for outcome attribution; coverage reports linked closes over all window closes separately from verdict linkage; and `readyForPromotion` requires per-cohort sample floors, a positive per-sample PnL lift with non-negative win-rate delta and profit-factor lift, positive high-cohort average PnL, available calibration beating the base-rate Brier, and a single provider/model/contract — the report also distinguishes an unwired label pipeline from wired-but-unknown labels.
