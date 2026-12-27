---
"prism-liquidity-agent": minor
---

Add the continuous concentrated-liquidity LVR fee hurdle (`MIN_FEE_TO_LVR_RATIO`, default `0` = off): an ENTER with MEASURED (datapi) fees is rejected with an auditable `[lvr-gate]` row when its daily fee yield cannot cover the band's Milionis et al. loss-versus-rebalancing (`σ_daily²/8 × 1/(1 − 1/√(P_b/P_a))`), which roughly doubles for a 35-bin band versus 70 bins at the same volatility. The same model reports the Avellaneda–Stoikov inventory skew (`γ·σ²·T·q`) beside the ratio as a diagnostic (never a vote). Modeled/heuristic fees, a short volatility series and unusable inputs fail open; `MIN_FEE_TO_LVR_RATIO` is a DB-settable number bounded 0–20, and the shipped default keeps the pre-gate behavior.
