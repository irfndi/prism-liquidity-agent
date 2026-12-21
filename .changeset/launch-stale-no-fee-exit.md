---
"prism-liquidity-agent": minor
---

feat(launch): add the stale out-of-range no-fee launch EXIT (`LAUNCH_STALE_EXIT_MINUTES`, default 20, 0 disables) — a held launch position continuously out of range past the threshold with fresh datapi-measured 1h fees at or below the $0.01 dust floor exits via `[launch-stale-no-fee]`; unmeasured/non-datapi/stale-state fees, in-range positions, within-grace durations and healthy fees fail closed, and existing launch exit rules retain priority. Adds TLA+ (`LaunchStaleNoFee.tla`), Lean kernel/laws + parity, and E2E/boundary coverage.
