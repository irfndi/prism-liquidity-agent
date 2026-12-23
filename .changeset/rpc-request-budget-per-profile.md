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
  dispatch crosses, metered underneath as before. The Effect-level hook remains as a
  courtesy pre-wait and no longer double-consumes a slot.
- `RPC_REQUESTS_PER_DAY` (default 0 = off) states a profile's share of the quota; the
  derived spacing (`86400000 / allowance`) is clamped up with the explicit interval,
  so a budget can only slow traffic down. Spacings above 7.5 s warn, because pacing
  waits inside a request attempt.
- Shedding was measured and rejected: skipping the new-pool tail on a spent allowance
  cut 88 % of the scan coverage for 12 % fewer attempts, because a cycle's fixed work
  dominates its per-pool work. The budget buys rate, never coverage.
