---
"prism-liquidity-agent": patch
---

Add an opt-in Blood DI sidecar supervisor behind the default-off
`PRISM_BLOOD_SIDECAR_SUPERVISOR` flag (allowlisted secret env, spawn/readiness/EOF
and orphan reaping, bounded restart/backoff with a circuit breaker, pending-request
rejection on crash, structured correlation-id logs, binary re-resolution, config
validation and fail-closed `tls.Disabled` capability selection). The existing
`BloodKernelWorker` remains the default transport.
