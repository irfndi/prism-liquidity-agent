---
"prism-liquidity-agent": patch
---

Expose read-only Blood sidecar supervisor telemetry on `/v1/capabilities`
(`supervisorEnabled`, `correlationId`, `circuitOpen`, `rejectedPending`,
`sidecarRssKb`; the existing `restarts` counter now reports supervisor restarts
when the supervisor is enabled) so the canary A/B soak can be measured. Zero
behavioural change while `PRISM_BLOOD_SIDECAR_SUPERVISOR` is off.
