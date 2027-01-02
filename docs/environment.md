# Environment variables (moved from AGENTS.md)

## Important environment variables

`.env.example` is a partial reference. `engine/config-service.ts` is the canonical source of defaults and validation.

## Configuration layers & where things live

Precedence (highest wins): **`prism.toml` (Tier 0) > process env / systemd `Environment=` > `.env` file > `config.toml` > DB sidecar (`prism config set`) > code defaults.** With no `prism.toml`, precedence reduces to the legacy `env > .env > config.toml > DB > defaults`. Exception: structured `[venues.raydium]` / `[venues.orca]` / `[venues.dlmm_pro]` tables map to the canonical venue keys env-first (**process env / `.env` > `prism.toml` > default**) so existing flat `*_PAPER_*` / `RAYDIUM_RADAR_*` pins keep winning.

- **One config dir = one wallet/identity** (`PRISM_CONFIG_DIR`, default `~/.config/prism`; box profiles use `~/.config/prism-<name>`). Run as many wallets/profiles side by side as you like — each dir isolates credentials, profile config, and (via `PRISM_DATA_DIR` / `SQLITE_DB_PATH` pairing) its book.
- **Secrets only in `.env`** (mode 0600): API keys, `WALLET_PRIVATE_KEY`, keyed RPC URLs. Never put secrets in `prism.toml`, `config.toml`, or the DB sidecar (`prism config profile` refuses secret-looking keys). Config files are tracked in git; secret-scanner enforcement (gitleaks/GitGuardian) is external/none — not wired in CI.
- **Env-only keys** (`ENV_ONLY_KEYS` in `engine/config/fields.ts`): every secret-shaped key, every `*_URL` override, `PRISM_CONFIG_DIR`, `PRISM_CREDENTIALS_FILE`, `PRISM_DATA_DIR`, `PRISM_VEC0_PATH`, `CLOUDFLARE_ACCOUNT_ID`, and `OPENCODE_ORG_ID`. These are refused from `prism.toml`/`config.toml`/profiles/DB at load and live only in process env/`.env`. Most are read through the layered `AppConfig` value; eight keys are direct-env-read (`DIRECT_ENV_READ_CONFIG_KEYS` in `engine/config/fields.ts`) with no `AppConfig` field at all:
  - env-only direct `process.env` reads used by the EVM chain/scheduler/keystore/CLI modules: `BASE_RPC_URL` and `BSC_RPC_URL` (the read-only Base/BSC JSON-RPC endpoints) and `EVM_PRIVATE_KEY` (the local signer secret).
  - env-only direct `process.env` boot-path selectors read before any config layer is admissible: `PRISM_CONFIG_DIR`, `PRISM_DATA_DIR` and `PRISM_VEC0_PATH` (`engine/paths.ts`, `engine/backup.ts`, `engine/db.ts`).
  - env-only direct `process.env` operational reads with no layered consumer: the log-rotation knobs `PRISM_AUDIT_LOG_MAX_FILES` / `PRISM_AUDIT_LOG_MAX_MB` (`engine/logger.ts`, `engine/run-engine.ts`). Both are read at **Logger module load**, which happens before Prism loads its `.env` (`<config-dir>/.env`), so a `.env` value arrives too late and is ignored — set them in the **process environment** (shell export or systemd `Environment=`).
  `bun run docs:audit` gates that each explicit env-only key is documented as env-only and each direct-env-read key is documented as a `process.env` read here.
- **Tier 0 operator config in `prism.toml`** (same dir, schema_version 1): ~25 operator decisions (risk envelope, capital policy, rebalance direction, risk-watchdog cadence, paper/live mode, lanes, kill switches, data toggles, `rpc.provider`) plus structured `[venues.raydium]` / `[venues.orca]` / `[venues.dlmm_pro]` paper-book tables, written by `prism setup` / `prism setup --preset conservative|balanced|research` and merged by `prism config migrate` v2→v3. Strict schema: unknown/out-of-range/secret/env-only/path keys reject the whole file with one key+reason warning. `prism.toml` never contains secrets.
- **Strategy/profile config in `config.toml`** (same dir): nested tables are organizational; every leaf is a full ENV-style key. Install/swap strategies with `prism config profile <path.toml>`, restart to apply. Bundled profiles: `profiles/default.toml` (conservative paper baseline at code defaults), the starting-point presets `conservative`, `balanced`, and `research` (docs/config-layers.md §8), and the paper-only RWA lane profile `paper-rwa`. Install a starting-point preset with `prism setup --preset <name>` (accepts only `conservative`, `balanced`, or `research`) or `prism config profile <name>`; install `paper-rwa` with `prism config profile paper-rwa`. User-owned profiles live outside the repo checkout; install one by path with `prism config profile <path.toml>` (absolute, relative, or `~/…`), and keep private/tuned profiles out of the public tree.
- **Retired keys**: a key removed from the surface moves to `RETIRED_CONFIG_KEYS` and is never silently reinterpreted. `config.toml` keeps the leaf and logs `retired key(s) ignored` (plus a `prism doctor` listing); a process-env/`.env` pin has no read site and is inert. The phase-4 cohort is `MARKET_SCAN_MIN_TOKEN_MCAP_USD`, `VOLATILITY_EXIT_STDDEV`, `OOR_GRACE_PERIOD_CYCLES`, `OOR_RECOVERY_LOOKBACK_CYCLES`, `TRAILING_STOP_CONFIRM_CYCLES` and `MARKET_SCAN_RUNNER_CONFIRM_CYCLES`; migrate them to the canonical `MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD`, `VOLATILITY_EXIT_PRICE_BPS`, and `*_MS` duration keys. Live migration values are in `docs/config-surface-diet.md`.
- **Runtime tweaks via DB sidecar**: `prism config set KEY VALUE` (allowlist, clamped; takes effect on next engine start; env/yaml shadow it when set).
- **Verify, don't guess**: `prism config show` prints the effective value per key with its source layer (`toml`/`preset`/`env`/`.env`/`config.toml`/`db`) and shadow warnings (secrets redacted); `prism config get KEY` resolves one key. Overlapping keys across systemd drop-ins and `.env` silently resolve to systemd — `config show` is how you catch that.

