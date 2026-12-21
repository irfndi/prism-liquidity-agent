---
"prism-liquidity-agent": minor
---

Add an opt-in normal-lane fast 1h-fee decay EXIT (`FEE_DECAY_EXIT_ENABLED`, default off): `[fee-decay]` fires when Data-API-measured 1h fees (`feeTvlRatio1h / 100 × tvlUsd`) fall below `FEE_DECAY_EXIT_PCT` of the per-position peak observed since entry. The peak is tracked in memory per position from the first post-entry observation (no historical lookahead), unmeasured/non-datapi data fails closed, a minimum age (`FEE_DECAY_EXIT_MIN_AGE_MS`, default 15m) plus positive-cent peak guard prevents zero-fee start-up churn, launch/hot-window lanes keep their own lifecycles, and `HOLD_BIAS_ENABLED` suppresses the exit for in-range non-underwater positions. The exit classifies as `low-yield` for cooldown/`MIN_REENTRY_COOLDOWN_MS` semantics and never blocks capital-protection exits. Adds replay (`ops/backtest` + shared kernel) parity, Lean kernels/laws + parity vectors, TLA+ `FeeDecayExit.tla` with fixed and per-defect negative-control configs, and tests.
