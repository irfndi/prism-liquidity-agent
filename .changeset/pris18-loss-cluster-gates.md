---
"prism-liquidity-agent": patch
---

feat(strategy): add three opt-in loss-cluster gates from the PRIS-18 ledger study

All three default off; nothing changes live until enabled:

- `ENTRY_UTC_SESSION_GATE_ENABLED` (default `false`): refuse new ENTERs opened
  inside a configurable UTC hour window (`ENTRY_UTC_SESSION_START_HOUR` /
  `ENTRY_UTC_SESSION_END_HOUR`, default `0`/`8` = 00:00–08:00 UTC). Audited as
  `[utc-session-gate]` naming the window and pool.
- `POOL_LOSS_MEMORY_GATE_ENABLED` (default `false`): refuse an ENTER on a pool
  that has ANY prior PRICED losing close (NULL realized never counts, no
  cooldown window). Audited as `[pool-loss-memory]` citing the prior loss row id.
- `EXIT_LOSS_CAP_ORDER_GUARD_ENABLED` (default `false`): when a position breaches
  the position-loss cap, the cap branch fires before the drift-volatility branch
  (`[loss-cap-order]`). Exit settlement logs `[exit-quote-vs-mark]` (decision mark
  vs realized exit proceeds) for overshoot measurement.

Field basis: 178-close ledger 2026-11-27 → 2026-12-24 — 00:00–08:00 UTC closes
n=63 net −$32.77 vs −$11.45 outside; prior-loss re-entry n=92 net −$32.08; loss-cap
overshoot ≈$4.5 across 5 caps (11.1–14.0% realized vs 10% floor) plus one −$13.04
volatility exit.
