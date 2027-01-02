# Prism Cloudflare Workers

Cloudflare Workers subproject for the Prism Liquidity Agent platform. Hosts the API backend and Telegram bot for multi-tenant registration, authentication, wallet management, and notifications.

> **For agent harnesses (OpenClaw, Hermes, acpx):** These workers are **already deployed** in production. You do NOT need to set up or deploy them. Just use the live API at `https://prism-api.irfndi.workers.dev`. This README is for human operators and developers who need to redeploy.

## Architecture

```
cloudflare/
├── workers/
│   ├── api/                         # API Worker (Hono + Effect)
│   │   ├── index.ts                 # Thin composition root + auth policy + scheduled()
│   │   ├── env.ts                   # Bindings/env contract
│   │   ├── lib/core.ts              # Auth, rate limits, hashing, audit helpers
│   │   ├── routes/                  # auth, siws-auth, telemetry, alerts, feedback, ops, heartbeat
│   │   └── *.test.ts                # API contract + negative tests (vitest-pool-workers)
│   ├── shared/                      # Shared JSON/form body limits + security helpers
│   ├── telegram-bot/                # Telegram webhook + ALERT_QUEUE consumer
│   │   ├── index.ts                 # Bot commands + queue() consumer + internal endpoints
│   │   └── *.test.ts
│   └── web/                         # prism (web worker): public site, email sign in, dashboard
│       └── index.ts
├── infra/                           # Alchemy IaC (workers + D1/KV/R2/Vectorize + Queues + Analytics Engine)
├── migrations/                      # API/Telegram D1 migrations (0018 = edge plane Phase 0–1, 0019 = SIWS/device auth)
├── migrations-web/                  # web worker D1 migrations (separate web_migrations tracking table)
├── wrangler.web.toml                # prism web Worker config (manual deploy; migrations-web)
├── wrangler.telegram.test.toml      # Test-only config (vitest-pool-workers), never deployed
├── vitest.config.ts                 # Vitest config with @cloudflare/vitest-pool-workers
├── tsconfig.json                    # TypeScript strict config (workers)
└── package.json                     # Workspace root; workers + infra on effect 4.2.1 / hono 5
```

