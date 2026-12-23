---
"prism-liquidity-agent": minor
---

fix(strategy): cool a pool for 12h after a loss-cap exit, and arm the consecutive-loss breaker at 2.

Field basis (2026-12-23, server DB, all times UTC): Cheese/SOL closed three times at its −10% cap
(12-23 05:16, 15:01) and SAPLING/SOL twice, and the engine re-entered each pool 2h20m–4h later because
a loss-cap exit only armed the generic `MIN_REENTRY_COOLDOWN_MS` (2h) churn throttle. Both tokens were
still falling, so every re-entry rode the next leg down (−$4 to −$6 per round). Exits and the pool
level breaker worked; the gap was the *re-entry window* after a capital-protection stop.

- **`LOSS_CAP_COOLDOWN_MS`** (new, default `43200000` = 12h, `0` disables): a `[position-loss-cap]`
  EXIT — the hard stop that closes a position at `MAX_POSITION_LOSS_PCT` — now classifies as its own
  `loss-cap` cooldown trigger (`engine/cooldown.ts`, `classifyExitCooldownTrigger`) and arms that
  duration instead of the 2h churn throttle. It merges with any existing cooldown by max horizon, never
  advances the OOR escalation counter, and falls back to `MIN_REENTRY_COOLDOWN_MS` when disabled.
- **`POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` default 0 → 2**: the per-pool consecutive-loss breaker is
  now armed by default (independent of `POOL_PNL_KILL_SWITCH_ENABLED`, `0` still disables it). On the
  2026-12-23 evidence a limit of 2 would have stopped both pools one losing round earlier (~$10
  saved), and its cooldown still defaults to the trailing-sum `POOL_PNL_KILL_SWITCH_COOLDOWN_MS`
  (48h). The native `prismd` parse-or-default constant is aligned.

Both are pure cooldown/breaker changes: no ENTER/EXIT threshold, sizing or risk gate is touched.
`docs/environment.md` documents the new knob and the new default.
