---
"prism-liquidity-agent": patch
---

fix(cooldown): route `[il-dominance]` exits to the escalating OOR cooldown

An IL-dominance EXIT is a capital-protection stop that fires only while out of range, but it previously fell through `classifyExitCooldownTrigger` to the generic 2h `MIN_REENTRY_COOLDOWN_MS` churn throttle. It now classifies as an `oor` exit, arming `OOR_COOLDOWN_MS` and escalating to `REPEAT_OOR_COOLDOWN_MS` like other OOR exits. Every trigger-derived exit cooldown (OOR, low-yield, loss-cap) is now floored at `MIN_REENTRY_COOLDOWN_MS` in live (`applyMinReentryFloor`, shared with replay) and a disabled loss-cap falls back to the generic buffer, so routing an exit to a trigger can never shorten the churn throttle. The replay cooldown model (`ops/backtest/cooldowns.ts` `replayCooldownTrigger`) mirrors the mapping so replay and live cannot drift.