> **Phase 0–1 (#896):** the worker stack is a **thin, strictly opt-in, zero-custody,
> fail-open edge plane**. The local engine works 100% offline/unregistered. Legacy
> referral/revenue/fee-wallet/subscription/config/wallet routes are removed (404),
> alert delivery runs over Cloudflare Queues (the 5-minute `alert-flush.yml` cron is
> retired), and the API worker runs a Cron Trigger dead-man's-switch watchdog. Full
> contract: [docs/edge-plane.md](../docs/edge-plane.md).
>
> **Phase 2A (#896):** non-custodial Sign-In With Solana (SIWS / CAIP-122) and
> RFC 8628 device-flow auth live under `/v1/auth/*` (migration `0019_siws_auth.sql`).
> Sessions store only SHA-256 bearer-token hashes, scopes are allowlisted
> (`telemetry:write`, `alerts:write`, `relay:agent`, `relay:client`,
> `signals:publish`, `signals:subscribe`), nonces are 60s single-use, and the CLI
> signs with a dedicated local identity keypair
> (`~/.config/prism/identity-keypair.json`, mode 0600) — never the trading
> wallet. Local trading never depends on edge auth.
>
> **Phase 2B (#896):** the opt-in E2EE agent relay. `AgentRelayDO` forwards only
> opaque authenticated ciphertext between a paired daemon (`relay:agent` session)
> and operator client (`relay:client` session); keys never reach Cloudflare.
> Local pairing (`prism relay pair|status|unpair`) derives an X25519 + HKDF
> AES-256-GCM envelope key and an Ed25519 operator command key. Remote actions
> are verified locally with a ≤5 minute expiry and a replay guard. The relay is
> absent by default: unpaired/unconfigured local trading is byte-identical, and
> `/v1/relay/connect` fails closed with 503 until an operator wires the
> `AGENT_RELAY` binding.

## Live Deployment (Production)

| Resource              | Value                                         | Status    |
| --------------------- | --------------------------------------------- | --------- |
| API Worker            | https://prism-api.irfndi.workers.dev          | ✅ Live   |
| Telegram Bot          | https://prism-telegram-bot.irfndi.workers.dev | ✅ Live   |
| Telegram Bot Username | @prism_agent_bot                              | ✅ Active |
| Cloudflare Account ID | `a37da71c38a2f7ab732057d87d5d0f6e`            | Active    |

## Deploying via Alchemy

Infrastructure is declared in TypeScript in `cloudflare/infra/alchemy.run.ts` (Alchemy v2, "Infrastructure-as-Effects"). One typed program declares both Workers plus the D1 / KV / R2 / Vectorize resources. `wrangler` stays a devDependency of the workspace root only for the vitest-pool-workers test suite and the out-of-band release R2 writes; the Alchemy CLI ships in the `infra/` workspace package as the exact-pinned dependencies `alchemy@2.0.0-beta.88` and `@alchemy.run/cloudflare@2.0.0-beta.88` (with the Effect 4.2.1 runtime its peers require — see the workspace note above).

`cloudflare/infra/alchemy.run.ts` is the source of truth when this document and the code disagree. The docs it is grounded on:

- Workers: https://alchemy.run/cloudflare/compute/workers
- D1: https://alchemy.run/cloudflare/data/d1
- KV: https://alchemy.run/cloudflare/data/kv
- R2: https://alchemy.run/cloudflare/data/r2
- Vectorize: https://alchemy.run/cloudflare/ai/vectorize
- Secrets & env: https://alchemy.run/cloudflare/security/secrets-env

### Resources (adopted or created by the stack)

The stack adopts pre-existing resources by their exact physical name on first deploy — no data migration, no new IDs — and creates any that do not exist yet.

| Binding | Resource | Physical name | ID / config |
| ------- | -------- | ------------- | ----------- |
| `DB` | D1 | `prism-db` | `0657c2b3-fdea-4b33-b11b-8d0a7b27cbc8` |
| `CACHE` | KV | `prism-cache` | `78d7fb5d3fab494dbc8f2940e524f22d` |
| `TELEMETRY_ARCHIVE` | R2 | `prism-telemetry` | Deduplicated error summaries — API Worker binding; **created by the stack** if absent |
| — (not bound) | R2 | `prism-backups` | Release/canary bundles written out-of-band; adopted/managed only, never bound to a Worker |
| — (not bound) | Vectorize | `prism-memory` | 384 dimensions, cosine; adopted/managed only, never bound to a Worker |

Physical identity comes from these names, so the `prod` stage never renames anything; the stage only scopes the Alchemy state keyspace. Data resources adopt implicitly. The two WORKERS adopt explicitly: workers carry ownership tags, and these were created by wrangler (unowned), so the deploy scripts run with `--adopt` — a one-time takeover that tags them for this stack, and a no-op on every later deploy for resources the stack already owns.

`prism-telemetry` is the one exception to "adopted by name": it did not exist before this stack, so the first deploy creates it. The `alchemy destroy` guardrail below applies to it — `prism-telemetry` holds deduplicated error summaries and must never be destroyed by an accidental `alchemy destroy`.

### Guardrails

> **Never change a resource `name` / `title` in `alchemy.run.ts`.** The same goes for the D1 `jurisdiction` / location hint and the Vectorize `dimensions` / `metric`. All of them are creation-immutable, and editing any one breaks adoption and plans a **destructive REPLACE** (drop + recreate) of a production resource.
>
> The `prism-backups` R2 bucket is also written out-of-band by `release.yml` / `ci.yml` (`wrangler r2 object put`). It stays declared only so the adopted bucket remains under stack management; no Worker binds it. The `prism-memory` Vectorize index is likewise declared only to keep the adopted index under management. **Never run `alchemy destroy` against either resource.**

### One-time bootstrap (before the first CI deploy)

The Alchemy remote state store (a worker + Durable Object backed by the account's Secrets Store) must exist before a CI deploy can succeed. Run this once, locally, with an authenticated admin profile:

```bash
cd cloudflare/infra
bun alchemy cloudflare bootstrap
```

Afterwards CI (`CI=true`, set automatically by GitHub Actions) resolves state-store credentials from the Cloudflare Secrets Store on every run; runners hold no local state.

> **Billing note — "Durable Objects Compute Requests" comes from this state store.** The runtime workers (`prism-api`, `prism-telegram-bot`) are plain Workers and bill only as Workers requests. The single Durable Object in this stack is the Alchemy remote state store declared as `state: Cloudflare.state()` in `infra/alchemy.run.ts`. It is read/written only during `alchemy deploy` (a handful of requests per deploy), never per user request, so its cost is negligible. If you want zero Durable Objects and deploy manually from one machine, remove `state: Cloudflare.state()` from the stack and `alchemy destroy` the bootstrapped store — but this breaks the CI deploy workflow (`CI=true` requires the remote store; stateless runners hold no state).

### Worker bundling (prebuilt, uploaded as-is)

Workers are built with **esbuild** before every deploy (`bun run build:workers` — the root `deploy` script chains it), producing one runtime-ready ESM module each under `cloudflare/dist/`. Alchemy uploads these with `bundle: false` (Wrangler's `no_bundle` contract: byte-for-byte, no rolldown, no transformation). This is deliberate: alchemy's beta rolldown pipeline produced successful-looking uploads whose bundles had the Hono route registrations stripped — deployed workers answered `404 Not Found` on every path. esbuild reproduces the wrangler-era bundling that served production.

### Worker secrets (Alchemy-managed)

Worker secrets are declared as `Config.Redacted("<NAME>")` in `alchemy.run.ts`. They resolve from environment variables **at deploy time** and are uploaded to the workers as `secret_text`. There is no separate secret-setting step. In CI they come from GitHub repo secrets (checklist under CI/CD below); for a manual local deploy, export the env vars in your shell first.

The bot↔API contract is unchanged:

- `BOT_API_SECRET` must be identical on both workers. The bot sends it as the `X-Bot-Api-Secret` header; the API rejects telegram_id-keyed endpoints without it.
- `TELEGRAM_WEBHOOK_SECRET` gates the webhook: the bot worker rejects all webhook POSTs without it (fail closed).
- Both workers fail closed when their required secrets are unset.

### D1 migrations

Alchemy applies `cloudflare/migrations/*.sql` on every deploy, using the wrangler-compatible `d1_migrations` tracking table. The 13 wrangler-applied migrations are already recorded there, so they are recognized and skipped. Adding a migration means dropping a new `NNNN_name.sql` file into `cloudflare/migrations/`; it applies on the next deploy. The stack deploys the data resources before the workers, so pending migrations apply before the workers that bind them.

**The public web worker's tables are a deliberate second pipeline on the same database.** The public web worker shares `prism-db` (the free Cloudflare account is at its database limit, so no separate database exists). Its additive `web_*` tables live in `cloudflare/migrations-web/`, are tracked in their own `web_migrations` table, and are applied by the web worker's own deploy step:

```bash
cd cloudflare
bun run migrations:web   # wrangler d1 migrations apply prism-db --remote --config wrangler.web.toml
```

The files are numbered in the same global sequence as `cloudflare/migrations/` (0021+) so the shared database has one unambiguous version space. A fresh or recreated database needs both pipelines: Alchemy applies `cloudflare/migrations/`, then `migrations:web` adds the `web_*` tables before the web worker serves its first request. (The old `0001`–`0003` web versions are recorded in the existing production `web_migrations` table; renumbered files re-run their `IF NOT EXISTS` DDL safely.)

### Public web worker (`prism`; site + accounts)

`cloudflare/workers/web/index.ts` is the public website worker (Worker name `prism`, URL `https://prism.irfndi.workers.dev`): landing page, email/password sign-up and sign-in, account dashboard, and non-custodial Solana wallet linking. It is deployed manually with its own `wrangler.web.toml` — it is NOT part of the Alchemy stack (`infra/alchemy.run.ts`) and has no auto-deploy workflow. The first deploy under the new name creates a fresh worker; retire the legacy `prism-web` worker once `https://prism.irfndi.workers.dev` is verified. This is the sole public-product exception to "no Cloudflare compute on the engine path": the local engine/CLI never calls it, and the default local-first product path works with the worker undeployed.

```bash
cd cloudflare
bun run deploy:web   # migrations:web, then wrangler deploy --config wrangler.web.toml
```

| Name | Kind | Purpose |
| --- | --- | --- |
| `ADMIN_EMAILS` | var | Comma-separated allowlist. Listed addresses require `ADMIN_INVITE_SECRET` at signup and, only with the persisted founder flag, see aggregate analytics. Empty/unset = no admin accounts. Set it in the Cloudflare dashboard or as a worker secret (`wrangler secret put ADMIN_EMAILS --config wrangler.web.toml`) so addresses stay out of the repo; `keep_vars = true` in `wrangler.web.toml` preserves dashboard-set plaintext vars across `bun run deploy:web` (secrets are always preserved). |
| `ADMIN_INVITE_SECRET` | secret | Operator-held invite code for allowlisted emails. Unset ⇒ allowlisted emails cannot register. Compared in constant time. |

**Founder flag.** `web_users.is_founder` (migration `0024`) is set to `1` only by an invite-verified signup. Aggregate analytics require BOTH `ADMIN_EMAILS` membership and `is_founder = 1`, so allowlisting an address that registered before the operator added it cannot grant admin access. To grant access to an existing account, run:

```bash
bunx wrangler d1 execute prism-db --remote --config wrangler.web.toml \
  --command "UPDATE web_users SET is_founder = 1 WHERE email = 'operator@example.com'"
```

**Abuse controls and retention.** Signup/login forms are read through the shared streaming byte budget (8 KB) and wallet/revoke JSON through `readJsonObjectBody`, so a missing `Content-Length` cannot force unbounded buffering. Per-IP fixed-window limits live in `web_throttle`; password attempts are reserved atomically per account+client (never account-wide, so a third party cannot permanently lock the owner out); anonymous page views are deduped per path+IP for 15 minutes; and a sampled retention pass deletes expired sessions/wallet nonces, `web_events` older than 180 days, and throttle aggregates older than 30 days. Signup always returns the same redirect (fresh, duplicate, or concurrent duplicate) and logs in only via `/login`, so responses cannot enumerate registered addresses; unknown-email logins still spend the same PBKDF2 work. Email ownership verification (magic links) remains a tracked follow-up — until then, treat a registered address as reserved by whoever signed up first.

**Storage boundary.** The web worker stores the non-custodial identity public-key binding (`web_wallets.pubkey`), never a private key, signing key, trading wallet, or billing state. Wallet linking is a SIWS proof and creates no API bearer token.

**Install and quickstart URLs.** `GET|HEAD https://prism.irfndi.workers.dev/install.sh` and `GET|HEAD https://prism.irfndi.workers.dev/START.md` proxy the `main`-branch files (`scripts/install.sh`, `START.md`) with a 5-minute edge cache (`cf: { cacheTtl: 300, cacheEverything: true }`) and a bounded upstream timeout. They fail closed with `502` (`text/plain`, `no-store`) unless the upstream is 2xx with a non-empty valid UTF-8 body; `/install.sh` must additionally start with `#!/`, so a proxy or HTML error page can never be piped into `curl | bash`. Successful responses are `text/plain`/`text/markdown` with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Cache-Control: public, max-age=300`; the same security headers ride on 405/502 responses. These routes perform no session lookup and write no `web_events` rows, so anonymous installs never grow the shared `prism-db`.

### Cutover verification and legacy `prism-web` decommission

The public web worker was renamed from `prism-web` to `prism` (`https://prism.irfndi.workers.dev`). The live deploy stays a manual operator step — CI never deploys this worker. Run the cutover in order:

1. **Deploy** the worker (applies `migrations-web/` to `prism-db`, then uploads `workers/web/index.ts` with `wrangler.web.toml`):

   ```bash
   cd cloudflare
   bun install
   bun run deploy:web
   ```

2. **Smoke-check** the live worker with the zero-dependency verifier — HTTP 200, exact SHA-256/content parity with `main` for `/install.sh` and `/START.md`, strict UTF-8, the required security/cache headers, HEAD support, 404 for an unknown route, and 405 + `Allow: GET, HEAD` for POST:

   ```bash
   bun run verify:web            # exit 0 = all checks pass; --json for the full report
   ```

   A SHA-256 mismatch right after a `main` push can be the 5-minute edge cache; retry after 300 s.

3. **Confirm the migrated URLs** (the smoke gate for the install.sh/START.md URL migration): `curl -fsSL https://prism.irfndi.workers.dev/install.sh | head -n 1` prints the shebang, and `curl -fsSI https://prism.irfndi.workers.dev/START.md` returns `200` with `text/markdown; charset=utf-8`.

4. **Retire the legacy worker** only after step 2 passes and no client still points at `prism-web.irfndi.workers.dev`:

   ```bash
   bunx wrangler deployments list --name prism-web   # confirm the old worker is still idle
   bunx wrangler delete --name prism-web
   ```

   Both workers are plain `*.workers.dev` endpoints (no custom route or DNS record to clean up); deleting `prism-web` removes its endpoint. Keep `deploy:web` / `wrangler.web.toml` as the only public web deployment.

### Manual local deploy

```bash
git clone https://github.com/irfndi/prism-liquidity-agent.git
cd prism-liquidity-agent/cloudflare
bun install                        # workspace install: workers + infra (effect 4.2.1)

# Secrets resolve from env at deploy time (see above):
export TELEGRAM_BOT_TOKEN=...
export TELEGRAM_WEBHOOK_SECRET=...
export BOT_API_SECRET=...
export ADMIN_API_KEY=...
export FEE_WALLET_ADDRESS=...

# These root scripts delegate to the infra workspace package (cd infra):
bun run plan     # alchemy deploy --stage prod --dry-run
bun run deploy   # alchemy deploy --stage prod --yes
```

Cloudflare credentials resolve from the standard `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` env vars (or an authenticated Alchemy profile, e.g. `cd cloudflare/infra && bun alchemy login --profile admin`).

### Telegram webhook (out-of-band manual step)

Telegram webhook registration is NOT managed by Alchemy. It is the same manual step under either pipeline:

```bash
# Replace YOUR_BOT_TOKEN with the @BotFather token.
# secret_token MUST match TELEGRAM_WEBHOOK_SECRET; the worker fails closed without it.
curl "https://api.telegram.org/botYOUR_BOT_TOKEN/setWebhook?url=https://prism-telegram-bot.irfndi.workers.dev/webhook&secret_token=YOUR_WEBHOOK_SECRET"

# Verify
curl "https://api.telegram.org/botYOUR_BOT_TOKEN/getWebhookInfo"
```

## API Endpoints

| Endpoint | Method | Auth | Description |
| --- | --- | --- | --- |
| `/health` | GET | None | Health check |
| `/v1/register` | POST | None¹ | Register new user, returns API key |
| `/v1/login` | POST | Bearer | Validate API key, returns user info |
| `/v1/whoami` | GET | Bearer | Get current user info |
| `/v1/whoami-telegram` | POST | Bot secret | Look up user by telegram_id (for bot) |
| `/v1/link-telegram/start` | POST | Bearer | Generate `LINK-<16 hex>` code |
| `/v1/link-telegram/confirm` | POST | Rate-limited² | Confirm Telegram link with code |
| `/v1/register-telegram` | POST | Bot secret | Register via Telegram (for bot) |
| `/v1/agent-status` | POST | Bot secret | Get agent status (for Telegram bot) |
| `/v1/agent-status/report` | POST | Bearer | Engine status + heartbeat report |
| `/v1/heartbeat` | POST | None (opt-in) | Lightweight dead-man's-switch heartbeat |
| `/v1/issue` | POST | Bearer | Store an issue in D1 |
| `/v1/feedback` | POST | Bearer | Store deduplicated agent feedback |
| `/v1/feedback` | GET | Admin | Query feedback |
| `/v1/errors/report` | POST | Optional bearer³ | Store one sanitized error report |
| `/v1/errors/batch` | POST | Optional bearer³ | Store sanitized error reports |
| `/v1/errors/stats` | GET | Admin | Query aggregate error stats |
| `/v1/installs/ping` | POST | Optional bearer⁴ | Anonymous opt-in usage/install ping |
| `/v1/telemetry/fleet` | POST | None (opt-in) | Validated fleet spool upload (R2/AE/D1 rollups) |
| `/v1/stats/public` | GET | None | Edge-cached aggregate stats (5m cache) |
| `/v1/auth/nonce` | POST | None (rate-limited) | Issue a 60s single-use SIWS/CAIP-122 nonce |
| `/v1/auth/siws/verify` | POST | Nonce + Ed25519 | Verify CAIP-122 signature, create scoped session |
| `/v1/auth/device/start` | POST | None (rate-limited) | RFC 8628 device flow start (10m TTL) |
| `/v1/auth/device/approve` | POST | SIWS proof or session Bearer | Approve/deny a pending device user code |
| `/v1/auth/device/poll` | POST | Device code | Poll device code; exchanges approved code once |
| `/v1/auth/whoami` | GET | Session Bearer | Current session id/subject/scopes/expiry |
| `/v1/auth/sessions` | GET | Session Bearer | List sessions for the same subject (no hashes/tokens) |
| `/v1/auth/sessions/:id` | DELETE | Session Bearer | Revoke a session owned by the same subject |
| `/v1/auth/sessions/:id/revoke` | POST | Session Bearer | Revoke a session owned by the same subject |
| `/v1/relay/connect` | GET | Session Bearer (`relay:agent` / `relay:client`) | WebSocket upgrade to the E2EE `AgentRelayDO` |
| `/v1/alerts` | POST | Bearer | Store an engine alert + enqueue delivery |
| `/v1/alerts/preferences` | POST | Bot secret | Set `alerts_enabled` for a telegram_id |
| `/v1/audit` | GET | Admin | Query deduplicated audit summaries |

¹ `/v1/register` is open for normal CLI registration, but binding a `telegram_id`
in the same call requires the `X-Bot-Api-Secret` header.
² `/v1/link-telegram/confirm` is limited to 10 attempts/hour/IP, and each code is
burned after 5 attempts. Link codes expire 10 minutes after issue (unixepoch
comparison) and requesting a new code invalidates the user's outstanding ones.
³ Anonymous opt-in crash ingestion is accepted; a valid bearer token still maps
the report to the registered account.
⁴ Anonymous opt-in `dev_start`/usage pings are accepted; a valid bearer token
still attaches `user_id`.

Removed in Phase 0 (#896/#892): `/v1/referral*`, `/v1/revenue*`, `/v1/fee-wallet`,
`/v1/subscription*`, `/v1/config`, `/v1/wallet` — all return 404. Cloudflare
never stores private keys, trading wallets, or billing state; the public web
worker retains only the non-custodial identity public-key binding described in
"Public web worker" above.

### Proactive alerts (engine → Telegram via Queue)

The engine emits alert events (`position_out_of_range`, `range_warning`,
`exit_executed`, `risk_rejection`, `fee_milestone`, `stablecoin_depeg`,
`liquidity_drain`, `il_dominance`) to `POST /v1/alerts` with its API key. The
API worker stores every alert in the `alerts` D1 table (60/hour per user cap) and
enqueues `{ alertId, userId }` on `ALERT_QUEUE` when the binding is present. The
Telegram bot worker consumes `prism-alert-queue`, re-reads D1, and pushes the
formatted message when the user has a linked `telegram_id` and `alerts_enabled = 1`.
Failed deliveries retry with bounded attempts and dead-letter to `prism-alert-dlq`;
the old 5-minute GitHub Actions `alert-flush.yml` cron is retired. Users toggle
delivery with `/alerts on|off` in the bot. `/internal/flush-alerts` stays as a
fail-closed (`X-Bot-Api-Secret`) internal recovery endpoint.

### Dead-man's-switch watchdog

`POST /v1/heartbeat` (and `/v1/agent-status/report`) upsert `heartbeat_instances`.
The API worker Cron Trigger (`*/5 * * * *`, `scheduled()` handler) calls
`runHeartbeatWatchdog`, alerting configured Telegram/Discord/generic HTTPS webhook
destinations when a running live instance's last heartbeat is older than
`WATCHDOG_STALE_MS` (default 15m). Alerts coalesce per instance for
`WATCHDOG_COALESCE_MS` (default 1h) and are bounded per run
(`WATCHDOG_MAX_ALERTS_PER_RUN`, default 25). Destinations are env-only secrets
(`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` or `WATCHDOG_TELEGRAM_*`,
`WATCHDOG_DISCORD_WEBHOOK_URL`, `WATCHDOG_WEBHOOK_URL`); missing config is a
no-op and one failing destination never blocks another.

### Public stats + fleet telemetry

`POST /v1/telemetry/fleet` validates/privacy-screens spool batches fail-closed,
dedupes retries, archives to `TELEMETRY_ARCHIVE` (R2), writes aggregate points to
`TELEMETRY_ANALYTICS` (Analytics Engine), and maintains bounded D1 rollups.
`GET /v1/stats/public` returns `Cache-Control: public, max-age=300, s-maxage=300`
aggregate version adoption, Blood vs TS runtime share, RPC scorecards, and
pool-intel priors only with `K >= 5` distinct installs (never pool addresses,
install ids, wallet data, or PnL). See [docs/edge-plane.md](../docs/edge-plane.md).

### Non-custodial SIWS / device-flow auth

`cloudflare/workers/api/routes/siws-auth.ts` + `lib/siws.ts` implement CAIP-122
SIWS message parsing/formatting, native Web Crypto Ed25519 verification, and
RFC 8628 device authorization behind `/v1/auth/*`:

- **No custody:** only an Ed25519 identity public key and a SHA-256 bearer-token
  hash are ever stored in D1 (`auth_sessions`); raw tokens are returned once and
  never persisted. The public web worker's optional account↔wallet link
  (`web_wallets`) stores the same kind of non-custodial identity public key —
  never a private key or a trading wallet. `auth_nonces` consumes 60s nonces
  atomically on verify (KV fallback when the table is unavailable);
  `auth_device_codes` stores hashed device codes with `pending` →
  `approved`/`denied` → `consumed` states.
- **Scopes:** allowlist only — `telemetry:write`, `alerts:write`,
  `relay:agent`, `signals:publish`, `signals:subscribe`; unknown scopes fail
  closed with 400.
- **Sessions:** bearer auth hashes the presented token, compares constant-time
  against `token_hash`, and rejects revoked/expired sessions. Cross-subject
  revocation returns 403; unknown session ids return 404.
- **Local CLI:** `prism login --siws` signs with the dedicated
  `~/.config/prism/identity-keypair.json` (0600, never the trading wallet);
  `prism login --device` runs the RFC 8628 flow; `prism logout`, `prism auth
  whoami|sessions|revoke` manage sessions. Every client call requires an
  explicit `PRISM_API_URL` / `--api-url` (no built-in workers.dev default) and
  local trading works offline without any session.

### E2EE agent relay (Phase 2B)

`relay/agent-relay-do.ts` + `routes/relay.ts` implement an opaque frame relay:

- **Scoped sessions:** `GET /v1/relay/connect?agentId=<id>&role=agent|client`
  upgrades a WebSocket only with a live session bearing `relay:agent` (daemon)
  or `relay:client` (operator). Missing/invalid credentials return 401; a valid
  session with the wrong scope returns 403. The token travels in
  `Authorization` or the `bearer.<token>` WebSocket subprotocol.
- **Zero plaintext:** the Durable Object only forwards frames between the
  daemon and operator sockets. It has no private key and writes no message
  content; the local `engine/relay-crypto.ts` X25519 + HKDF-SHA256 +
  AES-256-GCM envelope is the only thing that can read a frame.
- **Isolation:** the object id is `(subjectPubkey, agentId)`, so a different
  session subject gets a different instance even for the same agent id.
- **Hibernation:** `AgentRelayDO` uses `acceptWebSocket` + `webSocketMessage`
  / `webSocketClose` / `webSocketError`, with per-connection metadata in the
  WebSocket attachment. Frames over 64 KiB are dropped and close the socket;
  a 120-frames/10s per-connection rate limit closes abusive sockets.
- **Not deployed by default:** the `AGENT_RELAY` Durable Object binding is not
  in the Alchemy composition root yet, so the route fails closed with 503 and
  local trading is unchanged. See
  `cloudflare/workers/api/relay.test.ts` and `bench/relay-e2ee.test.ts` for the
  contract, negative controls, and the local pairing journey.

## Telegram Bot Commands

| Command     | Description                                |
| ----------- | ------------------------------------------ |
| `/start`    | Welcome message                            |
| `/register` | Create new Prism account (returns API key) |
| `/link`     | Instructions to link existing account      |
| `/whoami`   | Show account info (user ID, tier)          |
| `/status`   | Show agent status (positions, P&L)         |
| `/alerts on\|off` | Toggle proactive alert delivery        |
| `/help`     | List all commands                          |

Send the `LINK-<16 hex>` code to link your Telegram to an existing account.

**Private chats only:** `/register`, `/whoami`, `/status`, `/link`, `/alerts`
and link-code confirmation are refused in group chats — credentials and
account-scoped preferences must never be posted where other members can see
them. User-controlled text (e.g. first names) and engine-controlled alert
content are HTML-escaped before being interpolated into `parse_mode: HTML`
replies.

## Bindings

Least-privilege bindings per Worker (declared in `cloudflare/infra/alchemy.run.ts`):

- **API worker** — **DB** (D1, `prism-db`), **CACHE** (KV, `prism-cache`),
  **TELEMETRY_ARCHIVE** (R2, `prism-telemetry`: error summaries + fleet batches),
  **TELEMETRY_ANALYTICS** (Workers Analytics Engine `prism_telemetry_events`),
  **ALERT_QUEUE** (Queue producer `prism-alert-queue`), Cron Trigger
  `*/5 * * * *` for the heartbeat watchdog
- **API worker (opt-in)** — **AGENT_RELAY** (Durable Object namespace for
  `AgentRelayDO`). Not part of the deployed stack yet: the relay route returns
  503 when the binding is absent, and enabling it is a separate approval step.
- **Telegram bot worker** — **DB** (D1, `prism-db`), **CACHE** (KV, `prism-cache`),
  `API_SERVICE` service binding to the API worker, and the **ALERT_QUEUE**
  consumer (`prism-alert-queue`, DLQ `prism-alert-dlq`)
- The adopted `prism-backups` R2 bucket and `prism-memory` Vectorize index stay
  declared for stack management but are **not bound** to either Worker.

## Observability

Both workers run with Workers Observability enabled in `cloudflare/infra/alchemy.run.ts`: logs are on with full sampling (`headSamplingRate: 1`, persisted, invocation logs) and traces are on with 10% head sampling (`headSamplingRate: 0.1`, persisted). Runtime logs are emitted as structured JSON (`console.error(JSON.stringify({...}))`) and fetch error logs redact URLs, bearer tokens, and API/bot tokens before logging. View logs with:

```bash
# Live tail
wrangler tail prism-api
wrangler tail prism-telegram-bot

# Historical (Cloudflare dashboard)
# https://dash.cloudflare.com → Workers & Pages → prism-api → Logs
```

Client errors are summarized in D1 by user and normalized error fingerprint;
the summary tracks first seen, last seen, and occurrence count. The latest
sanitized summary for each fingerprint is mirrored to the `prism-telemetry`
R2 bucket (`TELEMETRY_ARCHIVE` binding) under `telemetry/errors/`. Retries
with the same report ID are idempotent and do not increment the occurrence
count.

### Worker usage alert

`.github/workflows/worker-usage-alert.yml` runs daily (05:13 UTC) and queries
Cloudflare Workers analytics for the previous UTC day's `prism-api` request
total (`scripts/worker-usage-alert.ts`). When the total reaches 20,000/day
(`vars.WORKER_USAGE_ALERT_THRESHOLD` overrides it) it opens one deduplicated
`worker-usage-alert` issue naming the day, the count, the run link, and the
dashboard views for finding the caller. The check is read-only except for that
issue; a green run means the day stayed under the threshold.

The analytics query needs a Cloudflare API token with **Account Analytics:
Read**. Set it as the `WORKER_USAGE_CF_TOKEN` repository secret when the
deploy token (`CLOUDFLARE_API_TOKEN`) lacks that scope; the workflow falls
back to `CLOUDFLARE_API_TOKEN` otherwise. Run it by hand with
`bun run scripts/worker-usage-alert.ts --day YYYY-MM-DD --threshold N`
(`--json` for machine output); it exits 2 on a breach, 1 on a query/config
error.

## Data export (before any legacy table retirement)

`scripts/cf-export.sh [OUT_DIR]` exports D1 (`prism-db.sql`), R2 backups and
telemetry buckets (when `R2_ENDPOINT` + S3 creds are set), and a SHA-256
`MANIFEST.sha256`. Verify with `(cd <archive> && sha256sum -c MANIFEST.sha256)`.
Never drop/export legacy D1/KV/R2/Vectorize data without a verified archive.

## Testing

The vitest-pool-workers suite uses `wrangler.telegram.test.toml` internally (the only wrangler config left in this directory; it is not used for deployment).

### Run all tests

```bash
cd cloudflare
bunx vitest run
```

### Run specific test file

```bash
bunx vitest run workers/telegram-bot/telegram-bot.test.ts
```

### Test coverage: 30 tests for Telegram bot

- Health check (1)
- Webhook security (4, incl. fail-closed when the secret is unset)
- Command handlers (6, incl. HTML-escaping of user-controlled names)
- Group chat restrictions (5)
- Link code handling (6, incl. bot-secret header and 16-hex codes)
- Registration flow (2)
- Whoami command (2)
- Status command (1)
- Edge cases (3)

## Development

### Local dev mode

```bash
cd cloudflare

# Run both workers locally (Alchemy dev server)
bun run dev

# Type check
bun run typecheck
```

### Adding a new migration

Drop a new file into `cloudflare/migrations/` following the existing numbering:

```bash
touch cloudflare/migrations/0014_add_field.sql
```

Write the SQL; it applies to the production D1 on the next `bun run deploy` (manual or CI). The `d1_migrations` tracking table keeps already-applied migrations from re-running.

## CI/CD

The GitHub Actions workflow at `.github/workflows/deploy-cloudflare.yml` runs on pushes and PRs to `main` that touch `cloudflare/**`:

1. Installs dependencies with Bun at `cloudflare/` (the workspace install covers the `infra/` package)
2. Runs the type check (`bun run typecheck`), which covers both the workers' `tsc` and the `infra` package's `tsc`
3. **On PRs, stops there.** The deploy runs only on merge to `main`: `bun run deploy`, which delegates to `infra/` and runs `alchemy deploy --stage prod --yes`
4. Deploys retry up to **3 attempts** (~130s apart) on transient Cloudflare API errors (observed: 504s with `retry_after=120s`). Alchemy deploys are idempotent (adopt-by-read + reconcile), so retries are safe.

**There are no PR preview deploys, by design.** Every stage would share the single production D1 / KV / R2 / Vectorize, so a per-PR stage destroyed on PR close could drop production data. One production stack, stage `prod`.

**Required GitHub secrets:**

| Secret                      | Status       | Purpose                                                                   |
| --------------------------- | ------------ | ------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`      | Existing     | Cloudflare API token (Workers, D1, KV, R2, Vectorize write); also Alchemy auth + remote state store |
| `CLOUDFLARE_ACCOUNT_ID`     | Existing     | `a37da71c38a2f7ab732057d87d5d0f6e`                                        |
| `TELEGRAM_BOT_TOKEN`        | **NEW**      | @BotFather token (telegram-bot worker only)                               |
| `TELEGRAM_WEBHOOK_SECRET`   | **NEW**      | Telegram `setWebhook` secret_token (bot worker)                           |
| `BOT_API_SECRET`            | **NEW**      | Shared bot↔API secret; one value, set on both workers                     |
| `ADMIN_API_KEY`             | **NEW**      | Admin endpoints, e.g. `/v1/audit` (API worker)                            |
| `FEE_WALLET_ADDRESS`        | Legacy       | No longer bound/used by the API worker (#896/#892); workflow validation may still carry it until deploy config is retired |

The secrets marked **NEW** must be added by the operator. Optional watchdog destinations are env-only secrets uploaded only when supplied at deploy time: `WATCHDOG_TELEGRAM_CHAT_ID` (with `TELEGRAM_BOT_TOKEN`), `WATCHDOG_DISCORD_WEBHOOK_URL`, and `WATCHDOG_WEBHOOK_URL`.

## Troubleshooting

### "ReferenceError: handle is not defined"

The Hono `handle` import from `hono/cloudflare-workers` was removed in Hono 4.x. Use `app.fetch` directly:

```typescript
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
};
```

### "error code: 1101" (HTTP 500)

This is a worker runtime error. Check logs:

```bash
wrangler tail prism-api
```

Then trigger a request. The error will appear in the tail output.

### API key not accepted

The login endpoint requires a Bearer token in the `Authorization` header:

```bash
curl -X POST https://prism-api.example.workers.dev/v1/login \
  -H "Authorization: Bearer sk-prism-xxx" \
  -H "Content-Type: application/json"
```

### Telegram webhook not receiving updates

1. Check webhook info:
   ```bash
   curl "https://api.telegram.org/botYOUR_TOKEN/getWebhookInfo"
   ```
2. Verify the URL is accessible (no auth, returns 200)
3. Check worker logs: `wrangler tail prism-telegram-bot`

### KV namespace not found

Bindings resolve by the physical title declared in `alchemy.run.ts` (`prism-cache`), not by an ID in a config file. Verify the namespace still exists in the account:

```bash
wrangler kv namespace list
```

## Environment Variables (non-secret)

Declared as literal strings in each worker's `env: {}` block in `alchemy.run.ts` (there is no toml `[vars]` section anymore):

| Variable       | Default                                  | Description |
| -------------- | ---------------------------------------- | ----------- |
| `ENVIRONMENT`  | `production`                             | Environment name (API worker) |
| `API_BASE_URL` | `https://prism-api.irfndi.workers.dev`   | API URL (used by Telegram bot) |
| `WATCHDOG_STALE_MS` | `900000` (15m) | Dead-man's-switch stale threshold (API worker) |
| `WATCHDOG_COALESCE_MS` | `3600000` (1h) | Per-instance alert coalescing window |
| `WATCHDOG_MAX_ALERTS_PER_RUN` | `25` | Per-Cron-run alert cap |

Secrets (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `BOT_API_SECRET` on both workers, `ADMIN_API_KEY`, plus optional `WATCHDOG_TELEGRAM_CHAT_ID`, `WATCHDOG_DISCORD_WEBHOOK_URL`, `WATCHDOG_WEBHOOK_URL`) are declared with `Config.Redacted` and resolved from the deploy environment — never literal values in the composition root. `FEE_WALLET_ADDRESS` is no longer bound after the billing cleanup.

## Related Documentation

- [Main README](../README.md) — Overview of the entire platform
- [CLI Docs](../docs/cli.md) — CLI command reference
- [Install Guide](../docs/install.md) — Local development setup
- [Agent Harness](../docs/agent-harness.md) — Agent-driven management
- [Cron Examples](../docs/cron-examples.md) — Scheduled task examples

## Support

- Feedback and issues: `prism issue "..."` or `prism feedback "..."` (files a sanitized GitHub issue by default; `--cloud` stores in D1 when the cloud API is configured)
- Telegram Bot: @prism_agent_bot
- Docs: https://github.com/irfndi/prism-liquidity-agent/tree/main/docs
