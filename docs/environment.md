# Environment variables (moved from AGENTS.md)

## Important environment variables

`.env.example` is a partial reference. `engine/config-service.ts` is the canonical source of defaults and validation.

## Configuration layers & where things live

Precedence (highest wins): **process env / systemd `Environment=` > `.env` file > `config.toml` > DB sidecar (`prism config set`) > code defaults.**

- **One config dir = one wallet/identity** (`PRISM_CONFIG_DIR`, default `~/.config/prism`; box profiles use `~/.config/prism-<name>`). Run as many wallets/profiles side by side as you like — each dir isolates credentials, profile config, and (via `SQLITE_DB_PATH`) its book.
- **Secrets only in `.env`** (mode 0600): API keys, `WALLET_PRIVATE_KEY`, keyed RPC URLs. Never put secrets in `config.toml` or the DB sidecar (`prism config profile` refuses secret-looking keys). Config files are tracked in git; secret-scanner enforcement (gitleaks/GitGuardian) is external/none — not wired in CI.
- **Env-only keys** (`ENV_ONLY_KEYS` in `engine/config/fields.ts`): every secret-shaped key, every `*_URL` override, `PRISM_CREDENTIALS_FILE`, `PRISM_VEC0_PATH`, `CLOUDFLARE_ACCOUNT_ID`, and `OPENCODE_ORG_ID`. These are refused from `config.toml`/profiles/DB at load and live only in process env/`.env`; consumers read the layered `AppConfig` value (config-first, process-env fallback only for hand-built configs without the field), never a parallel env-only path. `bun run docs:audit` gates that each explicit env-only key is documented as env-only here.
- **Strategy/profile config in `config.toml`** (same dir): nested tables are organizational; every leaf is a full ENV-style key. Install/swap strategies with `prism config profile <path.toml>`, restart to apply. Bundled profiles: `profiles/default.toml` (conservative paper baseline at code defaults) plus the starting-point presets `conservative`, `balanced`, and `research` (docs/config-layers.md §8). Install one with `prism setup --preset <name>` or `prism config profile <name>`. User-owned profiles live outside the repo checkout; install one by path with `prism config profile <path.toml>` (absolute, relative, or `~/…`), and keep private/tuned profiles out of the public tree.
- **Runtime tweaks via DB sidecar**: `prism config set KEY VALUE` (allowlist, clamped; takes effect on next engine start; env/yaml shadow it when set).
- **Verify, don't guess**: `prism config show` prints the effective value per key with its source layer and shadow warnings (secrets redacted); `prism config get KEY` resolves one key. Overlapping keys across systemd drop-ins and `.env` silently resolve to systemd — `config show` is how you catch that.

## Fleet telemetry (local-first, strictly opt-in)

Fleet telemetry (`engine/fleet-telemetry.ts`, `cli/telemetry.ts`) is **OFF by default and local-only** — there is no network upload path. Nothing is collected or enqueued unless BOTH the master env opt-in `PRISM_TELEMETRY` (`1`, `true`, `yes`, `on`, or `y`) AND the specific event category are enabled in the per-profile consent file:

- Consent file: `~/.config/prism/telemetry-consent.json` (`PRISM_CONFIG_DIR` overrides the directory), written atomically with mode `0600`. It stores `schemaVersion`, `consentVersion`, a pseudonymous random UUIDv4 `installId`, per-category booleans (all `false` by default), `updatedAt`, and `lastSentAt`.
- Categories: `pool-intel` (`pool_observation`), `rpc-health` (`rpc_health`), `systemone-calibration` (`systemone_verdict_outcome`), and `strategy-marketplace` (reserved).
- Local NDJSON spool: `~/.config/prism/telemetry-spool.ndjson` (mode `0600`), bounded to 500 events (oldest dropped on overflow). Strictly local: no send/upload function exists in this lane.
- Disabling a category immediately purges that category's spool rows (and drops corrupt NDJSON lines); disabling all categories wipes the entire spool file immediately.
- CLI: `prism telemetry status [--json]`, `prism telemetry enable [--category <category>] [--json]`, `prism telemetry disable [--category <category>] [--json]`, `prism telemetry preview [--json]` (works before consent; shows a representative synthetic sample when the spool is empty), `prism telemetry export [--out <path>]` (NDJSON; `--out` writes mode `0600`), and `prism telemetry rotate-id [--json]`.
- Legacy client error reporting vs fleet telemetry: bare `prism telemetry enable` restores the legacy client error-reporting preference (`telemetry-preference.json`, `enabled: true`) for the error reporter and enables no fleet telemetry category; `--category <category>` opts in one fleet category instead. Bare `prism telemetry disable` disables all fleet categories, wipes the local spool, and disables the legacy client error-reporting preference (`errorReportingEnabled: false`); `--category <category>` scopes the change to that fleet category (purging its spool rows) without touching the error-reporting preference. `prism telemetry status` surfaces both the fleet consent/spool state and the legacy preference (`errorReportingPreferenceEnabled`, `errorReportingActive`).
- Honest spool failures: if a spool wipe or category purge cannot update the file, `spoolWiped`/`spoolApplied` stay `false` with an `error`, `removedEntries`/`droppedCorruptLines` report nothing applied, and the CLI exits non-zero.

**Privacy contract — never collected:** wallet pubkeys/addresses, private keys, seed phrases/mnemonics, RPC URLs or API keys, bearer/authorization headers, token balances, USD amounts/PnL, hostnames/domains/IPs, local file paths, raw timestamps, raw metric values, and opaque secret tokens. The fail-closed Zod schema + `assertNoTelemetryPii` accept only bucketed scalar labels (15-minute UTC timestamp buckets and coarse metric buckets), coarse RPC endpoint/status classes, safe venue/stats-source/model/question identifiers, bounded forensics flags, and a single public Solana `poolAddress`; the pseudonymous `installId` is a random UUIDv4. Any forbidden key (`wallet`, `walletPubkey`, `privateKey`, `seed`, `rpcUrl`, `apiKey`, `balance`, `amountUsd`, `pnlUsd`, `hostname`, `path`, `token`, `authorization`, …) or URL/auth/path/secret-shaped string rejects the whole event fail-closed and enqueues nothing.

## Feature lanes: mass vs profile-selected

Classification is by code default, not by flag name:

- **Mass, default-on** — TA gates (`TA_GATE_ENABLED=true`, `TA_LIMIT_PROXY_ENABLED=true`,
  TA-exhaustion): the bear-lane damper/shape/proxy/profit-lock ships on in every
  profile unless a profile pins it off.
- **Mass but invisible** — market-scan, auto-swap entry
  (`AUTO_SWAP_ENTRY`), and autonomous-shadow candidate plumbing: present in the
  shared scan loop for every setup, easy to overlook because no single flag
  brands the feature. Market-scan still needs `MARKET_SCAN_ENABLED=true`;
  auto-swap needs
  `AUTO_SWAP_ENTRY=true`; autonomous shadow needs `AUTONOMOUS_TOKEN_MODE=shadow`
  (enable it in your own local profile).
- **Profile-selected (correct)** — `HOT_WINDOW`, market-runner (`MARKET_SCAN_RUNNER_*`),
  mint-authority runner exemption (`MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER`),
  `LAUNCH_*` execution, copy signals (`COPY_SIGNALS_*`), and fee accumulation
  (`FEE_DESTINATION=accumulate-*`): each ships OFF by default and a profile turns
  it on deliberately in your own local profile.
- **FALLEN_ANGEL — opt-in** (`FALLEN_ANGEL_ENABLED`): off by default; enabling it also requires its discovery prerequisite (`ENABLE_POOL_DISCOVERY=true` for `shouldDiscoverPools` — discovery+paper OR autonomous!=off) in your own profile.
- **MARKET_SCAN_ROTATION — opt-in** (`MARKET_SCAN_ROTATION_ENABLED`): wired in code, off by default; enable it in your own local profile.
- **Bid-ask live-lane toolkit — opt-in (your own profile)**:
  bid-ask flip-up (`BIDASK_FLIP_*`), bonus-stage token-side hold (`BONUS_STAGE_*`),
  TP re-arm (`TP_REARM_*`), the short-window volume hot trigger
  (`HOT_WINDOW_MIN_VOLUME_1M_USD` / `HOT_WINDOW_MIN_VOLUME_5M_USD`), and the
  per-lane hot entry shape (`HOT_WINDOW_ENTRY_STRATEGY_TYPE`). All ship OFF/default
  except the hot entry shape (`spot`) so existing profiles keep their behavior;
  validate on paper before any live use.
- **Support-anchored asymmetric range — opt-in, paper-only**
  (`SUPPORT_RANGE_ENABLED`, default OFF; config load refuses enabled +
  `PAPER_TRADING=false`): anchors the normal-lane lower band to the nearest
  credible support else the configured default, widens on extreme TA peaks /
  far-below support, and stamps support-invalidation/timebox metadata.
  Enable it only in your own local paper profile; implementation in
  `engine/support-range.ts`.
- **Legacy discovery is superseded plumbing** — `ENABLE_POOL_DISCOVERY` +
  blank-watchlist discovery remains only as the fallen-angel prerequisite above
  and the migration conversion source; market-scan is the mass discovery path.
- Also mass in every profile: IL protection (`IL_PROTECTION_ENABLED=true`). Fee
  compounding is opt-in: `AUTO_COMPOUND_FEES=false` by default, so claimed fees
  stay in the wallet even though `FEE_DESTINATION` defaults to `compound`. Set
  `AUTO_COMPOUND_FEES=true` to redeposit live claims; `FEE_DESTINATION=accumulate-*`
  converts the claim instead of leaving/compounding it.

Your own local profile states its selected lanes explicitly; the bundled
`profiles/default.toml`, `conservative`, and `balanced` enable no speculative
lane (the `research` preset enables all five paper-only).

| Variable                      | Default                                                            | Meaning                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `HELIUS_API_KEY`              | — (optional)                                                      | Optional. Keyless paper works without it (public RPC); a key raises limits and, when `SOLANA_RPC_URL` is unset, derives the Helius URL. An explicit `SOLANA_RPC_URL` overrides that derivation; if it points only at keyless public endpoints while `HELIUS_API_KEY` is set, startup records a config warning (visible in logs and `prism doctor` config warnings). In test mode defaults to a dummy value. |
| `HELIUS_DAS_DISABLED`         | `false`                                                            | Skip the keyed Helius DAS `getAsset` metadata/decimal/price fallback entirely. Use when a free-tier key is exhausted (HTTP 429) and its backoff stalls scan cycles; the keyless standard RPC still resolves decimals for most SPL mints. Gates the shared `fetchHeliusAsset` choke point, so it also suppresses the Helius price and asset paths. |
| `SOLANA_RPC_URL`              | Helius URL if key present                                          | RPC endpoint (comma-separated for multiple providers). Falls back to public Solana RPC if absent. Distinct embedded Helius `api-key=` values are preserved per leg (never overwritten by `HELIUS_API_KEY`; only keyless Helius legs get it appended). |
| `SOLANA_RPC_FALLBACK_URL`     | keyless public pool only behind a keyless public primary           | Fallback RPC endpoint(s), comma-separated. Selection is sticky-primary: 100% of traffic stays on primary leg(s) while healthy; fallback legs are used only while every primary leg is cooling/open, and traffic returns to the primary once it recovers. Legs are deduped canonically and health-routed with per-leg pacing/circuit breakers (401/402/403 get a long ~30m quarantine; `-32601`/method-disabled rotates immediately). A paid/keyed primary gets NO automatic public fallback — configure this explicitly. Empty behind a keyless public primary defaults to independent keyless providers. |
| `SOLANA_SEND_TX_RPC_URL`      | `""` (unset)                                                       | Env-only secret private tx-submission endpoint(s) (Jito Block Engine / Helius SWQoS / private RPC), comma-separated for a mini send pool; refused from `config.toml`, redacted in logs/CLI. When set, live `sendRawTransaction` calls (EXIT, ENTER, REBALANCE, settlement swaps) try the send legs first and automatically fall back to the read RPC pool on transport/429/5xx/401/402 reusing the same signed tx bytes, while all reads/confirms stay on the read RPC pool. Empty falls back to the read RPC pool. |
| `PRIORITY_FEE_MICRO_LAMPORTS` | `0`                                                                | Opt-in ComputeBudget priority-fee price (micro-lamports per CU) added to live transactions (ENTER/EXIT/REBALANCE/swaps/claims). Default `0` adds zero instructions (fully inert). Always hard-clamped so `computeUnitLimit * price / 1_000_000 <= MAX_PRIORITY_FEE_LAMPORTS`. |
| `EXIT_PRIORITY_FEE_MICRO_LAMPORTS` | `0`                                                           | Optional exit/settlement price override (micro-lamports per CU); non-zero uses this for exits, otherwise falls back to `PRIORITY_FEE_MICRO_LAMPORTS`. Same hard cap. |
| `MAX_PRIORITY_FEE_LAMPORTS`   | `100000`                                                           | Hard per-transaction priority-fee safety cap in lamports (default 0.0001 SOL). Applies to every capped priority-fee instruction. |
| `JITO_DONTFRONT_ENABLED`      | `false`                                                            | Append the Jito `jitodontfront111111111111111111111111111111` read-only non-signer marker to exit/settlement transactions (EXIT closes + swaps), guarding against Jito sandwich bundles. Idempotent; no duplicate marker. |
| `RWA_MARKET_HOURS_GUARD_ENABLED` | `false`                                                         | Opt-in US-equity market-hours guard (`engine/market-hours.ts`, wired through `engine/cycle/rwa-market-hours-gate.ts`): while closed (Mon–Fri 09:30–16:00 America/New_York minus pre-close buffer, algorithmic NYSE full-day holidays and 13:00 ET early closes for any year) every ENTER path on a pool holding an `RWA_MINTS` leg is rejected with an audited `[rwa-market-closed]` decision — normal, launch/runner, hot-window, fallen-angel and applied agent proposals, paper and live — and every open position on that pool receives a deterministic confidence-1 EXIT recommendation independent of mark freshness. Inert when off, when `RWA_MINTS` is empty (logs a startup/config warning — no default RWA mints are invented), or when the pool has no configured RWA mint; open sessions allow normally. |
| `RWA_MINTS`                   | `""`                                                               | Comma-separated tokenized-equity (RWA) mint addresses recognized by the market-hours guard; validated as Solana public keys. Manually curated today (no automatic RWA classification yet, and no default mints are assumed). Empty = no pool is treated as RWA; enabling the guard with an empty list logs a startup/config warning so the guard does not stay silently inert. |
| `RWA_PRE_CLOSE_BUFFER_MINUTES` | `15`                                                              | Minutes before 16:00 ET at which the wired RWA guard treats the US equity session as closed (0–240, default 15) to avoid the closing-auction/off-hours gap; affects both the ENTER rejection and the open-position EXIT. |
| `WALLET_PRIVATE_KEY`          | —                                                                  | Optional; required only for live trading.                                                                          |
| `PAPER_TRADING`               | `true`                                                             | Simulated positions by default.                                                                                    |
| `PAPER_EXIT_SHORTFALL_BPS`    | `50`                                                               | Paper exit-settlement shortfall base bps for non-major legs (depth/binStep/ticket-scaled, dyadic chunking per `SETTLEMENT_MAX_IMPACT_PCT`). `0` = idealized sandbox (flagged by `isPaperParityProfile`). |
| `PAPER_RENT_LOCK_LAMPORTS`    | `45000000`                                                         | Refundable position/bin-array/ATA rent lock (lamports) debited from paper cash while a position is open and returned exactly on close. `0` disables. |
| `PAPER_PRIORITY_FEE_USD`      | `0.001`                                                            | Paper per-transaction priority fee (USD) folded into entry/exit execution-reality overhead. |
| `PAPER_USE_LIVE_SOL_PRICE`    | `true`                                                             | Use the cycle's live SOL price for paper rent-lock/close valuation when one resolved; walletless paper falls back to the explicit `SOL_PRICE_USD` paper fixture. Live paths never use either config value. |
| `AUTONOMOUS_TOKEN_MODE`       | `off`                                                              | Autonomous candidate lifecycle: `off` \| `shadow` \| `canary` \| `live`. Shadow observes candidates only and never sends (safe first rung). | |
| `AUTO_SWAP_ENTRY`             | `false`                                                            | Auto-swap USDC into a missing pool token before a live ENTER (mass-but-invisible plumbing; never overrides the single-sided native-deposit path). | |
| `SCAN_INTERVAL_MS`            | `600000`                                                           | Target start-to-start scan interval (10 min); the scheduler paces from cycle start, so overruns shorten the following sleep instead of shifting cadence. |
| `SCAN_CYCLE_BUDGET_MS`        | `0`                                                                | Per-cycle wall-clock budget for NEW-pool evaluations (held pools always scan first and are never skipped). Once elapsed since cycle start reaches the budget, remaining new pools are skipped this cycle (counted as `budgetSkipped` in the cycle-complete log; not a core-data failure). `0` = disabled/unbounded. |
| `WATCHLIST_POOLS`             | —                                                                  | Comma-separated Meteora DLMM pool addresses.                                                                       |
| `ENABLE_POOL_DISCOVERY`       | `false`                                                            | Opt-in discovery; live mode should use explicit approved watchlist pools.                                         |
| `MIN_POOL_TVL_USD`            | `50000`                                                            | Skip watched pools below this TVL.                                                                                  |
| `DISCOVERY_MIN_TVL_USD`       | `1000000`                                                          | Minimum TVL for opt-in automatic discovery.                                                                         |
| `MARKET_SCAN_ENABLED`         | `false`                                                            | Master switch for universe-driven trading: the watchlist becomes optional and the top-K ranked pools of the Meteora universe are traded through the normal gates (see Market-scan mode). |
| `MARKET_SCAN_REFRESH_INTERVAL_MS` | `1800000` (30 min)                                              | How often the universe gate re-runs and the active pool set is rebuilt (min 60 s).                                   |
| `MARKET_SCAN_UNIVERSE_PAGES`  | `3`                                                                | Top-N pages fetched per refresh (1–10); the default `tvl` sort fetches BOTH TVL-desc and fee/TVL-desc axes (deduped). |
| `MARKET_SCAN_UNIVERSE_PAGE_SIZE` | `0` (derived)                                                 | Integer rows per universe page (1–1000). `0` derives a TOTAL refresh budget of clamp(activeCount×3, 150, 1000) rows divided across the expected page requests (3 pages × axes + optional created-axis page, floor 25 rows/page). At defaults, topK 30 / 3 pages / dual-axis + created (7 requests) → 25 rows/page = 175 records/refresh vs the old fixed 6,000. Positive fractions clamp to 1. |
| `PRISM_WIRE_METER`              | `1`                                                             | Count HTTP/RPC request and response bytes in per-cycle logs. Set `0` to disable. Response bytes use the body exposed by fetch; HEAD/bodyless responses count zero. |
| `MARKET_SCAN_UNIVERSE_SORT`   | `tvl`                                                              | Universe fetch axis: `tvl` = dual-axis (TVL-desc + fee/TVL-desc pages); `fee` = fee/TVL-desc only (single-axis, fewer RPCs). |
| `MARKET_SCAN_UNIVERSE_CREATED_AXIS` | `true`                                                       | Also fetch one newest-first page (`pool_created_at:desc`) per refresh (dual-axis mode only) so pools <1h old enter the fetched universe before they rank by TVL/fees. The market gate still adjudicates (set `MARKET_SCAN_MIN_POOL_AGE_HOURS=0` to admit hour-old pools). `false` restores tvl/fee axes only. |
| `MARKET_SCAN_MIN_TURNOVER`    | `0.02`                                                             | Market-gate volume-turnover floor (volume24h/TVL); below = dead pool. Cross-validated against the max (invalid band → defaults). |
| `MARKET_SCAN_MAX_TURNOVER`    | `50`                                                               | Market-gate volume-turnover ceiling; above = wash. `0` is NOT a disable sentinel (invalid → default 50). |
| `REBALANCE_GAS_COST_SOL`      | `0.00003`                                                          | Modeled rebalance gas in SOL for the gas-aware rebalance gate + compound threshold. Measured: an atomic DLMM rebalance is 1–3 base-fee txs (~0.000015 SOL); the old 0.01 (~$1.50) made compounding a no-op. |
| `MARKET_SCAN_MIN_TVL_USD`     | `50000`                                                            | Minimum TVL for the market gate (lowered so the small-but-hot runners clear it).                                     |
| `MARKET_SCAN_MAX_TVL_USD`     | `0`                                                                | Maximum TVL admitted to the market-gate active set; 0 = disabled. Deep pools dilute fee share at small sizes.        |
| `MARKET_SCAN_MIN_FEE_APR`     | `100`                                                              | Minimum annualized fee/TVL percent for the market gate (fees24h×365/tvl×100) — only real-yield pools enter the active set. |
| `MARKET_SCAN_RUNNER_ENABLED`  | `false`                                                            | Market-runner lane master switch: market-scan pools whose MEASURED (datapi) fee APR clears the runner floor enter with the LAUNCH posture (time-boxed, dip-anchored, scale-in) instead of the flat normal posture. Paper-first. |
| `MARKET_SCAN_RUNNER_MIN_FEE_APR` | `500`                                                           | Fee APR floor (fees24h×365/tvl×100, datapi-measured only — modeled gecko/heuristic fees never classify) for the runner posture. |
| `MARKET_SCAN_RUNNER_MIN_DRIFT_BINS` | `-8`                                                          | Runner admission drift floor (bins): a runner whose net active-bin drift sits below this is a sustained decliner, not a dip — the lane rejects it with an audited `[runner-drift-gate]` decision even when its APR is enormous. Unknown drift (no bin history) fails open; `0` tolerates no negative drift. Accepted range −100..0 — values below −100 clamp to −100, so there is no numeric disable (−100 is the effective floor). The same floor also drives the launch lane's `[launch-drift-gate]` when launch scanning is enabled, so lowering it for runners loosens launch admission too. Default mirrors the normal-lane `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS`. |
| `MARKET_SCAN_ROTATION_ENABLED`| `false`                                                            | When the portfolio is full and a market runner clears the lowest-APR held position by `MARKET_SCAN_ROTATION_APR_MULT`, exit that held position (confidence 1) so the freed slot admits the runner next cycle — rotating existing exposure INTO high-yield pools, never adding positions. |
| `MARKET_SCAN_ROTATION_APR_MULT` | `5`                                                             | Minimum candidate-APR / worst-held-APR multiple before a rotation EXIT fires (compared on NET fee APR — capture share, conversion + harvest costs applied to both sides). |
| `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` | `2`                                                       | Runner admission + rotation superiority must persist across 1–4 consecutive above-floor APR observations (per-pool ring in the metadata table) — a single-cycle fee spike never qualifies a pool. |
| `MARKET_SCAN_ROTATION_ARM_MS` | `1800000`                                                     | TTL for the rotation arm: the incumbent EXIT executes only while the arm is fresh and the runner still qualifies (cancel-and-preserve when the challenger evaporates). |
| `NORMAL_LANE_ROTATION_ENABLED` | `false`                                                          | Opt-in normal-lane challenger rotation: when the global open-position cap is reached, a fully-vetted normal candidate (expected-profit + token-risk gates re-checked, empirical/realized time-in-range) replaces the worst measured normal incumbent when its NET fee APR clears `NORMAL_LANE_ROTATION_APR_MULT`; the arm is re-validated at EXIT execution using the persisted real `timeInRangePct` and cancels if the candidate decayed. |
| `NORMAL_LANE_ROTATION_APR_MULT` | `3`                                                            | Minimum candidate / worst-held NET fee APR multiple for normal-lane rotation (age maturity `MIN_YIELD_EXIT_AGE_MS` still applies). |
| `RUNNER_CHASE_UP_ENABLED` | `false` | Runner chase-up: re-anchor a PROVABLY UNFILLED single-sided dip band below market once price rises `RUNNER_CHASE_UP_EVERY_BINS` from its anchor (exempt from `MIN_REBALANCE_INTERVAL_MS`). Fill proof fails closed (paper: zero booked fees; live: zero claimable fees in simulation + zero Y holdings on-chain). |
| `RUNNER_CHASE_UP_EVERY_BINS` | `5` | Up-drift (bins) from the anchor that triggers a runner chase-up re-anchor. |
| `RUNNER_RELIST_ABOVE_ENABLED` | `false` | Runner relist-above: a FILLED dip position that bounced above its range relists the acquired token above market — PAPER lane only (the live adapter cannot force-deposit the acquired Y leg; live verdicts log as blocked). Drift-down stays with the existing exits. |
| `RUNNER_SELL_LADDER_ENABLED` | `false` | Opt-in runner sell ladder: a runner/launch ENTER selects an ABOVE-market single-sided Token-X ask band (instead of the below-market dip bid) so a rising price sells the acquired bag into the bid. Applies to every runner entry path so the lane policy cannot commit capital to opposite sides of the book. Reuses the existing entry-geometry + `engine/entry-range-guard.ts` validation; paper-first. |
| `RUNNER_SELL_LADDER_GAP_BINS` | `1` | Empty bins left between the active bin and the first sell-ladder ask bin (normalized to at least 1: the forced single-sided-X guard rejects a band with no empty-bin margin). |
| `RUNNER_SELL_LADDER_HALF_WIDTH_BINS` | `5` | Half-width (bins) of the runner sell-ladder ask band. Two different bounds apply: the value is first clamped by the FIXED 34-bin half-width ceiling (`RUNNER_SELL_LADDER_MAX_HALF_WIDTH_BINS`), then the DEPOSITED band width (`upperBinId − lowerBinId`, i.e. `2 × half-width`; the empty gap is not part of the position) is compared with `MAX_REBALANCE_RANGE_BINS`. A band the operator cap cannot hold does NOT narrow: the planner returns an inert plan with the rejection reason, and the caller keeps its existing runner dip geometry (the sell ladder is simply off for that entry). |

