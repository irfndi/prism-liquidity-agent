---
"prism-liquidity-agent": minor
---

Add a fast held-position risk watchdog (`POSITION_RISK_POLL_MS`) and a repeated-tremor bounce-exit (`[tremor-exit]`).

- **Fast held-position risk watchdog (`POSITION_RISK_POLL_MS`, default 30 000 ms; `0` disables):** the inter-cycle scheduler sleep is sliced so held positions are re-marked and evaluated for wall-clock / price-level protective EXITs (`[position-loss-cap]`, `[tremor-exit]`, `[il-dominance]`, `[tp-target]`) without waiting for the full scan loop. The watchdog inspects only tracked pool addresses, never writes `pool_snapshots`, never mutates OOR/cycle-counted windows, never emits ENTER/REBALANCE/claims/rotation, never overlaps a scan cycle (`cycleInFlight`), and executes exits through the existing live/paper executors with DB close, settlement, realized PnL, cooldown arm, `[risk-watchdog]` audit row, alert, and tremor-state cleanup. Fail-open per pool on RPC errors.
- **Repeated-tremor bounce-exit (`engine/tremor-exit.ts`, pure integer basis points):** tracks fresh tremor crossings within a 45-minute window (`TREMOR_EXIT_MIN_DROPS`, default `2`; `0` disables), with `inDip` hysteresis so one prolonged dip counts once and severe single dips (`≤ dropBps × 1.5`, default −7.5%) arm immediately. Once armed, a bounce to `TREMOR_EXIT_BOUNCE_PCT` (default `0.025` = −2.5%) fires `[tremor-exit]` reason `bounce`; a re-break after recovery or a third fresh dip fires reason `rebreak`. Wired into both the fast watchdog and the normal scan-cycle exit evaluation (paper + live).