## Fleet telemetry (local-first, strictly opt-in)

Fleet telemetry (`engine/fleet-telemetry.ts`, `cli/telemetry.ts`) and client crash reporting are **strictly OFF by default** under one unified consent store (`telemetry-consent.json`; the old default-on `telemetry-preference.json` is gone). Nothing is collected, written to the spool, or uploaded unless BOTH the master env opt-in `PRISM_TELEMETRY` (`1`, `true`, `yes`, `on`, or `y`) AND the specific independent event category are enabled:

- Consent file: `~/.config/prism/telemetry-consent.json` (`PRISM_CONFIG_DIR` overrides the directory), written atomically with mode `0600`. It stores `schemaVersion`, `consentVersion`, a pseudonymous random UUIDv4 `installId`, per-category booleans (all `false` by default), `updatedAt`, and `lastSentAt`.
- Categories (independent, all default OFF): `usage` (anonymous version/platform/arch/runtime `ts-bun` vs `blood`/paper vs live/active venue+lane counts), `crashes` (sanitized `error-reporter.ts` fingerprints via the unified crashes preference), `pool-intel` (`pool_observation` bucketed toxic-pool/exit-impact/OOR/wash priors), `rpc-health` (`rpc_health` bucketed latency/429 scorecards by endpoint class — never URLs/keys), plus the existing `systemone-calibration` and `strategy-marketplace` fleet categories.
- Local NDJSON spool: `~/.config/prism/telemetry-spool.ndjson` (mode `0600`), bounded to 500 events (oldest dropped on overflow). Disabling a category immediately purges that category's spool rows (and drops corrupt NDJSON lines); disabling all categories wipes the entire spool file immediately.
- Opt-in upload: `prism telemetry sync [--endpoint <url>] [--json]` posts validated spool batches to `PRISM_TELEMETRY_ENDPOINT` (or derives `${PRISM_API_URL}/v1/telemetry/fleet`), trims only uploaded events on 2xx, and fails open (network/HTTP errors keep the spool and never throw into the engine). `PRISM_TELEMETRY_ENDPOINT` must be https (http allowed only for loopback).
- CLI: `prism telemetry status [--json]`, `prism telemetry enable [--category <category>] [--json]`, `prism telemetry disable [--category <category>] [--json]`, `prism telemetry preview [--json]` (works before consent; shows a representative synthetic sample when the spool is empty), `prism telemetry export [--out <path>]` (NDJSON; `--out` writes mode `0600`), `prism telemetry sync`, and `prism telemetry rotate-id [--json]`.
- Bare `prism telemetry enable` enables ONLY the unified `crashes` category (legacy error reporting); `--category <category>` opts in one fleet category instead. Bare `prism telemetry disable` disables all fleet categories, wipes the local spool, and disables `crashes`; `--category <category>` scopes the change to that category (purging its spool rows) without touching `crashes`. `prism telemetry status` surfaces both the fleet consent/spool state and `errorReportingPreferenceEnabled`/`errorReportingActive`.
- Error reporting (`engine/error-reporter.ts`) is strict default OFF: `PRISM_ERROR_REPORTING` must be explicitly truthy AND the `crashes` category enabled (or an explicit programmatic `enabled: true` override). Anonymous opt-in crash/usage ingestion works without a registered API key.
- Dead-man's-switch heartbeat (`engine/heartbeat.ts`, `cli/heartbeat.ts`): opt-in via `PRISM_HEARTBEAT_ENABLED=true` plus a secure `PRISM_HEARTBEAT_URL` (or derived `${PRISM_API_URL}/v1/heartbeat`); optional stable id via `PRISM_HEARTBEAT_INSTANCE_ID` (defaults to the consent `installId`). Every ping is fail-open and carries only `{ instanceId, mode, status, version }`; the engine reuses its 15-minute status heartbeat cadence and sends a `stopped` status on graceful shutdown. `prism heartbeat [--json] [--endpoint <url>]` sends one ping manually. The Cloudflare edge watchdog (`WATCHDOG_STALE_MS` default 15m, `WATCHDOG_COALESCE_MS` default 1h) alerts via Telegram/Discord/generic HTTPS webhook env-only secrets when a live instance stops heartbeating.
- Edge telemetry routing: `POST /v1/telemetry/fleet` validates/privacy-screens events fail-closed, writes high-volume batches to the `TELEMETRY_ARCHIVE` R2 binding and `TELEMETRY_ANALYTICS` Workers Analytics Engine dataset, and stores low-write k-anonymous rollups in D1. `GET /v1/stats/public` (5-minute edge cache) publishes version adoption, Blood vs TS runtime share, RPC scorecards, and pool-intel priors only when at least `K >= 5` distinct installs contribute.

## Edge auth sessions (optional, non-custodial SIWS / device flow)

Edge auth (`engine/siws-auth.ts`, `cli/auth.ts`) is strictly optional and local-first: it requires an explicit configured `PRISM_API_URL` (or `--api-url`; zero built-in `workers.dev` defaults), and local startup/trading/exits/claims/alerts work identically with no session or unreachable edge.