### Profitability analytics + execution-quality gates (v0.8)

All **strategy entry screens** in this section are **opt-in and ENTER-only by contract** (EXIT never consults an entry screen), and unknown inputs fail open — a disabled flag leaves existing paper/live behavior byte-identical. The table also lists **transaction controls** (`DYNAMIC_PRIORITY_FEE_ENABLED`, `TX_LANDING_REBROADCAST_ENABLED`): those are not entry screens — they shape how any transaction is priced or confirmed, so they cover EXITs too (e.g. an exit that falls back to the exit-specific static priority price still goes through the dynamic-fee policy and its retirement path). Two documented exceptions to "unknown fails open" / "ENTER-only" for the screens: (a) the `[fee-death]` signal from `DYNAMIC_FEE_REGIME_ENABLED` also makes **mature held positions EXIT** (fee-yield exit), and (b) `HOLDER_CLUSTER_STRICT_LANES` makes **unknown holder facts block ENTER** in the named managed lanes instead of failing open. Implementation: `engine/cycle/bin-crowding-gate.ts`, `engine/cycle/dynamic-fee-regime.ts`, `engine/cycle/sibling-guard.ts`, `engine/cycle/holder-cluster-gate.ts`, `engine/cycle/runner-sell-ladder.ts`, with the pure kernels in `engine/bin-crowding.ts`, `engine/markout.ts`, `engine/sibling-pool.ts`, `engine/holder-cluster.ts`, `engine/tx-priority.ts`, `engine/compiled-tx-guards.ts`, and `engine/tx-landing.ts`.

| Key | Default | Meaning |
| --- | --- | --- |
| `BIN_CROWDING_ENABLED` | `false` | Active-bin crowding ENTER gate: skip an entry whose intended range's pro-rata share is dominated by incumbent liquidity (audited `[bin-crowding]`, capacity-style — never an execution failure). |
| `BIN_CROWDING_MIN_WEIGHTED_SHARE` | `0.35` | Block when the visit-weighted pro-rata share across the intended range is below this (0–1). |
| `BIN_CROWDING_MIN_WORST_BIN_SHARE` | `0.65` | Block when the MOST contested in-range bin's share is below this. A single incumbent-dominated bin can swallow the fees price visits most. |
| `BIN_CROWDING_MAX_CONTESTED_BINS` | `4` | Block when more than this many in-range bins are contested (share below 0.5). |
| `BIN_CROWDING_HORIZON_BINS` | `10` | Visit-decay scale (bins) for the crowding weights: near-active bins dominate exactly as they do in fee accrual. |
| `DYNAMIC_FEE_REGIME_ENABLED` | `false` | Per-pool dynamic-fee regime: a self-p95 burst damper on ENTER plus a `[fee-death]` signal (ENTERS skipped; mature held positions EXIT). Reads the Data API's variable-only `dynamic_fee_pct` against `base_fee_pct`; one bounded per-pool ring (LRU-capped) so RSS stays flat. |
| `FEE_BURST_PERCENTILE` | `95` | Self-percentile above which a dynamic-fee print is a transient burst, not a durable regime (50–100). |
| `FEE_BURST_MIN_HISTORY` | `8` | Minimum stored prints before the burst damper engages (2–32, the per-pool ring size); below it the ratio passes through unchanged. |
| `FEE_DEATH_RATIO_FLOOR` | `0.05` | Dynamic-fee ratio below which one observation counts as fee-dead (0–1). |
| `FEE_DEATH_CONFIRM_TICKS` | `3` | Consecutive fee-dead observations required before the `[fee-death]` signal fires (1–32; detection sees at most the ring's retained prints plus this cycle's print). |
| `SIBLING_POOL_GUARD_ENABLED` | `false` | Pair-level route guard: skip an ENTER when a known sibling pool dominates the pair on BOTH routed volume and fee yield (`[sibling-route]`), and warn/audit a confirmed lower-fee sibling vampire (`[sibling-vamp]`). Needs MEASURED datapi stats on both sides; unknown siblings fail open. |
| `HOLDER_CLUSTER_SCREENING_ENABLED` | `false` | Holder-cluster / thin-LP RugCheck screen after blacklist/freeze: rejects on rugged tokens, top-10/insider/single-owner concentration, and thin LP provider counts when the ticket is material to TVL (audited `[holder-cluster]`). Major pairs skip; transport failures fail open outside strict lanes. |
| `HOLDER_CLUSTER_MAX_TOP10_PCT` | `60` | Block above this top-10 holder concentration (percent). |
| `HOLDER_CLUSTER_MAX_INSIDER_PCT` | `20` | Block above this insider-tagged holder share (percent). |
| `HOLDER_CLUSTER_MAX_SINGLE_OWNER_PCT` | `15` | Block above this largest single-owner CLUSTER share (percent; many wallets, one owner). |
| `HOLDER_CLUSTER_MIN_LP_PROVIDERS` | `8` | Block below this LP-provider count when the ticket is material to pool TVL. |
| `HOLDER_CLUSTER_TICKET_TVL_PCT` | `0.02` | Ticket/TVL ratio above which the LP-provider checks bind (2%); smaller tickets cannot be dumped on by the LP set. |
| `HOLDER_CLUSTER_STRICT_LANES` | *(empty)* | Comma-separated managed lanes (`launch`, `market`) where UNKNOWN holder facts block ENTER instead of failing open. Empty = fail open everywhere. |
| `DYNAMIC_PRIORITY_FEE_ENABLED` | `false` | Opt-in RPC-derived priority fee (keyless `getRecentPrioritizationFees` percentile or Helius estimate), clamped by `MAX_PRIORITY_FEE_LAMPORTS` and applied to BOTH legacy and versioned transactions. The estimate refreshes in a non-blocking background task at send time (a due refresh never delays submission); a provider failure or static-fallback estimate retires the cached value so the static `PRIORITY_FEE_MICRO_LAMPORTS` (including the exit-specific price) applies again, and a valid zero estimate is honored. |
| `TX_LANDING_REBROADCAST_ENABLED` | `false` | Opt-in sign-once rebroadcast + authoritative landing check: the SAME signed bytes are re-sent on a ~2 s cadence and an authoritative status/`getTransaction` read runs before any failure is returned. `failed` is a **proven execution failure** (an authoritative status/`getTransaction` read with a non-null execution error) and maps to a typed confirmation failure. `expired` requires proof of blockhash expiry AND proof of non-execution. `unknown` applies when neither execution nor expiry can be established (the transaction may still land); only that unresolved state carries the "never re-submit a replacement" warning — proven failures stay definite and may be retried. |

