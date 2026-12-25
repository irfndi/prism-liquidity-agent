---
"prism-liquidity-agent": minor
---

Thin Cloudflare Edge Plane Phase 0–1 (#896): unified strict-default-OFF opt-in telemetry, anonymous usage/crash ingestion, opt-in fleet spool upload with k-anonymous public stats, retired legacy API/billing routes and alert-flush cron, Cloudflare Queues alert delivery, and a dead-man's-switch heartbeat watchdog.

- `engine/telemetry-preference.ts` no longer defaults to enabled: crash reporting is the `crashes` category of the unified `telemetry-consent.json` store, and `usage`/`crashes`/`pool-intel`/`rpc-health` (plus existing fleet categories) all default OFF and gate independently. `cli/dev-telemetry.ts` and `cli/api.ts` require both `PRISM_TELEMETRY` and `usage` consent; anonymous opt-in `dev_start` pings are allowed without credentials.
- `engine/fleet-telemetry.ts` adds the `usage` event schema, opt-in `uploadTelemetrySpool` (`prism telemetry sync`, `PRISM_TELEMETRY_ENDPOINT`), and strict default-off consent.
- Cloudflare API worker split into focused route modules; retired `/v1/referral*`, `/v1/revenue*`, `/v1/fee-wallet`, `/v1/subscription*`, `/v1/config`, and `/v1/wallet` routes return 404. Anonymous opt-in `/v1/errors/report|batch` ingestion added; `POST /v1/telemetry/fleet` validates fail-closed, archives to R2/Analytics Engine, and maintains bounded D1 rollups; `GET /v1/stats/public` serves 5-minute edge-cached aggregate version adoption, Blood/TS runtime share, RPC scorecards, and `K >= 5` k-anonymous pool-intel priors.
- Telegram alert delivery moves to Cloudflare Queues (`ALERT_QUEUE` producer in the API worker, `queue()` consumer in the bot worker with DLQ) and the alert-flush workflow is retired; fail-closed webhook/bot secrets are preserved.
- New opt-in local heartbeat ping (`engine/heartbeat.ts`, `prism heartbeat`, `PRISM_HEARTBEAT_ENABLED`/`PRISM_HEARTBEAT_URL`) plus an edge Cron Trigger watchdog (`POST /v1/heartbeat`, `runHeartbeatWatchdog`) that sends coalesced, bounded, failure-isolated alerts for stale live instances via env-only Telegram/Discord/webhook secrets.
- Docs: `docs/edge-plane.md`, updated `docs/environment.md`, `cloudflare/README.md`; verified/documented `scripts/cf-export.sh` export archive verification. No Cloudflare deployment is performed.