- **Dedicated identity keypair:** `~/.config/prism/identity-keypair.json` (`PRISM_CONFIG_DIR` overrides the directory), mode `0600`, atomic temp-file write. It is an Ed25519 identity keypair used only to sign CAIP-122 SIWS messages — never the trading wallet (`WALLET_PRIVATE_KEY` is never read or signed with).
- **Scoped session store:** `~/.config/prism/auth-session.json` (mode `0600`, atomic write). Edge sessions store only a SHA-256 bearer-token hash; the raw token is returned once to the client. Edge scopes: `telemetry:write`, `alerts:write`, `relay:agent`, `relay:client`, `signals:publish`, `signals:subscribe` (unknown scopes fail closed). Nonces are 60s single-use; RFC 8628 device codes expire after 10 minutes and exchange once.
- **E2EE relay pairing (optional):** `~/.config/prism/relay-pairing.json` (mode `0600`, atomic write) holds the local X25519 encryption key, the pinned peer public key, the operator Ed25519 public key (daemon side) or signing key (operator side), and the symmetric SAS fingerprint. `prism relay pair` creates/accepts pairing bundles; `prism relay status` shows only public fingerprints; `prism relay unpair` removes the record. Remote actions (`approve`, `reject`, `close`, `pause-enter`, `resume`) are Ed25519-signed by the operator and verified locally with a ≤5 minute expiry and nonce replay guard. The relay never carries wallet keys, and `PRISM_RELAY_SESSION_TOKEN` may supply the operator/daemon session bearer instead of `auth-session.json`. Local trading and EXITs work identically with no pairing.
- **CLI:** `prism login --siws [--scopes <list>] [--api-url <url>] [--json]` (local identity keypair), `prism login --device [--scopes <list>] [--api-url <url>] [--json]` (RFC 8628 start → poll), `prism logout [--json]` (best-effort edge revoke + remove local session), `prism auth whoami [--json]`, `prism auth sessions [--json]`, and `prism auth revoke <sessionId> [--json]`. Bare `prism login` keeps the existing API-key login path.
- **Edge routes:** `POST /v1/auth/nonce`, `POST /v1/auth/siws/verify`, `POST /v1/auth/device/start`, `POST /v1/auth/device/approve`, `POST /v1/auth/device/poll`, `GET /v1/auth/whoami`, `GET /v1/auth/sessions`, `DELETE /v1/auth/sessions/:id` (and `POST /v1/auth/sessions/:id/revoke`). Sessions are verified by constant-time token-hash comparison and reject revoked/expired tokens; cross-subject revocation is refused (403).

**Privacy contract — never collected:** wallet pubkeys/addresses, private keys, seed phrases/mnemonics, RPC URLs or API keys, bearer/authorization headers, token balances, USD amounts/PnL, hostnames/domains/IPs, local file paths, raw timestamps, raw metric values, and opaque secret tokens. The fail-closed Zod schema + `assertNoTelemetryPii` (and the edge mirror validator) accept only bucketed scalar labels (15-minute UTC timestamp buckets and coarse metric buckets), coarse RPC endpoint/status classes, safe venue/stats-source/model/question identifiers, bounded forensics flags, and a single public Solana `poolAddress`; the pseudonymous `installId` is a random UUIDv4. Any forbidden key (`wallet`, `walletPubkey`, `privateKey`, `seed`, `rpcUrl`, `apiKey`, `balance`, `amountUsd`, `pnlUsd`, `hostname`, `path`, `token`, `authorization`, …) or URL/auth/path/secret-shaped string rejects the whole event fail-closed and enqueues nothing.

## Operator and derived-policy config reference

Tier 0 operator decisions live in `prism.toml` and Tier 1 formulas derive from them plus measured data (`docs/config-layers.md` §2–§3). Both tiers remain overridable through `config.toml`/env. The remaining research and experimental (Tier 2) flags moved to the separate research registry: [docs/research/tier2-research-flags.md](research/tier2-research-flags.md) (machine-readable registry: `engine/config/research-registry.ts`). The post-close exit settlement unwind ceiling (`EXIT_SETTLEMENT_MAX_IMPACT_BPS`) is one of those Tier 2 flags and is documented in that research registry. The autonomous Base/BSC EVM micro-canary lane is likewise a Tier 2 surface: every `EVM_LIVE_*` key (pool allowlist, cadence, hold/cooldown timeboxes, daily entry/gas/loss caps, exit-loss and band drops, gas-pricing native price) is documented there, and `prism evm lane status [--json]` reports the live readiness/caps snapshot without signing or trading.

