---
"prism-liquidity-agent": minor
---

Phase 4 batch 6: flip the exit-cooldown kernel families (`cooldown`, `low-yield`, `cooldown-win`) to Blood-primary. `computeCooldownArmKernel` now always dispatches the persistent Blood worker (independent of the opt-in worker/shadow flags) and the mirrored TypeScript cooldown-arm helpers plus `resolveReentryCooldownMs` are retired; shared helpers used by heavy-loss arms and the backtest replay stay, and the fixture tables remain the frozen parity oracle. Worker-absent failure policy is fail-closed: the live cooldown arm call sites latch the pool in `poolCooldownWriteFailures` (ENTER blocked until a merged arm persists) instead of guessing a TS duration.
