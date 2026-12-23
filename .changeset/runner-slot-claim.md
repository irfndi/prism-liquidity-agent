---
"prism-liquidity-agent": patch
---

Contended ENTER slots now go to the higher-expectancy lane, not the first mover. At a 3-slot book the
normal lane used to take every slot in the first scan cycle, so the launch/runner lane arrived at a full
portfolio and was refused on every later cycle — measured over a 20-minute window, a 746.7 % APR pool
(runner floor 500 %) was refused 59 times as `[alloc-gate] Max open positions reached (3/3)` while the
book held three lower-yield normal positions, and the lane mix was 3 normal / 0 launch.

A measured high-yield pool is admitted by the launch/runner lane only after its APR print repeats
(`marketScanRunnerConfirmCycles`), so there is always a window in which it is a known runner candidate
the launch lane cannot size yet. Three changes close that window:

- `engine/cycle/runner-slot-claim.ts` (pure) resolves the contended slot: the normal lane defers a
  runner-qualified pool whose confirmation window is still open (`[runner-defer]`) and never consumes
  the LAST free slot while another pool's runner claim is open (`[slot-hold]`). Both rows name the
  measured APR, the runner floor and the slot clamp that bound the decision.
- Claims are seeded from datapi-measured APR only (the last scan's print or this cycle's universe
  refresh), so the reservation is order-independent and only exists while measured runner evidence is
  in flight; it is inert with `MARKET_SCAN_RUNNER_ENABLED` off and releases when the launch lane has
  had its chance with the pool.
- A pool carrying a claim bypasses the discovery-row reuse in `resolveDatapiStats`, so its APR ring
  advances on the Data API's own cadence instead of re-serving one universe-row print for the whole
  refresh interval (measured: one ring entry in 14 cycles, which made the runner lane unreachable).