| Key | Default | Meaning |
| --- | --- | --- |
| `CAPITAL_DEPLOYED_PCT` | `0` (off) | Fraction of equity allowed deployed at once (e.g. `0.8`). Derived position count = `clamp(floor(deployedCeiling / ticket), 1, MAX_OPEN_POSITIONS)` — raise `MAX_OPEN_POSITIONS` for the count to scale, otherwise it stays the binding cap. `0` = policy off. Tier 0 presets set it to their `risk.max_pool_exposure_pct`. |
| `CAPITAL_OVERHEAD_MULTIPLE` | `2` | Multiple of measured fixed entry overhead behind the derived min-ticket floor: `fixed × multiple / (1 − CAPITAL_PREP_SLIPPAGE_PCT)`, where fixed = refundable rent lock + entry transaction buffer + wSOL wrap buffer, valued at the cycle SOL price. 2 lands the floor in the $25–100 band that ran PF 1.03 on-chain at shipped lamport budgets. |
| `CAPITAL_PER_POSITION_PCT` | `0` (off) | Fraction of equity per position (e.g. `0.25`). Ticket = `clamp(equity × pct, overhead floor, MAX_ENTRY_SIZE_USD)`. `0` = policy off — BUT with `CAPITAL_POLICY_ENABLED=true` both percentages are REQUIRED: a missing or non-numeric value (which the loader would otherwise coerce to `0`) makes the policy refuse new ENTERs with `[capital-policy] percentages-invalid` rather than quietly reverting to the static limits. Tier 0 presets set it to their `risk.max_position_size_pct`. |
| `CAPITAL_POLICY_ENABLED` | `false` | AX-CAP master switch, and it is AUTHORITATIVE: while it is `false` the policy is off and the percentages below have no effect, whatever they are set to. When `true` (and both percentages below are set) the per-cycle ticket, total deployed ceiling, position count and minimum ticket are DERIVED from live equity and measured fixed overhead (`engine/capital-policy.ts`) instead of the static `MAX_ENTRY_SIZE_USD × MAX_OPEN_POSITIONS` product. Every static value survives as a clamp or safety ceiling. One `[capital-policy]` audit row per cycle names the inputs and the result. Tier 0 presets promote `true` (`risk.capital_policy_enabled`); raw env default stays `false`. |
| `CAPITAL_PREP_SLIPPAGE_PCT` | `0.005` | Entry-prep swap slippage as a fraction of the ticket, folded into the floor so the proportional prep cost is covered too. Must stay below `1`. |
| `CAPITAL_TIER` | `manual` | Opt-in sizing preset: `manual` (default, no change) \| `micro` \| `standard` \| `large` \| `auto`. Tiers fill conservative sizing defaults (max entry, floors, open-position caps, per-pool allocation) only for keys with no explicit env/`.env`/config.toml value; `auto` derives from `PAPER_PORTFOLIO_USD` in paper mode and falls back to `standard` live. |
| `DEXSCREENER_ENABLED` | `true` | Secondary data-source / discovery tuning. |
| `DISCOVERY_MIN_FEE_RATIO` | `1.5` | Secondary data-source / discovery tuning. |
| `DISCOVERY_MIN_TVL_USD` | `1000000` | Minimum TVL for opt-in automatic discovery. |
| `ENTRY_SIZE_FLOOR_USD` | `10` | Minimum entry size in USD (dust floor). Lower only for micro-capital profiles alongside the SOL floors below. Threaded through `diagnoseEntryCapConflicts` / `diagnoseMinTicketCap` as an effective minimum-ticket term alongside `MIN_ENTRY_SIZE_USD` and `MIN_ENTRY_SIZE_PCT`; config conflicts also flag `MAX_OPEN_POSITIONS × effectiveMinTicket > equity`. |
| `ENTRY_SIZE_TVL_FRACTION` | `0.005` | Fraction of pool TVL used by conservative entry sizing, clamped 0.0001–0.1 (applies to both wallet-fraction and slot-aware sizing). Raising it lets larger tickets into shallow pools; exit-impact and slippage guards still apply. |
| `ENTRY_SIZE_WALLET_FRACTION` | `0.5` | Fraction of current wallet balance used by conservative entry sizing , clamped 0.01–1. Raising it reduces the halving residual across late slots when per-pool caps are not binding. |
| `ENTRY_SIZING_MODE` | `wallet-fraction` | Entry sizing algorithm for normal ENTERs: `wallet-fraction` (legacy default, half the wallet per entry) or `slot-aware` (equal-slot small-equity sizing: spendable wallet divided across fundable slots capped by per-pool allocation, TVL share, and max entry — prevents late-slot starvation on small accounts, e.g. `$110 / 3 slots / $25 min / 40% cap` → 3 × ~$36.67). |
| `EXPECTED_PROFIT_MIN_NET_USD` | `0` | **Absolute floor** on the expected-profit gate's minimum net, which is derived as one modeled round trip on the candidate ticket and can only be raised by this value (`0` = the derived value). Negative values are clamped to `0` with a config warning — they no longer loosen the gate. |
| `FALLEN_ANGEL_ENABLED` | `false` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_MIN_TVL_USD` | `50000` | See `engine/config-service.ts` |
| `FEE_DEATH_RATIO_FLOOR` | `0.05` | Dynamic-fee ratio below which one observation counts as fee-dead (0–1). |
| `FEE_DECAY_EXIT_PCT` | `0.25` | Fraction of the observed 1h-fee peak below which the `[fee-decay]` EXIT fires (strict `<`, cents/bps quantized; clamped `[0.01, 1]`). |
| `FEE_DENSITY_COOLDOWNS` | `true` | Scale the low-yield exit cooldown by Data-API-measured fee density (`fees24hUsd / tvlUsd` per day — modeled gecko/heuristic fees excluded, see stats sources): high-density pools re-enter sooner, thin pools stay cooled down for the full static duration. Off or unmeasured → static `OOR_COOLDOWN_MS`. |
| `FEE_DENSITY_COOLDOWN_MIN_MS` | `3600000` | Cooldown floor for a high-fee-density low-yield exit (1 h default, min 0). |
| `FEE_DENSITY_HIGH_PCT` | `0.005` | Fee density (fees/TVL per day) at/above which the low-yield cooldown hits `FEE_DENSITY_COOLDOWN_MIN_MS`. Must exceed `FEE_DENSITY_LOW_PCT` (inverted band falls back to defaults for both). |
| `FEE_DENSITY_LOW_PCT` | `0.0005` | Fee density (fees/TVL per day) at/below which the low-yield cooldown stays at the static `OOR_COOLDOWN_MS`; between the thresholds the duration is linearly interpolated. |
| `GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD` | `3` | See engine/config-service.ts for semantics; default from code. |
| `GECKO_TERMINAL_ENABLED` | `true` | Master switch for the GeckoTerminal secondary pool-stats source (tried when the Data API is down). Set `false` to skip gecko and fall straight to the heuristic. Pinned `false` in the test fixture so program tests never touch the network. |
| `HARVEST_MIN_NET_USD` | `0.02` | Economic harvest gate: skip an on-chain fee claim when the pending net fees are below this floor (a DLMM claim tx is one 5,000-lamport base fee ≈ $0.0005, so the floor is dust suppression, not cost recovery). Skipped claims do NOT re-arm the interval — they retry after a negative-poll delay (≤1h). Pending amount unavailable -> fail closed (skip this cycle; unswept fees still credit at exit). Paper accrual unaffected (no tx cost). |
| `HOT_WINDOW_ENABLED` | `false` | See `engine/config-service.ts` |
| `HOT_WINDOW_MIN_POOL_TVL_USD` | `500` | See `engine/config-service.ts` |
| `HOT_WINDOW_REENTRY_BLOCK_MS` | `3600000` | Hot re-entry block after a losing hot close on the same pool (actualized realized counts; 0 disables). |
| `LADDER_ENABLED` | `false` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `LAUNCH_EXECUTION_ENABLED` | `false` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_ENABLED` | `false` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_MIN_TVL_USD` | `5000` | See `engine/config-service.ts` |
| `LOSS_CAP_COOLDOWN_MS` | `43200000` (12h) | Pool cooldown armed after a `[position-loss-cap]` exit — the hard capital-protection stop that closes a position at its configured loss fraction (`MAX_POSITION_LOSS_PCT`). A loss-cap exit means the pool's entry thesis failed, so re-entry waits this long instead of the generic 2h churn throttle; the field basis (2026-12-23) is Cheese/SOL and SAPLING/SOL re-entering hours after repeated −10% cap exits while the token was still falling. Merges with any existing cooldown by max horizon and is floored at `MIN_REENTRY_COOLDOWN_MS`. `0` disables (the `MIN_REENTRY_COOLDOWN_MS` buffer governs). |
| `MARKET_SCAN_ENABLED` | `false` | Master switch for universe-driven trading: the watchlist becomes optional and the top-K ranked pools of the Meteora universe are traded through the normal gates (see Market-scan mode). |
| `MARKET_SCAN_MAJOR_MIN_FEE_APR` | `200` | Market-scan gate/universe tuning. |
| `MARKET_SCAN_MIN_FEE_APR` | `100` | Minimum annualized fee/TVL percent for the market gate (fees24h×365/tvl×100) — only real-yield pools enter the active set. |
| `MARKET_SCAN_MIN_TVL_USD` | `50000` | Minimum TVL for the market gate (lowered so the small-but-hot runners clear it). |
| `MARKET_SCAN_RUNNER_ENABLED` | `false` | Market-runner lane master switch: market-scan pools whose MEASURED (datapi) fee APR clears the runner floor enter with the LAUNCH posture (time-boxed, dip-anchored, scale-in) instead of the flat normal posture. Paper-first. |
| `MARKET_SCAN_RUNNER_MIN_FEE_APR` | `500` | Fee APR floor (fees24h×365/tvl×100, datapi-measured only — modeled gecko/heuristic fees never classify) for the runner posture. |
| `MARKET_SCAN_TOP_K` | `30` | How many top-ranked market pools are actively scanned each cycle (1–200). |
| `MARKET_SCAN_UNIVERSE_PAGE_SIZE` | `0` (derived) | Integer rows per universe page (1–1000). `0` derives a TOTAL refresh budget of clamp(activeCount×3, 150, 1000) rows divided across the expected page requests (3 pages × axes + optional created-axis page, floor 25 rows/page). At defaults, topK 30 / 3 pages / dual-axis + created (7 requests) → 25 rows/page = 175 records/refresh vs the old fixed 6,000. Positive fractions clamp to 1. |
| `MAX_CONSECUTIVE_EXECUTION_FAILURES` | `3` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `MAX_DAILY_DRAWDOWN_PCT` | `5` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `MAX_ENTRY_SIZE_PCT` | `0.05` | The OPERATING per-entry ceiling: a fraction of current portfolio equity, clamped 0–1, applied to every ENTER lane (normal, launch, hot-window, fallen-angel). Every finalized ENTER is capped at `equity × MAX_ENTRY_SIZE_PCT`, and conservative sizing uses `min(MAX_ENTRY_SIZE_USD, equity × MAX_ENTRY_SIZE_PCT)` — so the ticket tracks the book instead of a flat dollar, while the wallet-fraction and pool-TVL-fraction terms still bound it per pool. `0` = off (the static dollar ceiling alone governs). |
| `MAX_ENTRY_SIZE_USD` | `10000` | The ONE flat number in the sizing path, and the absolute bound on every PERCENTAGE-derived ticket: the conservative-lane cap term (`min(MAX_ENTRY_SIZE_USD, equity × MAX_ENTRY_SIZE_PCT)`), the clamp on the `CAPITAL_PER_POSITION_PCT` derived ticket, and the ceiling the `CAPITAL_TIER` presets set. It exists to bound a pathological input — a mis-set percentage, a bad equity read — rather than to size a normal book, so it binds only once `equity × MAX_ENTRY_SIZE_PCT` exceeds it (a 5% ceiling reaches $10,000 at a $200k book). It does NOT bound the lane-specific maxima (`HOT_WINDOW_ENTRY_SIZE_USD`, `LAUNCH_POSITION_MAX_SIZE_USD`, the AX-R runner cap): those are separate configured caps on their own lanes and are never raised by this value. |
| `MAX_OPEN_POSITIONS` | `3` | Concurrent positions cap (total, portfolio-wide). |
| `MAX_PER_POOL_ALLOCATION_PCT` | `0.4` | Max portfolio share for one pool (aggregate across all of that pool's positions). |
| `MIN_COMPOUND_FEES_USD` | `0.05` | Dust floor for a compound: the claimed balance must clear this plus `COMPOUND_GAS_BUFFER_USD` plus one rebalance's gas. It does NOT decide whether compounding happens — that is derived per position from the measured fee rate plus the measured mark exposure (`[compound-gate]`), and an unmeasured either term refuses. |
| `MIN_ENTRY_SIZE_PCT` | `0` (off) | Dynamic min-ticket floor as a fraction of current portfolio equity, clamped 0–1. Effective floor is `max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT)`; the percentage makes the floor scale with fund growth while `0` preserves static behavior. `prism status`, engine startup/cycle warnings, and `[min-ticket]` audit reasons evaluate live equity; offline `prism doctor`/`config show` evaluate equity-based bounds only for paper configurations and skip live-equity-dependent bounds (use `prism status` when live equity is available). |
| `MIN_ENTRY_SIZE_USD` | `0` | Static AX-X min-ticket cost floor (0 = disabled), combined with the dynamic floor and dust floor. A finalized entry size (post risk-cap/allocation, every lane) below the effective minimum is SKIPPED with an audited `[min-ticket]` decision — sizes are never raised to meet it. On-chain taxonomy: sub-$10 tickets PF 0.58, $10–25 PF 0.77, $25–100 PF 1.03. |
| `MIN_FEE_IL_RATIO` | `1.2` | Minimum fee/IL ratio to HOLD; also a hard ENTER floor when IL protection is on (entry fees must beat estimated IL). |
| `MIN_POOL_TVL_USD` | `50000` | Skip watched pools below this TVL. |
| `MIN_REBALANCE_INTERVAL_MS` | `0` | Static minimum interval between rebalances (ms; `0` = no static interval). Tier 1 T1-3/T1-5 derives the dwell when unset. |
| `MIN_REBALANCE_NET_BENEFIT_PCT` | `0` (off) | Optional percentage-scaled rebalance net-benefit threshold (fraction, 0–1; default 0 preserves the static USD threshold). When > 0, effective threshold = `min(MIN_REBALANCE_NET_BENEFIT_USD, max(0.5, ticketUsd × pct))`. |
| `MIN_REENTRY_COOLDOWN_MS` | `7200000` (2h) | Same-pool re-entry churn throttle: floors EVERY exit cooldown at this duration (and arms it on exits with no trigger-specific cooldown), so an exited pool is NOT re-admitted for at least this long regardless of exit type (trailing-stop/rotation/TP/yield-regression/W15 exits previously armed nothing). Trigger durations (OOR/low-yield/loss-cap) keep the longer of their own duration and this floor, matching replay. Verified profitable wins on win-eligible tags use `WIN_REENTRY_COOLDOWN_MS` instead (capped at this floor). Fixes the pathological churn class live-forensiced 2026-08 (a hot pool exiting and re-admitting every ~10 min — 5rCf1: 221 round-trips/2 days, −$163 cost drag at ~50% win rate). `0` disables. |
| `MIN_YIELD_EXIT_AGE_MS` | `43200000` (12h) | Economic-exit maturity gate (forensics-driven): the fee/IL < 0.5 and yield-regression EXITs do NOT fire until a position is this old — the paper forensics showed 33-minute median holds exiting at a loss on temporary IL that reversed, arming cooldowns that starved ENTERS. Capital-protection exits (W15, IL dominance, dust, TVL drop, trailing stop, lifecycles) AND the volume-auth EXIT (a measured pool property, not fee-accrual-dependent) stay age-free. |
| `OOR_COOLDOWN_MS` | `14400000` | Cooldown after an OOR (volatility or `[il-dominance]`) or low-yield EXIT; blocks re-entry on the pool (floored at `MIN_REENTRY_COOLDOWN_MS`). Also the static/floor ceiling for the fee-density-scaled low-yield cooldown. |
| `PAPER_TRADING` | `true` | Simulated positions by default. |
| `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS` | `POOL_PNL_KILL_SWITCH_COOLDOWN_MS` (48h) | Cooldown duration for a consecutive-loss trip; defaults to the resolved trailing-sum cooldown unless overridden. |
| `POOL_PNL_KILL_SWITCH_COOLDOWN_MS` | `172800000` (48h) | Duration of the pool-local ENTER cooldown after a confirmed trailing-PnL breach. |
| `POOL_PNL_KILL_SWITCH_ENABLED` | `false` | Pool-local anti-bleed breaker. When enabled, the latest N known realized closes for each pool netting below the threshold arm that pool's persisted ENTER cooldown; EXIT/REBALANCE remain free. |
| `POSITION_RISK_POLL_MS` | `30000` (30 s) | Fast held-position risk watchdog poll cadence (ms). `0` disables; active values clamp to `10000..300000`. When shorter than `SCAN_INTERVAL_MS`, the inter-cycle sleep is sliced so held positions are re-marked and evaluated for wall-clock/price protective EXITs (`[position-loss-cap]`, `[tremor-exit]`, `[il-dominance]`, `[tp-target]`) without waiting for the full scan cycle. Never writes `pool_snapshots`, never mutates OOR/cycle-counted windows, never emits ENTER/REBALANCE. Tier 0 presets pin `30000` (`risk.position_risk_poll_ms`). |
| `REBALANCE_DIRECTION` | `both` | Directional policy for generic Phase-2 rebalances: `both` (symmetric recenter), `up` (never chase a falling price into a new range), `down`. Runner/launch repositioning is unaffected. Tier 0 presets promote `"up"` (`risk.rebalance_direction`); raw env default stays `"both"`. |
| `REBALANCE_GRACE_FLOOR_MS` | `3600000` | Hard floor (ms) under the OOR-grace rebalance bypass ONLY: grace expiry may override `MIN_REBALANCE_INTERVAL_MS` but never this floor, so a trending pool cannot rebalance every few minutes. Satisfying the configured interval on its own terms is never floored. `0` disables. |
| `REDISTRIBUTION_MIN_INTERVAL_MS` | `3600000` | Minimum interval between reshapes. |
| `REPEAT_OOR_COOLDOWN_MS` | `43200000` | Escalated cooldown once a pool's OOR exit count reaches `MAX_OOR_COOLDOWN_EXITS`. |
| `RPC_MIN_INTERVAL_MS` | `250` | See engine/config-service.ts for semantics; default from code. |
| `RUG_TOKEN_BLOCK_MS` | `604800000` (7 days) | How long a rug exit blocks re-entry into the drained token. Distinct from `TOKEN_FAILURE_BLOCK_MS` so a rugged token stays blocked far longer than a transient exit failure. Clamped [1h, 30 days]. |
| `SCAN_CYCLE_BUDGET_MS` | `0` | Per-cycle wall-clock budget for NEW-pool evaluations (held pools always scan first and are never skipped). Once elapsed since cycle start reaches the budget, remaining new pools are skipped this cycle (counted as `budgetSkipped` in the cycle-complete log; not a core-data failure). `0` = disabled/unbounded. |
| `MAX_LOSS_PCT` | `0.15` | Operator loss envelope (Tier 0 `risk.max_loss_pct`, T1-11): when set, derives `STOP_LOSS_PCT` (`= envelope`), `TRAILING_STOP_PCT` (`2/3`), `MAX_POSITION_LOSS_PCT` (`7/3`, capped at 1) and `RUG_EXIT_LOSS_PCT` (`10/3`, capped at 1) for any of those keys not explicitly pinned. Unset → the legacy per-knob defaults stand unchanged. |
| `MAX_POSITION_LOSS_PCT` | `0.35` | Hard per-position loss cap: EXIT when mark loss reaches this fraction of the deposit (`0` disables). Explicit override; otherwise derived from `MAX_LOSS_PCT` (T1-11). |
| `RUG_EXIT_LOSS_PCT` | `0.5` | Rug classifier: a closed position whose realized loss reaches this fraction of the deposit blocks its non-stable legs. Explicit override; otherwise derived from `MAX_LOSS_PCT` (T1-11). |
| `STOP_LOSS_PCT` | `0.15` | Drawdown that blocks HOLD/REBALANCE. Explicit override (or legacy `risk.stop_loss_pct`); otherwise derived from `MAX_LOSS_PCT` (T1-11). |
| `TRAILING_STOP_PCT` | `0.10` | Trailing-stop drawdown from the equity peak. Explicit override; otherwise derived from `MAX_LOSS_PCT` (T1-11). |
| `TOKEN_FAILURE_BLOCK_MS` | `3600000` | G6 token-level circuit breaker: a genuine live EXIT failure on a pool blocks new ENTERs into ANY pool holding either of that pool's tokens for this window (metadata `token_block:<mint>` stores the block EXPIRY). Metadata read/write errors fail open. |
| `YIELD_REGRESSION_EXIT_PCT` | `0.5` | Deterministic EXIT when a tracked position's MEASURED (datapi) fee APR falls below its entry-time APR × this fraction — the engine self-heals out of flat majors without waiting for a challenger. Launch positions excluded (own lifecycle). |

### Running multiple wallets / strategies (process-per-profile)

One engine process owns exactly one wallet, one DB, and one lock. Run N
wallets (or N strategy profiles) as N processes, each forked BEFORE launch
(module-level paths are baked at import):

```bash
PRISM_CONFIG_DIR=~/.config/prism-wallet2 PRISM_DATA_DIR=~/.local/share/prism-wallet2 \
  prism wallet generate        # or: prism wallet import --file <kp.json>
