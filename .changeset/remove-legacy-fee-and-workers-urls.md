---
"prism-liquidity-agent": minor
---

Remove the legacy fail-closed 10% platform-fee fallback and hardcoded `prism-api.irfndi.workers.dev` URLs.

- `RevenueConfigService` resolves the revenue API only from an explicit `PRISM_API_URL` (config-first, env fallback). Unconfigured, unreachable, or insecure endpoints yield the local zero-fee default (`platformFeeRate: 0`, `revenueShareEnabled: false`) instead of enrolling live wallets at 10%.
- Alerts, feedback, error reports, revenue telemetry, engine status, and install pings no longer default to the undeployed Workers hostname; each optional cloud call no-ops locally when `PRISM_API_URL` (or its explicit endpoint override) is unset.
