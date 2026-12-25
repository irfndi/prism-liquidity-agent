---
"prism-liquidity-agent": minor
---

Fix the volume-authenticity turnover inversion, the launch/runner candidate TVL dead-zone, and Darwinian signal-weight evolution.

- `checkVolumeAuthenticity` no longer penalizes healthy DLMM turnover: 5x–30x `vol/tvl` scores 1.0 (previously >5x lost 0.15 and >10x lost 0.30, hard-killing every high-turnover pool at the default 0.85 ENTER floor). Only wash extremes are penalized: 30x–50x subtracts 0.10 (0.90, still passing 0.85 unless compounded with another wash flag) and >50x subtracts 0.30 (0.70, failing 0.85). Fee-rate-band outlier (-0.20) and low-TVL wash (-0.50) penalties are unchanged. Mirrored in the Rust host `check_volume_authenticity` and the Blood volume-auth fixtures.
- Launch/runner candidates use their lane TVL floor (`LAUNCH_SCAN_MIN_TVL_USD`, default $5k) in both the entry pre-filter and `evaluateCandidateGates` instead of the normal-lane `MIN_POOL_TVL_USD` / `2 × MIN_POOL_TVL_USD` floors, so $5k–$100k launch pools no longer burn scan RPC only to die at `[candidate-gate]`; normal pools keep the 2× candidate floor.
- Signal-weight evolution (`computeSignalWeights`) now uses signed quartile PnL expectancy (high-signal quartile mean PnL vs low-signal quartile mean PnL) instead of boosting on the latest signal value blind to `pnlUsd`: a losing top-quartile trade never boosts a weight, underperformance decays it, and boosts require positive high-quartile mean PnL beating the low quartile. `computeSignalLift` is PnL-weighted so scratches cannot outweigh real wins/losses. Evolved `volumeAuthThreshold` is capped at 0.85 (default ENTER floor) so evolution cannot trigger self-inflicted EXITs on healthy turnover pools; the read-repair band stays Lean-pinned at 0.90.