PRISM_CONFIG_DIR=~/.config/prism-wallet2 PRISM_DATA_DIR=~/.local/share/prism-wallet2 \
  SOLANA_RPC_URL="<keyed URL>" prism setup --non-interactive
PRISM_CONFIG_DIR=~/.config/prism-wallet2 PRISM_DATA_DIR=~/.local/share/prism-wallet2 \
  prism dev
```

Each profile gets its own `.env`, keystore, DB, logs, credentials, and
`dev.lock`. Also give each profile a distinct `AGENT_HTTP_PORT` if the HTTP
API is enabled. The `systemd/prism-profile@.service` preset encodes this
(`%i` → both dirs) as a system unit running under the unprivileged `prism`
user (`/home/prism/.config/%i` and `/home/prism/.local/share/%i`). Never point
two processes at the same `SQLITE_DB_PATH` or wallet — they will corrupt each
other's book. The keystore (`wallet.json`) must be owner-only (`0600`): live
mode refuses to start when group/world permission bits are set (`chmod 600
<path>`); paper mode warns only.

## Migrating an existing box

Existing installs predate the layered layout: old setups carry active
strategy pins and empty-string keys in `.env` (from old setup/postinstall),
secrets and tuning mixed in one file, and sometimes discovery-on with a blank
watchlist. Do NOT copy `.env.example` over a working `.env`. Migrate with
`prism config migrate` instead (`--from <path>` selects a non-default source
layout; `--json` emits the machine-readable plan for helper agents):

```bash
prism config migrate --dry-run   # review the plan first; always safe, no writes
prism config migrate             # apply (from v2+; below v2 see the version gate)
prism config show                # verify the layered result
prism doctor                     # verify the box end to end
```

What moves where:

- **Secrets stay in `.env` (0600)** — API keys, `WALLET_PRIVATE_KEY`, keyed RPC
  URLs never move to `config.toml`.
- **Tuning moves to `config.toml`** — strategy/risk pins become profile-style
  ENV keys in the TOML layer. A legacy v1 `config.yaml` (when no
  `config.toml` exists yet) is inventoried by the migrator, backed up, and
  unlinked once `config.toml` is written.
- **DB-settable toggles** are listed in the plan for optional
  `prism config set` (DB sidecar wins over code defaults only, env/`config.toml` shadow it).
- **Default-equal active pins are dropped to commented** in the source file —
  the code default already says it, so the pin stops shadowing future defaults.
- **Empty-string keys become unset** (an empty pin must not read as a value).
- **Unknown keys are quarantined, never carried** — they are reported in the
  plan, not silently copied into either file.
- **Legacy discovery converts**: `ENABLE_POOL_DISCOVERY=true` with a blank
  watchlist converts to `MARKET_SCAN_ENABLED` (market-scan supersedes the old
  discovery plumbing).
- Backups are timestamped **0600** copies of the pre-migration incumbents
  (`.env` and `config.yaml` and/or `config.toml`, whichever existed); the
  migration is idempotent — re-running it on an already-migrated layout is a
  no-op plan, not a second rewrite. An orphan legacy `config.yaml` forces an
  apply even when the `.env` marker already says v2.

### Config versions and the breaking gate

| Version | Meaning |
| ------- | ------- |
| v0 | Unmarked legacy: no `# prism-config-version:` marker. Includes the pre-layered `.env`-profile era, active-pin `.env` installs, and every box before this change. |
| v1 | Historical: stamped marker, layered layout with the YAML tuning layer (secrets `.env` / tuning `config.yaml` / DB sidecar / code defaults). |
| v2 | Historical: stamped marker, layered layout with the TOML tuning layer (secrets `.env` / tuning `config.toml` / DB sidecar / code defaults). |
| v3 | Current: adds the Tier 0 operator `prism.toml` (`schema_version = 1`, preset expansion, provenance) and profile config↔data-dir pairing; v2→v3 is non-breaking and moves only Tier 0 keys out of `.env`/`config.toml`. |