**Recommended runner harvest posture.** For high-yield runner profiles, set `FEE_DESTINATION=accumulate-sol` so claimed Token-X/Token-Y swap fees are converted to SOL instead of recompounded into a decaying pool. A failed leg no longer abandons the other leg: each conversion is isolated, and a partial harvest emits a structured warning plus a durable `fee_conversion_failure` CLAIM event (warning memory included) so the unconverted proceeds are visible instead of silently swallowed.
| `YIELD_REGRESSION_EXIT_PCT` | `0.5`                                                          | Deterministic EXIT when a tracked position's MEASURED (datapi) fee APR falls below its entry-time APR × this fraction — the engine self-heals out of flat majors without waiting for a challenger. Launch positions excluded (own lifecycle). |
| `FEE_CAPTURE_CONVERSION_COST_PCT` | `0.05`                                                   | Conversion-cost haircut applied to expected fees in the net-fee rotation model. |
| `FEE_CAPTURE_HARVEST_COST_USD` | `0.01`                                                      | Per-harvest cost (USD) subtracted from expected fees in the net-fee rotation model. |
| `HARVEST_MIN_NET_USD` | `0.02`                                                           | Economic harvest gate: skip an on-chain fee claim when the pending net fees are below this floor (a DLMM claim tx is one 5,000-lamport base fee ≈ $0.0005, so the floor is dust suppression, not cost recovery). Skipped claims do NOT re-arm the interval — they retry after a negative-poll delay (≤1h). Pending amount unavailable -> fail closed (skip this cycle; unswept fees still credit at exit). Paper accrual unaffected (no tx cost). |
| `HARVEST_MAX_COST_PCT` | `0.15`                                                          | Harvest gate: skip the claim when the estimated tx cost exceeds this fraction of gross pending fees. |
| `HARVEST_TX_COST_USD_EST` | `0.001`                                                      | Estimated on-chain claim tx cost (USD) used by the harvest gate (1–2 base-fee txs). Also the per-tx cost in the live close-cost model. |
| `ALLOW_TRANSFER_FEE_TOKENS` | `false`                                                      | G5 transfer-tax screen: the deterministic raw-TLV Token-2022 safety gate rejects fee-bearing or live-authority `TransferFeeConfig` legs unless this is true (and still always rejects PermanentDelegate, NonTransferable, DefaultAccountState(Frozen), TransferHook, PausableConfig with authority/paused, and truly unknown/unsupported extensions; benign metadata extensions `MetadataPointer` and `TokenMetadata` are allowed). Set true only to deliberately allow transfer-fee tokens. Live/paper ENTER also fails closed on live Token-2022 mint RPC/decode failures. |
| `TOKEN_FAILURE_BLOCK_MS` | `3600000`                                                     | G6 token-level circuit breaker: a genuine live EXIT failure on a pool blocks new ENTERs into ANY pool holding either of that pool's tokens for this window (metadata `token_block:<mint>` stores the block EXPIRY). Metadata read/write errors fail open. |
| `RUG_EXIT_LOSS_PCT` | `0.5`                                                     | Rug detection: a closed position whose realized PnL ≤ -(depositedUsd × this) marks a rug/drained token and arms `token_rug_block:<mint>` for its NON-STABLE legs. Clamped [0.05, 1]. |
| `RUG_TOKEN_BLOCK_MS` | `604800000` (7 days)                                                     | How long a rug exit blocks re-entry into the drained token. Distinct from `TOKEN_FAILURE_BLOCK_MS` so a rugged token stays blocked far longer than a transient exit failure. Clamped [1h, 30 days]. |
| `MIN_YIELD_EXIT_AGE_MS` | `43200000` (12h)                                                     | Economic-exit maturity gate (forensics-driven): the fee/IL < 0.5 and yield-regression EXITs do NOT fire until a position is this old — the paper forensics showed 33-minute median holds exiting at a loss on temporary IL that reversed, arming cooldowns that starved ENTERS. Capital-protection exits (W15, IL dominance, dust, TVL drop, trailing stop, lifecycles) AND the volume-auth EXIT (a measured pool property, not fee-accrual-dependent) stay age-free. |
| `FEE_DECAY_EXIT_ENABLED` | `false` | Opt-in normal-lane fast 1h-fee decay EXIT (`[fee-decay]`): fires when the Data-API-measured 1h fees (`feeTvlRatio1h / 100 × tvlUsd`) fall below `FEE_DECAY_EXIT_PCT` of the per-position peak observed since entry (in-memory, seeded on first post-entry observation; no lookahead). Unmeasured/non-datapi inputs fail closed, launch/hot-window lanes are excluded (their lifecycles own exits), and `HOLD_BIAS_ENABLED` suppresses the exit for in-range non-underwater positions. Low-yield exit cooldown semantics (`classifyExitCooldownTrigger`) apply; capital-protection exits always take precedence. |
| `FEE_DECAY_EXIT_PCT` | `0.25` | Fraction of the observed 1h-fee peak below which the `[fee-decay]` EXIT fires (strict `<`, cents/bps quantized; clamped `[0.01, 1]`). |
| `FEE_DECAY_EXIT_MIN_AGE_MS` | `900000` (15m) | Minimum position age before the `[fee-decay]` EXIT may fire; a positive-cent peak is also required, so zero-fee start-up/dust windows stay held. `0` disables the age floor. |
| `FEE_STARVATION_AGE_MS` | `259200000` (72h) | Fee-starvation exit: a position OLDER than this with combined swap fees + rewards below `FEE_STARVATION_MIN_FEES_USD` is dead capital (mark held at entry, zero yield, slot occupied) — closed regardless of measured-fee status. Ledger-verified: zero closes exceed 53h, so the default has zero backtest churn. `0` disables. |
| `FEE_STARVATION_MIN_FEES_USD` | `1` | Fee floor below which an old position counts as starved. |
| `NORMAL_LANE_FALLING_KNIFE_BLOCK_ENABLED` | `true` | NORMAL-lane companion to `[drift-gate]`: the drift gate reads the in-memory recent-bin ring and fails OPEN on a cold ring (fresh process, young pool), so a pool already proven to be bleeding over the last ~24h could still be admitted. With this on, a non-major pool whose known ~24h DB-snapshot change is a drop beyond `NORMAL_LANE_FALLING_KNIFE_DROP_PCT` is rejected with an audited `[falling-knife-gate]` ENTER decision (confidence 0, not executed) before any bin history exists. Unknown change (cold start, <20h anchor span) still fails open; runner and launch lanes are exempt (their own drift floors own that decision). `false` restores the pre-gate behaviour. Field basis (2026-12-23): Cheese/SOL re-entered ~24h after a loss-cap close with the token −36% on the day, for −$4.70 — an entry a 12h pool cooldown cannot reach. |
| `NORMAL_LANE_FALLING_KNIFE_DROP_PCT` | `0.25` | Drop floor for `[falling-knife-gate]` as a fraction of the anchor price (accepted 0.01–0.9). The same floor constant the runner/launch falling-knife path uses when it is unset. |
| `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS` | `-8`                                              | [drift-gate] momentum guard: a normal/market-lane ENTER is rejected when the pool's net active-bin drift sits below this floor (cascading price). Clamped at 0 — a positive floor would reject every normal ENTER. The drift is the last-minus-first active-bin over the in-memory bin-history ring (capped at max(VOLATILITY_LOOKBACK_SNAPSHOTS, OOR_RECOVERY_LOOKBACK_CYCLES, 2), not the volatility lookback alone). Runner entries (dip-ladder fills ON dips) and launch-lane entries (young pools, no history) are exempt. |
| `ENTRY_MOMENTUM_CONF_BOOST` | `0.05`                                                     | Max confidence boost from positive active-bin drift in the normal-ENTER confidence (`min(0.5 + feeIl×0.05 + clamp01(drift/ref)×boost, 0.85)`) — a feeIl ~2 pool with real upward momentum crosses the 0.65 floor without lowering the threshold for static pools. |
| `ENTRY_MOMENTUM_REFERENCE_BINS` | `20`                                                   | Drift (bins) at which the momentum boost/score term saturates. |
| `ENTRY_MOMENTUM_SCORE_WEIGHT` | `0.15`                                                   | Weight of the bounded momentum term in `weightedEntryScore` (positive drift only; negative contributes 0). |
| `TAKE_PROFIT_ENABLED` | `false`                                                      | Normal-lane take-profit (winrate): at ENTER, build a single-rung TP ladder (`TAKE_PROFIT_PCT` above entry); a deterministic `[tp-target]` EXIT (confidence 1) fires when the price reaches the rung — BEFORE the loss-side exits. Paper-first. |
| `TAKE_PROFIT_PCT` | `0.15`                                                         | TP rung distance above the entry price. |
| `TA_EXHAUSTION_ENABLED` | `true`                                                   | Master switch for the TA-exhaustion EXIT (`[ta-exhaustion]`: RSI(2) > threshold with BB-upper / first-MACD-green confluence). Profit-only: fires only when the projected realized P&L (mark + claimed fees/rewards + pending income − basis − modeled close costs) is known and ≥ 0; losses and unknown projections never exit through this path (loss-side capital protection owns losing positions). `false` removes the gate entirely. |
| `TA_EXHAUSTION_RSI_THRESHOLD` | `90`                                                | Strict RSI(2) overbought trip line, clamped [50, 100]. |
| `TA_EXHAUSTION_MIN_HOLD_MS` | `0`                                                   | Static minimum position age before the TA-exhaustion EXIT may fire; `0` disables the STATIC floor (the dynamic maturity floor below still applies unless disabled). The #237 forensics: RSI(2) was already > 90 at entry, so exits fired 10–42 minutes in, before fees could cover the round trip. |
| `TA_EXHAUSTION_MIN_NET_USD` | `0`                                                   | Required projected net P&L buffer (USD) above modeled close costs for the TA-exhaustion EXIT. `0` preserves the non-negative profit-only gate; a positive value requires that profit cushion before the exit may fire. |
| `LAUNCH_SCAN_MAX_TURNOVER` | `50`                                                   | Launch wash guard: reject launch pools whose 24h volume/TVL exceeds this. Non-positive falls back to 50 (0 is not a disable sentinel). |
| `LAUNCH_SCAN_UNIVERSE_SIZE` | `100`                                                  | Candidate pools fetched per launch-radar refresh before gating (1–1000), hard-capped at `max(100, 3 × LAUNCH_SCAN_TOP_K)` so an oversized stale knob cannot defeat right-sizing. 100 ≈ 3× the top-30 kept; the old 500 cost ~0.79 MB raw per 120 s fetch. |
| `TA_EXHAUSTION_MATURITY_FLOOR` | `true`                                                | Also floor the TA exit at the position's dynamic economic maturity (break-even hold from realized fees — the same identity gating fee/IL and yield-regression exits). Zero-fee positions fall back to `MIN_YIELD_EXIT_AGE_MS`. `false` restores the static-only floor. |
| `REBALANCE_GRACE_FLOOR_MS` | `3600000`                                             | Hard floor (ms) under the OOR-grace rebalance bypass ONLY: grace expiry may override `MIN_REBALANCE_INTERVAL_MS` but never this floor, so a trending pool cannot rebalance every few minutes. Satisfying the configured interval on its own terms is never floored. `0` disables. |
| `REBALANCE_CRYSTALLIZATION_FACTOR` | `1` | Multiplier (0–2) on the IL-vs-HODL gap debited from the Phase-2 rebalance simulation net benefit: moving the range crystallizes reversible IL, and the fee-vs-gas simulation never charged for it. `0` restores the legacy gate. The recovery-force path still bypasses the benefit gate. |
| `REBALANCE_DIRECTION` | `both` | Directional policy for generic Phase-2 rebalances: `both` (symmetric recenter), `up` (never chase a falling price into a new range), `down`. Runner/launch repositioning is unaffected. |
| `REDISTRIBUTION_TRIGGER_BINS` | `0` | Reshape-Liquidity trigger (0 = off): when the active bin drifts this many bins from the anchor (last ENTER/REBALANCE bin) while in range, liquidity is redistributed inside the SAME bounds with the preserved entry shape — the range never moves. |
| `REDISTRIBUTION_MIN_INTERVAL_MS` | `3600000` | Minimum interval between reshapes. |
| `REDISTRIBUTION_FLIP_BUFFER_BINS` | `0` | Edge flip buffer (0 = off): within this many bins of a range edge, a reshape flips the distribution to bidask. |
| `LAUNCH_TAKE_PROFIT_PCT` | `0` | Launch equity take-profit (0 = off): EXIT a launch position when mark + banked fees/rewards reach this fraction above the deposited basis. |
| `LAUNCH_TAKE_PROFIT_DENOMINATION` | `usd` | Denomination for `LAUNCH_TAKE_PROFIT_PCT`: `usd` or `sol` (SOL-beta stripped; unknown SOL prices disable the trigger). |
| `TOXIC_GAP_ENABLED` | `false` | Toxic-gap shadow signal: pool price vs Jupiter-implied reference beyond the fee band (informed-flow proxy). Shadow-only logging until calibration proves lift — never gates execution. |
| `TOXIC_GAP_MAX_REFERENCE_AGE_MS` | `5000` | Reference-price staleness bound for the toxic-gap signal; staler reads are unknown, never toxic. |
| `TOXIC_GAP_EXCESS_THRESHOLD_BPS` | `0` | Excess gap over the fee band (bps) beyond which the toxic-gap shadow signal fires. |
| `TA_GATE_ENABLED` | `true` | Bear-lane TA master switch (`engine/ta-signals.ts`): `[ta-gate]` ENTER damper (known extended top = Bollinger %B ≥ 1 + Supertrend down, or broken Fib support, blocks normal-lane entries) + `[ta-profit-lock]` EXIT that closes only in-profit positions at an extended top. Fail-open on cold/junk history; runner/launch lanes exempt. |
| `TA_LIMIT_PROXY_ENABLED` | `true` | Low-volume limit proxy: at support with turnover below `TA_LIMIT_PROXY_MAX_TURNOVER`, entries anchor wholly below market, single-sided in tokenX (fills on a dip, earns fees). A dip-anchored DLMM entry — never a W14 limit order. |
| `TA_LIMIT_PROXY_MAX_TURNOVER` | `0.1` | Turnover (volume24h/TVL) below which the limit proxy replaces the two-sided support-spot shift. |
| `TA_LIMIT_DIP_PCT` | `0.03` | Limit-proxy dip below market (fraction), clamped [0.005, 0.25]. |
| `TA_ATH_BIDASK_THRESHOLD` | `0.95` | ATH proximity (current/ATH) at/above which `ENTRY_STRATEGY_TYPE=auto` flips the deposit shape to `bidask` (AMA ATH play). Clamped [0.8, 1]. |
| `MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD` | `0` | Established-coin floor: minimum KNOWN market cap (USD) for a non-stable, non-SOL leg to pass the market gate. `0` disables; unknown mcap fails open. |
| `BACKTEST_TOLERATE_EMPTY_BINS` | `true`                                                 | Backtest replay fidelity: empty-bin snapshots (the paper DB stores `bins:[]` for every row) degrade bin-utilization to UNKNOWN (skip the requirement) instead of 0 (reject every tick). False = parity with the pre-fix replay. |
| `VOLATILITY_LOOKBACK_SNAPSHOTS` | `12`                                                       | Recent-bin window length — the drift signal's lookback (min 3). |
| `MARKET_SCAN_TOP_K`           | `30`                                                               | How many top-ranked market pools are actively scanned each cycle (1–200).                                           |
| `MARKET_SCAN_MAX_POOLS`       | `60`                                                               | Hard cap on market-scan pools in the active scan set.                                                               |
| `MARKET_SCAN_MAX_POOLS_PER_PAIR` | `2`                                                               | Per-pair cap in market ranking: at most this many pools sharing one unordered token pair survive ranking (skipped variants consume no `MARKET_SCAN_TOP_K` slot — the next distinct pair backfills). `0` disables. Exact duplicates (same pair + bin step) always collapse to the best stable-fee-APR pool (TVL tie-break). Stops one pair's bin-step/fee-tier variants (e.g. five STONK/SOL pools) from filling the active set and hiding correlated per-pair exposure; per-pool risk allocation caps are unchanged. |
| `MARKET_SCAN_EXCLUDE_STABLE_PAIRS` | `false`                                                      | Opt-in stable-stable pair exclusion in the market gate: when true, pools whose BOTH legs are allowlisted stablecoins (no SOL leg) are rejected before ranking. Default false preserves existing admission. |
| `MARKET_SCAN_MIN_HOLDERS`     | `1000`                                                             | Minimum holders for a non-stable, non-SOL leg to pass the market gate pre-filter. Also a HARD, verification-blind floor for market candidates — a "verified" token with dust holders is still a single-cluster rug setup. Unknown holder count fails open (the per-pool screen still gates ENTER). |
| `MARKET_SCAN_REQUIRE_RENOUNCED_MINT` | `true`                                                    | Hot-lane (market/runner) hard gate: reject a candidate when a non-stable, non-SOL leg still has a live mint authority (not renounced) — dev can mint+dump. Checked per pool from on-chain mint authorities in the safety screen (absent from the Data API list payload). Stables + SOL exempt, as is a Data-API-verified leg on a pool clearing `MARKET_SCAN_VERIFIED_EXEMPT_MIN_TVL_USD` (tokenized equities and bridged majors retain mint authority by design). Advisory in the standalone token-risk overlay; HARD for the market lane. |
| `MARKET_SCAN_VERIFIED_EXEMPT_MIN_TVL_USD` | `100000`                                              | Verified-scale exemption for the renounce gate: a live-mint-authority leg is exempt when Data-API-verified AND pool TVL clears this. `0` restores the strict verification-blind binary. |
| `MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER` | `false`                                               | AX-R size-capped runner exemption for the renounce gate: when on, a market-scan runner pool (datapi-measured fee APR at/above `MARKET_SCAN_RUNNER_MIN_FEE_APR`, persistence-confirmed, in the active set) whose live-mint-authority leg has freeze authority disabled and holders at/above `MARKET_SCAN_MIN_HOLDERS` is exempted from the renounce reject — brand-new memecoin pools carry a live mint authority until renounced. The exempt entry is size-capped (next row); blacklist/freeze/token-risk gates still apply unchanged. Default off (fail-closed). |
| `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD` | `25`                                                  | AX-R cap (USD) on a mint-authority-exempt runner entry: the launch entry size clamps to this at sizing (`[mint-authority-cap]` audit tag). `0` disables the exemption end-to-end (exempt entries are rejected, never clamped to zero). Only effective with `MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER=true`. |
| `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_PCT` | `0` (off)                                          | The same AX-R cap as a fraction of equity: the effective cap is `min(MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD, equity × pct)`, never above the ticket ceiling. `0` keeps the static dollar cap. |
| `MARKET_SCAN_MIN_POOL_AGE_HOURS` | `24`                                                         | Hot-lane rug-factory age floor: reject a market/runner candidate younger than this many hours. Brand-new pools are the ruin tail; the runner lane trades proven-age pools. Unknown age fails open. `0` disables. |
| `MARKET_SCAN_MIN_BIN_STEP`    | `2`                                                                | Skip pools with finer bins (ultra-fine bins churn).                                                                 |
| `MARKET_SCAN_MAX_BIN_STEP`    | `200`                                                              | Skip pools with wider bins (fee dilution).                                                                          |
| `VOLUME_AUTH_THRESHOLD`       | `0.70`                                                             | Volume authenticity score for the pre-filter skip and the volume-authenticity EXIT — the looser of the two bars. It decides whether a pool is worth evaluating, not whether capital commits. |
| `ENTRY_VOLUME_AUTH_MIN`       | `0.85`                                                             | Volume authenticity floor for the ENTER candidate gate. Inclusive (`score >= this`), so a threshold of exactly `0.70` admits a 0.70 print. Raised to `VOLUME_AUTH_THRESHOLD` (with a config warning) when set below it: the stricter gate derives from the looser one, never the reverse. This replaces the hardcoded 0.8 constant that used to make `VOLUME_AUTH_THRESHOLD` inert. |
| `STABLECOIN_MINTS`            | USDC/USDT/PYUSD                                                    | Trusted stablecoin mints exempt from freeze-authority screening (allowlist). Empty (`=""`) disables the allowlist entirely; entries are pubkey-validated fail-closed. |
| `FREEZE_SMART_SCREENING`      | `false`                                                            | Pass untrusted freeze-enabled pools to the quality pipeline (warning memory + audit note) instead of rejecting.    |
| `JUPITER_TOKEN_RISK_ENABLED`  | `true`                                                             | Enable the Jupiter/Data-API token-risk overlay for freeze adjudication and the ENTER token-risk gate. GoPlus token-security screening runs independently (`GOPLUS_TOKEN_RISK_ENABLED`) even when Jupiter token-risk is disabled. |
| `JUPITER_TOKEN_RISK_CACHE_TTL_MIN` | `30`                                                            | Minutes a Jupiter token-risk signal is cached before refresh (min 1).                                             |
| `JUPITER_SWAP_V2_MODE`        | `off`                                                              | Jupiter Swap API V2 groundwork mode: `off` (default) or `shadow` (observational `/order` A/B + local transaction verification, logged only — never signs/submits; live V2 execution is not enabled). Unknown values fall back to `off`. `shadow` shares the process-wide Jupiter pacing queue (`api.jup.ag` slot limiter) with v1 quotes, so high-frequency live profiles should expect additional quote-queue latency when enabling `shadow`. |
| `JUPITER_SWAP_V2_BASE_URL`    | `https://api.jup.ag/swap/v2`                                       | Validated HTTPS base URL for Swap V2 (`/order`, `/build`, `/execute`); malformed/non-HTTPS values fall back to the default. All calls route through `jupiterFetch` (shared pacing + lane 429 breaker, per-endpoint bucket telemetry). |
| `JUPITER_SWAP_V2_MAX_PRIORITY_FEE_LAMPORTS` | `500000`                                              | Hard total priority-fee cap in lamports (0.0005 SOL) for locally verified Swap V2 transactions; verification fails closed above the cap. |
| `IL_PROTECTION_ENABLED`       | `true`                                                             | Master switch for the entry fee/IL floor and the IL-dominance fast EXIT. See IL protection.                        |
| `FEE_VOLATILITY_GATE_ENABLED` | `false` | Fee-vs-realised-volatility ENTER screen (`engine/fee-volatility.ts`). `feeIlRatio` prices fees against recent price DRIFT, so a pool that is violently volatile while ending its window flat reads as cheap risk; with this on, a normal-lane ENTER is rejected with an audited `[fee-volatility-gate]` row unless the MEASURED (datapi) fee yield over `FEE_VOLATILITY_HOLD_MS` clears the IL of a one-sigma adverse move at the pool's observed per-cycle active-bin volatility (random-walk √t scaled to the hold, through the engine's own IL curve and bin-concentration multiplier). Modeled/fabricated fees never reach it; short bin history, unmeasurable σ and zero IL fail open. Ships DISABLED — no calibrated floor exists yet (the 60-day ledger carries no entry-time fee APR or σ), so `[fee-volatility]` logs the ratio even while the gate is off and the floor gets set from forward data. |
| `FEE_VOLATILITY_MIN_RATIO` | `1` | Reject floor for that ratio. `1.0` is the mathematical break-even line, explicitly NOT a calibrated threshold. |
| `FEE_VOLATILITY_HOLD_MS` | `3600000` | Expected hold the fee and IL expectations are priced over (accepted 1 min–24 h). 1 h is the ledger's median hold (93.5 min) rounded down. |
| `MIN_FEE_IL_RATIO`            | `1.2`                                                              | Minimum fee/IL ratio to HOLD; also a hard ENTER floor when IL protection is on (entry fees must beat estimated IL). |
| `IL_DOMINANCE_EXIT_FACTOR`    | `2`                                                                | IL-dominance EXIT fires when IL (USD) exceeds cumulative-fees × this factor (min 1).                               |
| `IL_DOMINANCE_MIN_USD`        | `5`                                                                | Minimum IL (USD) before the IL-dominance fast EXIT may fire (min 0).                                              |
| `CONFIDENCE_THRESHOLD`        | `0.65`                                                             | Minimum confidence to act.                                                                                         |
| `CONFIG_HOT_RELOAD_ENABLED`  | `false`                                                           | Opt-in SIGHUP hot reload: a SIGHUP queues a reload for the next scan-cycle boundary. Only hot-reloadable tuning/risk/sizing fields swap; any restart-only change, invalid value, or unreadable/unparseable `.env`/`config.toml` rejects the whole reload and keeps the last-known-good config. Off by default. |
| `CAPITAL_TIER`               | `manual`                                                          | Opt-in sizing preset: `manual` (default, no change) \| `micro` \| `standard` \| `large` \| `auto`. Tiers fill conservative sizing defaults (max entry, floors, open-position caps, per-pool allocation) only for keys with no explicit env/`.env`/config.toml value; `auto` derives from `PAPER_PORTFOLIO_USD` in paper mode and falls back to `standard` live. |
| `STOP_LOSS_PCT`               | `0.15`                                                             | Drawdown that blocks HOLD/REBALANCE.                                                                               |
| `TRAILING_STOP_PCT`           | `0.10`                                                             | Drawdown from peak that triggers EXIT.                                                                             |
| `OOR_COOLDOWN_MS`             | `14400000`                                                         | Cooldown after an OOR (volatility or `[il-dominance]`) or low-yield EXIT; blocks re-entry on the pool. Also the static/floor ceiling for the fee-density-scaled low-yield cooldown. |
| `REPEAT_OOR_COOLDOWN_MS`      | `43200000`                                                         | Escalated cooldown once a pool's OOR exit count reaches `MAX_OOR_COOLDOWN_EXITS`.                                  |
| `MAX_OOR_COOLDOWN_EXITS`      | `3`                                                                | OOR exits at which the pool cooldown escalates to `REPEAT_OOR_COOLDOWN_MS` (min 1).                                |
| `LOSS_CAP_COOLDOWN_MS`        | `43200000` (12h)                                                   | Pool cooldown armed after a `[position-loss-cap]` exit — the hard capital-protection stop that closes a position at its configured loss fraction (`MAX_POSITION_LOSS_PCT`). A loss-cap exit means the pool's entry thesis failed, so re-entry waits this long instead of the generic 2h churn throttle; the field basis (2026-12-23) is Cheese/SOL and SAPLING/SOL re-entering hours after repeated −10% cap exits while the token was still falling. Merges with any existing cooldown by max horizon. `0` disables (the `MIN_REENTRY_COOLDOWN_MS` buffer governs). |
| `HEAVY_LOSS_COOLDOWN_MS`      | `0` (off)                                                          | Pool cooldown after ANY exit (whatever its trigger class) that closed at a mark loss of at least `HEAVY_LOSS_COOLDOWN_PCT` of the deposit. Merges with the trigger-derived cooldown by max horizon, so an exit that already armed OOR / low-yield / loss-cap keeps the longer of the two. Field basis (2026-12-24 ledger, 178 priced closes): the next close on a pool after a ≥3% losing close was net −$19.88 over 15 closes against +$1.19 of foregone winners (+$6.69 incremental over the current cooldown rules). `0` disables. |
| `HEAVY_LOSS_COOLDOWN_PCT`     | `0.03`                                                             | Mark-loss floor for `HEAVY_LOSS_COOLDOWN_MS`, as a fraction of the position deposit (mark PnL = current value + claimed fees + claimed rewards − deposited — the same identity the position loss cap uses). `0` disables the check. |
| `MIN_REENTRY_COOLDOWN_MS`     | `7200000` (2h)                                                     | Same-pool re-entry churn throttle: arms a pool cooldown on EVERY exit (not just OOR/low-yield), so an exited pool is NOT re-admitted for at least this long regardless of exit type (trailing-stop/rotation/TP/yield-regression/W15 exits previously armed nothing). Fixes the pathological churn class live-forensiced 2026-08 (a hot pool exiting and re-admitting every ~10 min — 5rCf1: 221 round-trips/2 days, −$163 cost drag at ~50% win rate). OOR/low-yield keep their own (possibly longer) cooldown. `0` disables. |
| `FEE_DENSITY_COOLDOWNS`       | `true`                                                             | Scale the low-yield exit cooldown by Data-API-measured fee density (`fees24hUsd / tvlUsd` per day — modeled gecko/heuristic fees excluded, see stats sources): high-density pools re-enter sooner, thin pools stay cooled down for the full static duration. Off or unmeasured → static `OOR_COOLDOWN_MS`. |
| `FEE_DENSITY_COOLDOWN_MIN_MS` | `3600000`                                                          | Cooldown floor for a high-fee-density low-yield exit (1 h default, min 0).                                          |
| `FEE_DENSITY_HIGH_PCT`        | `0.005`                                                            | Fee density (fees/TVL per day) at/above which the low-yield cooldown hits `FEE_DENSITY_COOLDOWN_MIN_MS`. Must exceed `FEE_DENSITY_LOW_PCT` (inverted band falls back to defaults for both). |
| `FEE_DENSITY_LOW_PCT`         | `0.0005`                                                           | Fee density (fees/TVL per day) at/below which the low-yield cooldown stays at the static `OOR_COOLDOWN_MS`; between the thresholds the duration is linearly interpolated. |
| `MAX_OPEN_POSITIONS`          | `3`                                                                | Concurrent positions cap (total, portfolio-wide).                                                                    |
| `NORMAL_LANE_MAX_OPEN_POSITIONS` | `0`                                                             | Normal-lane sub-cap (AX-I): max simultaneous normal-lane positions; `0` = unlimited (global cap only). Launch/fallen-angel/hot-window lanes keep their own sub-caps. Reserves global slots for those lanes in mixed profiles. |
| `MAX_POSITIONS_PER_POOL`      | `1`                                                                | Max simultaneous positions on one pool. Default 1 refuses a second ENTER on a held pool (`[pool-held]`); raise to 2 for deliberate stacking — the ladder tight+wide legs need it. Aggregate per-pool exposure stays bounded by `MAX_PER_POOL_ALLOCATION_PCT`. Set `1` for legacy single-position behavior. |
| `MAX_ENTRY_SIZE_USD`          | `10000`                                                            | The ONE flat number in the sizing path, and the absolute bound on every PERCENTAGE-derived ticket: the conservative-lane cap term (`min(MAX_ENTRY_SIZE_USD, equity × MAX_ENTRY_SIZE_PCT)`), the clamp on the `CAPITAL_PER_POSITION_PCT` derived ticket, and the ceiling the `CAPITAL_TIER` presets set. It exists to bound a pathological input — a mis-set percentage, a bad equity read — rather than to size a normal book, so it binds only once `equity × MAX_ENTRY_SIZE_PCT` exceeds it (a 5% ceiling reaches $10,000 at a $200k book). It does NOT bound the lane-specific maxima (`HOT_WINDOW_ENTRY_SIZE_USD`, `LAUNCH_POSITION_MAX_SIZE_USD`, the AX-R runner cap): those are separate configured caps on their own lanes and are never raised by this value. |
| `MAX_ENTRY_SIZE_PCT`          | `0.05`                                                              | The OPERATING per-entry ceiling: a fraction of current portfolio equity, clamped 0–1, applied to every ENTER lane (normal, launch, hot-window, fallen-angel). Every finalized ENTER is capped at `equity × MAX_ENTRY_SIZE_PCT`, and conservative sizing uses `min(MAX_ENTRY_SIZE_USD, equity × MAX_ENTRY_SIZE_PCT)` — so the ticket tracks the book instead of a flat dollar, while the wallet-fraction and pool-TVL-fraction terms still bound it per pool. `0` = off (the static dollar ceiling alone governs). The native prismd paper host does not read this key yet: it sizes at its own `MAX_ENTRY_SIZE_DEFAULT_USD` (500), a known split from the TypeScript engine until native parity lands. |
| `CAPITAL_POLICY_ENABLED`      | `false`                                                            | AX-CAP master switch, and it is AUTHORITATIVE: while it is `false` the policy is off and the percentages below have no effect, whatever they are set to. When `true` (and both percentages below are set) the per-cycle ticket, total deployed ceiling, position count and minimum ticket are DERIVED from live equity and measured fixed overhead (`engine/capital-policy.ts`) instead of the static `MAX_ENTRY_SIZE_USD × MAX_OPEN_POSITIONS` product. Every static value survives as a clamp or safety ceiling. One `[capital-policy]` audit row per cycle names the inputs and the result. |
| `CAPITAL_PER_POSITION_PCT`    | `0` (off)                                                          | Fraction of equity per position (e.g. `0.25`). Ticket = `clamp(equity × pct, overhead floor, MAX_ENTRY_SIZE_USD)`. `0` = policy off — BUT with `CAPITAL_POLICY_ENABLED=true` both percentages are REQUIRED: a missing or non-numeric value (which the loader would otherwise coerce to `0`) makes the policy refuse new ENTERs with `[capital-policy] percentages-invalid` rather than quietly reverting to the static limits. |
| `CAPITAL_DEPLOYED_PCT`        | `0` (off)                                                          | Fraction of equity allowed deployed at once (e.g. `0.8`). Derived position count = `clamp(floor(deployedCeiling / ticket), 1, MAX_OPEN_POSITIONS)` — raise `MAX_OPEN_POSITIONS` for the count to scale, otherwise it stays the binding cap. `0` = policy off. |
| `CAPITAL_OVERHEAD_MULTIPLE`   | `2`                                                                | Multiple of measured fixed entry overhead behind the derived min-ticket floor: `fixed × multiple / (1 − CAPITAL_PREP_SLIPPAGE_PCT)`, where fixed = refundable rent lock + entry transaction buffer + wSOL wrap buffer, valued at the cycle SOL price. 2 lands the floor in the $25–100 band that ran PF 1.03 on-chain at shipped lamport budgets. |
| `CAPITAL_PREP_SLIPPAGE_PCT`   | `0.005`                                                            | Entry-prep swap slippage as a fraction of the ticket, folded into the floor so the proportional prep cost is covered too. Must stay below `1`. |
| `MAX_POSITION_LOSS_PCT`       | `0.35`                                                             | Per-position equity loss cap: EXIT when a position's equity drawdown exceeds this fraction of its cost basis (launch-mode positions use the launch lifecycle instead). `0` disables. |
| `POSITION_STALE_READ_MS`      | `300000` (5 min)                                                   | Stale-read guard (live mode only): ms of consecutive failed `getPositionValueUsd` reads before the mark counts as stale — TA-exhaustion/trailing-stop/loss-cap and other mark-projection EXITs are suppressed, ENTER/REBALANCE adds on the pool are blocked, HOLDs carry `[stale-read]`, one warning per episode. Successful read resets. `0` disables. In-memory per process (restart re-anchors on first observed failure). |
| `POSITION_STALE_EXIT_MS`      | `1800000` (30 min)                                                 | Stale-read hard limit: ms of consecutive failed live reads before a confidence-1 forced EXIT (`[stale-read]`; the exit path re-reads fresh chain state). `0` disables forced exits only. Never precedes `POSITION_STALE_READ_MS`. |
| `ENTRY_SIZE_WALLET_FRACTION`  | `0.5`                                                              | Fraction of current wallet balance used by conservative entry sizing , clamped 0.01–1. Raising it reduces the halving residual across late slots when per-pool caps are not binding. |
| `ENTRY_SIZE_TVL_FRACTION`     | `0.005`                                                            | Fraction of pool TVL used by conservative entry sizing, clamped 0.0001–0.1 (applies to both wallet-fraction and slot-aware sizing). Raising it lets larger tickets into shallow pools; exit-impact and slippage guards still apply. |
| `ENTRY_SIZE_FLOOR_USD`        | `10`                                                               | Minimum entry size in USD (dust floor). Lower only for micro-capital profiles alongside the SOL floors below. Threaded through `diagnoseEntryCapConflicts` / `diagnoseMinTicketCap` as an effective minimum-ticket term alongside `MIN_ENTRY_SIZE_USD` and `MIN_ENTRY_SIZE_PCT`; config conflicts also flag `MAX_OPEN_POSITIONS × effectiveMinTicket > equity`. |
| `ENTRY_SIZING_MODE`           | `wallet-fraction`                                                  | Entry sizing algorithm for normal ENTERs: `wallet-fraction` (legacy default, half the wallet per entry) or `slot-aware` (equal-slot small-equity sizing: spendable wallet divided across fundable slots capped by per-pool allocation, TVL share, and max entry — prevents late-slot starvation on small accounts, e.g. `$110 / 3 slots / $25 min / 40% cap` → 3 × ~$36.67). |
| `MIN_ENTRY_SIZE_USD`          | `0`                                                                | Static AX-X min-ticket cost floor (0 = disabled), combined with the dynamic floor and dust floor. A finalized entry size (post risk-cap/allocation, every lane) below the effective minimum is SKIPPED with an audited `[min-ticket]` decision — sizes are never raised to meet it. On-chain taxonomy: sub-$10 tickets PF 0.58, $10–25 PF 0.77, $25–100 PF 1.03. |
| `MIN_ENTRY_SIZE_PCT`          | `0` (off)                                                          | Dynamic min-ticket floor as a fraction of current portfolio equity, clamped 0–1. Effective floor is `max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT)`; the percentage makes the floor scale with fund growth while `0` preserves static behavior. `prism status`, engine startup/cycle warnings, and `[min-ticket]` audit reasons evaluate live equity; offline `prism doctor`/`config show` evaluate equity-based bounds only for paper configurations and skip live-equity-dependent bounds (use `prism status` when live equity is available). |
| `EXIT_IMPACT_ENABLED`       | `true`                                                             | AX-X exit-impact probe master switch (hot-window + runner/launch ENTERs; normal lane opt-in via `EXIT_IMPACT_NORMAL_LANE_ENABLED`). After sizing is finalized, a Jupiter quote-only sell of the worst-case exit leg (100% of the deposit for single-sided/SOL-funded shapes, else the non-major leg's half) is compared to spot; quote failures/unpriceable legs proceed fail-open with a warn + audit note. |
| `EXIT_IMPACT_NORMAL_LANE_ENABLED` | `false`                                                      | Opt-in normal-lane exit-impact probe: also quote-probe thin normal-lane alt pools; default false keeps the historical hot-window/launch-only behavior. |
| `EXIT_LOSS_CAP_ORDER_GUARD_ENABLED` | `false` (off)                                            | PRIS-18 loss-cap ordering guard: when a position breaches the position-loss cap, the cap branch fires before the drift-volatility branch, logging `[loss-cap-order]`. Exit settlement logs `[exit-quote-vs-mark]` (decision-time mark vs realized exit proceeds) for overshoot measurement. Default off. |
| `EXIT_IMPACT_MAX_PCT`       | `0.05`                                                             | AX-X exit-impact ceiling (fraction, clamped 0–1). Quoted impact `1 − quotedOutput/spot` strictly above this SKIPS the entry with an audited `[exit-impact]` decision + warning memory (capacity-style skip: no execution failure, no backoff). Field basis: a WEIGHTS/SOL hot entry lost 15.7% on the exit leg vs spot. |
| `SOL_MIN_ENTRY_LAMPORTS`      | `180000000` (0.18 SOL)                                             | **Absolute floor** for the entry reserve. The live reserve is derived each cycle from the median measured entry overhead (lamports, normalised at each sample's own SOL price) and only ever raised above this. |
| `SOL_GAS_RESERVE_LAMPORTS`    | `20000000` (0.02 SOL)                                              | **Absolute floor** for the gas reserve. The live reserve is derived from the median measured per-transaction fee (rent excluded) times six transactions (a claim, its fee conversion, a settlement sale, two wraps and the exit); deducted from spendable SOL before entries are sized. |
| `SOL_WRAP_BUFFER_LAMPORTS`    | `50000000` (0.05 SOL)                                              | wSOL-wrap buffer added to the entry estimate for native-SOL-leg pools.                                               |
| `EXPECTED_PROFIT_MIN_NET_USD` | `0`                                                                | **Absolute floor** on the expected-profit gate's minimum net, which is derived as one modeled round trip on the candidate ticket and can only be raised by this value (`0` = the derived value). Negative values are clamped to `0` with a config warning — they no longer loosen the gate. |
| `EXPECTED_PROFIT_HOLDING_MS` | `0`                                                                | Holding period (ms) the expected-profit gate prices fee accrual over. `0` = legacy proxy (max of min-yield-exit age and min-rebalance interval). Set >0 (e.g. paper A/B at 4h = `14400000`) to price at a measured hold — realized median holds run ~0.9h when age-free exits dominate, so the proxy admits pools that cannot break even before they exit. |
| `EXPECTED_PROFIT_COLD_START_IN_RANGE_PCT` | `0.65`                                                | Conservative cold-start time-in-range prior (fraction, clamped 0–0.99) used by the expected-profit gate when rolling-origin bin history has fewer than the minimum empirical samples. The gate now uses an explicit empirical/prior time-in-range fraction (never a silent 1.0), so OOR-heavy ranges are rejected when fees do not cover costs. |
| `MAX_PER_POOL_ALLOCATION_PCT` | `0.4`                                                              | Max portfolio share for one pool (aggregate across all of that pool's positions).                                     |
| `SQLITE_DB_PATH`              | `~/.local/share/prism/prism.db` (bundled) or `./prism.db` (source) | SQLite database path.                                                                                              |
| `ENABLE_SNAPSHOT_CAPTURE`     | `false`                                                            | Store full bin-array detail in per-cycle snapshots (paper only). Lightweight per-cycle snapshot rows are always persisted — TVL velocity and IL drift need the history. |
| `SNAPSHOT_RETENTION_DAYS`     | `14`                                                               | Days of `pool_snapshots` history to keep; older rows are pruned once per day in bounded chunks (<= 5 × 2000-row deletes per table per tick; first cycle prunes immediately). The Rust host mirrors the same retention onto `prismd_pool_history`, pruning on every write instead of daily. |
| `AUDIT_RETENTION_DAYS`        | `30`                                                               | Days of `audit` decision rows to keep; older rows are pruned daily alongside snapshots in bounded 2000-row chunks (capped at 5 chunks per prune tick, so a large backlog drains without a WAL spike). 30d retains the funnel-analysis window. Vec-memory rows use category TTLs (warning 7d / pattern 30d / outcome 90d) and are additionally pruned once older than a hard 30d max age, with a 5000-row cap, deleted in chunks; the audit trail rotates at 64 MiB to gzip archives with 3 kept by default; DB/WAL files are mode `0600` with a 64 MiB `journal_size_limit`, and daily retention runs `PRAGMA optimize` + `wal_checkpoint(PASSIVE)` (plus `incremental_vacuum(200)` when `auto_vacuum=INCREMENTAL`). |
| `SIGNAL_SNAPSHOT_RETENTION_DAYS` | `30`                                                             | Days of `signal_snapshots` rows to keep; older rows are pruned daily in bounded chunks alongside snapshots/audit. |
| `PAPER_BOOK_RETENTION_DAYS` | `30` (1–365) | Days of **closed** venue paper-book rows (`raydium_paper_positions`, `orca_paper_positions`, `dlmm_pro_paper_positions`) to keep; older closed rows are pruned daily in bounded chunks (same daily retention tick as snapshots/audit, and by `prism db compact`). Open rows (`closed_at IS NULL`) are never pruned. |
| `PRISM_AUDIT_LOG_MAX_MB`      | `64`                                                               | `audit-trail.jsonl` rotation threshold in MiB; the rotated archive is gzip-compressed to `.1.gz`. Read directly by the logger (not config-service). |
| `PRISM_AUDIT_LOG_MAX_FILES`   | `3`                                                                | Number of rotated gzip audit log archives to keep (`.1.gz` … `.N.gz`); older archives are deleted. `0` keeps none. Read directly by the logger. |
| `METEORA_DATA_API_URL`        | `https://dlmm.datapi.meteora.ag`                                   | Base URL for the Meteora Data API used to enrich pool TVL/volume/fees. On failure the engine falls back to GeckoTerminal, then the heuristic (last resort), with a warning.                              |
| `GECKO_TERMINAL_ENABLED`      | `true`                                                             | Master switch for the GeckoTerminal secondary pool-stats source (tried when the Data API is down). Set `false` to skip gecko and fall straight to the heuristic. Pinned `false` in the test fixture so program tests never touch the network. |
| `GECKO_TERMINAL_API_URL`      | `https://api.geckoterminal.com/api/v2`                            | Base URL for the GeckoTerminal public API (keyless, 30 req/min); the `/networks/solana/pools/{address}` path is appended in code. Real volume/TVL; fees = real volume × the pool's binStep-derived base fee (`pool_fee_percentage` is null for CL pools). Requests are paced ≥2.1s apart (28/min, under the 30/min limit); 429s still fail through to heuristic. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `PYTH_API_KEY` (CLI-only)      | `""`                                                               | Optional Hermes API key for the CLI price-repair paths (`prism ledger-repair`, `prism forensics`), sent as an `Authorization: Bearer <key>` header. Empty = public keyless access, which Pyth ends right after 2026-07-31. **Not engine config**: the retired `PYTH_ENABLED` / `PYTH_MAX_STALENESS_MS` / `PYTH_BASE_URL` / `PYTH_API_KEY` config reads were deleted (`docs/config-audit.md`) — no engine code consumed them; those two CLI commands read `PYTH_API_KEY` and `PYTH_BASE_URL` straight from the process environment (`.env` is still loaded into it). |
| `DLMM_CACHE_TTL_MS`           | `1800000` (30 min)                                                 | Per-pool DLMM client cache TTL (ms, 60s–1h). Longer skips `DLMM.create` re-reads (1–2 Solana RPC per pool); lbPair immutable fields make extension low-risk. Paper-first via env. |
| `ENTRY_STRATEGY_TYPE`         | `spot`                                                             | DLMM deposit distribution for new positions: `spot` \| `curve` \| `bidask` \| `auto` (auto picks per pool from volatility/trend; see Entry strategy shapes). |
| `LAUNCH_ENTRY_STRATEGY_TYPE`  | follows `ENTRY_STRATEGY_TYPE`                                      | Deposit distribution for launch-lane (runner/launch-radar) entries only, same enum. Unset = global shape. Lets one process run e.g. normal=`curve` + launch=`spot`. ENTER events record `strategyId` (lane) + resolved `strategySpec` per position. |
| `ENTRY_RANGE_HALF_WIDTH_BINS` | `0`                                                                | Static baseline range half-width (bins each side) for entries/rebalances. `0` = binStep-tiered default (25/20/15). Bounded by `MAX_REBALANCE_RANGE_BINS`; see Volatility-adaptive range width. |
| `VOLATILITY_ADAPTIVE_RANGES`  | `true`                                                             | Scale the range half-width by measured realized volatility (high vol → wider, calm → narrower); on by default, set `false` for static widths. Cold start falls back to the baseline; see Volatility-adaptive range width. |
| `MIN_RANGE_HALF_WIDTH_PCT`    | `5`                                                                | Price-coverage floor for the range half-width (percent each side). The binStep-tier baseline (25/20/15) caps fine-binStep pools (SOL/USDC binStep 4) at ~±1-2% price coverage, which cannot hold a 40%+ swing — the pool bleeds unbounded out-of-range IL (honest backtest: SOL/USDC −$1158 net / IL ~$1157 on a fixed 25-bin range). Influenced by each pool's binStep (`(1+binStep/1e4)^bins ≥ 1+pct/100`), so coarse pools are untouched (their baseline already spans 5-13%). Bounded by the `MAX_REBALANCE_RANGE_BINS` half-cap and clamped to [0,50]; set `0` to disable. Geometric total-width gate: when the Meteora 70-bin single-position cap (half-width 34) truncates the requested coverage on a fine-binStep pool, ENTER/REBALANCE is skipped with an audited `[range-width]` reason instead of entering an ultra-tight range. The robust, model-independent win is the IL collapse to ~$40; the fee upside is bounded by a concentration-aware dilution (a range k× wider captures ~1/k of active-bin fees — the optimistic width-independent fee model overstates it ~5×). |
| `REALIZED_PNL_HALT_ENABLED`   | `false`                                                            | Rolling realized-PnL loss halt master switch. When on, the engine sums the trailing realized PnL over the last `REALIZED_PNL_HALT_WINDOW` closed positions once per cycle; if it nets below `REALIZED_PNL_HALT_THRESHOLD_USD`, every new-capital ENTER across ALL lanes is rejected at the risk gate (`[rolling-pnl-halt]`) until the strategy nets back above the threshold. EXIT/REBALANCE stay free (capital protection + position management never blocked). The anti-bleed breaker for high-frequency churn lanes whose swap/spread cost + IL exceeds fee capture (live forensics: 50% win rate at −2.7% ROI on a pool churned hundreds of times/day). Recomputed each cycle from the DB; auto-lifts on recovery. Fail-open: empty/absent realized history never halts. Operator override: `prism resume --pnl-halt` records a baseline timestamp — closes at/before it are excluded from the window (post-override closes only), breaking the 0-open-positions deadlock where paused entries can never net the window back up; only fresh post-override losses re-arm the halt. |
| `REALIZED_PNL_HALT_WINDOW`    | `100`                                                              | Number of most-recent closed positions whose realized PnL is summed for the rolling halt (min 1). |
| `REALIZED_PNL_HALT_THRESHOLD_USD` | `-20`                                                          | USD threshold below which the rolling realized-PnL sum trips the halt.   |
| `REALIZED_PNL_HALT_SOL_THRESHOLD` | `0`                                                            | SOL-denominated halt threshold (AX-R). `0` = disabled (USD halt above). When `< 0`, the rolling halt sums SOL-denominated realized PnL (`realized_pnl_sol`, proceeds converted at the exit SOL price minus basis at the entry SOL price) over the same window and trips below this SOL value — SOL price moves between entry and exit never trip or clear a SOL halt. Closes without a SOL figure (legacy/pre-AX-R rows) are filtered, never zeroed; an empty SOL-known window never halts. |
| `SOL_DAILY_DRAWDOWN_TELEMETRY_ENABLED` | `true`                                                     | SOL-denominated daily-drawdown telemetry (observability only, never blocks): seeds/persists the SOL day baseline (`equitySol` = measured USD equity / live SOL price at seed, minus today's SOL realized sum) and computes daily SOL drawdown beside the USD gate. Unknown live SOL price → SOL figures unknown (null), USD untouched; the a static config price is never used for conversion. |
| `SOL_DAILY_DRAWDOWN_ENABLED` | `false`                                                            | SOL daily-drawdown gate enforcement (opt-in). When on (with a positive `MAX_SOL_DAILY_DRAWDOWN_PCT`), a known SOL drawdown at/above the threshold arms the same `daily_drawdown` safety pause as the USD gate (additive union; EXIT stays free; auto-resolution requires both denominations clear). Disabled/unknown/zero-threshold never arms. Live enablement needs operator approval + paper telemetry calibration. |
| `MAX_SOL_DAILY_DRAWDOWN_PCT` | `0`                                                              | SOL daily-drawdown threshold percent (0–100, 0 = gate off). Inert unless `SOL_DAILY_DRAWDOWN_ENABLED=true`. Calibrate from telemetry before enabling; candidate starting points are documented in the plan (paper trial 8, live candidate 10 — not defaults). |
| `SOL_BID_RESEARCH_ENABLED` | `false` | Paper-only SOL deep-bid research lane master switch. **Config load dies when enabled with `PAPER_TRADING=false`**; when active only SOL-quoted launch/runner entries open positions, the normal lane is blocked, and the lane's configured geometry replaces the generic dip band. Enable only in your own local paper profile; implementation in `engine/sol-bid-research.ts`. |
| `SOL_BID_RESEARCH_DEPTH_PCT` | `0.71` | Lower-edge price drop from the active bin for the deep flat SOL bid band (fraction, bounded 0.05–0.95). Band sits wholly below market (upper offset −1); infeasible widths are rejected with an audited `[sol-bid-range]` reason instead of silently shrinking. The shallow A/B profile pins `0.30` (article wide one-sided Spot shallow bucket) so only depth differs from the deep profile. |
| `SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT` | `0.03` | Modeled Jupiter exit shortfall applied ONLY to the acquired token-X leg at paper close (fraction, bounded 0–0.5) — a single-sided SOL bid needs no entry swap and mostly-unfilled quote bids pay no swap cost. Tx/harvest/fee-conversion cost still applies. |
| `SUPPORT_RANGE_ENABLED` | `false` | Paper-only opt-in support-anchored asymmetric normal-lane range mode (default OFF). **Config load dies when enabled with `PAPER_TRADING=false`**. When active, normal-lane ENTERs derive the lower bound from the nearest credible support else the configured default lower band, widen to the extended band on extreme TA peaks / far-below support, keep a modest upper band, clamp to venue width caps, target a 50:50 quote/base entry split, and stamp support-invalidation/timebox metadata. Enable only in your own local paper profile; implementation in `engine/support-range.ts`. |
| `SUPPORT_RANGE_DEFAULT_LOWER_PCT` | `0.5` | Default lower band as a fraction below the active bin (bounded 0.05–0.95), used when support is unknown/broken or as the base before widening. |
| `SUPPORT_RANGE_EXTENDED_LOWER_PCT` | `0.7` | Widened lower band (bounded 0.05–0.95, never below the default) applied when TA signals an extreme peak/extreme rally or support sits farther below than the default band (capped at this fraction). |
| `SUPPORT_RANGE_UPPER_PCT` | `0.05` | Modest upper band above the active bin (bounded 0–0.5); bin-aligned with at least a 2-bin active-bin margin for the SDK two-sided guard. |
| `SUPPORT_RANGE_ATH_EXTREME_PROXIMITY` | `0.95` | ATH proximity (`currentPrice/ATH`, bounded 0.5–1) at/above which a known TA signal counts as an extreme-rally peak for widening. Unknown ATH/TA never widens. |
| `SUPPORT_RANGE_INVALIDATION_STOP_PCT` | `0.08` | Support-invalidation EXIT when price falls this fraction below the entry-anchored support level (bounded 0–0.5; `0` disables the invalidation leg). Only fires for parsed support-range metadata. |
| `SUPPORT_RANGE_MAX_HOLD_MS` | `0` | Timebox (ms, bounded 0–30 days; `0` disables) for support-range positions in paper A/B — deterministic `[support-range-timebox]` EXIT once age reaches the window. |
| `HEDGE_SHADOW_ENABLED` | `false` | Paper-only master switch for the Shadow Hedge & Net-After-Hedge Attribution overlay (`engine/hedge-model.ts`, default OFF). **Config load dies when enabled with `PAPER_TRADING=false`**. Simulates a short sized to the actual token-X quantity held by each paper LP position, accrues funding drag and rebalance costs, persists shadow state in metadata `hedge_shadow:<positionId>`, and stamps EXIT metadata with `lpPnlUsd`, `hedgePnlUsd`, `fundingNetUsd`, `hedgeCostsUsd`, `hedgedNetPnlUsd` and `hedgeOrderCount` while leaving the unhedged `realized_pnl_usd` baseline untouched. Never places perp orders or signs. |
| `HEDGE_SHADOW_RATIO` | `1` | Fraction of the LP's actual token-X quantity to short (bounded [0, 1], default 1.0 = full delta; 0 = flat). Quantity-based, not USD notional — an unfilled single-sided Y bid holds 0 token X and therefore shorts 0. |
| `HEDGE_SHADOW_REBALANCE_BAND_PCT` | `0.1` | Relative quantity-drift band (bounded 0.001–1, default 10%) that triggers a simulated hedge rebalance. Trades also require traded notional ≥ `HEDGE_SHADOW_MIN_NOTIONAL_USD` (closing to 0 bypasses the floor). |
| `HEDGE_SHADOW_FUNDING_APR_PCT` | `-10` | Funding APR percent for the simulated short (bounded −1000..1000). Negative = conservative drag paid by the short; positive carry is only used when explicitly configured/measured. |
| `HEDGE_SHADOW_FEE_BPS` | `4` | Simulated fee per hedge order in basis points on traded notional (bounded 0–1000). |
| `HEDGE_SHADOW_SLIPPAGE_BPS` | `5` | Simulated slippage per hedge order in basis points on traded notional (bounded 0–1000). |
| `HEDGE_SHADOW_MIN_NOTIONAL_USD` | `5` | Minimum traded notional (USD) for a non-closing simulated hedge rebalance; closing to 0 is always allowed. |
| `HEDGE_SHADOW_ALLOWLIST_MINTS` | `""` (empty) | Explicit comma-separated token-X mint allowlist. Empty = NOTHING is hedgeable (fail-closed; unhedgeable mints are skipped with a one-time audit note). Validate entries as Solana public keys at config load. |
| `POOL_PNL_KILL_SWITCH_ENABLED` | `false`                                                            | Pool-local anti-bleed breaker. When enabled, the latest N known realized closes for each pool netting below the threshold arm that pool's persisted ENTER cooldown; EXIT/REBALANCE remain free. |
| `POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS` | `10`                                                    | Minimum known realized closes for one pool before its local PnL kill switch can trip. |
| `POOL_PNL_KILL_SWITCH_THRESHOLD_USD` | `-15`                                                        | Trailing per-pool realized-PnL threshold; a sum strictly below it trips the local cooldown. |
| `POOL_PNL_KILL_SWITCH_COOLDOWN_MS` | `172800000` (48h)                                           | Duration of the pool-local ENTER cooldown after a confirmed trailing-PnL breach. |
| `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` | `2`                                                          | AX-X per-pool consecutive-loss breaker (armed by default at 2; `0` = off; independent of `POOL_PNL_KILL_SWITCH_ENABLED`). After this many consecutive PRICED losing closes on one pool (NULL realized excluded, a priced win/flat resets the streak) the same persisted pool ENTER cooldown arms. Catches per-pool re-entry churn the trailing-sum window averages away (0.58-PF sub-$10 repeat losers). |
| `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS` | `POOL_PNL_KILL_SWITCH_COOLDOWN_MS` (48h)               | Cooldown duration for a consecutive-loss trip; defaults to the resolved trailing-sum cooldown unless overridden. |
| `POOL_LOSS_MEMORY_GATE_ENABLED` | `false` (off)                                                  | PRIS-18 ledger gate: refuse an ENTER on a pool that has ANY prior PRICED losing close (`realized_pnl_usd < 0`; NULL realized never counts), persisting past the existing 48h cooldown. Writes an audited `[pool-loss-memory]` ENTER row citing the prior loss position id; fails open on a DB read error. Default off — no live behavior change until enabled. |
| `ENTRY_UTC_SESSION_GATE_ENABLED` | `false` (off)                                                 | PRIS-18 ledger gate: refuse new ENTERs opened inside the configured UTC hour window. Writes an audited `[utc-session-gate]` ENTER row naming the window and pool so blocked counts are queryable. Default off. |
| `ENTRY_UTC_SESSION_START_HOUR` | `0`                                                              | UTC session gate window start hour (0–23). With `ENTRY_UTC_SESSION_END_HOUR=8` the window is 00:00–08:00 UTC; start > end wraps midnight, start == end blocks nothing. |
| `ENTRY_UTC_SESSION_END_HOUR`   | `8`                                                              | UTC session gate window end hour (0–24, 24 runs to midnight). |
| `EXIT_LOSS_CAP_ORDER_GUARD_ENABLED` | `false` (off)                                            | PRIS-18 ledger guard: when a position breaches the position-loss cap, the cap branch fires before the drift-volatility branch (Phase 2), logging `[loss-cap-order]`. Exit settlement always logs `[exit-quote-vs-mark]` (mark at decision vs realized exit proceeds) for overshoot measurement. Default off. |
| `FARM_REWARDS_ENABLED`        | `true`                                                             | Master switch for periodic LM farm reward claims (live only). Scoring stays farm-aware regardless. See Farm rewards. Reward claims are additionally gated on a pending-reward USD floor above reward ATA rent + tx fee. |
| `ATA_RENT_RECLAIM_ENABLED`    | `true`                                                             | Live-only periodic + post-settlement sweep that closes empty SPL / Token-2022 ATAs and reclaims their rent (no-op in paper mode; never booked into trading PnL/loss halts; dedicated `rent_reclaim` audit/log events). Strictly excludes SOL unless explicit unwrap, stablecoins, mints in open/pending-close positions or active settlements/entries, and non-zero balances; batches 8–12 per tx within the 1232-byte limit and re-checks zero balance on-chain before sending. Manual: `prism reclaim-rent [--dry-run] [--include-wsol] [--batch <n>] [--json]`. |
| `RECONCILE_ADOPT_EXTERNAL_POSITIONS` | `true`                                                      | Adopt wallet positions opened outside Prism (manual UI trades) into tracking during reconcile on ANY pool, not only scan-set pools. `false` restores scan-only adoption: unwatched external positions are skipped with a one-time warning per position. Paper mode never adopts, on any pool. |
| `TX_HISTORY_RECONCILE_ENABLED` | `false`                                                     | Master switch for the TX-history backfill sweep (live only, never paper): recover DLMM positions that opened AND closed between reconciles as closed rows with NULL realized PnL (token-delta atomics + signatures in event metadata; no fabricated historical prices). Works keyless over standard JSON-RPC (multi-RPC pool failover over the dedicated `TX_HISTORY_RPC_URL` + `TX_HISTORY_RPC_FALLBACK_URL` pool, defaulting to `SOLANA_RPC_URL` + `SOLANA_RPC_FALLBACK_URL`; candidate detection by DLMM instruction decode, token deltas from `getTransaction` pre/post balances) — a configured Helius host + key only adds the optional enhanced path, with automatic fallback to the keyless scan when enhanced is absent or fails. Requests are paced pool-wide by `TX_HISTORY_RPC_MIN_INTERVAL_MS`. Free public RPC endpoints carry rate limits and no SLA (the two Solana Labs hostnames share one quota); expect sweeps to slow or fail open — never corrupt the watermark — under public-endpoint pressure. Forked beside reconcile on its interval; failures are fail-open with the watermark retained. |
| `TX_HISTORY_LOOKBACK_DAYS` | `30`                                                        | Backfill lookback window (days, 1–365): signatures older than this stop the paging for a sweep. |
| `TX_HISTORY_INTERVAL_MS` | `3600000`                                                   | Minimum interval between backfill sweeps (ms, 60000–86400000). The sweep is fire-and-forget and never blocks the scan cycle. |
| `TX_HISTORY_MAX_SIGS_PER_SWEEP` | `5000`                                                      | Signature chunk cap per sweep (100–50000). When more signatures exist since the watermark, the sweep processes the OLDEST contiguous chunk first and advances the watermark to that chunk's newest signature (carrying still-open positions across chunks) so multi-sweep runs converge without dropping the gap or replaying the newest chunk forever. |
| `TX_HISTORY_RPC_URL` | `SOLANA_RPC_URL`                                            | Optional dedicated TX-history RPC endpoint(s), comma-separated. Kept separate from the adapter pool so the keyless history sweep (`getSignaturesForAddress`/`getTransaction`) can run on public nodes (e.g. `https://solana-rpc.publicnode.com,https://solana.api.pocket.network`) that lack support for the programId-filtered `getTokenAccountsByOwner` wallet-holding reads require. Empty/unset falls back to `SOLANA_RPC_URL`; comma-separated entries are trimmed, normalized, and deduped via `parseRpcPoolUrls`. |
| `TX_HISTORY_RPC_FALLBACK_URL` | `SOLANA_RPC_FALLBACK_URL` (only when `TX_HISTORY_RPC_URL` is unset) | Optional dedicated TX-history fallback endpoint(s), comma-separated. Empty/unset inherits `SOLANA_RPC_FALLBACK_URL` only when `TX_HISTORY_RPC_URL` is also unset; an explicitly configured TX-history primary with no fallback stays primary-only (never silently inherits the paid adapter fallback). 401/402/403 rotate with a long quarantine. Deduped with the primary so spelling/provider variants of one quota collapse. |
| `TX_HISTORY_RPC_MIN_INTERVAL_MS` | `250`                                                       | Minimum interval between TX-history JSON-RPC requests (ms, 0–10000; `0` disables). Pool-wide start-to-start pacing in the TX-history chain — retries and endpoint rotation also respect it — so a keyless sweep cannot burst a public endpoint or compete with adapter wallet reads. Does not change adapter pacing (`RPC_MIN_INTERVAL_MS`). |
| `AGENT_HTTP_PORT`             | `0`                                                                | Read-only local HTTP status port (GET-only: `/health` `/status` `/positions` `/decisions` `/config` `/agent-policy`; `0` = disabled). Writes go through the `prism propose` / `prism mcp` DB queue, never HTTP. |
| `COPY_SIGNALS_ENABLED`        | `false`                                                            | Consume the copy-trading signal feed (advisory confidence boost, capped).                                          |
| `COPY_SIGNALS_ENDPOINT`       | `""`                                                               | Feed URL served by `prism copy-feed` (e.g. `http://127.0.0.1:18793/signals`).                                       |
| `COPY_SIGNALS_TOKEN`          | `""`                                                               | Bearer token. Must equal the `COPY_SIGNALS_TOKEN` of `prism copy-feed`, which requires it on every request (GET and POST). The engine sends `Authorization: Bearer <token>` when non-empty — but only over HTTPS or to a loopback HTTP endpoint (never cleartext to a remote host). If empty, the engine sends no header and a `prism copy-feed` server rejects the request with 401 (fail-open: no boost). |
| `COPY_SIGNAL_WALLETS`         | `""`                                                               | Comma-separated wallet allowlist whose signals count.                                                              |
| `COPY_SIGNALS_V2_PUBKEYS`     | `""`                                                               | Pinned Ed25519 creator/feed public keys for live copy-signal v2 verification (comma-separated; SPKI PEM with literal `\n` escapes, raw 32-byte hex/base64, or base64 SPKI DER; any-of match). Env/`.env`-only trust anchor: redacted in config output, never accepted from `config.toml`, the DB sidecar, or config packs. Empty = every v2 envelope rejected fail-closed (cap zero) with a warning, never silently trusted. |
| `COPY_SIGNALS_V2_FEED_ID`     | `""`                                                               | Required copy-signal v2 `feedId` binding for the live consumer: envelopes signed for any other feed are rejected without advancing the replay guard. Env/`.env`-only trust anchor (redacted; never pack/TOML/DB). Empty = v2 rejected fail-closed. Both v2 keys must be set together. |
| `BLIZZ_API_KEY`               | `""`                                                               | Blizz API key (`sk_…`, `wallets:read` scope) for the opt-in wallet-quality overlay. Env/`.env`-only secret: redacted in config output, never accepted from `config.toml`/profiles/DB (secret-classified by the `_KEY` suffix). Sent only over HTTPS or loopback HTTP. Empty = overlay inert (fail-open). |
| `BLIZZ_API_URL`               | `https://blizz.id/api/v1`                                          | Blizz API base URL for the wallet-quality overlay. Env-only (`_URL` keys are env-only: refused from `config.toml`/profiles/DB). Trailing slashes are normalized. A remote cleartext-HTTP URL omits the key and the overlay stays inert; loopback HTTP is allowed for local stubs. |
| `BLIZZ_WALLET_ASSESS_ENABLED` | `false`                                                            | Opt-in Blizz wallet-quality overlay on the copy-signal confidence boost. When on (and a key is set), a known Blizz `do_not_copy` verdict removes that allowlisted wallet from the bounded ≤0.05 boost only. Advisory/fail-open: `watch`/`no_data`/unknown/fetch failures change nothing; local EXIT, sizing, and the v2 cap clamp are unaffected. See `docs/blizz-wallet-data.md`. |
| `BLIZZ_WALLET_ASSESS_PERIOD_DAYS` | `14`                                                           | Blizz assessment lookback window in days: `7`, `14`, or `30` (invalid values fall back to `14`). Public wallet addresses are sent to `blizz.id` when the overlay fetches. |
| `AGENT_PROPOSAL_MODE`         | `autonomous`                                                       | External-harness proposal mode: `autonomous` (stored, never applied) \| `supervised` (`ENTER`/`REBALANCE` need a human-approved queued proposal via `prism approve`; deterministic `EXIT` free). Legacy `veto`/`suggest`/`full` fail config load with `ConfigError` (removed in v0.8.0; use `prism config migrate`); other unrecognized values warn and fall back to `autonomous`. See Agent runtime overlay. |
| `AGENT_PROPOSAL_MAX_QUEUE_SIZE` | `50`                                                             | Max non-expired pending/approved proposals retained in the DB queue (enqueue beyond it is rejected `queue_full`). |
| `AGENT_PROPOSAL_STALE_MS`     | `1800000`                                                          | How long a proposal stays valid for approval/application (30 min default — a human approval loop needs longer than the old sync advisor's 5 min; stale approvals are refused at the `prism approve` boundary). |
| `AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT` | `0.4`                                                      | Max position size as a fraction of portfolio a proposal may request (further capped by per-pool allocation). |
| `AGENT_PROPOSAL_MIN_CONFIDENCE` | `0.65`                                                           | Minimum confidence for an agent proposal (preserve/defensive-downgrade waivers apply on apply). |
| `AGENT_INSTANCE_ID`           | `primary`                                                          | Autonomous-mode instance id (must not be blank); scopes autonomous identities, not harness control. |
| `SYSTEMONE_ENABLED`           | `false`                                                            | System One shadow consult. Shadow/advisory only — never drives `ENTER`/`EXIT`. Multi-provider: `cloudflare-workers-ai` (Clef-2 default, needs `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`), `gemini-decisions` (needs `GEMINI_API_KEY`), `opencode-go` (Gemini Decision 2 via OpenCode Go subscription System One endpoint, needs `OPENCODE_API_KEY`, optional `OPENCODE_ORG_ID`), or `systemone-compat` (TypeSafe/OpenRouter/Ollama/OpenAI-compatible, needs `SYSTEMONE_BASE_URL` + `SYSTEMONE_API_KEY` unless local). No network requests when disabled or unready; a keyless local target is ready and may fetch the models.dev catalog on a cold cache (disable with `SYSTEMONE_MODELS_DEV_ENABLED=false`). |
| `SYSTEMONE_PROVIDER`          | `cloudflare-workers-ai`                                            | System One provider protocol: `cloudflare-workers-ai` \| `gemini-decisions` \| `opencode-go` \| `systemone-compat` (aliases: cloudflare, gemini, opencode, opencode-subs, openrouter, ollama, typesafe). |
| `SYSTEMONE_MODEL`             | provider default (`clef-2` / `gemini-decision-2` / `jev-1.14`)      | Model id (built-in capabilities cover clef-2/flash/omni, gemini-decision-1/2, gpt-6-luna, glide-1.3, subq-snap-1.3, drex-max-v2, perplexity-decider-1.3, nemotron-3.5-decision, jev-1.14). |
| `SYSTEMONE_BASE_URL`          | provider default                                                   | Optional endpoint override. Gemini accepts a base URL (it appends `/v1beta/decisions`). `opencode-go` defaults to `https://opencode.ai/inference/go/systemone/v1` and appends `/systemone` unless the URL already ends in `/systemone`. `systemone-compat` requires a FULL endpoint URL: either a Decisions endpoint (the contract body is POSTed to that exact path) or a URL ending in `/chat/completions` (the chat body is used). A bare `/api/v1` base URL is not expanded. |
| `SYSTEMONE_API_KEY`           | `""`                                                               | Generic System One API key for `systemone-compat` (TypeSafe/OpenRouter) and Gemini/OpenCode Go fallback; redacted from logs. Local Ollama needs none. |
| `GEMINI_API_KEY`              | `""`                                                               | Gemini API key for the `gemini-decisions` provider; redacted from logs. |
| `OPENCODE_API_KEY`            | `""`                                                               | OpenCode Go subscription key (e.g. `oc_sk_...`) for the `opencode-go` decision provider (Gemini Decision 2 / other OpenCode Go System One models); redacted from logs. |
| `OPENCODE_ORG_ID`             | `""`                                                               | Optional OpenCode Go organization id sent as `x-opencode-org-id` for subscription attribution; not required for authentication. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `SYSTEMONE_TIMEOUT_MS`        | `10000`                                                            | Per-attempt System One timeout (ms, 1000–60000). |
| `SYSTEMONE_CACHE_TTL_MS`      | `2700000` (45 min)                                                 | Verdict cache TTL — the model's effective cadence, decoupled from the scan loop. Lower = higher cadence/cost; never changes authority. |
| `SYSTEMONE_SHARED_CACHE_PATH` | `""`                                                               | Optional local shared verdict cache file across Prism profiles on the same host (e.g. `/root/.cache/prism/systemone-verdict-cache.json`; empty = disabled). Atomic write, mode `0600`, bounded 512 entries, TTL-filtered, fail-open on IO/parse errors; zero network calls. |
| `SYSTEMONE_STRESS_HALVE_ENABLED` | `false`                                                          | Paper-only soft gate: halve an in-slot normal-lane `ENTER` when regime-stress ≥ threshold. Applies only to the normal-lane in-slot sizing path — never runner/launch, hot-window or other lanes; never vetoes, fail-open; warns and is ignored outside `PAPER_TRADING=true`. |
| `SYSTEMONE_STRESS_HALVE_THRESHOLD` | `0.35`                                                         | Regime-stress threshold for the paper halve (A-tune→B-validate). |
| `SYSTEMONE_MODELS_DEV_ENABLED` | `true`                                                            | Lazy `models.dev` capability overlay (24h on-disk cache; fetched only when enabled AND a provider is ready — keyless local providers such as Ollama count, so a cold cache can contact `models.dev` without any API key; set `false` to disable the lookup; fail-open). |
| `SYSTEMONE_MAX_QUESTIONS_PER_CALL` | `0`                                                           | Operator override for max questions per provider call (0 = model profile cap: 64 Clef-2, 1000 Gemini Decision 2 etc.). |
| `SYSTEMONE_MAX_CONTEXT_TOKENS` | `0`                                                               | Operator override for context-window token budget (0 = model profile cap). |
| `SYSTEMONE_MAX_CALLS_PER_HOUR` | `120`                                                             | Rolling hourly call cap; over-limit calls fail open with `budget` and make no network request. |
| `SYSTEMONE_DAILY_BUDGET_USD`  | `5`                                                                | Daily estimated USD spend cap (0 = unlimited; unpriced remote models require a catalog price unless this cap is explicitly 0). |
| `CLOUDFLARE_ACCOUNT_ID`       | `""`                                                               | Cloudflare account id for the Workers AI System One endpoint. Empty = System One skipped. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `CLOUDFLARE_API_TOKEN`        | `""`                                                               | Cloudflare API token (Workers AI). Empty = System One skipped. |

> **Provider/model runtime switch.** Breaker cooldown/streak, pacing, the rolling-hour call cap and persisted breaker state are keyed per `provider:model`, so hot-switching `SYSTEMONE_PROVIDER`/`SYSTEMONE_MODEL` (e.g. Clef-2 → OpenCode Go Gemini) never inherits the previous provider's breaker; hydration re-runs for the new bucket. Daily USD spend stays shared across providers. Local breaker/budget/limit refusals are counted per provider/model/day (persisted in metadata) and shown as `localSkipsToday` by `prism status`. OpenCode Go is a subscription: no fictitious pre-call list price is charged — the provider-reported `usage.opencode.list_cost`/`cost` is accounted after the response, and unpriced Go models are not blocked as unpriced remotes. One transient transport retry (never on 429/invalid); 429s log status + capped Retry-After + sanitized body class for outage triage. Batch answers are isolated per pool: one malformed pool verdict no longer discards valid siblings or trips the breaker unless every pool in the chunk is invalid. The shared verdict cache writes once per batch flush, caps entries per provider:model prefix (256 of 512), and tags the writer instance.

| `AUTO_UPDATE`                 | `true`                                                             | Check for releases periodically.                                                                                   |
| `UPDATE_CHANNEL`              | `stable`                                                           | `stable`, `beta`, `dev` or `canary`.                                                                               |
| `PRISM_CONFIG_DIR`            | `~/.config/prism`                                                  | Override the shared credentials and config directory. Explicitly exporting it (and `PRISM_DATA_DIR`) wins over the source-checkout `.env` pin — this is the multi-profile isolation lever (see below). |
| `PRISM_DATA_DIR`            | `~/.local/share/prism`                                             | Override the data directory (DB + logs). Pair with `PRISM_CONFIG_DIR` per profile.                                  |
| `PRISM_FEEDBACK_OPT_OUT`      | `false`                                                            | Disable automatic feedback.                                                                                        |
| `ALERTS_ENABLED`              | `true`                                                             | Master switch for proactive Telegram alerts (engine-side). Delivery still requires registration + Telegram link.   |
| `ALERT_COOLDOWN_MINUTES`      | `120`                                                              | Per-rule (alert type + pool) cooldown between pushed alerts. Persisted in SQLite metadata.                         |
| `ALERT_FEE_MILESTONE_USD`     | `10`                                                               | USD step between cumulative-fee milestone alerts.                                                                  |

| `FALLEN_ANGEL_ENABLED` | `false` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_INVALIDATION_STOP_PCT` | `0.25` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_MAX_DRAWDOWN_PCT` | `0.95` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_MAX_POSITIONS` | `2` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_MAX_RUGCHECK_SCORE` | `60` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_MAX_TOP10_HOLDER_PCT` | `0.5` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_MIN_DRAWDOWN_PCT` | `0.6` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_MIN_HOLDERS` | `300` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_MIN_TVL_USD` | `50000` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_TP_FRACTIONS` | `"0.4,0.3,0.3"` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_TP_RUNGS` | `"0.15,0.30,0.50"` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_VOL_BASELINE_MAX` | `0.35` | See `engine/config-service.ts` |
| `FALLEN_ANGEL_VOL_BASELINE_MIN` | `0.02` | See `engine/config-service.ts` |
| `HOT_WINDOW_DAILY_LOSS_HALT_USD` | `3` | See `engine/config-service.ts` |
| `HOT_WINDOW_ENABLED` | `false` | See `engine/config-service.ts` |
| `HOT_WINDOW_ENTRY_SIZE_USD` | `30` | See `engine/config-service.ts` |
| `HOT_WINDOW_HOLD_MAX_MS` | `1800000` | See `engine/config-service.ts` |
| `HOT_WINDOW_MAX_OPEN` | `2` | See `engine/config-service.ts` |
| `HOT_WINDOW_MAX_POOL_TVL_USD` | `25000` | See `engine/config-service.ts` |
| `HOT_WINDOW_MAX_SHARE_PCT` | `0.05` | See `engine/config-service.ts` |
| `HOT_WINDOW_MAX_TRIPS_PER_DAY` | `30` | See `engine/config-service.ts` |
| `HOT_WINDOW_MIN_POOL_TVL_USD` | `500` | See `engine/config-service.ts` |
| `HOT_WINDOW_MIN_SHARE_PCT` | `0.005` | See `engine/config-service.ts` |
| `HOT_WINDOW_PRINTING_RATIO_1H` | `1` | See `engine/config-service.ts` |
| `HOT_WINDOW_REENTRY_BLOCK_MS` | `3600000` | Hot re-entry block after a losing hot close on the same pool (actualized realized counts; 0 disables). |
| `HOT_WINDOW_ENTRY_STRATEGY_TYPE` | `spot` | Deposit shape for hot-window entries (`spot` \| `curve` \| `bidask`). |
| `HOT_WINDOW_MIN_VOLUME_1M_USD` | `0` | Absolute 1m traded-volume floor for the short-window hot trigger (USD; 0 disables; used with the 5m floor). |
| `HOT_WINDOW_MIN_VOLUME_5M_USD` | `0` | Absolute 5m traded-volume floor for the short-window hot trigger (USD; 0 disables). |
| `BIDASK_FLIP_ENABLED` | `false` | Bid-ask flip-up lane: on an OOR-below bid-ask position, withdraw the token bag and re-list bid-ask asks above market. |
| `BIDASK_FLIP_HALF_WIDTH_BINS` | `0` | Override half-width (bins) for the flip range; 0 uses the resolved range half-width. |
| `BIDASK_FLIP_GAP_BINS` | `1` | Bins cleared above the active bin for the flip ask ladder. |
| `BIDASK_FLIP_MIN_FEE_DENSITY` | `0` | Minimum measured fee density per day (fees24h/tvl) required to flip; 0 disables. |
| `BIDASK_FLIP_MAX_DRAWDOWN_24H_PCT` | `0.25` | Block flips when known ~24h price change is at/below −this fraction; 0 disables. |
| `BIDASK_FLIP_COOLDOWN_MS` | `1800000` | Minimum time between flips on a position (ms). |
| `BONUS_STAGE_ENABLED` | `false` | Bonus-stage lane: hold the token side on an OOR-below bid-ask position touching supertrend/support (time-boxed + invalidation stop). |
| `BONUS_STAGE_MAX_HOLD_MS` | `14400000` | Maximum bonus-stage hold from first trigger (ms). |
| `BONUS_STAGE_INVALIDATION_STOP_PCT` | `0.08` | Invalidate the bonus stage when price falls this fraction below support. |
| `BONUS_STAGE_SUPPORT_TOLERANCE_PCT` | `0.02` | Relative tolerance around supertrend/support considered touching. |
| `TP_REARM_ENABLED` | `false` | TP re-arm: a take-profit exit skips the pool cooldown and arms a below-market single-sided quote bid ladder for the next ENTER. |
| `TP_REARM_WINDOW_MS` | `3600000` | How long a TP re-arm stamp stays valid (ms). |
| `TP_REARM_DIP_PCT` | `0.03` | Below-market dip fraction for the re-arm range. |
| `LAUNCH_EXECUTION_ENABLED` | `false` | See `engine/config-service.ts` |
| `LAUNCH_EXIT_DRAWDOWN_PCT` | `0.25` | See `engine/config-service.ts` |
| `LAUNCH_MAX_OPEN_POSITIONS` | `3` | See `engine/config-service.ts` |
| `LAUNCH_POSITION_MAX_SIZE_USD` | `100` | See `engine/config-service.ts` |
| `LAUNCH_POSITION_MAX_SIZE_PCT` | `0` | The launch lane's per-position ceiling as a fraction of equity: effective cap is `min(LAUNCH_POSITION_MAX_SIZE_USD, equity × pct)`, never above the ticket ceiling, and it also caps a scale-in top-up. `0` keeps the static dollar cap. |
| `LAUNCH_RUNNER_DIP_PCT` | `0.12` | See `engine/config-service.ts` |
| `LAUNCH_RUNNER_DRAWDOWN_PCT` | `0.25` | See `engine/config-service.ts` |
| `LAUNCH_RUNNER_HALF_WIDTH_BINS` | `5` | See `engine/config-service.ts` |
| `LAUNCH_RUNNER_MODE_ENABLED` | `false` | See `engine/config-service.ts` |
| `LAUNCH_RUNNER_SCALE_IN_ENABLED` | `true` | See `engine/config-service.ts` |
| `LAUNCH_WINNER_SCALE_IN_ENABLED` | `false` | Winner scale-in (AX-X): when a launch/runner position's price rises a full scale-in step above its anchor WITH positive equity, add capital into strength (band re-centers at market, no dip offset) instead of only buying dips. Shares the dip scale-in step/size/max-steps knobs and step counter. Off by default; enable on paper profiles first. |
| `LAUNCH_RUNNER_SCALE_IN_MAX_STEPS` | `3` | See `engine/config-service.ts` |
| `LAUNCH_RUNNER_SCALE_IN_SIZE_PCT` | `0.25` | See `engine/config-service.ts` |
| `LAUNCH_RUNNER_SCALE_IN_STEP_PCT` | `0.05` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_ENABLED` | `false` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_MAX_AGE_HOURS` | `24` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_MAX_BIN_STEP` | `200` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_MAX_TVL_USD` | `1000000` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_MIN_BASE_FEE_PCT` | `1` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_MIN_BIN_STEP` | `50` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_MIN_TVL_USD` | `5000` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_MIN_VOLUME_1H_USD` | `5000` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_REFRESH_INTERVAL_MS` | `120000` | See `engine/config-service.ts` |
| `LAUNCH_SCAN_TOP_K` | `30` | See `engine/config-service.ts` |
| `LAUNCH_TIMEBOX_HOURS` | `6` | See `engine/config-service.ts` |
| `LAUNCH_STALE_EXIT_MINUTES` | `20` | Stale out-of-range no-fee launch EXIT: fires when a held launch position has been continuously out of range for at least this many minutes AND fresh datapi-measured 1h fees are at or below the $0.01 dust floor (`[launch-stale-no-fee]`). Unmeasured, non-datapi, stale-snapshot or healthy-fee inputs fail closed; 0 disables; bounded 0..240. Runs after timebox/volume-decay/drawdown/fee-IL so those rules retain precedence. |
| `LAUNCH_VOLUME_DECAY_EXIT_PCT` | `0.1` | See `engine/config-service.ts` |
| `LAUNCH_WASH_FORENSICS_ENABLED` | `false` | See `engine/config-service.ts` |
| `RAYDIUM_RADAR_ENABLED` | `false` | Opt-in read-only Raydium observability radar: periodically fetches top Raydium pools (Raydium API v3 + DexScreener age enrichment) and persists normalized observations in the isolated `raydium_pool_snapshots` table. Never adds Raydium pools to the scan set, risk gates, or execution paths; no Raydium trading exists. |
| `RAYDIUM_RADAR_REFRESH_INTERVAL_MS` | `300000` | How often the read-only Raydium radar refreshes/persists snapshots (min 10000 ms). |
| `RAYDIUM_RADAR_TOP_K` | `20` | Top Raydium pools fetched per read-only radar refresh (1–100). |
| `RAYDIUM_API_URL` | `` | Base-URL override for the Raydium API v3 client (keyless read-only market data); empty = built-in default `https://api-v3.raydium.io`. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `RAYDIUM_PAPER_ENABLED` | `false` | Opt-in paper-only Raydium CLMM simulation lane. Requires `PAPER_TRADING=true`; persists simulated positions only in the isolated `raydium_paper_positions` table and never touches wallets, live execution, Meteora positions, or Meteora paper cash. |
| `RAYDIUM_PAPER_PORTFOLIO_USD` | `1000` | Virtual starting portfolio (USD) for the paper-only Raydium book (min 10). |
| `RAYDIUM_PAPER_ENTRY_SIZE_USD` | `100` | Simulated entry size (USD) per Raydium paper position (min 10). |
| `RAYDIUM_PAPER_MAX_OPEN_POSITIONS` | `3` | Max simultaneous open paper-only Raydium positions (1–20). |
| `RAYDIUM_PAPER_TOP_K` | `20` | Top Raydium pools fetched/considered per paper lane refresh (1–100). |
| `RAYDIUM_PAPER_REFRESH_INTERVAL_MS` | `60000` | Paper lane refresh interval in ms (min 10000). |
| `RAYDIUM_PAPER_MIN_TVL_USD` | `20000` | Paper entry admission floor: minimum pool TVL (USD). |
| `RAYDIUM_PAPER_MIN_FEE_APR_PCT` | `50` | Paper entry admission floor: minimum Raydium 24h fee APR percent. |
| `RAYDIUM_PAPER_MIN_POOL_AGE_HOURS` | `24` | Paper entry admission floor: minimum pool age (hours). |
| `RAYDIUM_PAPER_RANGE_HALF_WIDTH_PCT` | `0.15` | Simulated CLMM price range half-width as a fraction of entry price (0.01–0.99). |
| `RAYDIUM_PAPER_TAKE_PROFIT_PCT` | `0.1` | Paper exit take-profit threshold on equity over deposited basis (fraction). |
| `RAYDIUM_PAPER_STOP_LOSS_PCT` | `0.15` | Paper exit stop-loss threshold on equity under deposited basis (fraction, 0.01–1). |
| `RAYDIUM_PAPER_MAX_HOLD_HOURS` | `12` | Paper timebox exit after this many hours (1–720). |
| `ORCA_API_URL` | `` | Base-URL override for the Orca API v2 client (keyless read-only market data); empty = built-in default `https://api.orca.so`. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `ORCA_PAPER_ENABLED` | `false` | Opt-in paper-only Orca Whirlpool simulation lane. Requires `PAPER_TRADING=true`; persists simulated positions only in the isolated `orca_paper_positions` table and never touches wallets, live execution, Meteora positions, or Meteora paper cash. |
| `ORCA_PAPER_PORTFOLIO_USD` | `1000` | Virtual starting portfolio (USD) for the paper-only Orca book (min 10). |
| `ORCA_PAPER_ENTRY_SIZE_USD` | `100` | Simulated entry size (USD) per Orca paper position (min 10). |
| `ORCA_PAPER_MAX_OPEN_POSITIONS` | `3` | Max simultaneous open paper-only Orca positions (1–20). |
| `ORCA_PAPER_TOP_K` | `20` | Top Orca pools fetched/considered per paper lane refresh (1–100); ignored when `ORCA_PAPER_POOLS` is set. |
| `ORCA_PAPER_REFRESH_INTERVAL_MS` | `60000` | Paper lane refresh interval in ms (min 10000). |
| `ORCA_PAPER_MIN_TVL_USD` | `20000` | Paper entry admission floor: minimum pool TVL (USD). |
| `ORCA_PAPER_MIN_FEE_APR_PCT` | `50` | Paper entry admission floor: minimum Orca 24h fee APR percent. |
| `ORCA_PAPER_MIN_POOL_AGE_HOURS` | `24` | Paper entry admission floor: minimum pool age (hours, DexScreener-enriched; unknown age fails closed). |
| `ORCA_PAPER_RANGE_HALF_WIDTH_PCT` | `0.15` | Simulated Whirlpool price range half-width as a fraction of entry price (0.01–0.99). |
| `ORCA_PAPER_TAKE_PROFIT_PCT` | `0.1` | Paper exit take-profit threshold on equity over deposited basis (fraction). |
| `ORCA_PAPER_STOP_LOSS_PCT` | `0.15` | Paper exit stop-loss threshold on equity under deposited basis (fraction, 0.01–1). |
| `ORCA_PAPER_MAX_HOLD_HOURS` | `12` | Paper timebox exit after this many hours (1–720). |
| `ORCA_PAPER_POOLS` | `` | Optional comma-separated Orca Whirlpool pool addresses to observe (pubkey-validated, fail-closed); empty = top-pools list from the Orca API. |
| `DLMM_PRO_API_URL` | `` | Base-URL override for the keyless read-only Meteora DLMM Pro API client; empty = built-in default `https://dlmm-pro-api.meteora.ag`. No wallet/DB/tx. |
| `DLMM_PRO_PAPER_ENABLED` | `false` | Opt-in paper-only Meteora DLMM Pro simulation lane. Requires `PAPER_TRADING=true`; persists simulated positions only in the isolated `dlmm_pro_paper_positions` table and never touches wallets, live execution, Meteora positions, or Meteora paper cash. |
| `DLMM_PRO_PAPER_PORTFOLIO_USD` | `1000` | Virtual starting portfolio (USD) for the paper-only DLMM Pro book (min 10). |
| `DLMM_PRO_PAPER_ENTRY_SIZE_USD` | `100` | Simulated entry size (USD) per DLMM Pro paper position (min 10). |
| `DLMM_PRO_PAPER_MAX_OPEN_POSITIONS` | `3` | Max simultaneous open paper-only DLMM Pro positions (1–20). |
| `DLMM_PRO_PAPER_TOP_K` | `20` | Top DLMM Pro pools fetched/considered per paper lane refresh (1–100); ignored when `DLMM_PRO_PAPER_POOLS` is set. |
| `DLMM_PRO_PAPER_REFRESH_INTERVAL_MS` | `60000` | Paper lane refresh interval in ms (min 10000). |
| `DLMM_PRO_PAPER_MIN_TVL_USD` | `20000` | Paper entry admission floor: minimum pool TVL (USD). |
| `DLMM_PRO_PAPER_MIN_FEE_APR_PCT` | `50` | Paper entry admission floor: minimum scheduled expected fee APR percent (time-weighted average fee over the hold horizon × real 24h volume / TVL, never a transient cliff print). |
| `DLMM_PRO_PAPER_MIN_POOL_AGE_HOURS` | `24` | Paper entry admission floor: minimum pool age (hours; unknown age fails closed). |
| `DLMM_PRO_PAPER_HOLD_HORIZON_HOURS` | `12` | Expected hold horizon (hours) used to average the scheduled fee curve for admission and accrual (1–720). |
| `DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT` | `0.15` | Simulated DLMM Pro price range half-width as a fraction of entry price (0.01–0.99). |
| `DLMM_PRO_PAPER_TAKE_PROFIT_PCT` | `0.1` | Paper exit take-profit threshold on equity over deposited basis (fraction). |
| `DLMM_PRO_PAPER_STOP_LOSS_PCT` | `0.15` | Paper exit stop-loss threshold on equity under deposited basis (fraction, 0.01–1). |
| `DLMM_PRO_PAPER_MAX_HOLD_HOURS` | `12` | Paper timebox exit after this many hours (1–720). |
| `DLMM_PRO_PAPER_POOLS` | `` | Optional comma-separated Meteora DLMM Pro pool addresses to observe (pubkey-validated, fail-closed); empty = top-pools list from the DLMM Pro API. |
| `RAYDIUM_LIVE_ENABLED` | `false` | Raydium CLMM live-execution seam (adapter not wired into the scan loop; actions additionally require `PAPER_TRADING=false`, a wallet key, and an injected SDK port). Raydium CLMM is `paper-only` in `engine/venues/registry.ts`, so config validation forces this flag off with a warning. Enabling it alone changes nothing — see `docs/raydium-live-clmm.md`. |


### Remaining keys (grouped completeness table)

One row per remaining config-service key; defaults are the code defaults in `engine/config-service.ts` (mechanical extraction, gated by `bun run docs:audit`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_INSTANCE_ID` | `primary` | Autonomous-mode identity scope for harness proposals. |
| `AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT` | `0.4` | Harness proposal queue tuning (see docs/agent-harness.md). |
| `AGENT_PROPOSAL_MIN_CONFIDENCE` | `0.65` | Harness proposal queue tuning. |
| `AGENT_PROPOSAL_STALE_MS` | `1800000` | Harness proposal queue tuning. |
| `COINGECKO_API_KEY` | `` | Optional CoinGecko key for price fallback; empty = keyless. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `DEFILLAMA_COINS_API_URL` | `` | Base-URL override for the DefiLlama coins API; empty = built-in default. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `DEXSCREENER_API_URL` | `` | Base-URL override for the DexScreener API; empty = built-in default. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `DEXSCREENER_TOKEN_API_URL` | `` | Base-URL override for the DexScreener token API; empty = built-in default. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `JUPITER_API_KEY` | `` | Optional Jupiter API key (keyed/keyless pace identically in code). |
| `PRISM_API_URL` | `` | Prism Cloud API base URL override (alerts/feedback/engine status); empty = built-in default. https required (http only for loopback); insecure values are refused fail-closed. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `PRISM_CREDENTIALS_FILE` | `` | Credentials file path override; empty = `<config-dir>/credentials.json`. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `PRISM_VEC0_PATH` | `` | sqlite-vec extension path override; empty = bundled/embedded fallback. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `RUGCHECK_API_URL` | `` | Base-URL override for the RugCheck API; empty = built-in default. Env-only: set in `.env`/process env (refused from config.toml/profiles/DB); consumed from the layered config (`isEnvOnlyConfigKey`). |
| `AUTO_COMPOUND_FEES` | `false` | Master switch for re-deploying claims. When ON, a live claim is checked BEFORE claiming: out-of-range, stale-mark, or unmeasured-rate positions keep their fees pending in the position instead of sweeping to the wallet, and a position whose measured fee rate plus measured mark exposure is not positive claims and settles to SOL rather than re-entering a pool that is not paying for its exposure. Every one of those decisions writes a `[compound-gate]` audit row with both terms and their sum. In paper mode the same gate is simulated on accrued fees (compounded fees move into basis/value and are excluded from liquid exit cash credit). **When OFF, `FEE_DESTINATION=compound` cannot compound, so claimed fees now convert to SOL** — the previous behaviour claimed them and left the tokens in the wallet, neither compounded nor converted. Neither the gate nor the fallback has a knob: both are derived. |
| `CANDIDATE_MIN_HEALTHY_SCANS` | `6` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `CANDIDATE_MIN_OBSERVATION_MS` | `3600000` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `CANDIDATE_MIN_POOL_AGE_MS` | `86400000` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `CANDIDATE_SCAN_LIMIT` | `20` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `CHURN_MAX_ENTRIES_PER_POOL_PER_DAY` | `4` | Shared entry/sizing/exit tuning. |
| `COMPOUND_GAS_BUFFER_USD` | `0.05` | See engine/config-service.ts for semantics; default from code. |
| `COPY_SIGNALS_MAX_BOOST` | `0.05` | Copy-signal / take-profit tuning. |
| `COPY_SIGNALS_STALE_MS` | `900000` | Copy-signal / take-profit tuning. |
| `DEFILLAMA_ENABLED` | `true` | Secondary data-source / discovery tuning. |
| `DEPEG_ABSOLUTE_USD` | `0.02` | See engine/config-service.ts for semantics; default from code. |
| `DEPEG_RELATIVE_PCT` | `0.02` | See engine/config-service.ts for semantics; default from code. |
| `DEPLOYER_BLACKLIST_PATH` | `./engine/data/deployer-blacklist.json` | Secondary data-source / discovery tuning. |
| `DEXSCREENER_ENABLED` | `true` | Secondary data-source / discovery tuning. |
| `DISCOVERY_MIN_FEE_RATIO` | `1.5` | Secondary data-source / discovery tuning. |
| `DUST_EXIT_USD` | `5` | See engine/config-service.ts for semantics; default from code. |
| `EVOLUTION_INTERVAL` | `5` | Signal-weight evolution tuning. |
| `EVOLUTION_MAX_CHANGE_PCT` | `0.2` | Signal-weight evolution tuning. |
| `FEE_CLAIM_INTERVAL_MS` | `86400000` | **Ceiling** on the derived claim cadence, and the fallback before any fee rate is measurable. The cadence itself is derived per position (measured accrual window, else the pool's measured fee APR against its size) as the time to reach the harvest-gate floor, clamped to a poll floor of the lesser of 60s and this ceiling — a ceiling below 60s therefore yields a proportionally shorter floor, never a longer one. It no longer pins a fixed interval — a hotter pool claims sooner. |
| `FLASH_BASELINE_WINDOW` | `8` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `FLASH_MIN_SPIKE_RATIO` | `1.2` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `FLASH_MIN_VOLUME_USD` | `10000` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `FLASH_VOLUME_TRIGGER_ENABLED` | `false` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `FORCE_UPDATE_AFTER_DAYS` | `14` | **Deprecated** update-check tuning: after this many days with a newer release, records an enter-only halt (new ENTERs blocked; EXIT/REBALANCE/settlement/claims/reconcile keep running). Never exits the process. |
| `FORCE_UPDATE_ENABLED` | `false` | **Deprecated** update-check tuning: enables the legacy install-age enter-only halt (never a process shutdown). Prefer the signed `VERSION_POLICY_*` policy and preview with `prism update --check-policy`. |
| `VERSION_POLICY_ENABLED` | `true` | Refresh and enforce signed `version-policy.json` (schema v1). Fail-open on fetch/schema/signature/staleness failure or `VERSION_POLICY_OVERRIDE=true`; halts ONLY new ENTERs (EXIT/settlement/claims/reconcile/`prism close` stay free). |
| `VERSION_POLICY_URL` | `` | Explicit policy asset URL (https; sibling `.sig` verified with Ed25519). Empty uses `https://github.com/<UPDATE_GITHUB_REPO>/releases/latest/download/version-policy.json`. |
| `VERSION_POLICY_CACHE_MAX_AGE_MS` | `259200000` | Cached policy staleness window (72h default); older cache fails open. |
| `VERSION_POLICY_OVERRIDE` | `false` | Air-gapped operator override: disables version/force-update enter-only halts completely (fail-open). |
| `VERSION_POLICY_REQUIRE_SIGNATURE` | `true` | Require a valid Ed25519 signature from the embedded `VERSION_POLICY_PUBKEY_PEM`; invalid/missing signature or unembedded key fails open. `false` explicitly accepts unsigned policies. |
| `GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD` | `3` | See engine/config-service.ts for semantics; default from code. |
| `GITHUB_TOKEN` | `` | Update-check tuning. |
| `GOPLUS_API_KEY` | `` | See engine/config-service.ts for semantics; default from code. |
| `GOPLUS_API_SECRET` | `` | See engine/config-service.ts for semantics; default from code. |
| `GOPLUS_TOKEN_RISK_CACHE_TTL_MIN` | follows `JUPITER_TOKEN_RISK_CACHE_TTL_MIN` (both `30`) | **Deprecated explicit override.** The token-risk overlay has ONE cache freshness: Jupiter and GoPlus verdict caches answer the same question about a mint, so the GoPlus TTL is derived from `JUPITER_TOKEN_RISK_CACHE_TTL_MIN`. Setting this variable still works for this release, is reported as an override by `prism config show`/the config warnings, and is removed in the next release. Values below 1 or non-integers warn and fall back to the derived value. |
| `GOPLUS_TOKEN_RISK_ENABLED` | `true` | See engine/config-service.ts for semantics; default from code. |
| `HOLD_BIAS_ENABLED` | `false` | Shared entry/sizing/exit tuning. |
| `LADDER_ENABLED` | `false` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `LADDER_TIGHT_MULT` | `0.6` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `LADDER_WIDE_MULT` | `1.6` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `LIQUIDITY_DRAIN_LOOKBACK_SNAPSHOTS` | `12` | See engine/config-service.ts for semantics; default from code. |
| `LIQUIDITY_DRAIN_PCT` | `0.9` | See engine/config-service.ts for semantics; default from code. |
| `MARKET_SCAN_MAJOR_MIN_FEE_APR` | `200` | Market-scan gate/universe tuning. |
| `MARKET_SCAN_MIN_FEES_24H_USD` | `0` | Market-scan gate/universe tuning. |
| `MARKET_SCAN_MIN_VOLUME_24H_USD` | `0` | Market-scan gate/universe tuning. |
| `MAX_CONSECUTIVE_EXECUTION_FAILURES` | `3` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `MAX_DAILY_DRAWDOWN_PCT` | `5` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `MAX_MARKET_DATA_AGE_MS` | `300000` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `MAX_POSITION_AGE_MS` | `604800000` | Position loss / drawdown breakers. |
| `MAX_SWAP_PRICE_IMPACT_BPS` | `100` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). Hard ceiling: the swap adapter rejects anything above 100 bps (`HARD_MAX_SWAP_PRICE_IMPACT_BPS`), so the knob can only lower the cap — a higher value is clamped to 100 with a config warning. |
| `MAX_SWAP_SLIPPAGE_BPS` | `50` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). Hard ceiling: the swap adapter rejects anything above 50 bps (`HARD_MAX_SWAP_SLIPPAGE_BPS`), so the knob can only lower the cap — a higher value is clamped to 50 with a config warning. Must be an integer. |
| `METEORA_POOLS_URL` | `` | Secondary data-source / discovery tuning. |
| `MIN_BIN_UTILIZATION` | `0.3` | See engine/config-service.ts for semantics; default from code. |
| `MIN_COMPOUND_FEES_USD` | `0.05` | Dust floor for a compound: the claimed balance must clear this plus `COMPOUND_GAS_BUFFER_USD` plus one rebalance's gas. It does NOT decide whether compounding happens — that is derived per position from the measured fee rate plus the measured mark exposure (`[compound-gate]`), and an unmeasured either term refuses. |
| `MIN_REBALANCE_NET_BENEFIT_USD` | `10` | See engine/config-service.ts for semantics; default from code. When `MIN_REBALANCE_NET_BENEFIT_PCT` is enabled, the effective threshold scales down for small tickets: `min(configuredUsd, max(0.5, ticketUsd × pct))`. |
| `MIN_REBALANCE_NET_BENEFIT_PCT` | `0` (off) | Optional percentage-scaled rebalance net-benefit threshold (fraction, 0–1; default 0 preserves the static USD threshold). When > 0, effective threshold = `min(MIN_REBALANCE_NET_BENEFIT_USD, max(0.5, ticketUsd × pct))`. |
| `OOR_GRACE_PERIOD_CYCLES` | `3` | See engine/config-service.ts for semantics; default from code. |
| `OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD` | `0.2` | See engine/config-service.ts for semantics; default from code. |
| `OOR_RECOVERY_HOLD_THRESHOLD` | `0.6` | See engine/config-service.ts for semantics; default from code. |
| `PAPER_MODE_EXIT_LIVE` | `false` | Shared entry/sizing/exit tuning. |
| `PAPER_VALIDATION_ENFORCE` | `false` | Paper-day gate enforcement on live `ENTER`: `false` (default) warns only when accumulated paper days fall short; `true` hard-blocks the live `ENTER` until the paper-day minimum is met. Never applies in `PAPER_TRADING=true`. |
| `PAPER_VALIDATION_MIN_DAYS` | `7` | Minimum accumulated paper-trading days (metadata `paperTradingDaysAccumulated`, min 0) before a live `ENTER` passes the paper-validation gate without warning. Warn-only unless `PAPER_VALIDATION_ENFORCE=true`. |
| `REGIME_HERDING_CORR_THRESHOLD` | `0.6` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `REGIME_HERDING_EDGE_THRESHOLD` | `0.8` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `REGIME_HERDING_GATE_ENABLED` | `false` | Advisory gate tuning; inert until its *_ENABLED gate is on. |
| `RPC_REQUESTS_PER_DAY` | `0` | RPC request allowance per day for THIS profile (`0` = off). It is a TOTAL, split across the read pool: each endpoint gets its own allowance, its own spacing (`max(RPC_REQUESTS_PER_DAY`-implied spacing, `RPC_MIN_INTERVAL_MS)`) and its own 24h window, so a multi-provider pool cannot run at `legs × allowance`. Concurrent profiles on one host share a provider's per-IP quota, so size the sum of the arms to fit it (14,400/day is one dispatch every 6 s). The spacing is enforced at the transport: every dispatch is paced, including DLMM SDK-internal `Connection` reads that used to bypass the Effect-level pacer (measured 20-30 ms apart at a 6 s interval) and the dynamic priority-fee estimate. Pacing queue time is discounted from the request attempt deadline, so a compound read (one logical operation, several dispatches — a 201-position wallet read is one head plus three tail chunks) is bounded by 15 s of network time instead of its own queue. A 429 halves that endpoint's health duty (widening only its spacing) and `Retry-After` parks it; dispatch takes the healthiest endpoint with budget rather than the first configured one. A spent allowance fails the dispatch closed — never unpaced traffic — and the cycle heartbeat/log marks that window degraded. A budget can only slow traffic down. Spacings above 7,500 ms still warn: one compound read's dispatches then queue longer than a whole attempt, so a cycle's reads serialize into minutes. Hot-reloadable (SIGHUP) together with `RPC_MIN_INTERVAL_MS`. |
| `RPC_ENDPOINT_BUDGETS` | unset | Per-endpoint daily allowances (comma-separated, index-aligned with the read pool: `SOLANA_RPC_URL` legs first, then `SOLANA_RPC_FALLBACK_URL`). Use it when providers publish different limits — a paid key beside two keyless hosts. A positive entry states that provider's own limit; an absent or `0` entry splits what the stated entries left of `RPC_REQUESTS_PER_DAY`, equally. Entries summing past the profile total are scaled down with a startup warning, so the sum of per-endpoint budgets never exceeds the profile budget. Measured behaviour and the before/after tables: `docs/rpc-endpoint-budgets.md`. |
| `RPC_HELD_RESERVE_PCT` | `0` | Share of the daily RPC allowance (percent, 0–95; `0` = off) kept for held-position reads. Once the read pool's remaining allowance drops to this share, NEW-pool evaluations stop for the cycle (one `[rpc-budget]` log and a `rpcReserveSkipped` count on the scan-cycle line), leaving the rest of the allowance for held pools' EXIT/valuation reads. Held pools are never skipped, and with nothing held the reserve sheds nothing. Needs `RPC_REQUESTS_PER_DAY` — with no allowance (or an unlimited leg) there is nothing to reserve and the reserve never engages. |
| `RPC_MIN_INTERVAL_MS` | `250` | See engine/config-service.ts for semantics; default from code. |
| `RPC_POOL_STRATEGY` | `sticky` | RPC pool selection: `sticky` keeps healthy traffic on primary legs and uses configured fallbacks only while every primary is cooling/open; `spread` load-balances across every healthy primary+fallback leg (opt-in for multi-provider keyless free pools). Batch-incapable endpoints are learned and skipped only for JSON-RPC batch calls. |
| `RUNNER_APR_OUTLIER_ENABLED` | `false` | Market-runner/rotation tuning; inert until the runner/rotation lanes are enabled. |
| `RUNNER_APR_OUTLIER_PERCENTILE` | `0.98` | Market-runner/rotation tuning; inert until the runner/rotation lanes are enabled. |
| `RUNNER_NET_FLOOR_PCT` | `1` | Runner ENTER/rotation net-yield floor (%/day). Applies only to ENTER/rotation gates; the `[net-bleed]` EXIT fires only on genuine in-range observed positions with strictly negative signed net (`< 0%/day`, unfloored), never on a clamped-zero floor. |
| `RUNNER_PRESET_ENABLED` | `false` | Market-runner/rotation tuning; inert until the runner/rotation lanes are enabled. |
| `RUNNER_SWAP_COST_PCT` | `0.005` | Market-runner/rotation tuning; inert until the runner/rotation lanes are enabled. |
| `SETTLEMENT_DUST_USD` | `0.1` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `SETTLEMENT_MAX_IMPACT_PCT` | `5` | Settlement sale-impact guard: max quoted shortfall vs spot (%); larger-impact sales chunk down (100 disables). |
| `SETTLEMENT_MAX_PENDING_MS` | `3600000` | Autonomous candidate/settlement tuning (AUTONOMOUS_TOKEN_MODE lane). |
| `SIGNAL_WEIGHT_BOOST_FACTOR` | `1.05` | Signal-weight evolution tuning. |
| `SIGNAL_WEIGHT_CEILING` | `2.5` | Signal-weight evolution tuning. |
| `SIGNAL_WEIGHT_DECAY_FACTOR` | `0.95` | Signal-weight evolution tuning. |
| `SIGNAL_WEIGHT_FLOOR` | `0.3` | Signal-weight evolution tuning. |
| `SIGNAL_WEIGHT_MIN_OUTCOMES` | `10` | Signal-weight evolution tuning. |
| `SIGNAL_WEIGHT_WINDOW_DAYS` | `60` | Signal-weight evolution tuning. |
| `SOL_PRICE_USD` | `150` | Paper/offline fixture SOL price (USD/SOL) for deterministic walletless-paper rent-lock/gas modeling. It NEVER prices a live path: live SOL/stable/token valuation and sizing use dynamic provider/cycle prices and fail closed (or NULL for SOL-denominated PnL) when unavailable. It does NOT denominate SOL-denominated realized PnL (`entry_sol_price_usd` / `realized_pnl_sol`) or per-flow SOL valuation (migration-v52 `*_sol` columns): live closes/claims use validated event-time live SOL prices and leave SOL fields NULL when unavailable. |
| `TOKEN_BLACKLIST_PATH` | `./engine/data/token-blacklist.json` | Secondary data-source / discovery tuning. |
| `TRAILING_STOP_CONFIRM_CYCLES` | `2` | See engine/config-service.ts for semantics; default from code. |
| `TVL_DROP_EXIT_PCT` | `0.3` | See engine/config-service.ts for semantics; default from code. |
| `UPDATE_CHECK_INTERVAL_MS` | `21600000` | Update-check tuning. |
| `UPDATE_GITHUB_REPO` | `irfndi/prism-liquidity-agent` | Update-check tuning. |
| `VOLATILITY_EXIT_STDDEV` | `5` | See engine/config-service.ts for semantics; default from code. |
| `VOLATILITY_WIDE_HALF_WIDTH_BINS` | `50` | See engine/config-service.ts for semantics; default from code. |
| `WEIGHTED_ENTRY_SCORE_THRESHOLD` | `1.8` | Signal-weight evolution tuning. |

In test mode (`NODE_ENV=test` or `VITEST=true`), missing `HELIUS_API_KEY` defaults to `test-helius-key` and `SOLANA_RPC_URL` defaults to `https://example.com`.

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
(`%i` → both dirs). Never point two processes at the same `SQLITE_DB_PATH`
or wallet — they will corrupt each other's book.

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
| v2 | Current: stamped marker, layered layout with the TOML tuning layer (secrets `.env` / tuning `config.toml` / DB sidecar / code defaults). |

`CURRENT_CONFIG_VERSION=2` and `MIN_AUTO_MIGRATE_VERSION=2` live in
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
`config.toml`/`config.yaml`; a safety backup of the pre-rollback state is
taken first). Restoring across formats safety-backs-up and removes the
other format's live file (restoring a `config.yaml` backup removes the live
`config.toml`, and vice versa); the reported version comes from the `.env`
backup, falling back to the tuning-file backup. This is the backwards swap
if the new layout misbehaves.

### Upgrades, config version visibility, and strategy history

`prism update` never rewrites `.env`/`config.toml`: user strategy config is
preserved verbatim, new keys fall back to code defaults, and a non-destructive
post-update advisory reports config-version drift / unknown `config.toml` keys
(with the dry-run migration commands — never auto-migration). `prism config
profile` stamps installed `config.toml` files with
`# prism-config-version: 2`. Engine startup and `prism doctor` warn when the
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
- GitHub feedback (`prism feedback --github` / MCP `prism_feedback` draft)
  includes a sanitized `configHealth` block (detected vs expected version,
  migration/legacy state, unknown `config.toml` key NAMES — never values) so
  maintainers can separate a code regression from config drift after an update.
