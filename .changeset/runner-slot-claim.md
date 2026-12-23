---
"prism-liquidity-agent": patch
---

**Contended ENTER slots are allocated to the higher-expectancy lane instead of the first mover — a
reachability and correctness fix. Measured on the branch's own A/B it did NOT raise expectancy in a
20-minute window (fee capture per dollar-hour 0.109 % → 0.095 %, deposit-weighted mix APR 2083 % →
1878 %); read the numbers before treating it as an improvement.**

At a 3-slot book the normal lane took every slot in the first scan cycle, so the launch/runner lane
arrived at a full portfolio and was refused on every later cycle: 59 `[alloc-gate] Max open positions
reached (3/3)` refusals in 20 minutes for a **746.7 % APR** pool while the book held three lower-yield
normal positions (lane mix 3 normal / 0 launch). The lane was not merely full, it was unreachable: the
runner confirmation ring re-served one measured print for a whole universe-refresh interval, so
`MARKET_SCAN_RUNNER_CONFIRM_CYCLES` could not be satisfied at scan cadence.

- `engine/cycle/runner-slot-claim.ts` resolves a contested slot: the normal lane defers a
  runner-qualified pool whose confirmation window is still open (`[runner-defer]`) and never consumes
  the LAST free slot while another pool's runner claim is open (`[slot-hold]`). Both rows name the
  measured APR, the runner floor and the slot clamp that bound the decision.
- Claims are derived, not configured: only a positionless pool inside the runner ADMISSION scope with
  a datapi-provenanced APR (the last scan's measured print, or a universe-refresh row whose
  `statsSource` is `datapi`) can claim. Modeled gecko/heuristic fees, held pools and pools outside the
  runner scope never reserve a slot; the path is inert with `MARKET_SCAN_RUNNER_ENABLED` off and
  releases as soon as the launch lane has had its chance with the pool.
- A pool already measuring at/above the runner floor takes a detail read instead of the reused
  discovery row, so its APR ring advances on scan cadence (measured: 1 ring entry across 59 cycles
  before, 4 entries in 21 cycles after). The discovery row's blacklist verdict is preserved on that
  path, and a failed forced read keeps the cached row rather than losing the measured stats.