`CURRENT_CONFIG_VERSION=3` and `MIN_AUTO_MIGRATE_VERSION=2` live in
`engine/config-service.ts`. Detection is the marker comment
`# prism-config-version: N` on the **first line** of `.env`/`config.toml`
(written by setup/postinstall/migrate; a legacy `config.yaml` marker is
honored by the migrator's version sniff when no `config.toml` exists);
absent marker = v0.

**Migrating from below v2 is BREAKING, stated plainly:** the v1→v2 tuning
file switch (`config.yaml` backed up and unlinked, `config.toml` written)
plus everything the v0→v1 layout change already required — the
secrets↔tuning separation, default-equal active pins dropped to commented,
empty-string keys becoming unset, unknown keys quarantined, and the
blank-watchlist discovery→market-scan conversion. Below v2,
`prism config migrate` **refuses to apply (exit 2, no writes)** until a human
runs it manually with `--acknowledge-breaking`. A dry-run / `--json` plan is
always safe — that plan is what an agent shows the user first, and an agent
must NOT add `--acknowledge-breaking` on the user's behalf without the user
explicitly instructing it in that session.

Chain rule for future versions: migration applies steps sequentially
(0→1→…→current); each step declares breaking or not in
`CONFIG_MIGRATION_STEPS`; a missing step refuses (fail-safe, never
half-migrates). Bumping `MIN_AUTO_MIGRATE_VERSION` is how a future breaking
wave forces manual acknowledgment again.

Rollback: `prism config migrate --rollback` restores the timestamped 0600
backups (latest complete group: an `.env` backup plus exactly one of
`config.toml`/`config.yaml`, plus `prism.toml` when the v3 step wrote it; a
safety backup of the pre-rollback state is taken first). Restoring across
formats safety-backs-up and removes the other format's live file (restoring a
`config.yaml` backup removes the live `config.toml`, and vice versa; a
pre-v3 backup removes a live `prism.toml`); the reported version comes from
the `.env` backup, falling back to the tuning-file backup. This is the
backwards swap if the new layout misbehaves.

