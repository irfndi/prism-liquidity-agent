---
"prism-liquidity-agent": minor
---

Win-aware re-entry cooldown, profit-gated `[tp-target]`, and default-on loss-cap ordering guard (P0-2).

- **Win-aware re-entry cooldown:** verified profitable wins on win-eligible exit tags (`ta-exhaustion`, `tp-target`, `trailing-stop`, `ta-profit-lock`, profitable `volatility`) use the new `WIN_REENTRY_COOLDOWN_MS` (default 5 min) instead of the blanket `MIN_REENTRY_COOLDOWN_MS` churn throttle (2 h), capped at `min(win, minReentry)` and requiring realized net PnL ≥ `WIN_REENTRY_MIN_NET_USD` (default $0.05). Unknown/non-finite/losing PnL always falls back to the full floor; loss-cap/OOR/low-yield/heavy-loss trigger cooldowns merge by max and are never shortened. TP re-arm now requires a profitable `[tp-target]` close, so losing TP exits never bypass the cooldown.
- **Profit-gated `[tp-target]`:** `TAKE_PROFIT_MIN_NET_USD` (default $0.05) requires the projected net PnL (mark + claimed fees/rewards + pending live income − basis − modeled close costs) to be known and at or above the floor before `[tp-target]` fires; unknown or below-floor projections skip the exit instead of closing at a loss claiming take-profit.
- **Loss-cap ordering guard default on:** `EXIT_LOSS_CAP_ORDER_GUARD_ENABLED` now defaults to `true`, so a position breaching the position-loss cap exits through `[position-loss-cap]` before `[volatility]` can preempt it.
