---
"prism-liquidity-agent": minor
---

BREAKING: remove the idle-redeploy lane, its four config keys and `prism setup --idle-redeploy`

The per-cycle idle-capital redeploy pass is gone: the module, its candidate
capture, its dispatcher, its sizing profile and the `IDLE_REDEPLOY_ENABLED`,
`IDLE_REDEPLOY_THRESHOLD_USD`, `IDLE_REDEPLOY_MAX_SIZE_USD` and
`IDLE_REDEPLOY_MAX_SIZE_PCT` keys, plus `prism setup --idle-redeploy`.
`capitalEfficiency.deploymentPlan.idleRedeployEnabled` stays present in
envelope v1 as `null` (v1 may only add fields, so the field is retired rather
than deleted). The keys are now RETIRED rather than unknown: a profile or a
previously signed config pack that still carries one is diagnosed as retired
and dropped at install, never rejected as malformed.

Measured: a 15-minute paper arm on `main` with the flag on and the threshold at
0 produced 49 lane rows — 39 `skipped — max open positions reached (3/3)` and
10 `capped — [pool-held] Per-pool position cap reached (1/1)` — and zero
dispatches. Those two refusals are mutually exclusive states of the same pool,
so at the shipped caps the lane's dominant path could not dispatch; its other
capture paths (after an allocation rejection, after a normal ENTER) never
produced an entry in the measured window either.

Removal is behaviour-neutral for every other ENTER lane: the shared execution
tail, the risk gates, allocation and the multi-position machinery are
untouched, and an A/A arm (flag off on `main` vs this branch) landed the same
three positions at the same sizes and the same deployed capital in both arms.