### Upgrades, config version visibility, and strategy history

`prism update` never rewrites `.env`/`prism.toml`/`config.toml`: user strategy config is
preserved verbatim, new keys fall back to code defaults, and a non-destructive
post-update advisory reports config-version drift / unknown `config.toml` keys
(with the dry-run migration commands — never auto-migration). `prism config
profile` stamps installed `config.toml` files with
`# prism-config-version: 3`. Engine startup and `prism doctor` warn when the
config files are unmarked/outdated, carry a newer version than the binary, or
still have a legacy `config.yaml`; `prism config show` surfaces the detected
vs expected version. Unknown `config.toml` keys are ignored at runtime and
reported at startup/doctor with typo suggestions.

Every strategy/config change is journaled in the local SQLite metadata table
(`config_history:<id>`, non-secret strategy keys only, values redacted):

```bash
prism config history            # timeline: when/what changed, Prism + config version
prism config history --json     # machine-readable events for agents
prism report                    # includes performance by applied config epoch
```

- Sources: `baseline` (first engine boot), `startup`, `manual-edit` (detected
  at boot), `prism-update` (Prism version changed), `profile-install`,
  `config-set`, `config-unset`, `config-migrate`, `hot-reload`.
- CLI changes are recorded **pending** (`appliedAt: null`) until the engine
  boots or hot-reloads the new snapshot; `prism status` diagnostics report
  `config-change-pending-restart` and `config-version-drift` so agents see
  drift immediately.
