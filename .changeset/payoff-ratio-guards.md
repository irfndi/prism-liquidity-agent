---
"prism-liquidity-agent": minor
---

Add two opt-in payoff-ratio upgrades proven by the Dec 1–27 live forensic audit (205 closed trades), both byte-identical at their defaults:

- **`EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO`** (0–5, default `0`): the normal-lane `[expected-profit]` ENTER gate now also requires the modeled expected net to cover `ratio × positionSizeUsd × effectiveLossCapPct` — the dollars the stop can actually lose, using `SINGLE_SIDED_MAX_POSITION_LOSS_PCT` for single-sided entries when > 0. The shape is the EXECUTION-RESOLVED deposit form (below-spot BidAsk bid, TA limit-proxy/support dip, and TP-rearm single-sided Y all count; a two-sided support-range band does not), so the gate prices the same cap the open position will enforce. A shortfall refuses the entry with an audited `[expected-profit] [risk-reward]` row naming actual expected net vs required net. At `0` (or with a disabled loss cap) the gate is unchanged.
- **`POSITION_LOSS_CAP_CONFIRM_POLLS`** (integer 1–10, default `1`): the fast risk watchdog's `[position-loss-cap]` exit can require N breached **fresh observations** so a single-tick wick is not sold at the local bottom. A poll only counts when it is at least 61 s after the previous counted one — past the adapter's 60 s `getPositionValueUsd` mark cache — so two 30 s polls can never confirm off the same cached mark; `2` means two fresh observations ≥ 61 s apart. Any healthy poll resets the per-position streak, streaks are cleared on close, and a drawdown at/over 1.5× the effective cap still exits on the first poll (rug bypass). Field basis: 62% of single-poll cap exits rebounded +5.6% within 1h and 75% were higher at +4h.

Both knobs are hot-reloadable, DB-settable through the config sidecar, documented in `docs/environment.md` / `.env.example`, and registered in `KNOWN_CONFIG_KEYS`.
