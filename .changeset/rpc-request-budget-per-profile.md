---
"prism-liquidity-agent": minor
---

feat(rpc): pace every dispatch at the transport and derive the spacing from a per-profile request budget

Concurrent profiles on one host share a provider's per-IP quota and nothing in the
engine could bound its own rate. Measured on this box (two paper arms against one
keyless endpoint, per-IP 30 request/min window): 40.4 requests/min combined, 23 % of
attempts refused, 2.6× the provider-visible demand once refusals are retried, and
per-arm cycle duration 4.5× a solo run.

Root cause of the missing bound: the adapter's Effect-level pacer did not cover the
traffic. DLMM SDK-internal `Connection` reads bypass it — with a 6 s interval
configured, request gaps still measured 20–30 ms (28 of 81 requests per arm), so
`RPC_MIN_INTERVAL_MS` never capped what the process put on the wire.

- Pacing now reserves its slot at the `Connection` fetch, the one boundary every
  dispatch crosses (the dynamic priority-fee estimate, which is a plain JSON-RPC
  POST rather than a `Connection` read, now reserves into the same slot state), and
  is metered underneath as before. The Effect-level hook remains as a courtesy
  pre-wait and no longer double-consumes a slot.
- A reservation observes its caller's cancellation: an already-aborted dispatch
  takes no slot, and one aborted while queued hands its slot back, so a timed-out
  operation cannot borrow rate budget from later calls. Waiters re-check the slot
  when they wake instead of claiming it when they arrive, so an event-loop stall
  cannot release several dispatches into the same instant.
- Pacing queue time is discounted from the request attempt deadline: a compound
  read (one logical operation, several dispatches) is bounded by 15 s of network
  time instead of by its own queue. Measured at the shipped default (250 ms), a
  4-dispatch wallet position read queues 750 ms and keeps ~14,250 ms of headroom;
  at 14,400/day the same read queues 18 s and previously expired before its fourth
  dispatch. The attempt timeout itself is unchanged.
- `RPC_REQUESTS_PER_DAY` (default 0 = off) states a profile's share of the quota;
  the derived spacing (`86400000 / allowance`) is clamped up with the explicit
  interval, so a budget can only slow traffic down. Like the interval, the
  allowance is per configured endpoint. Spacings above 7.5 s still warn, because one
  compound read's dispatches then queue longer than a whole attempt. Both knobs are
  hot-reloadable and take effect on the next dispatch.
- Shedding was measured and rejected: skipping the new-pool tail on a spent allowance
  cut 88 % of the scan coverage for 12 % fewer attempts, because a cycle's fixed work
  dominates its per-pool work. The budget buys rate, never coverage.