- `prism report` / MCP `prism_report` add an additive `strategyTimeline` block:
  events plus applied epochs with per-epoch closed-trade performance attributed
  by ENTRY time, alongside the Prism version and config version active then.
  Unrecorded history (positions opened before the journal existed) stays an
  explicit `unrecorded` epoch rather than being misattributed.
- Deploy boundaries are journaled separately in the same table
  (`deploy_epoch:<id>`: Prism version, commit sha, bundle sha, start timestamp),
  so a redeploy that changes no config still opens an epoch, and two builds
  shipped under one version string stay separate epochs. `prism report` /
  MCP `prism_report` add an additive `deployEpochs` block with per-epoch
  winrate / net PnL / fees / capital-days, the delta against the previous
  epoch, and a regression flag (see `docs/cli.md` for the thresholds). The
  commit sha comes from `PRISM_GIT_SHA`/`COMMIT_SHA`/`GIT_SHA` when a release
  stamps it, otherwise from the checkout's own `.git`, and the bundle sha from
  `PRISM_BUNDLE_SHA`/`BUNDLE_SHA`; a deploy of an unchanged version should
  stamp one of them, because an install with no git metadata and no stamp
  records `null` and its epochs fall back to the version.
- GitHub feedback (`prism issue`/`prism feedback`, GitHub by default; MCP
  `prism_feedback` remains a draft) includes a sanitized `configHealth` block
  (detected vs expected version,
  migration/legacy state, unknown `config.toml` key NAMES — never values) so
  maintainers can separate a code regression from config drift after an update.
