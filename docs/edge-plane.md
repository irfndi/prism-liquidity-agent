# Thin Cloudflare Edge Plane — Phase 0–1 (#896)

This document covers the **strictly opt-in, zero-custody, fail-open** Cloudflare edge
implemented in `cloudflare/` for #896 Phase 0–1. The local trading engine remains
100% offline-capable: every edge call (telemetry sync, heartbeat, alerts, error
reports, status) is best-effort and fails open. **No Cloudflare deployment is
performed by this change**, and no private keys, wallet seeds, RPC secrets,
trading loops, or SQLite ledgers ever touch Cloudflare.

## Hard boundaries

- **Local-first:** absent Cloudflare credentials/account/network, `prism dev`,
  trading, exits, claims, and local alert sinks behave identically.
- **Zero custody/secrets:** workers only ever hold service bindings/secrets
  (`BOT_API_SECRET`, `ADMIN_API_KEY`, optional Telegram/webhook secrets). Wallet
  routes and cloud wallet sync were retired; the SQLite ledger stays local.
- **No legacy billing/referral revival:** `/v1/referral/*`, `/v1/revenue*`,
  `/v1/fee-wallet`, `/v1/subscription/*`, `/v1/config`, and `/v1/wallet` are
  removed and return 404. `FAIL_CLOSED_CONFIG = 10%` stays retired (#892).
- **Never destroy data:** D1/KV/R2/Vectorize data stays until exported and
  verified with `scripts/cf-export.sh`. No worker change drops legacy tables.

## Phase 0 — cleanup, unified consent, alerts

### Data export verification

`scripts/cf-export.sh [OUT_DIR]` is the read-only export tool. It writes
`<OUT_DIR>/cf-export-<timestamp>/` containing:

- `prism-db.sql` — `wrangler d1 export prism-db --remote --skip-confirmation`
- `backups/` + `backups-list.txt` — R2 `prism-backups` sync (requires `R2_ENDPOINT`
  plus `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`)
- `telemetry/` + `telemetry-list.txt` — R2 `prism-telemetry` sync
- `MANIFEST.sha256` — checksummed manifest of every captured file

Verify an archive with:

```bash
(cd cf-export/<timestamp> && sha256sum -c MANIFEST.sha256)
```

Run it (and verify the manifest) before retiring any legacy table/index. This
change only documents/validates the script; it does not destroy or export data.

### Unified strict-default-OFF consent

`engine/fleet-telemetry.ts` owns one consent file (`telemetry-consent.json`,
mode `0600`) with independent categories — `usage`, `crashes`, `pool-intel`,
`rpc-health`, `systemone-calibration`, `strategy-marketplace` — all default
**false**. `engine/telemetry-preference.ts` is now a thin `crashes` category
wrapper (the old default-true `telemetry-preference.json` is gone), and
`cli/dev-telemetry.ts` / `cli/api.ts` require both `PRISM_TELEMETRY` and `usage`
consent. Bare `prism telemetry enable/disable` toggles only `crashes`.

### API worker split + route cleanup

The 82 KB `cloudflare/workers/api/index.ts` is now a thin Hono composition root
over focused modules:

- `routes/auth.ts` — `/health`, `/v1/register`, `/v1/login`, `/v1/whoami`,
  Telegram link/register/whoami routes
- `routes/telemetry.ts` — `/v1/installs/ping`, `/v1/errors/report|batch|stats`,
  `/v1/telemetry/fleet`, `/v1/stats/public`
- `routes/alerts.ts` — `/v1/alerts`, `/v1/alerts/preferences`
- `routes/feedback.ts` — `/v1/issue`, `/v1/feedback`
- `routes/ops.ts` — `/v1/agent-status`, `/v1/agent-status/report`, `/v1/audit`
- `routes/heartbeat.ts` — `/v1/heartbeat`, Cron Trigger watchdog
- `lib/core.ts` — auth/rate-limit/hash/audit helpers

Retired endpoints (`/v1/referral*`, `/v1/revenue*`, `/v1/fee-wallet`,
`/v1/subscription*`, `/v1/config`, `/v1/wallet`) explicitly answer 404.

### Alert delivery: Cloudflare Queues + Service Binding

The 5-minute GitHub Actions cron (`alert-flush.yml`) is deleted. Alert flow is
now:

1. `POST /v1/alerts` stores the alert in D1 and enqueues `{ alertId, userId }`
   to the `ALERT_QUEUE` producer binding.
2. The Telegram bot worker consumes `prism-alert-queue` (`queue()` handler),
   re-reads D1 for recipient/content, delivers via Telegram, marks
   `delivered_at`, and retries failed sends with bounded attempts (dead-letter
   queue `prism-alert-dlq` after consumer retries).
3. `/internal/deliver-alert` and `/internal/flush-alerts` remain internal,
   fail-closed (`X-Bot-Api-Secret`) manual/recovery endpoints; the webhook
   `X-Telegram-Bot-Api-Secret-Token` fail-closed check is unchanged.

## Phase 1 — opt-in telemetry, public stats, fleet upload, watchdog

### Anonymous opt-in ingestion

- `POST /v1/installs/ping` accepts anonymous `dev_start`/usage pings (no API key
  required) and optional `runtime` (`ts-bun`|`blood`), `arch`, `mode`
  (`paper`|`live`) fields; authenticated requests still attach `user_id`.
- `POST /v1/errors/report` and `/v1/errors/batch` accept anonymous opt-in crash
  reports (`X-Install-Id` / `installId` hashed to an `anon-<sha256>` user id);
  authenticated requests still use the account id.
- High-volume usage writes a sanitized data point to the `TELEMETRY_ANALYTICS`
  Workers Analytics Engine dataset when bound (best-effort).

### Fleet spool upload (`POST /v1/telemetry/fleet`)

`prism telemetry sync [--endpoint <url>] [--json]` uploads the local spool to
`PRISM_TELEMETRY_ENDPOINT` (or `${PRISM_API_URL}/v1/telemetry/fleet`) via
`uploadTelemetrySpool` in `engine/fleet-telemetry.ts`. The edge endpoint:

- accepts anonymous opt-in batches (`schemaVersion`, `consentVersion`,
  `installId` UUID, 1–200 events), body-capped at 256 KB, rate-limited;
- validates every event strictly fail-closed against the mirrored schema +
  forbidden-key/PII patterns (any invalid event rejects the batch with 400);
- dedupes retries by `(install_id, sha256(event))`;
- archives the validated batch to the `TELEMETRY_ARCHIVE` R2 binding under
  `telemetry/fleet/<YYYY-MM-DD>/` when bound;
- updates bounded per-install D1 rollups (`fleet_telemetry_rollups`, weight
  capped at 5 per install/group).

Client upload is fail-open: master opt-in off / no secure endpoint skips
silently; network/HTTP errors leave the spool untouched and never throw.

### Public edge-cached stats (`GET /v1/stats/public`)

Returns aggregate-only JSON with `Cache-Control: public, max-age=300,
s-maxage=300`:

- `versionAdoption` — version + distinct installs + sharePct
- `runtimeShare` / `bloodShare` — `ts-bun` vs `blood` counts and percentages
- `rpcScorecards` — endpoint class / status class / latency bucket counts
- `poolIntelPriors` — pool-intel dimension/bucket rollups published only with
  `K >= 5` distinct installs (plus bounded per-install weight)
- `systemoneCalibration` — k-anonymous systemone outcome rollups
- `kAnonymityThreshold: 5`

No pool addresses, install ids, wallet data, or individual PnL are exposed.

### Dead-man's-switch heartbeat watchdog

- Local: `engine/heartbeat.ts` (`PRISM_HEARTBEAT_ENABLED=true`,
  `PRISM_HEARTBEAT_URL` or `${PRISM_API_URL}/v1/heartbeat`, optional
  `PRISM_HEARTBEAT_INSTANCE_ID`) sends `{ instanceId, mode, status, version }`
  fail-open. The engine reuses its 15-minute status heartbeat and sends
  `stopped` on graceful shutdown; `prism heartbeat` sends one manual ping.
- Edge: `POST /v1/heartbeat` records `heartbeat_instances`; authenticated
  `/v1/agent-status/report` also records heartbeats. The API worker Cron
  Trigger (`*/5 * * * *`, `scheduled()` handler) calls
  `runHeartbeatWatchdog`: stale running **live** instances
  (`last_seen_at_ms < now - WATCHDOG_STALE_MS`, default 15m) trigger one
  coalesced (`WATCHDOG_COALESCE_MS`, default 1h, bounded per run) alert to
  configured Telegram / Discord / generic HTTPS webhook destinations.
  Missing alert config is a silent no-op; one failing destination never blocks
  another; destinations/secrets are env-only (`WATCHDOG_*` /
  `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`).

## Tests

- Root: `bun --bun vitest run bench/edge-telemetry.test.ts
  bench/fleet-telemetry.test.ts bench/config-cli.test.ts
  bench/error-reporter.test.ts`
- Workers (local workerd, no deploy): `cd cloudflare && bunx vitest run`
  covering consent defaults/gating, anonymous ingestion, fleet upload + public
  stats k-anonymity, removed routes, Telegram queue consumer, and heartbeat
  watchdog (stale/fresh/first-seen/missing-config/failure isolation).
