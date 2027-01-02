# Changelog

## 0.32.0

### Minor Changes

- c239a21: feat(risk): auto-learning dev-blocklist on a confirmed rug (opt-in, default off)

  A confirmed rug — the same `RUG_EXIT_LOSS_PCT` catastrophic-loss predicate that
  arms `token_rug_block` — can now also quarantine the rugged token's on-chain mint
  authority (the documented deployer fallback) in the existing `metadata` table.
  A later pool from that deployer is refused at ENTER admission with an audited
  `[dev-blocklist]` safety rejection. ENTER-only: EXIT, settlement, claims,
  reconcile and `prism close` never consult it.

  Knobs (all default-safe): `DEV_BLOCKLIST_AUTO_LEARN_ENABLED` (false),
  `DEV_BLOCKLIST_TTL_HOURS` (168, clamped 1–720) and `DEV_BLOCKLIST_ALLOWLIST`
  (manual deployer exemption checked before every block).

  The eligibility kernel is implemented TS → Lean → Blood
  (`dev_blocklist_quarantines` / `dev_blocklist_new_expiry`, Blood family
  `dev-blocklist`) with parity fixtures. No DB migration: quarantine rows reuse
  the `metadata` table with TTL-aware expiry on read, and a re-learn never
  shortens a longer existing quarantine.

- 9fbfe44: Make the `prism audit-replay` ledger read Blood primary through the read-only `audit-replay-ledger` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns every closed position (live `closed_at` or paper `paper_exited_at`) with the calibration columns and the first EXIT event's value and metadata, feeding the unchanged TypeScript window filter and fidelity calibration report. The TypeScript ledger read stays as the fallback on kernel outage or bsqlite error (logged at debug) and the parity oracle; no writes, no schema change, byte-identical JSON and text output. Adds a parity/fallback regression suite over the ledger fixture and documents the split (read-only queries Blood primary, writer TypeScript).
- 8d06bb6: Port the AX-CAP derived capital policy integer kernel (`derive_capital_policy`) into a new Blood `capital-policy` family with generated fixtures and three-way parity (TS integer oracle, Lean `prism-kernels`, Blood). The Blood kernel is wired through the worker/sidecar dispatch and exposed as the kernel-backed entry (`engine/capital-policy-kernels.ts`), consuming it from `engine/capital-policy.ts` on the integer core while the synchronous float path stays byte-identical and the exact `status` / `binding` / `refusalCode` contract is preserved.
- b681a8d: Add the opt-in `config-layers` Blood parity prototype: a Blood subcommand that reads the same `config.toml` + `.env` + env inputs as the TS loader's layer pipeline and emits the normalized layer document (flattened TOML leaves, admitted leaves, dotenv entries, effective env with source provenance and secret redaction, loader warnings). A new TS oracle and fixture table diff it against the real `engine/config-toml.ts` functions; no runtime caller is switched.
- 3b7f502: Extend the Blood read-only `bsqlite` lane to `prism forensics --epoch-attribution` and the opt-in read-only Blood MCP server: add the `epoch-attribution-ledger` prefix-range metadata / closed-position / EXIT-audit reader and the `epoch-attribution` text frame (Blood primary, automatic TypeScript fallback, TS parity oracle), and expose two new read-only MCP tools (`venue_scorecard`, `epoch_attribution`).
- ec85328: Make the `prism forensics` ledger read Blood primary through the read-only `forensics-ledger` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns the `audit` rows plus the closed `positions` rows with their EXIT/ENTER event metadata (provenance kind, quarantine flags, market stage), feeding the unchanged attribution, hold-bucket and market-stage reports. The TypeScript ledger reads stay as the fallback on kernel outage or bsqlite error (logged at debug) and the parity oracle; no writes, no schema change, byte-identical JSON and text output. Adds a parity/fallback regression suite over the ledger fixture and documents the split (read-only queries Blood primary, writer TypeScript).
- c66f704: Make the harness read model's position-ledger snapshot (`prism status`, `prism mcp` and the `/v1/summary`, `/v1/positions`, `/v1/decisions`, `/v1/settlements` endpoints) Blood primary through the read-only `harness-ledger-snapshot` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns the active positions, pending-close positions, and the closed-ledger realized PnL totals in USD and SOL, with lossless `printf('%!.17g', ...)` numeric projection. The TypeScript `readHarnessPositionSnapshot` read stays as the fail-safe fallback on any kernel outage/error/malformed document (logged at debug) and the parity oracle; `:memory:` databases skip Blood. No writes, no schema change, byte-identical read-model output. Adds a parity/fallback regression suite over the ledger fixture (including the HTTP outage path) and documents the split (read-only queries Blood primary, writer TypeScript).
- 82b5c92: Make the `prism audit-pnl` / `prism audit-ledger` closed-position ledger read Blood primary through the read-only `ledger-audit` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns the closed positions with their EXIT/ENTER event legs and CLAIM sweep sums, feeding the unchanged TypeScript audit. The TypeScript query stays as the fallback on kernel outage or bsqlite error (logged at debug) and the parity oracle; no writes, no schema change, byte-identical JSON and text output. Adds a parity/fallback regression suite over the ledger fixture and documents the split (read-only queries Blood primary, writer TypeScript).
- fba0446: Add the read-only SQLite ledger parity prototype: a Blood `ledger-parity` subcommand that opens a committed synthetic ledger fixture with `bsqlite` (read-only) and emits the same aggregate documents as the TypeScript ledger queries for closed positions with realized PnL, settlement job status counts, event/audit drift, and fee-conversion pending counts. A TS oracle and fixture generator diff the output byte-for-byte; no runtime caller is switched and the live ledger is never written.
- 5e94c61: Make the remaining read-only SQLite ledger readers Blood primary through four read-only `bsqlite` subcommands: `jupiter-v2-evidence` (the `prism jupiter-v2 report` shadow-evidence metadata read), `calibration-holdout-ledger` (the calibration holdout closed-position, verdict and signal-snapshot reads), `promotion-readiness-ledger` (the graduation readiness schema probes and closed-position metadata, with the `ledger-audit` kernel supplying the audit rows) and `tax-export-ledger` (the `prism export --tax` positions, events, fee-claim and settlement-job reads, with `PRAGMA table_info` schema awareness). Numeric cells travel as lossless `printf('%!.17g', ...)` text, every read path stays read-only and leaves the ledger untouched, and the TypeScript readers stay as the fallback on kernel outage or malformed output and as the parity oracles. The readiness integrity probe stays in TypeScript because bsqlite has no `PRAGMA quick_check` and its `integrity_check` admission walker refuses some Prism ledger schema features. Adds parity/fallback regression suites and updates the Blood registry and counts (74 subcommands).
- 15f3d02: Move the first decision-assembly slice into Blood (orchestrator-v1 S4a): a new `candidate-gate` kernel family ports the `evaluateCandidateGates` quantized assembly (fee/IL ×1.5, volume-authenticity floor, bin-utilization floor, TVL floor, the ordered failing-leg list and the `passed` verdict) as pure integer decisions, exposed over a stateless `candidate_gate_inputs` / `candidate_gate_verdicts` orchestrator-v1 request-response pair. Adds a pure TypeScript oracle (`engine/blood-candidate-gates.ts`), a generated 102-case parity fixture (`native/blood/fixtures/candidate-gate-cases.json`), an orchestrator round-trip parity leg and a shadow comparison at the live `evaluateEnterCandidateVerdict` call site. Default off behind `PRISM_BLOOD_ORCHESTRATOR=shadow`; the TypeScript verdict stays authoritative and no live behaviour changes.
- a4a32e4: Add the Blood orchestration S5 primary mode (`PRISM_BLOOD_ORCHESTRATOR=primary`): the S4a–S4h decision assemblies (candidate-gate, exit-ladder, exit-ordering, enter-quality, enter-skip, rebalance-lane, launch-lane, weighted-score) and the scheduler next-wake plan now drive the orchestrated tick on the canary paper service only. The mode is scope-guarded (`primary` refuses to start and logs a fallback to the TS path whenever `paperTrading` is false) and rolls back with one flag flip to `shadow`/unset. Every Blood verdict is cross-checked against the retained TS oracle; any protocol error, timeout, child crash or mismatch logs a warning, increments the `fallbacks` counter and returns the TS verdict, never a hard stop. Default off/shadow behaviour is unchanged; TS keeps secrets, signing, tx submission, RPC/TLS, HTTPS feeds and the SQLite ledger writer. Amends the AGENTS.md source-of-truth rule for this canary paper scope only and records the S5 status in `docs/blood-orchestration-design.md`.
- 435902a: Make the `prism forensics --paper-drift` and MCP `prism_paper_drift` ledger read Blood primary through the read-only `paper-drift-ledger` `bsqlite` subcommand: Blood opens each profile database reader-only and returns the closed positions, ENTER audit decisions, closed-position ENTER/EXIT event metadata, settlement jobs and DLMM Pro paper closes with lossless `%!.17g` numeric projection, feeding the unchanged TypeScript role filter, trailing window, cost normalization and drift aggregation. The TypeScript ledger reads stay as the fallback on kernel outage, bsqlite error, malformed document or pre-migration schema (logged at debug) and the parity oracle; no writes, no schema change, byte-identical JSON and text output. Adds a parity/fallback regression suite over the ledger fixture and documents the split.
- eaf8f4a: Blood kernel binary gains an opt-in read-only MCP stdio subcommand (`mcp DB.sqlite`) built on `pkg/mcp` with direct read-only `bsqlite` ledger queries (`prism_status`, `prism_audit_pnl`, `prism_forensics`, `prism_report`, `prism_paper_drift`), `tls.Disabled`, zero wallet/secret access, conformance tests and an RSS/latency benchmark against the TypeScript `prism mcp`; no production path switches.
- a7d95cd: Make the `prism report` ledger read Blood primary through the read-only `report-ledger` `bsqlite` subcommand: Blood opens the ledger database reader-only and returns the closed/open positions, closed-position events, metadata, settlement/execution rows and the report's snapshot window/latest lookups as column/row documents, feeding the unchanged TypeScript report computation. The TypeScript DB reads stay as the fallback on kernel outage, bsqlite error, malformed document or pre-migration schema (logged at debug) and the parity oracle; no writes, no schema change, byte-identical JSON and text output. Adds parity/fallback regression coverage over the ledger fixture and documents the split (read-only report queries Blood primary, writer TypeScript).
- 73e78ae: Add a runtime startup guard for `paperOnly: true` Tier 2 research switches: on live (`PAPER_TRADING=false`) any explicitly armed paper-only activation switch from config.toml/.env/DB is fail-closed disabled with a structured config warning (code defaults and paper mode unchanged), closing the direct-startup gap left by the install/pack/rollback checks. Add `prism config migrate --verify-equivalent`, which loads the effective `AppConfig` before and after the simulated v3 layout and reports every key delta (dry-run always prints the diff summary; apply refuses on drift unless `--force`), and update the config-layers status table to close out the #888 phases 1–3 checklist.
- fe7a59a: BREAKING: `settlement_jobs.position_id` is now NULL for synthetic (`orphan:`/`rollback:`) and pruned-position jobs; those keys live in the new `settlement_jobs.attribution_key` (and `/v1/settlements` exposes both `positionId: string | null` and `attributionKey: string | null`). Foreign readers must switch their synthetic classifier from `position_id` to `attribution_key`.

  Enforce the SQLite ledger's invariants in migration v72: `settlement_jobs.position_id` and `systemone_verdicts.position_id` become nullable `ON DELETE SET NULL` foreign keys to `positions` (with orphan links quarantined in `schema_orphan_references` and synthetic `orphan:`/`rollback:` keys moved to `settlement_jobs.attribution_key`), `positions.position_id` / `settlement_jobs.id` / `systemone_budget_reservations.request_id` become `TEXT PRIMARY KEY NOT NULL`, and the canonical close timestamp is exposed by the `positions_closed_fact` view (`COALESCE(closed_at, paper_exited_at)`) instead of a mutual-exclusion CHECK, since the paper close path writes both markers. Connections enable `PRAGMA foreign_keys = ON` after migrations.

- 3633ed7: Add the autonomous Base/BSC EVM micro-canary lane (default **off**): `EVM_LIVE_POOLS` allowlist, scan cadence, hold/cooldown timeboxes, daily entry/gas/loss caps, exit-loss and range-drop config, an isolated `evm_canary_trades` ledger writer, a pure CLMM position valuation, a single-transaction-per-tick lane fiber with crash-safe pending-mint recovery and EXIT sovereignty (age, measured loss, two-tick adverse-side break, external vanish), and the read-only `prism evm lane status [--json]` readiness surface. `prism evm lane resolve <tradeId>` is the operator escape hatch that marks a stranded pending row failed only after proving no position exists; a full manual-close command (withdrawal from an orphaned position) remains a follow-up. All transactions keep the existing $20 / 1-slot / gas guardrails; with `EVM_LIVE_ENABLED=false` (default), no pools, no signer/RPC, or no `EVM_LIVE_NATIVE_PRICE_USD`, the lane logs an actionable idle reason and sends nothing.
- a7c10b5: Add the read-only EVM micro-canary discovery + paper-shadow surface (default-off, nothing enabled): `prism evm discover` ranks Base/BSC CLMM pools from GeckoTerminal/DexScreener under the lane's allowlist/filter discipline (executor protocol, settlement-quoted leg, measured liquidity/volume floors, canonical `quoteIsToken0` ordering, fee-tier tick spacing) without ever writing `EVM_LIVE_POOLS`; `prism evm paper-shadow` replays the lane's own caps, cooldown and EXIT ladder over real market observations (quoteIsToken0 both ways, exact BigInt position marks, recorded candidate selection, honest null fees when unmeasured). `EVM_LIVE_ENABLED` stays false by default and the live decision table is unchanged.
- 54d8ed8: Add the pure integer micro-USD Lean 4 kernel `derive_capital_policy` (plus `prism-kernels derive_capital_policy` probe subcommand, static-floor + monotonicity/fail-closed/floor-clamp laws with zero `sorry`) modeling the AX-CAP derived capital policy, and the additive bit-identical TypeScript projection `deriveCapitalPolicyInteger` in `engine/capital-policy-integer.ts` (semantic named status/binding/refusal codes, fresh frozen results, `staticMinTicketFloorMicro` folded into the floor) with Lean parity tests (`bench/capital-policy-lean-parity.test.ts`). No behaviour change to existing `deriveCapitalPolicy` callers.
- 40e7482: Persist Meteora DAMM v2 fee inputs from the DAMM v2 Data API in `ops/damm-recorder.ts`: an additive, backward-compatible migration adds nullable `pools.fee_rate_ppm` (published `pool_config.base_fee_pct`) and `bars.fees_usd` (measured trailing-hour `fees["1h"]`, credited only to the just-closed bar inside a bounded post-close window). Absent or malformed values stay null, so offline `ops/damm-v2-eval.ts` cohorts can score real recorded captures without fabricated fees.
- 12ae806: Add a pure, deterministic Meteora DAMM v2 (`cp-amm`) paper position simulator and cohort evaluation harness (`engine/venues/damm-v2-paper.ts`) with a read-only recorder/JSON evaluator CLI (`ops/damm-v2-eval.ts`), covering fail-closed admission gates, constant-product and bounded-range IL + measured fee accrual, exit rules, and an explicit promotion-readiness report.
- b4c6063: Wire the pure 8-gate early-token discovery filter into the launch/runner ENTER lane behind the opt-in, paper-only `EARLY_TOKEN_8GATE_ENABLED` flag (default `false`):

  - `engine/cycle/early-token-8gate-adapter.ts`: builds `EarlyTokenGateSnapshot` honestly from cycle/pool/datapi/discovered/token-risk/mint-authority data, passing missing runtime inputs as `null` so `evaluateEarlyTokenGates` fails closed (`unknown:<gate>`). Exports `EARLY_TOKEN_8GATE_TAG` and `evaluateLaunchEarlyToken8Gate` returning `{ allowed: true }` or a rejection carrying `[early-token-8gate]` plus `formatEarlyTokenGateSummary(result)`, `status`, `failedGates` and `unknownGates`.
  - `engine/cycle/live-entry-launch-lane.ts`: when `earlyToken8GateEnabled === true`, evaluates the gate before finalizing a launch/runner ENTER and records an explicit rejected ENTER audit row on failure; when `false` the lane is byte-identical. ENTER-only — EXIT evaluation, stop-loss, rebalance and cooldown logic are untouched.
  - Config surface: `EARLY_TOKEN_8GATE_ENABLED` parsed in `engine/config/sections/launch-venues.ts`, classified as a paper-only Tier 2 research flag (`engine/config/paper-only-guard.ts`, `engine/config/research-registry.ts`, `engine/config/fields.ts`, `engine/config/types-core.ts`) and documented in `docs/research/tier2-research-flags.md` / `.env.example`. On live (`PAPER_TRADING=false`) the paper-only guard disarms an armed value with a structured warning.
  - Tests in `bench/early-token-8gate-launch.test.ts` cover config defaults/env parsing/paper-only guard/registry ordering, adapter pass/fail/unknown/authority cases, and launch-lane wiring (off unchanged, reject audited, complete passing snapshot permitted).

- 3626afe: Wire real upstream telemetry into the opt-in early-token 8-gate launch filter (#554): parse DexScreener `txns.h24` counts and `priceChange.{m5,h1}` from the existing pair payload, derive RugCheck top-10 holder concentration for non-major legs, and fall back to DB snapshot 1h price change. Missing or invalid provider fields stay unknown and fail closed — never fabricated.
- 0c405b5: feat(early-token): add pure fail-closed 8-gate discovery filter and wave-riding exit state machine (Issue #554 Slice 1)

  Adds two standalone, zero-IO pure modules:

  - `engine/early-token-gates.ts`: evaluates 8 ordered early-token discovery
    gates (measured TVL floor, market-cap/FDV band, age window, holder count and
    top-10 concentration cap, authority/rug safety, turnover authenticity band,
    buy/sell order-flow ratio with trade-count floor, 1h overextension ceiling
    with 5m anti-knife floor). Each gate returns `pass | fail |
    unknown-fail-closed` with structured reasons; any missing/null/NaN/non-finite
    input fails closed as `unknown:<gate>` and unmeasured (`heuristic`) stats are
    rejected. Comparisons quantize to micro-USD, basis points, milliseconds, and
    parts-per-million.
  - `engine/wave-riding-exit.ts`: deterministic exit state machine with
    monotonically ratcheting trailing profit floor (tightening after the surge
    threshold), arming at `armProfitBps`, and fixed exit priority (hard loss-cap
    sovereignty, wave exhaustion after min hold, trailing floor, max-hold).
    Invalid or non-finite observations return `hold-unknown` without corrupting
    `peakPnlBps` or lowering `floorBps`.

  No live engine wiring or default change; tests in
  `bench/early-token-wave-exit.test.ts`.

- 0981aa0: Add the viem-signed Base (Uniswap V3) / BSC (PancakeSwap V3) CLMM live micro-canary executor and the read-only `prism evm status|dry-run` CLI. `loadEvmLocalAccount` turns the existing 0600 EVM keystore (or `EVM_PRIVATE_KEY`) into a local `viem/accounts` signer without ever exposing the key; `createViemEvmExecutionPort` implements the Wave 9A guardrail contracts (guarded `eth_call` pre-flight, `eth_estimateGas`, sequential nonce reads, local `eth_sendRawTransaction`) plus the ERC-20 / CLMM reads; `dryRunMicroCanaryOpen`, `openMicroCanaryPosition` and `closeMicroCanaryPosition` wrap every transaction in the exact-approve planner, the $20 / 1-slot caps and the exit-sovereign close, with a single-sided quote band (`tickUpper < currentTick` / `tickLower > currentTick`) so the canary never swaps on entry.
- 07f8d8b: Add the opt-in EVM micro-canary live config surface (`EVM_LIVE_ENABLED`, `EVM_LIVE_CHAIN`, `EVM_LIVE_MAX_SIZE_USD`, `EVM_LIVE_MAX_OPEN_POSITIONS`, `EVM_LIVE_MAX_GAS_USD`, `EVM_SHADOW_PAPER_ENABLED`), hard-clamped at config load and DB config set to the guardrail module's $20 ticket / 1 open-position / 5 USD gas ceilings. Add the isolated `evm_canary_trades` ledger (migration v67, never touches the Solana `positions` ledger) and the read-only `prism forensics --evm-shadow [--chain base|bsc]` live-vs-paper drift report, which returns an empty `tablePresent: false` report on pre-v67 databases and never fabricates a zero for unmeasured legs.
- cbbe33f: Add pure fail-closed EVM live micro-canary execution guardrails (`engine/venues/evm-live-guardrails.ts`): hard $20 / 1-slot caps with an EXIT-sovereign close guard, exact-amount ERC-20 approve planning (zero-reset for USDT-style tokens, no unlimited approvals), a per-chain/owner sequential nonce manager, a pre-flight `eth_call` simulation + gas-cap submit gate, and an honest live-vs-paper shadow drift comparator for the Wave 9B Base/BSC CLMM executor.
- a58cacd: Add local, non-custodial EVM wallet support and Base/BSC chain contexts. `viem` is bundled into the release artifacts; `prism wallet generate|show --chain evm` writes and reads a `0600` `evm-wallet.json` keystore in the profile config dir (env `EVM_PRIVATE_KEY` takes precedence, invalid values fail closed, and the private key is never printed, returned, or cloud-synced). Base (EIP-155 8453, USDC settlement/WETH) and BSC (EIP-155 56, USDT settlement/WBNB) descriptors plus a read-only JSON-RPC context verify `eth_chainId`; `prism wallet show --chain evm --check-rpc` reports `BASE_RPC_URL`/`BSC_RPC_URL` health with URLs redacted. Registers all three env-only keys in the config registry (secret/URL classified) and documents them in `.env.example`.
- df95655: Add read-only `prism forensics --epoch-attribution [--json]` over the existing `config_history:` and `deploy_epoch:` metadata journals: deploy epochs and applied config epochs (folded by `configHash`) attribute closed-position PnL, gross fees, fee retention, exit tags and repeat-loser pools by close time, with explicit pre-marker buckets and no fabricated `$0.00` for unpriced closes.
- 73d0cad: Add a read-only `prism forensics --rwa-readiness [--rwa-mints <csv>]` report that classifies observed pools against the RWA mint allowlist (`verified-rwa` / `stock-lookalike` / `non-rwa`), shows the deterministic `evaluateRwaPaperEligibility` breakdown across all three session postures, and splits closed-position PnL by RWA class without zero-filling unpriced closes.
- a2a3b55: Add read-only `prism forensics --venue-scorecard [--damm-db <path>] [--json]`: one side-by-side table comparing the Meteora DLMM Classic paper closes, the isolated Meteora DLMM Pro, Raydium CLMM and Orca Whirlpool paper books, and an optional offline DAMM v2 recorder capture (closes, priced, win rate, net PnL, gross fees, fee retention, profit factor, max drawdown, average hold and promotion readiness; unknown/unpriced metrics render `n/a`, never `$0.00`). The paper-book and DAMM recorder reads are Blood-primary read-only `bsqlite` subcommands (`venue-scorecard-ledger` / `venue-scorecard-damm-ledger`) with schema-aware TS fallback and parity oracle, and the text report is a Blood frame.
- 5e27607: Add a paper-only fee-included net-PnL floor for the discretionary `[oor-above-profit-lock]` exit (`SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD`, default `0` = off, live-guarded to `0`) so single-sided positions are not clipped below entry overhead; unknown valuation/overhead fails safe and sovereign exits are untouched. Also add a pure, zero-IO read-only BSC/Base EVM CLMM 3-rung below-spot ladder paper evaluator (`engine/venues/evm-clmm-paper-eval.ts`) with measured fee accrual, gas overhead vs Solana comparison, stop-loss and fail-closed unmeasured fees.
- 8a2282c: Add continuous post-entry security re-checks for held positions (Issue #554 Track 1): a pure `evaluatePostEntrySecurityRecheck` evaluator (blacklist never exempted, Jupiter `isSus` / GoPlus hard-risk before verified exemptions, untrusted-freeze only on a positive signal respecting `STABLECOIN_MINTS` / Data-API verified / Jupiter verified / `FREEZE_SMART_SCREENING`, transport/missing data fails safe) wired into `runPhase1ExitEvaluation` through a thin `evaluatePostEntrySecurityExit` adapter that reuses the cycle's Data API stats and fails safe on every transport error. A newly blacklisted, suspicious, hard-risk, or untrusted-freeze held pool now emits a deterministic confidence-1 `[post-entry-security]` EXIT before the hot-window skip and before every mark-dependent exit.
- cc56fbd: Bring the Raydium CLMM and Orca Whirlpool paper lanes to parity with DLMM Pro's opt-in per-pool loss cooldown (`RAYDIUM_PAPER_LOSS_COOLDOWN_MS` / `ORCA_PAPER_LOSS_COOLDOWN_MS`, default 0 = off) and persisted trailing take-profit (`RAYDIUM_PAPER_TRAILING_TP_ACTIVATION_PCT` / `RAYDIUM_PAPER_TRAILING_TP_DROP_PCT` and `ORCA_PAPER_TRAILING_TP_ACTIVATION_PCT` / `ORCA_PAPER_TRAILING_TP_DROP_PCT`, default 0 = off, inert on partial or inverted pairs). Both lanes reuse the shared CLMM paper kernel's persisted `peak_equity_usd` and emit structured `admissionSkips` (`{ pool, reason: "loss-cooldown" }`) in their refresh logs, including skip-only cycles.
- 1ec767d: Add Issue #576 Slice 1 RWA / tokenized-equity groundwork: a pure mint-provenance classifier + curated issuer/mint registry (`engine/rwa-registry.ts`, built-in registry empty until canonical mints are verified), a narrow-Spot off-hours paper eligibility helper (`evaluateRwaPaperEligibility`) that fails closed on lookalike tickers and unmeasured/modeled stats, the PAPER-ONLY `profiles/paper-rwa.toml` profile, and tests (`bench/rwa-registry.test.ts`).
- c142647: Add the pure integer Lean 4 kernels `wave_riding_step` (Issue #554 wave-riding exit state machine: security-breach sovereignty, hard stop, 0..3 TP ladder with ratcheting trailing floor, stagnant time stop, fail-closed invalid config) and `net_ev_verdict` (PR #1319 Net-EV entry scorer: fail-closed `unknown-ev`, negative net-EV rejection, exact integer fee/cost ratio cross-multiplication with zero-cost subcase) with `prism-kernels` probe subcommands, zero-`sorry` safety/monotonicity laws, and the additive TypeScript projections `stepWaveRidingExitInteger` (`engine/wave-riding-exit-integer.ts`) and `evaluateNetEvInteger` (`engine/net-ev-entry-integer.ts`) pinned by Lean parity tests (`bench/wave-riding-net-ev-lean-parity.test.ts`). No behaviour change to existing `stepWaveRidingExit` / `scoreNetEvEntry` callers.
- d2315cb: Add the opt-in win-aware daily pool churn ceiling (`CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY`, default `0` = off). When enabled and a pool's most recent closed position has a measured finite `realizedPnlUsd > 0`, the churn guard allows up to that many entries per pool per UTC day instead of the strict `CHURN_MAX_ENTRIES_PER_POOL_PER_DAY` base cap; losing, breakeven, unpriced (`NULL`), non-finite, and never-closed pools stay strictly at the base cap (fail-closed). Exits, loss caps, cooldowns, and every other risk/safety gate are unchanged.
- 5b6b952: Add an opt-in (`ATA_RENT_RECLAIM_DUST_BURN_ENABLED`, default false) guarded
  sub-dust burn-then-close ATA rent reclaim. Unswappable dead meme dust (a
  terminal `fee_conversion_pending` leg whose swap can never fill) is not
  zero-balance, so the existing empty-ATA sweep traps its rent forever. The new
  pass burns the whole balance and closes the account in ONE atomic transaction
  only when every guard holds: known live valuation at or under BOTH 0.0005 SOL
  and $0.03 USD, non-major/stablecoin mint, classic SPL or explicitly-safe
  Token-2022 mint/account extensions, no open position / active settlement /
  pending fee conversion, and mint-level Prism bot provenance (closed position,
  terminal settlement, terminal fee conversion). Any unavailable or unknown check
  refuses; a configurable per-cycle cap bounds transactions and every burn emits
  a `rent_reclaim_dust_burn` structured audit event with the mint, atomic amount,
  USD/SOL valuation and reclaimed lamports. The per-cycle cap bounds burn
  transactions after eligibility (a bounded scan continues past refused
  accounts), paper-exited rows never establish provenance, a successful burn is
  never also reported as a skipped non-zero ATA, and a submitted-but-unconfirmed
  burn is retained as an unresolved receipt with its signature (never counted as
  a confirmed burn). The verdict is the integer
  `ata_dust_burn_verdict` kernel with a Lean no-allow law set and a Blood
  `ata-reclaim` parity family (83 fixture rows), alongside 34 unit/E2E tests.
- 1384bdb: Unify the four overlapping loss-stop thresholds behind the Tier 0 `risk.max_loss_pct` envelope (T1-11: derived trailing/max-position/rug stops with explicit per-knob overrides and byte-identical legacy defaults), and feed measured prep-transaction fees into the `SOL_GAS_RESERVE_LAMPORTS` derivation (the static 20,000,000 lamports reserve is now strictly a fallback when no measurement exists).
- 0aa1ceb: feat(rebalance): lifetime per-position rebalance cap (`MAX_REBALANCES_PER_POSITION`).

  A position that keeps chasing the active bin pays swap/spread cost and a tx fee
  per reshape and can crystallize IL faster than it earns fees. The new
  `MAX_REBALANCES_PER_POSITION` (integer 0-1000, default `0` = off) caps how many
  times one position may be reshaped over its whole life.

  - **No schema change.** Lifetime rebalances ARE the append-only
    `position_events` rows with `event = 'REBALANCE'` (one per executed reshape,
    live and paper), so the count is a read of the existing ledger — no migration,
    no parallel counter that could drift.
  - **Risk gate 1a, one shared tail.** The live/paper decision risk tail counts
    the position's recorded rebalances and dispatches the integer
    `rebalance-count-cap` kernel; the risk gate blocks ONLY a REBALANCE whose
    count reached the armed cap, with an audited `[max-rebalances]` rejection
    naming the count and cap (plus warning memory). A disabled cap, a
    non-REBALANCE decision or an unreadable ledger read fails open — position
    management is never stranded by a read failure.
  - **EXIT sovereignty.** EXIT (and ENTER/HOLD) can never be blocked, for any
    count/cap pair: EXIT is approved at gate 1 before the cap gate, and the gate
    itself only matches `action === REBALANCE`.
  - **Formal parity.** Lean `rebalance_count_cap_blocked` with exit-sovereignty,
    default-off, enforcement and monotonicity laws (`Laws.lean`, zero `sorry`),
    and a Blood `rebalance-count-cap` family with 85 fixture rows,
    `bench/lean-parity.test.ts` vectors and `blood test` law replays.
    `bun run verify:lean` / `bun run verify:blood` stay green.
  - **Default-off.** `0` is completely inert: no ledger read, no kernel dispatch,
    and every existing profile behaves byte-identically.

- d2462ff: Wave A G1: add the opt-in filled-position time stop `NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS` (default `0` = off, `0`–`168`, no DB migration). A FILLED `normal-bidask` bid that is still strictly BELOW its entry band (100% token X, unrecovered) now EXITs with `[normal-bidask-filled-timebox]` once its deterministic age reaches the limit, so an unrecovered fill cannot hold the loss-side capital indefinitely. A bid that recovered into or above its band is never timeboxed (the OOR-above profit lock owns that state), an UNFILLED bid stays with `NORMAL_BIDASK_MAX_HOLD_HOURS`, and unknown band geometry never fabricates an EXIT. A confirmed crossing below known band geometry counts as fill evidence even when no in-range observation or fee was booked, and the stop is suppressed while the pool state is not fresh (a cached below-band observation cannot establish that the bid is still there). The pure `filled_timebox_exit` kernel is carried end to end: TS twin `filledTimeboxExitFires` in `engine/normal-bidask-lifecycle.ts`, Lean `filled_timebox_exit` with default-off/unfilled/recovered/age-monotonicity laws, Blood `filled_timebox_exit` with fixture parity, and a pure-Everystate `NormalBidAskFilledTimebox` TLA+ model with four negative controls.
- c3432c4: Add a read-only per-trade entry-overhead breakdown and opt-in cost controls (PRIS-234): model refundable DLMM position/bin-array/ATA rent vs sunk base/priority/prep-swap costs (`engine/overhead-breakdown.ts`, `bun run overhead-breakdown`), allow callers to request single-hop Jupiter routes (`onlyDirectRoutes`) and a lower prep-swap buffer (`prepBufferBps`), and document the $1.29 live overhead decomposition with no live default changes.
- b8cc878: BREAKING (default-on gate): pools whose quote leg (token Y) is not in `ALLOWED_QUOTE_MINTS` — default SOL + USDC + USDT + PYUSD + EURC — are now rejected at safety screening with an audited `[quote-allowlist]` decision. Exotic quote pools (SOL/HYPE, memecoin/SPCX, meme/meme) that previously reached the remaining safety checks no longer risk capital. Set `ALLOWED_QUOTE_MINTS=""` to disable the allowlist and restore the previous admission behavior (a startup warning names the disabled gate).

  Also adds the pure unified Net-EV entry scorer (`engine/net-ev-entry.ts`) behind the opt-in `NET_EV_ENTRY_GATE_ENABLED` gate (default off for paper A/B) with `NET_EV_MIN_USD`, `NET_EV_MIN_FEE_TO_COST_RATIO` and `NET_EV_HOLD_HOURS`, failing closed (`unknown-ev`) when fees or costs are unmeasured; enabling it also turns on the measured exit probe for the normal lane and both-major pools.

- 19d4237: Add measurement-only Phase 0 scaling instrumentation: an append-only per-cycle `equity_snapshots` time series (migration v73) written fail-open from the scan cycle with the wallet SOL/USDC/token USD split, open-position marks, total equity, equity in SOL and cumulative realized PnL; an opt-in (`EXIT_IMPACT_LADDER_SHADOW_ENABLED`, default off) structured shadow exit-impact ladder quoting fixed $100/$250/$500/$1000 sizes on the ENTER observation path (budgeted, fire-and-forget, 30s-spaced, never feeding a gate); and terminal-action decision-provenance counters (ENTER/EXIT/REBALANCE/SKIP by Blood primary, Blood fallback-to-TS and TS-only, per S4a–S4h assembly) exposed in the cycle log and `/v1/capabilities`. No ENTER/EXIT/rebalance/sizing verdict changes.
- 3350ea8: Extend the read-only `prism forensics --strategy-scorecard` report with hold-duration cohorts (`<15m`, `15m-1h`, `1h-4h`, `4h-12h`, `>=12h`, `unknown`) and quote-token cohorts (SOL/WSOL, USDC, stable-other, exotic, unknown), rendered in the Blood scorecard frame alongside the existing market-stage, ticket/overhead and fee-realization tables. Missing or negative timestamps land in `unknown` and unpriced closes stay `n/a` — evidence only, no live strategy knob or default changes.
- 9c69801: Tier 1 measured policy derivations (#888 Phase 3): bounded, fail-closed helpers in `engine/config/derived-policy.ts` with explicit static fallbacks and provenance. T1-12 derives unset swap-cost assumptions from the rolling median confirmed swap shortfall in settled receipts; T1-13 derives `EXIT_IMPACT_MAX_PCT` from measured expected-hold fee capture; T1-14 scales the envelope trailing stop by measured pool volatility; T1-15 scales the active-band depth floor from the derived ticket size; T1-16 surfaces the already-wired `deriveSolReserves` provenance in `prism config show`. Legacy profiles without `prism.toml` stay byte-identical and explicit operator overrides always win.
- 5e3d4aa: Wire the wave-riding exit state machine (`engine/wave-riding-exit.ts`) into the cycle exit evaluator behind the opt-in `WAVE_RIDING_EXIT_ENABLED` flag (default `false`, paper-first). Per-position `peakPnlBps`/`floorBps`/`waveArmed` state (plus the measured peak 1h fee flow used for fee-exhaustion decay) persists in SQLite metadata keyed by position id and is cleared on close, so restarts never reset the ratchet. The existing position-loss-cap and emergency exits run first and stay sovereign; stale/unknown marks and malformed persisted state fail closed without overwriting the blob.

  Add the opt-in paper A/B `MARKET_STAGE_POSTURE_ENABLED` flag (default `false`, paper-first) over existing market-stage verdicts: crash → enter-halt (EXIT sovereign), thin → tighter measured fee-APR floor and 0.5× ticket scale, growth → full configured sizing and win-churn eligible, reversal/unknown → neutral no-op. The regime posture is logged in the cycle `[market-stage]` audit row and on ENTER audit rows. Legacy behavior stays byte-identical with both flags off.

### Patch Changes

- 93b2de9: fix(accounting): stop the orphan sweep double-counting claimed-fee inventory and segregate actualized PnL rows.

  A claimed-fee leg whose conversion failed stays in the wallet and is retried by
  `fee_conversion_pending`, but the orphan settlement sweep could sell the same
  mint and the settlement actualizer then booked the full sale proceeds on top of
  the claim-time fee accrual (F4: ~$0.98 counted twice on one position+mint).

  - The orphan sweep now reserves `pending`/`partial` fee-conversion inventory
    (and defers when the queue is unreadable), selling only the wallet excess so
    genuine dust is never stranded. `terminal` rows stay sweepable — the retry
    budget is spent, so the sweep is the only recovery path.
  - Settlement finalization treats a conversion-lineage sale as inventory
    transformation: the group's realized credits the proceeds and drops the
    replaced claim-time booking from prior fees, and the same transaction debits
    `cumulative_fees_claimed_usd` and consumes the queue rows, so only the
    conversion shortfall/gain moves net PnL and a refinalize can never apply the
    debit twice.
  - `prism audit-pnl --json` reports an additive `actualization` block (F5):
    actualized-row and negative-residual counts, independently verified vs
    residual-forced segregation, replaced fee accrual, and a sale-vs-withdrawal
    cross-check against confirmed settlement job outputs. The Blood
    `pnl_audit_frame` document and every existing JSON field are unchanged.

- a00ab99: Add a read-only idle-book deployment report (`bun run idle-book` / `engine/deployment-cadence.ts`) that measures flat-book share and attributes each flat gap's ENTER rejections by gate and category, plus the always-deployed cadence policy note with the measured live evidence and exact opt-in knobs. No strategy defaults, risk gates, or live behaviour change.
- 8b4b9b1: Move the offline analytics/report/PNL integer decisions into a new Blood `analytics` kernel family (hold-bucket classification, closed-ledger quarantine classification, rule-attribution ENTER window pick, consecutive-win streaks) with fixtures/parity; report and forensics callers dispatch the kernel while the TypeScript oracles stay alive.
- 133195b: Harden the Cloudflare `prism-api` worker against request spikes (#1251): add a fast in-isolate per-IP 429 rate limiter ahead of auth/D1, cache hot GET responses (`/v1/stats/public`, `/v1/audit`, `/v1/errors/stats`), and pin single-attempt local API client behavior with tests.
- c9f847b: Bump the pinned Blood toolchain from 0.0.26 to 0.0.27 across the parity, canary and release workflows, the local bundle script and docs, refresh the verified release digests and the `uint` package lock, and clone the borrowed `str` in `tui_frame.emit_decision` for 0.0.27's ownership rules.
- 56ceaa6: Bump the pinned Blood toolchain from 0.0.27 to 0.0.28 across the parity, canary and release workflows, the local bundle script, the workflow pin tests and the docs, refresh the verified release digests (installer digest unchanged) and the `bsqlite`/`tls` package-lock hashes, and re-verify the kernel, frame and read-only ledger lanes on the new compiler.
- 99136f9: Bump the pinned Blood toolchain from 0.0.28 to 0.0.29 across the parity, canary and release workflows, the local bundle script, the workflow pin tests and the docs, refresh the verified release digests (the installer digest changed this time) and the `bsqlite`/`jsonrpc`/`mcp`/`tls`/`toml`/`uint` `package.lock` hashes, and re-verify the lane on the new compiler: `blood rewrite` reports 0 files to change, all 54 kernel families (19,143 fixture rows, unchanged by a full regeneration), 17 text renderers and 15 read-only ledger reads agree, and `blood check` / `blood test` (391/391) are clean with no new lint findings.
- 0bf9628: Bump the pinned Blood toolchain from 0.0.29 to 0.0.30 across the parity, canary and release
  workflows, the local bundle script, the workflow pin tests and the docs, refresh the verified
  release digests (the installer digest is unchanged this time) and the `package.lock` refs to
  `v0.0.30` (commit `c28f09053cb2`, all eight dependency hashes byte-identical), and re-verify the
  lane on the new compiler: `blood rewrite` reports 0 files to change, `blood load` / `blood check`
  are clean, every kernel family, text renderer and read-only ledger read agree, `blood test` is
  391/391, and `blood lint` output is byte-identical between the two compilers (88 findings:
  74 advice + 14 warnings, no new finding) — the tightened ownership rules and the new
  `pkg/grammar` compile limit needed no source change in `native/blood/`.
- c04301c: Harden the Blood kernel NDJSON wire contract: accept only exact, correlated batch responses (declared count, response count, order and per-item family must match the request; unknown/duplicate request ids, missing results, stray items and failed batches that carry results or a lying count fail closed as `protocol_error`), cap response frames at 4 MiB, treat truncated frames as protocol errors, and restart the worker/sidecar cleanly after a violation. Additive top-level response metadata stays tolerated for forward compatibility, while required correlation fields remain strictly validated. Adds negative wire-contract tests (reordered, omitted, duplicate, wrong-family, unknown-id, count-lie, failed-batch results/count, truncated and oversized frames) against both transports.
- d3fddc0: Fix the Blood `clmm-paper` runtime wire contract: make the fixture-harness `expected_*` fields optional on the Blood case structs so the Raydium and Orca candidate payloads (which omit them) decode instead of failing every admission with `malformed_args`, and add a real-binary contract test that replays every wired family's production payload through `prism-blood-kernels serve`.
- b33e64c: Make the Blood `config-layers` kernel the primary path for the config loader's `config.toml` + `.env` document normalization (TOML parse/flatten/admission, dotenv parse, TOML/.env/env precedence and redaction), with the TypeScript loader kept as the fallback on outage and the parity oracle. The emitted document is byte-identical between both paths on every fixture; typed AppConfig validation, defaults, derived policy and the prism.toml/preset/DB layers stay TS. Adds a fallback/primary parity regression suite and documents the dotenv/f64 adapters and the known `-0.0` / >safe-integer divergences.
- a411ac8: Harden Blood child-process custody. Every runtime Blood spawn (kernel worker, frame/query runner, DI sidecar and orchestrator supervisor) now builds its environment through a centralized `bloodChildEnv` allowlist instead of inheriting `process.env`, `PRISM_BLOOD_*_PASS_ENV` entries with secret-shaped names/values are refused with redacted config issues, and the pre-alpha `config-layers` kernel never receives `.env` secrets or raw env-only TOML values (TypeScript parses/restores them after the kernel round-trip, with a TS fallback when a rewrite cannot be proven lossless). Real-child-process tests assert the boundary.
- 4f1ec92: Blood kernel binary now boots through the 0.0.27 DI entrypoint with a fail-closed
  `tls.Disabled` layer; adds a bench-only supervisor test measuring sidecar RSS and latency.
- 4400bb0: Add an opt-in Blood DI sidecar supervisor behind the default-off
  `PRISM_BLOOD_SIDECAR_SUPERVISOR` flag (allowlisted secret env, spawn/readiness/EOF
  and orphan reaping, bounded restart/backoff with a circuit breaker, pending-request
  rejection on crash, structured correlation-id logs, binary re-resolution, config
  validation and fail-closed `tls.Disabled` capability selection). The existing
  `BloodKernelWorker` remains the default transport.
- fc50935: Add the default-off shadow enter-quality decision assembly (Blood orchestration slice S4d): the `enter-quality` family in `native/blood/enter_quality_kernels.blood` decides the shared ENTER quality gate precedence over the per-gate firing verdicts of `checkEnterQualityGates` (runner-drift gate, regime gate, TA gate, drift gate, falling-knife gate, overextension gate, fee/IL gate, fee-volatility gate, LVR gate): winning gate tag, REJECT/PASS action and the ordered firing-gate list. Adds a pure TS oracle (`engine/blood-enter-quality.ts`), a generated 512-case fixture, a stateless `enter_quality_inputs`/`enter_quality_verdicts` orchestrator-v1 round-trip and a shadow compare at the live `checkEnterQualityGates` call site. No live behaviour change: TypeScript stays authoritative, the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow` (default off), and keys/signing/RPC/TLS/HTTPS/ledger writes stay in TypeScript.
- a002dfa: feat(blood): default-off shadow capacity-style ENTER skip-ladder decision assembly slice S4e (`enter-skip`, orchestrate orchestrator-v1)
- 5cefa52: Add the default-off shadow exit-ladder decision assembly (Blood orchestration slice S4b): the `exit-ladder` family in `native/blood/exit_ladder_kernels.blood` decides the normal-lane economic exit precedence over the per-gate firing verdicts of `firstEconomicExit` (winning gate, EXIT/HOLD action, confidence in ppm, ordered firing gates), with a pure TS oracle (`engine/blood-exit-ladder.ts`), an exhaustive 256-case generated fixture, a stateless `exit_ladder_inputs`/`exit_ladder_verdicts` orchestrator-v1 round-trip and a shadow compare at the live call site. No live behaviour change: TypeScript stays authoritative, the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow` (default off), and keys/signing/RPC/TLS/HTTPS/ledger writes stay in TypeScript.
- 1836c0d: Add the default-off shadow exit-ordering decision assembly (Blood orchestration slice S4c): the `exit-ordering` family in `native/blood/exit_ordering_kernels.blood` decides the deterministic capital-protection ladder precedence over the per-gate firing verdicts of `checkDeterministicExits` plus the `decidePositionExit` ordering (bonus-stage forced exit, bonus/maker-unwind suppression, the normal-lane economic ladder or its trailing-only cached branch, and the scale-in fallback): winning outcome tag, EXIT/REBALANCE/HOLD action, confidence in ppm and both ordered firing-gate lists. Adds a pure TS oracle (`engine/blood-exit-ordering.ts`), a generated 2,201-case fixture, a stateless `exit_ordering_inputs`/`exit_ordering_verdicts` orchestrator-v1 round-trip and a shadow compare at the live `decidePositionExit` call site. No live behaviour change: TypeScript stays authoritative, the flag stays `PRISM_BLOOD_ORCHESTRATOR=shadow` (default off), and keys/signing/RPC/TLS/HTTPS/ledger writes stay in TypeScript.
- 4c50a63: Rescale the Blood `fee-il` decision model from nano-USD to integer micro-USD (the F8 `engine/fixed-usd.ts` contract), removing the ~$9.007M numeric-grid cutoff that silently dropped fee/IL EXIT protection for deeper pools. Fees/TVL now stay inside the exact JSON-safe integer grid up to $9,007,199,254.74, so pools through $1B+ TVL keep the capital-protection EXIT and the ENTER/candidate gates. A model still outside the grid is a deterministic domain rejection: the EXIT fires (never silently degrade an open position to "no exit") while the ENTER floor and candidate leg fail closed, every rejection increments the new per-family `domainRejections` soak counter (`/v1/capabilities` → `bloodKernel.families`) and logs an explicit warning. The EXIT decision now carries the domain-rejection provenance end to end, so the live audit reason names the numeric-grid domain rejection and protective EXIT instead of falsely claiming the measured ratio is below 0.5. Adds cutoff parity fixtures/tests on both sides of $9.007M plus $50M/$500M/$1B, a kernel-level deep-pool domain pin, a distinct-reason unit test, and the replay Blood dispatch uses the same domain policy.
- 7c06bc8: feat(blood): default-off shadow launch-lane decision assembly slice S4g (`launch-lane`, orchestrate orchestrator-v1)
- 20ce851: Preserve full IEEE-754 double precision in the Blood read-only `ledger-audit`, `forensics-ledger` and `report-ledger` numeric projections: switch their `printf('%.17g', ...)` transport cells (and the matching TypeScript parity oracles) to the alternate-form-2 `%!.17g` flag, matching `audit-replay-ledger`. Values whose shortest round-trip text needs 17 significant digits (for example `0.10000000000000002`) are no longer truncated to ~16 digits, and each ledger suite gains a seeded-double regression test asserting the Blood read matches the TypeScript value exactly.
- 2288719: Port the Wave 5 pure entry guards into the Blood integer-kernel suite: `native/blood/net_ev_kernels.blood` (micro-USD / bps net-EV verdict with the exact cross-multiplied fee/cost leg and fail-closed `unknown-ev`) and `native/blood/quote_allowlist_kernels.blood` (fail-closed quote-mint allowlist with the empty-allowlist opt-out), registered in `prism_kernels.blood` and the parity gate with generated 1:1 fixtures (`net-ev` 168 rows, `quote-allowlist` 140 rows) and integer oracles. Thin shadow-parity clients (`engine/blood-net-ev-kernels.ts`, `engine/blood-quote-allowlist-kernels.ts`) dispatch behind the opt-in worker/shadow flags and fall back to the unchanged TypeScript verdicts; the families join the soak probe and the real-binary wire contract test.
- 75cda13: Add `docs/blood-orchestration-design.md`: a read-only feasibility spike for hosting
  the orchestration loop (`engine/cycle/`, ~49.8k LOC plus ~16.3k host glue) in a
  Blood process over the 0.0.28 DI entrypoint, `tls.Disabled` and the existing DI
  sidecar supervisor. It maps the per-tick boundary (scheduler/state machine, 39
  kernel dispatch sites across 15+ families, 42 DB read and 74 DB write callsites,
  95 adapter/RPC callsites, 6 HTTPS feed services, 21 Effect services), splits what
  can live in Blood (scheduler, tick state machine, decision pipelines) from what
  stays in the TS supervisor (secrets, signing, RPC/TLS, SQLite writer, process
  hosting), defines the additive `orchestrator-v1` NDJSON tick protocol, and sets
  the first safe slice (S1: default-off shadow scheduler dispatching one kernel
  batch per refresh tick, supervisor-driven clock/wake-ups, atomic seq-keyed tick
  commit, drain-first shutdown), the policy reconciliation (S0–S4 stay inside the
  dual-lane rule; S5–S6 need an explicit owner policy change), and LOC estimates
  and a step order. No behaviour change, no
  production switch, no config keys added.
- bb7890e: Add Blood orchestration slice S3: the default-off shadow orchestrator gains a
  reader-only SQLite input path. When the TypeScript supervisor sends a resolved
  `ledgerPath` in `scheduler_config`, Blood's `orchestrate` child opens the
  Prism ledger through bsqlite's reader constructor (`Database.open` — the write
  constructors are never called) and echoes the ledger inputs back in
  `tick_decisions.decisions.ledgerInputs`: active/pending-close/closed position
  counts, the closed realized USD total in micro-dollars, the schema version and
  the `cycle_health` heartbeat timestamp. The TypeScript oracle in
  `engine/blood-orchestrator-ledger.ts` drives the generated parity fixture and
  the shadow comparison of every tick; a missing or unreadable ledger simply
  omits `ledgerInputs`. Single-writer duty, migrations and backups stay in
  TypeScript, `PRISM_BLOOD_ORCHESTRATOR=shadow` is still the only opt-in and no
  live behaviour changes.
- 46bc48c: Expose per-label primary-mode counters (`primaryByLabel`: `decisions`, `mismatches`, `fallbacks` for the eight S4a–S4h assemblies plus the schedule resolver) on the read-only `/v1/capabilities` `bloodOrchestrator` block, with OpenAPI and contract updates, so the S6 cutover gate G3 can attest per-assembly exercise. Aggregates, defaults and behaviour are unchanged.
- 6448ec8: Add Blood orchestration slice S2: the default-off shadow scheduler state
  machine over orchestrator-v1. Blood's `orchestrate` subcommand now answers a
  `scheduler` state snapshot with a `schedule` plan (start-to-start pacing wake
  kind, risk sub-tick slicing and guard, heartbeat staleness/age, overrun and
  integer cycles/day), and `risk_subtick` ticks carry the supervisor's interval
  anchor. The TypeScript oracle in `engine/blood-orchestrator-scheduler.ts`
  drives the parity fixture and the shadow comparison of every cycle snapshot,
  wait-loop step and heartbeat check; the TS loop stays authoritative with the
  flag unset and no live behaviour changes.
- 3a26d2c: Add the default-off Blood orchestration slice S1: a new Blood `orchestrate`
  subcommand speaking the additive orchestrator-v1 NDJSON protocol (ready/config/
  tick inputs/decisions/applied/aborted/shutdown), a TypeScript orchestrator
  supervisor with allowlisted env, restart backoff/circuit breaker, timeouts and
  stderr redaction, and shadow glue in the scheduler loop that feeds the exact
  market-gate kernel batch on refresh ticks and compares Blood decisions with the
  TS path. Behind `PRISM_BLOOD_ORCHESTRATOR=shadow` only; with the flag unset no
  child spawns and live behaviour is unchanged. Includes the read-only
  `bloodOrchestrator` capabilities telemetry, a generated parity fixture with
  `verify:blood` coverage, and tests.
- 9200057: feat(blood): default-off shadow rebalance-lane decision assembly slice S4f (`rebalance-lane`, orchestrate orchestrator-v1)
- 5b3deee: Add the `scoring` Blood kernel family (LP-score diagnostic classification/weighted score/coverage guard/profit source, System One observed-event calibration labels and promotion-readiness threshold checks) with Lean twins, 183 fixture rows and fixed-point quantization agreement sweeps bounded by ≤1e-7 relative.
- 86f4b88: Expose read-only Blood sidecar supervisor telemetry on `/v1/capabilities`
  (`supervisorEnabled`, `correlationId`, `circuitOpen`, `rejectedPending`,
  `sidecarRssKb`; the existing `restarts` counter now reports supervisor restarts
  when the supervisor is enabled) so the canary A/B soak can be measured. Zero
  behavioural change while `PRISM_BLOOD_SIDECAR_SUPERVISOR` is off.
- 4bfd0ad: Widen the Blood parity lane into TA indicator and System One advisory math (slice 4): extend `exit-ta-guards` with fixed-point Fibonacci support state, ATH bid-ask proximity, exhaustion policy resolution, entry-dip planning and profit-lock kernels; add the `range-stats` family for integer lifetime range counters and registry/threshold kernels; extend `systemone` with observed-event labels, expectancy-lift cohort flags, stress-halve sizing, daily-budget/chunk checks and cache-key buckets. TypeScript remains the oracle, with TS twins kept in place; float-heavy series math (Bollinger sqrt, MACD EMA, Supertrend ATR, geometric width pow/log, Brier scores) stays TypeScript.
- bc4e4f4: feat(blood): default-off shadow weighted-score ordering decision assembly slice S4h (`weighted-score`, orchestrate orchestrator-v1)
- c039a42: Chaos drills: add deterministic fault-injection drills for RPC 429 storms with failover mid-EXIT, stale blockhash reconciliation, split-brain primary/fallback close verification, and priority-fee spikes during an active-bin drop, asserting zero double-broadcast and zero `audit-pnl` drift.
- b1993d3: Chunk every adapter `getMultipleAccounts` read at 10 accounts per request so restricted public fallback RPCs (which reject wider batches with `-32602` / "A maximum of 10 accounts is allowed") stop failing and triggering 429 failover loops. Results keep the same order, per-key nulls, context staleness, and error propagation; restricted and unrestricted RPCs see identical values.
- d559873: Read-only realized fee-vs-IL decomposition and a causal entry-veto simulator on the strategy scorecard: `prism forensics --strategy-scorecard --json` now carries a `vetoSimulation` block per cohort that splits every closed row into claimed fees and the liquidity leg, buckets the IL-dominant share by hold duration and quote leg, and replays candidate entry vetoes (pool prior loss, pool fee-vs-IL memory, pool fee-vs-IL coverage, exotic quote leg) strictly causally with a chronological train/test split. Diagnostic only — no gate is armed and no strategy default changes.
- 5a365b3: Harden `prism config migrate` for the v2→v3 rollout: activating `prism.toml` now pins eligible pre-migration Tier 1 snapshot values (round-trip thresholds, lane TVL floors, scan topology, min-ticket floor, loss stops, measured swap costs, SOL reserves) explicitly into `config.toml`, and pins the T1-13/T1-14 runtime policy outputs (`EXIT_IMPACT_MAX_PCT`, `TRAILING_STOP_PCT`) so the migration preserves the v2 exit policy instead of activating derivation. The runtime-only `tier0Active` and derivation-branch markers are excluded from the equivalence diff; residual deltas (such as `maxLossPct` when v2 never set `MAX_LOSS_PCT` and the preset supplies the envelope) remain visible and still require `--force` or operator action under `--verify-equivalent`. Adds a production-shaped v2 fixture integration test covering dry-run zero drift, secret isolation in `.env` (0600), pubkey-list array formatting, `config show` provenance, and deep-equal AppConfig before/after apply.
- 8f9218c: Config surface diet phase 2: delete the dead `prismVec0Path` `AppConfig` field (the `PRISM_VEC0_PATH` env key stays, read directly by `engine/db.ts`) and emit a loader deprecation warning — still honoring the value unchanged — for `MARKET_SCAN_MIN_TOKEN_MCAP_USD`, `VOLATILITY_EXIT_STDDEV`, and the four legacy `*_CYCLES` cycle duals (the deprecated-key registry), surfaced by `prism doctor`. No key is retired, no shipped profile changes, and no gate behaviour changes.
- 38f0c1f: Config surface diet phase 3: state the direct-env-read contract for the six env-only keys that have no layered `AppConfig` value (`BASE_RPC_URL`, `BSC_RPC_URL`, `EVM_PRIVATE_KEY`, `PRISM_CONFIG_DIR`, `PRISM_DATA_DIR`, `PRISM_VEC0_PATH`) in `DIRECT_ENV_READ_CONFIG_KEYS`, document them honestly as `process.env` reads, gate that claim in `docs:audit`, and lock it with contract tests. No key is retired or deleted, no shipped profile changes, and no runtime behaviour changes.
- 2a6bedc: Config surface diet phase 4: retire the six deprecated config aliases — `MARKET_SCAN_MIN_TOKEN_MCAP_USD`, `VOLATILITY_EXIT_STDDEV`, `OOR_GRACE_PERIOD_CYCLES`, `OOR_RECOVERY_LOOKBACK_CYCLES`, `TRAILING_STOP_CONFIRM_CYCLES`, `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` — into `RETIRED_CONFIG_KEYS`, delete their read sites (including the duplicate raw-env MCAP read in `engine/market-gate.ts`), the deprecated-key warning path, the three legacy DB-sidecar specs, the legacy cycle-resolution branch, and the `volatilityExitStddev` `AppConfig` field. Effective cycle windows are duration-only (`*_MS`) and the volatility gate is price-bps only. Old profiles/env pins still load safely and are diagnosed as retired; no shipped profile changes. The live `prism-new` pins (`VOLATILITY_EXIT_STDDEV=8`, `MARKET_SCAN_RUNNER_CONFIRM_CYCLES=2` at a 300s cadence) need the documented `*_MS` / bps migration to preserve behaviour exactly. See `docs/config-surface-diet.md`.
- a264a63: Add the config-surface diet classification doc (624 known keys, 21 retired keys, alias register, T1 derivation pruning list), drop stale retired-lane rows from the config audit, and lock the retired/unknown-key compatibility contract with a profile regression test. No config default, gate, or live behaviour changes.
- 421ce04: refactor(engine): split the last three large cycle modules (`live-pool-screening`, `scan-universe`, `live-decision-risk`) into stage-scoped helper modules under 1,200 LOC each, with narrowed stage runtime/frame types and explicit replay-lane blocker classifications.
- 143d6b3: Split the launch-mode exit lifecycle and runner scale-in helpers out of `engine/cycle/live-exit-evaluation.ts` into a new `engine/cycle/live-exit-launch.ts` factory (`createLaunchExitHelpers`), shrinking the exit-evaluation module below the file-size ratchet with behavior unchanged (#889 slice 16).
- 662ae5a: Ledger read-path hardening from the Database Deslop audit (`docs/db-deslop-audit.md`): migration v71 adds four additive indexes for the daily-stats verdict join, the unreported fee-claim arm and the settlement ledger list; the metadata prefix reads switch from a full-scan `LIKE` to an index-usable key range; `pool_snapshots` / `raydium_pool_snapshots` upserts use `ON CONFLICT DO UPDATE` instead of `INSERT OR REPLACE` so a re-imported row keeps its id; and five read-then-write transactions open with `BEGIN IMMEDIATE` so a concurrent CLI writer cannot turn them into `SQLITE_BUSY`. No returned rows, schema columns, or defaults change.
- 8c94808: Split the legacy v1..v57 schema migrations out of `engine/db.ts` into `engine/db/migrations/` (migration runner and chain behavior unchanged, MAX_SUPPORTED_DB_MIGRATION_VERSION stays 64), slim the opt-in-only zero-fee `RevenueConfigService` fetch/cache path, and record the `cloudflare/` cold-archive ADR (never delete D1/KV/R2/Vectorize data before a verified export).
- 37dd87a: Move the quantized decision-core guards (yield-regression, trailing breach counter, loss-cap, IL dominance, hot-window, exit ladder and pre-candidate precedence) into the new Blood `decide-guards` kernel family with 83 frozen parity rows; the live yield-regression and trailing-breach gates now dispatch Blood primary and the offline replay mirror is pinned against the same family.
- ea58749: DLMM Pro paper fee accrual now attributes each fee to the pool's output-token collect mode (`pool_config.collect_fee_mode`: OutputToken or OnlyY): a live-mirror dump's fee is booked as quote cash (Y) and does not depreciate with the crashing X mark, a two-sided OutputToken pump's fee is attributed to X, and an unpriced output token credits nothing instead of a fabricated fee. The DAMM v2 recorder now captures additive fee-scheduler decay metadata (`fee_rate_current_ppm` vs steady-state `fee_rate_ppm`, `fee_scheduler_has`/`active`/`mode`/activation/age/sniper-tax) and never records a transient launch sniper-tax rate as the steady-state fee, so offline venue scorecards no longer extrapolate decaying launch fees as steady-state APR.
- f46d1aa: Engine cycle performance: batch the candidate screener's per-pool Blood kernel round-trips (fee-rate band, volume-authenticity floor, bin-utilization) into one round-trip per phase, measure in-memory fetch request bodies without a WHATWG Request copy in the wire meter, and reuse the wire-bytes logger instead of rebuilding it every cycle. No behaviour changes.
- d6e30dd: Abort a live ENTER before signing when its funded range would initialize new DLMM bin-array accounts. Bin-array rent is a shared pool-level reserve (~0.07143744 SOL per 70-bin array) that is never refunded when the position closes, so the default-on `ENTRY_ABORT_NEW_BIN_ARRAY_RENT` gate now refuses a CONFIRMED new array with an audited `[new-bin-array-rent]` reason naming the exact count, SOL rent and USD value (never a fabricated USD figure without a live SOL price). The check runs before entry-prep funding when the deposit shape is known and again inside the adapter before `initializePositionAndAddLiquidityByStrategy`; an unreadable account read fails open, and EXIT/reclaim paths never consult the gate. The integer predicate carries Lean kernels/laws (`new_bin_array_rent_lamports` / `new_bin_array_rent_abort`) and a shadow-parity Blood `bin-array-rent` family with 57 fixture rows.
- ed28dd4: Add a read-only exit-band counterfactual replay for the live ledger (`engine/exit-band-policy.ts`, `bun run exit-band` / `scripts/exit-band-report.ts`, `docs/exit-band-policy.md`). It replays position-loss-cap, confirm-poll, trailing-stop, fee-decay and net-bleed thresholds over a reconstructed per-position mark path and reports win rate, expectancy, total PnL, max drawdown and saved-loser outcomes as a sensitivity curve. No live default, risk gate, config key or exit-path wiring changes.
- 95b4f79: Add opt-in per-pool loss cooldown (`DLMM_PRO_PAPER_LOSS_COOLDOWN_MS`, default 0 = off) and trailing take-profit (`DLMM_PRO_PAPER_TRAILING_TP_ACTIVATION_PCT` / `DLMM_PRO_PAPER_TRAILING_TP_DROP_PCT`, default 0 = off, inert on misconfigured pairs) to the shared CLMM / DLMM Pro paper lane, persisting the equity high-water mark in additive nullable `peak_equity_usd` columns (migration v66) with stop-loss and fixed take-profit sovereignty preserved.
- 29c1090: Add the `NormalBidAskFlip` pure-Everystate TLA+ lifecycle spec (fixed + five single-defect negative controls) for the normal-lane below-spot SOL Bid → maker-unwind Ask flip, pin it end-to-end in `bench/normal-bidask-maker-flip.test.ts`, and harden the maker-unwind wiring's fee-included PnL percentage, base-fee, and non-finite relist-gas/SOL-price domain guards.
- 32111fc: Add pure-Everystate TLA+ state-machine specs for the AX-CAP derived capital policy (`native/tla/CapitalPolicy.tla`: `CapitalPolicyFixed.cfg` plus negative controls `CapitalPolicyRefusedEnterBuggy.cfg`, `CapitalPolicyFloorBuggy.cfg`, `CapitalPolicyCeilingBuggy.cfg`, `CapitalPolicyDeployedCapBuggy.cfg`, `CapitalPolicyExitBlockedBuggy.cfg` for `RefusedNeverEnters`, `TicketRespectsFloor`, `TicketRespectsCeiling`, `DeployedRespectsCap`, `ExitNeverBlockedByCapitalRefusal`) and the win-aware daily churn cap (`native/tla/WinAwareChurnCap.tla`: `WinAwareChurnCapFixed.cfg` plus `WinAwareChurnCapLossBonusBuggy.cfg`, `WinAwareChurnCapUnpricedBonusBuggy.cfg`, `WinAwareChurnCapExceedBuggy.cfg`, `WinAwareChurnCapExitBlockedBuggy.cfg` for `LossNeverGetsWinBonus`, `UnpricedNeverGetsWinBonus`, `EntriesNeverExceedEffectiveCap`, `ExitNeverBlockedByChurnCap`), registered in `scripts/tla-verify.sh`. `CapitalPolicy` models the explicit `OverheadFloor` + `StaticMinTicketFloor` effective floor, negative-static-floor refusal, ceiling/deployed derivation guards, lower-clamped position count and `StaticCeiling` + deployed ceiling ticket bounds; `WinAwareChurnCap` includes an explicit zero-PnL `"breakeven"` outcome (fail-closed to `BaseCap`) and a UTC `DayReset` that preserves `latestClose`/`effectiveCap` while resetting `entriesToday`.
- 9f868db: test(tla): model the Base/BSC EVM live micro-canary safety contract

  Adds the pure-Everystate `EvmMicroCanary` model plus one fixed and six
  falsifiable negative-control configs. The model covers the multi-step
  canary lifecycle: exact-allowance approvals with the BSC USDT non-zero
  reset, `eth_call` preflight before every submit, strictly sequential
  nonces (a failed preflight never consumes one), per-ticket and slot caps,
  and EXIT sovereignty while the live switch is off, gas is high, or the
  slot book is full. Each of the six defect switches is registered as a
  `must-fail` control that first-violates exactly its named invariant.

- c7ff55e: Add the pure-Everystate TLA+ specification `native/tla/PostEntrySecurity.tla` for the continuous post-entry security re-check of held positions (Issue #554 Track 1, PR #1335), with `PostEntrySecurityFixed.cfg` plus five negative-control configs registered in `scripts/tla-verify.sh`: `PostEntrySecurityBlacklistExemptBuggy.cfg` (`AllowBlacklistExempt` -> `BlacklistAlwaysExits`), `PostEntrySecurityHardRiskExemptBuggy.cfg` (`AllowHardRiskExempt` -> `HardRiskBeatsVerified`), `PostEntrySecurityOutageLiquidateBuggy.cfg` (`LiquidateOnProviderOutage` -> `ProviderOutageDefersFreezeExit`), `PostEntrySecurityFreezeExemptBuggy.cfg` (`IgnoreFreezeExemption` -> `StablecoinOrVerifiedFreezeExempt`), and `PostEntrySecurityCooldownLostBuggy.cfg` (`DropSecurityTagOnExistingExit` -> `SecurityExitArmsCooldownAtZeroMin`). The model covers the blacklist-never-exempted / Jupiter-isSus / GoPlus-hard-risk / untrusted-freeze precedence, tri-state provider verification (an `"unknown"` outage defers freeze-only liquidation), the stablecoin and verified freeze exemptions, `FREEZE_SMART_SCREENING`, and the `[post-entry-security]` tag augmenting a pre-existing hot-window EXIT while arming the long `"loss-cap"` cooldown on close at `MIN_REENTRY_COOLDOWN_MS = 0` (`LOSS_CAP_COOLDOWN_MS > 0`).
- cebdc23: Add two pure-Everystate TLA+ specifications with fixed models and 9 negative controls: `native/tla/WaveRidingExit.tla` (Issue #554 M1 wave-riding exit state machine aligned 1:1 with `engine/wave-riding-exit.ts` — security-breach and hard-stop exit sovereignty, monotonic peak, deterministic ratcheting trailing floor, and fail-closed unknown observations) and `native/tla/NetEvEntryGate.tla` (PR #1319 Wave 5 unified Net-EV entry gate — unknown fail-closed, below-MinNet and low fee/cost ratio including measured zero-cost branch never enter, and EXIT never blocked by the ENTER-only gate), all 11 configs registered in `scripts/tla-verify.sh`.
- 55fd30d: Fee-conversion retries now slice a failing chunk down the dyadic ladder (full → 50% → 25%) on Jupiter's 6001/0x1771 slippage failures and the adapter's simulated min-out mismatch, not only on the 100 bps price-impact cap, so a small illiquid sale re-quotes a smaller chunk instead of terminalizing after six identical failures. Merging a newly claimed amount into a pending row also revives its retry budget (attempts reset, next retry back to the base backoff) instead of inheriting attempts spent on an earlier dust amount.
- 5ed366a: Isolate the default-off System One advisory surface behind the `AdvisoryPlugin` seam (`#889`): the engine runtime now talks to an optional `AdvisoryHost` loaded only through a guarded dynamic import when `SYSTEMONE_ENABLED=true`, so the default engine path imports and executes no System One module. System One wiring (shadow consult, deferred batch queue, budget reservation, verdict persistence/linkage, gate hydration, retention, DB close-annotation hook) moved into `engine/cycle/systemone-plugin.ts`; config normalization moved to the neutral `engine/config/advisory-settings.ts`; the Blood report kernel moved to `engine/systemone-report-kernel.ts`. Behaviour unchanged.
- 17c587f: feat(measurement): expose LP health KPIs and close the backtest/audit-replay survivorship gap.

  Strictly measurement/reporting: no ENTER/EXIT, sizing, rotation, risk or
  settlement behavior changes.

  - **LP health KPIs.** `prism report --json` now adds optional
    `performance.feeRetentionRatio` / `performance.roundtripRate`
    (+ `roundtripTrades`) and `prism forensics --json` adds a top-level
    `lpHealth` block. Both use the new pure `engine/lp-health-kpis.ts`:
    `feeRetentionRatio = Σ realized / Σ claimed swap fees` over priced closes
    (null when gross fees are not positive; rewards stay out of the fee-pure
    denominator — the market baseline is ~0.18); `roundtripRate = round-trip
    closes / priced closes`, where a round-trip close earned fee/reward income
    and still ended net negative (fees fully given back). Unpriced closes are
    counted and disclosed, never assumed to be zero PnL. The frozen report
    envelope gains optional fields only, and the Blood `report`/`forensics`
    frames ignore the additive document fields.
  - **Backtest survivorship.** A requested replay pool with no snapshots (a
    dead/collapsed/rugged pool) used to return `null` and silently vanish from
    `prism backtest --json`. Every requested pool is now retained: unreplayable
    pools appear in `skippedPools` with `requested: true` and an explicit reason
    (`db-missing` / `read-error` / `no-snapshots`), and the report carries an
    additive `survivorship` block (requested/analyzed/skipped counts,
    `coverageRatio`, `complete`, and a disclosure note) so aggregate ROI / win
    rate / PF can never pretend to cover a universe it dropped. Reading replay
    thresholds no longer creates a missing ledger as a side effect.
  - **End-of-strip mark.** A position still open when the replay strip ends is
    now marked to the final tick in `finalValueUsd` / `netPnlUsd` instead of
    being left at its booked size (which silently omitted a collapsed pool's
    last mark-down). It is disclosed as `openPositionAtEnd` +
    `openPositionMarkDeltaUsd` and deliberately stays out of the realized-exit
    win-rate/profit-factor census.
  - **Audit-replay survivorship.** `prism audit-replay --json` now adds
    `unpricedCount` / `unpricedDepositedUsd` to each cohort and a `survivorship`
    block with `worstCaseNetPnlUsd` / `worstCaseWinRate` /
    `worstCaseProfitFactor`, treating every unpriced close as a full-deposit
    loss and counting unpriced-without-deposit rows separately. A collapsed pool
    whose withdrawal could not be priced can no longer improve measured
    fidelity by disappearing from the cohort.

  Tests: new `bench/lp-health-kpis.test.ts`,
  `bench/backtest-survivorship.test.ts`, `bench/audit-replay-survivorship.test.ts`
  (E2E CLI runs writing artifacts under `bench/tmp-e2e/`), plus the updated
  seeded backtest golden whose open-position mark is now included.

- a7d1233: Seed the market-stage SOL/USD daily ring from measured ledger closes on cold start, carry over the last persisted stage on a cycle-0 warm start (no spurious unknown overwrite), and add a `prism forensics` market-stage PnL/win-rate attribution report.
- 43dba73: Default-off, paper-only pool fee-vs-IL memory ENTRY veto (`PAPER_ENTRY_FEE_IL_MEMORY_ENABLED` / `PAPER_ENTRY_FEE_IL_COVERAGE_ENABLED`). Skips a paper ENTER through the audited quality-gate path when a prior close on the same pool (closed strictly before the entry, valid order) claimed fees and still lost more to the non-fee leg than those fees returned, or when the pool's prior decomposed closes together captured less in fees than the non-fee leg lost — the same causal rule as the PRIS-239 simulator (`engine/cohort-fee-il.ts`). Unknown history fails open, both flags default off, and the gate never fires when `PAPER_TRADING !== true`; live behavior is unchanged.
- 2a43440: Add two default-off, paper-only ENTRY quality gates from the loss-anatomy study (`PAPER_ENTRY_FEE_IL_FLOOR_ENABLED` / `PAPER_ENTRY_FEE_IL_FLOOR_MIN`, `PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED` / `PAPER_ENTRY_CONFIDENCE_FLOOR_MIN`). Live entries, exits and every risk/safety gate are untouched; the fee/IL gate fails open when fees are unmeasured.
- 6df1db2: Add a defense-in-depth pre-sign program-ID allowlist at every live Solana signing boundary (`engine/tx-program-allowlist.ts`): entry, exit, atomic rebalance/init-bin-array, fee and reward claims, platform-fee transfer, empty-position reap, ATA rent reclaim, and Jupiter swap settlement all assert immediately before `sign()`/`partialSign()` that every TOP-LEVEL instruction program id is on a code-reviewed allowlist (Meteora DLMM, SPL Token/Token-2022, ATA, System, ComputeBudget, Memo, Jupiter v6; the verified swap DEX preset for Jupiter-built transactions). Unknown programs and unresolved address-lookup-table program ids fail closed with the program id, instruction index and signing context, and never reach the signer. The existing `PolicyGuardedSigner` now shares the same instruction resolver and presets (correcting an invalid 31-byte Lifinity literal to the on-chain Lifinity v2 program id). Strictly TypeScript at the signing boundary: no transaction bytes, keys or signer material cross the Blood custody boundary, and no new env/config surface is added.
- 66eeda9: Harden the public prism web worker install/quickstart asset routes with the full security-header set (`Content-Security-Policy`, `X-Frame-Options`, `Referrer-Policy`, `X-Content-Type-Options`) on success, 405 and 502 responses, add a zero-dependency post-deploy verifier (`cloudflare/scripts/verify-prism-web.ts`) covering HTTP 200, SHA-256 parity with `main`, strict UTF-8, headers and 404/405 paths, and document the prism cutover and legacy `prism-web` decommission checklist.
- 65ddb91: Settlement actualization skips on a confirmed sale now emit an informational `settlement_actualization_skipped` notice with the sale coverage percentage and reason, instead of a critical `settlement_failed` alert. Genuine settlement failures keep the critical alert.
- 072459d: Model the bid-ask flip REBALANCE and the paper SOL deep-bid research launch lane in offline replay. `BIDASK_FLIP_ENABLED` now reshapes an OOR-below `entryDistribution="bidask"` position into an above-market ask ladder (`evaluateBidaskFlip`); `SOL_BID_RESEARCH_ENABLED` opens the launch-mode single-sided SOL deep bid (`resolveSolBidBand`), tracks the paper fill marker, reprices an unfilled bid upward (`planRunnerChaseUp`), and runs the launch lifecycle exits (`launch-exit` kernel) once filled. Both leave `UNMODELED_REPLAY_LANES`; the remaining five lanes (`SUPPORT_RANGE_ENABLED`, `BONUS_STAGE_ENABLED`, `FALLEN_ANGEL_ENABLED`, `MARKET_SCAN_ROTATION_ENABLED`, `NORMAL_LANE_ROTATION_ENABLED`) carry sharper in-code reasons.
- c35010b: Route the remaining offline replay decision twins through the batched Blood kernel seam: the normal-lane below-spot BidAsk band plan (`normal-bidask`) and the volume-authenticity EXIT compare (`volume-auth`) now resolve through `ReplayKernelSession` instead of carrying TypeScript copies, with the frozen oracles kept under `scripts/blood/`. Offline replay/backtest output is unchanged on the committed fixture tables and seeded backtests.
- 03e9b92: Wire offline replay onto the `StrategyLane` dispatch for the opt-in hot-window single-sided SOL bid lane: replay resolves the below-market bid band through the hot-window lane `sizeAndRange` and shares the geometric halt > oor/runaway > timebox exit verdict with live. `HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED` is removed from `UNMODELED_REPLAY_LANES`; the remaining eight opt-in lanes now carry documented code reasons why replay still cannot model them.
- 5bb71d7: Model the opt-in normal-lane below-spot one-sided BidAsk entry (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED`) in offline replay: a non-major SOL-quoted pool's normal ENTER becomes a resting single-sided Y bid below the active bin (`normal-bidask` geometry twin), stamped `entryDistribution: "bidask"`, skips the generic recenter/drift artifact while unfilled, and exits via the live resting-bid lifecycle (`[normal-bidask-runaway]` / `[normal-bidask-timebox]`). The remaining five unmodeled lanes (`SUPPORT_RANGE_ENABLED`, `BONUS_STAGE_ENABLED`, `FALLEN_ANGEL_ENABLED`, `MARKET_SCAN_ROTATION_ENABLED`, `NORMAL_LANE_ROTATION_ENABLED`) carry sharper in-code reasons.
- f2444f4: Route the replay TA-exhaustion confluence through the batched Blood seam (`exit-ta-guards` `ta_exhausted`), so the offline replay core no longer carries its own copy of the gate, and document the remaining frozen `engine/*-replay.ts` mirrors and why each stays TypeScript. Offline replay/backtest output is unchanged.
- 7284938: Model the normal-lane take-profit target and its TP re-arm in offline replay: a normal-lane ENTER arms the single-rung `[tp-target]` ladder (`TAKE_PROFIT_ENABLED` / `TAKE_PROFIT_PCT`, projected-net floor `TAKE_PROFIT_MIN_NET_USD`), and a verified winning TP close skips the pool cooldown and arms the below-market single-sided Y re-arm bid (`TP_REARM_ENABLED`, `planTpRearm`). `TP_REARM_ENABLED` leaves `UNMODELED_REPLAY_LANES`; the closest remaining lanes (`BIDASK_FLIP_ENABLED`, `SOL_BID_RESEARCH_ENABLED`, `SUPPORT_RANGE_ENABLED`, `BONUS_STAGE_ENABLED`) now carry precise in-code reasons for the inputs replay cannot supply.
- 8790d3b: `prism report` cards consume the report's own Blood `report-ledger` read: the calendar card no longer issues a second full `report-ledger` ledger read and the position card reuses the ledger-open/closed rows it already has. Report JSON and card output are unchanged.
- 9bdb5fd: Retire three more cycle `install*Helpers(rt, frame)` mutators (`installExitEvaluationHelpers`, `installRebalanceEvaluationHelpers`, `installDecisionRiskHelpers`) into typed value-out `create*Helpers(rt, frame)` factories, and split the normal-lane maker-unwind wiring out of `live-rebalance-evaluation.ts` into `live-maker-unwind-wiring.ts`. Structure only, behaviour unchanged.
- 11c8645: Retire the last three per-pool `install*Helpers(rt, frame)` mutators (`installPoolValuationHelpers`, `installPoolSignalsHelpers`, `installEntryGateHelpers`) into typed value-out `create*Helpers(rt, frame)` factories plus one runtime-side mutator (`installPoolSupportHelpers` → `createPoolSupportHelpers(rt)`), and extract the fresh route-probe budget/sweep out of `scan-universe.ts` into `universe-route-probes.ts` to keep the 2,000-line file cap clear. Structure only, behaviour unchanged.
- 7030563: Retire the last five runtime-side `install*Helpers(rt)` mutators (`installStartupHelpers`, `installScanUniverseHelpers`, `installPoolScreeningHelpers`, `installPostCycleHelpers`, `installClaimFeesHelpers`) into typed value-out `create*Helpers(rt)` factories that `program-runtime.ts` Object.assigns onto the runtime. Structure only, behaviour unchanged.
- eb16f2d: Classify every Tier 2 research lane against real evidence in `docs/config-audit.md` and record the classification in `RESEARCH_LANE_AUDITS`. Retire the failed bid-ask flip (-80% paper) and support-anchored range (-94.6% fee retention) lanes: their live/paper/replay wiring and tests are removed, and all `BIDASK_FLIP_*` / `SUPPORT_RANGE_*` keys move to `RETIRED_CONFIG_KEYS` so existing profiles keep loading. The Lean support-range parity oracle moves to `scripts/blood/oracle-support-range.ts`; no active lane, bundled profile, or live/canary default changes.
- 0b1b16c: Add a batched async Blood kernel seam for the offline replay driver and switch the replay core to Blood-primary `decide-guards` dispatch, deleting the frozen replay `decide-guards` TypeScript mirror (moved to the frozen fixture/parity oracle `scripts/blood/oracle-decide-guards.ts`). The remaining frozen replay mirrors stay listed with reasons until their families move onto the same seam.
- 9b0082d: Route the remaining frozen replay mirrors (`fee-il`, `fee-decay`, `capital-exit`, `ta-profit-floor`, `ops-market-guards`, `wallet-reserve`, `provenance`, `normal-bidask`, `risk`) through the batched `ReplayKernelSession` Blood seam and delete them from `ops/backtest/replay/`; their test/fixture oracles now live under `scripts/blood/oracle-replay-*.ts`.
- 8dc7599: Adapter RPC pool: with more than one configured leg, a 429 now trips the endpoint's cooldown and rotates on the first refusal instead of letting web3.js serially retry the throttled endpoint five times.
- 3e88f4f: feat(rpc): coalesce concurrent identical account/pool/quote reads, add bounded provider negative caching and per-endpoint breaker metrics.

  - In-flight single-flight dedup for concurrent identical `getAccountInfo` / `getMultipleAccounts` reads at the adapter Connection boundary, GeckoTerminal and Data API single-pool stats, and Jupiter quote requests.
  - Bounded negative cache (404/410 for 5 minutes, 403 for 60 seconds, 512-key cap) for persistent missing provider pools; transient 429/5xx stay on the breaker/backoff path.
  - Jittered exponential backoff shared with the RPC retry loop, with provider `Retry-After` honoured on Data API 429 responses.
  - Strict per-endpoint circuit-breaker metrics exposed through `getRpcPoolMetrics()`.
  - Measured in `bench/rpc-scale-resilience.test.ts`: 12 concurrent identical reads against a 429 primary drop from 24 wire dispatches / 12 429s / 12 fallback rotations to 2 dispatches / 1 429 / 1 rotation.

- a71c59b: Move the six daily-baseline and lane-evolution wiring closures off `LiveProgramRuntime` into typed stage functions over explicit narrow interfaces (`engine/cycle/daily-baseline-stage.ts`, `engine/cycle/lane-evolution-stage.ts`). Structure only, behaviour unchanged.
- d55624a: Move the read-only capital-policy, derived-money and ticket-sizing derivations off `LiveProgramRuntime` into typed module functions over narrow read views (`engine/cycle/runtime-capital.ts`), shrinking the runtime field set by 14 accessors. Structure only, behaviour unchanged.
- ebdba9e: Move the last stateful `LiveProgramRuntime` wiring closures (shutdown handlers, route-probe cache and bin-history mutators, execution-outcome counters, blocked-token lookup) into typed stage functions over explicit narrow interfaces (`engine/cycle/shutdown-stage.ts`, `route-probe-cache-stage.ts`, `bin-history-stage.ts`, `execution-outcome-stage.ts`, `token-block-stage.ts`). Structure only, behaviour unchanged.
- 9a28a22: Move 13 read-only lane-threshold, signal-weight, time-in-range and day/baseline helper closures off `LiveProgramRuntime` into typed module functions over narrow views (`engine/cycle/runtime-lane-helpers.ts`). Structure only, behaviour unchanged.
- 8f41720: Add a hold-duration bucket × EXIT reason cross-tab to the read-only strategy scorecard (`prism forensics --strategy-scorecard`), reading the EXIT event's recorded `exitReason` through the Blood `strategy-scorecard-ledger` read and its TS fallback, with the Blood `strategy-scorecard` frame and goldens updated to render it; mark-to-market marks at 15m/60m/4h are not reported because the ledger stores no position-valuation history.
- e9808cc: Persist settlement broadcast `lastValidBlockHeight` (migration v64) and recover a `not_found` signature to retryable only after proven blockhash expiry (finalized height past the persisted height and a fresh history-searched status read still absent), with matching TLA+, Lean, and Blood `settlement_retry_state` coverage.
- 80b8df9: Classify Jupiter v6 simulation slippage (`Custom: 6001` / `0x1771`) and transient simulation RPC state errors (`BlockhashNotFound`, node-behind) as retryable so settlement jobs re-quote within `expiresAt` instead of terminalizing.
- ebae7a2: Dedupe the live entry-gate result union into named types (`LiveEntryGateContext`, `LiveEntryGateRunResult`, `DegradedEntryGateResult`, `LiveEntryGateResult`, `HaltEntryGateResult`) and move 19 read-only pool-frame helper closures off `LivePoolFrame` into typed module functions over narrow views (`engine/cycle/pool-frame-helpers.ts`). Structure only, behaviour unchanged.
- 52df670: Cycle maintenance and ENTER-lane refactor (structure only, behaviour unchanged): `post-cycle-maintenance.ts` is split into five focused helper modules and `live-entry-lanes.ts` into lane modules, and the first `install*Helpers(rt, frame)` mutator (`installDecisionExecutionHelpers`) is now a typed value-returning stage factory.
- aed1e2c: Add read-only `prism forensics --strategy-scorecard` (JSON + Blood text frame): closed live and paper cohorts sliced by entry market stage (#574), ticket-size/overhead bucket (#590) and fee-realization arm (#594), backed by the read-only Blood `strategy-scorecard-ledger` bsqlite query with TS fallback and parity oracle. Evidence only — no live strategy knob or config default changes.
- ca74633: test(tla): model the autonomous EVM canary lane

  Adds a pure-Everystate TLA+ model for the Wave 9C-1 EVM micro-canary lane policy: one 1-slot lane over a non-empty operator allowlist, unknown mint broadcasts blocking new opens until reconciled, daily entry/loss/gas caps gating ENTER only, closes booked exactly once with the seat vacated, and sovereign EXIT under a disabled lane switch, a cleared allowlist, exhausted caps, an armed pool cooldown and a diverging paper shadow. The fixed config holds every invariant; seven negative controls each first-violate exactly their named invariant (`AtMostOneOpen`, `ExitAlwaysAllowed`, `UnknownMintBlocksOpen`, `NoOpenWhenDisabled`, `LossCapBlocksEntryOnly`, `ClosedOnce`, `NoOpenWithoutPools`). `bun run verify:tla` executes the full registry (227 configs) with zero Java.

- 1c4833f: Add a read-only venue allocation framework: sample-size-aware venue assessment (Wilson win-rate interval, Student-t mean-PnL interval, evidence grades), explicit promotion/demotion thresholds, a default-off paper A/B policy and a `prism forensics --venue-allocation` JSON output over the venue scorecard cohorts.
- ecf44f3: Small extraction and hygiene fixes. `schema_orphan_references` quarantine rows now keep the full pre-transform row payload (`row_payload`) so v72 quarantine evidence is recoverable. **Behaviour change — runner drift gate:** `runnerDriftGateRejects` now takes the normal drift floor alongside the runner floor (`MARKET_SCAN_RUNNER_MIN_DRIFT_BINS`) and rejects only when BOTH reject, so a pool below the runner floor but inside an operator-loosened `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS` is demoted to the normal lane (loses the runner posture; the normal `[drift-gate]` then decides) instead of being vetoed by a runner-only floor — the pre-runner-gate fall-through, restored deliberately. The gate's audit row now distinguishes a sustained decliner (both floors named) from a cold-start falling knife (drift unknown, never reported as a floor breach). `DEAD_CAT_BOUNCE_GUARD_ENABLED` is a real layered `AppConfig` field (env / `config.toml` / profile / DB sidecar), so an operator's `config.toml` `false` is honored instead of being dropped by an env-only classification. The `PRISM_AUDIT_LOG_MAX_FILES`/`PRISM_AUDIT_LOG_MAX_MB` log-rotation knobs stay registered as env-only direct `process.env` reads and are documented as process-environment settings (read at logger module load, before Prism's `.env`).
- 143493d: Wire the remaining Blood `decide-guards` subkernels into their live call sites: fee-il hold-bias suppression, trailing-stop confirm, and the hot-window exit code now dispatch Blood primary with fail-safe fallback, while the float-projection and replay-only guards stay in TypeScript with documented reasons.
- 8c568e1: Wire the `scoring` and `range-stats` Blood kernel families into their live call sites: LP-score diagnostics and promotion-readiness threshold checks now dispatch Blood primary (with the TypeScript oracles kept as fail-safe fallbacks; the synchronous-db System One `labels` subkernel stays unwired and is documented), and the realized time-in-range counters/resolvers dispatch the min-tracked, advance and trust-guard kernels through async seams.
- 2d8dab5: Add a daily `prism-api` request-volume alert (#1251): a scheduled workflow measures the previous UTC day's Worker requests through Cloudflare analytics and opens one deduplicated issue when the total reaches 20,000/day.
- 3157aaa: Bound the per-connection SQLite prepared-statement cache with LRU eviction, stream snapshot reads and replay seed/audit reads instead of materializing extra driver row arrays, and add a WAL checkpoint truncation guardrail to lifecycle maintenance.

## 0.31.2

### Patch Changes

- d338eb4: Wire the `quote_impact` Blood kernel into the production swap quote impact-cap path (`engine/adapter/live/swaps-and-quotes.ts` via `engine/quote-impact-cap.ts`), deleting the mirrored TypeScript cap arithmetic and refusal comparator; both impact gates fail closed when the kernel is unavailable.
- f66ae09: Port the new risk/watchdog/settlement pure-integer predicates (payoff-ratio guard, severe and fresh-observation loss-cap confirmation, watchdog mark-cache bypass, and the bounded quote-impact cap clamp) into the Blood `small-predicates` family with Lean twins, law pins and fixture parity tests; the payoff and watchdog predicates dispatch through Blood primary with documented fail-safe policies. Settlement quote-impact wiring awaits the bounded EXIT ceiling request field from PR #1244.
- 4fdbb5d: fix(exit-settlement): add bounded `EXIT_SETTLEMENT_MAX_IMPACT_BPS` unwind ceiling (100–500 bps, default 100 = off) for post-close settlement sales after the standard 100 bps full + dyadic chunk quotes all fail with `price_impact_exceeded`, while keeping the 100 bps hard cap strict for entries/rebalances/normal swaps; treat `price_impact_exceeded` as transient for settlement retries within job expiry.
- 32c15a7: Fix orphan settlement revival persistence: revive signature-less terminal settlement jobs with an atomic terminal-only guarded UPDATE (`reviveTerminalSettlementJob`) that also resets `finalized_at`, `realized_pnl_usd`, and the claim lease, honor the actual boolean write result in `persistSweptSettlementJobs` with explicit create/revive plans (no hidden attempts inference), deduplicate revived jobs by id in the cycle's in-memory settlement list, and re-finalize settlement groups that mix an already-finalized sibling with a newly confirmed revived job so recovered sales update position realized PnL. Terminal rows that are signed, already credited, or concurrently left terminal are never overwritten.
- e89a289: Allow the exact wallet-derived Pump.fun/PumpSwap `user_volume_accumulator` PDA in inner SystemProgram `createAccount` verification (owner must equal the pump program, lamports bounded) and credit verified wallet-paid rent outlays in `verifySimulatedSwapDeltas`, so Pump.fun AMM exits no longer fail swap simulation.
- 5349402: Credit only verified wallet-owned ATA creation rent (`System::CreateAccount` into a wallet SPL/Token-2022 ATA, bounded by the inner createAccount cap) toward Token->SOL simulation `minimumOutAmountAtomic` in `verifySimulatedSwapDeltas`. The v1 adapter and Jupiter V2 verifiers now verify inner instructions before the balance delta and pass the proven rent outlay, so legitimate multi-hop Token->SOL swaps that initialize one or two recoverable intermediate ATAs no longer false-fail while hostile siphon or under-delivery still fails closed.
- ae39e0d: Bypass the 60 s position mark and token-price caches in the risk watchdog when a held position is near its loss cap, out of range, or confirming a loss-cap breach.

## 0.31.1

### Patch Changes

- 2d66bfe: Fix the engine boot crash in 0.31.0: the config graph picked up async seams (Blood kernel dispatch for the cycle-unit derivations) while `runEngine` still loaded `ConfigLive` through `Effect.runSync`, so every live start exited with "An asynchronous Effect was executed with Effect.runSync". The engine now awaits the shared `loadEngineConfig()` helper, with a regression test that loads a live-shaped config (wallet set) end to end.

## 0.31.0

### Minor Changes

- b2b43b5: Make the Blood `capital` (stop-loss + trailing drawdown) and `tvl-threshold` families primary at their live call sites. The live stop-loss risk gate, trailing-drawdown exit, pre-filter/candidate/hot-window TVL gates and market-gate TVL floor/ceiling dispatch through the shared primary entry batch with no TypeScript fallback; the deleted mirrored predicates stay in the frozen replay/parity oracle and the synchronous offline replay core. Worker-absent policy: stop-loss fails closed (treats the position as breached), trailing-drawdown fails safe (no exit), and every TVL gate fails closed (reject). Committed fixtures, parity and Lean laws are unchanged.
- 2a48d66: Make the `copy-signal` and `rebalance-force` Blood kernel families primary on the live paths (Phase 4 batch 21): the Blizz disqualification/boost predicates and the copy-signal v2 follower action mapping dispatch the Blood `copy-signal` kernels over integer codes, and the crystallization debit, minimum-benefit gate and recovery-force carry guard dispatch the Blood `rebalance-force` kernels over cent/bps projections. The mirrored TypeScript predicates (`isBlizzDisqualified`, `blizzBoostIncluded`, the inline follower action map, `adjustedRebalanceBenefitUsd`, `phase2RebalanceVerdict`) are deleted; envelope verification/sizing, the float probability compare and the effective minimum-benefit floor stay TypeScript, and the committed fixtures plus frozen oracles remain the parity contract.
- 416fa5c: Make the `epoch` and `provenance` Blood kernel families primary (Phase 4 batch 22): epoch window membership, config-epoch buckets, candidate precedence, lookback start and priced-close sample comparability dispatch through the shared primary path, and stats-source measured/comparable decisions dispatch through the `provenance` kernel. The retired TypeScript twins (`epochWindowContains`, `configEpochBucket`, `epochCandidatePrecedes`, `epochLookbackStart`, `epochSampleComparable`, `isMeasuredStatsSource`, `hasCompatibleMeasuredStatsSource`) are deleted and every live caller migrated; the Python-free frozen fixtures, new frozen oracle modules and parity checks remain the contract. Epoch diagnostics fail safe to no signal; provenance fails closed to not-comparable. Float epoch-regression arithmetic, source/provider projection and the synchronous offline simulator stay TypeScript.
- febe58a: Make the `exit-impact` Blood kernel family primary on the AX-X exit-impact ENTER skip gate (Phase 4 batch 19): the worst-case exit-leg quote result is compared against the spot value through the Blood `exit_impact_blocks_units` kernel over the quantized 1e-12 USD legs and the 1e-7-unit fractional-basis-point cap. The mirrored TypeScript comparison (`exceedsExitImpactFixedUsd` / `blocksAtFixedUsd`) is deleted and frozen as `scripts/blood/oracle-exit-impact.ts`; the committed fixture, parity check, Lean twin and kernel tests remain the contract, and an unavailable kernel fails closed (skipping the ENTER audited) while the quote probe keeps its documented fail-open policy.
- ef39a0b: Wire the remaining 21 `exit-ta-guards` Blood subkernels (TA exhaustion vote/P&L/maturity, loss-magnitude, dust and capital EXIT precedence) as Blood primary via `engine/blood-exit-ta-guard-kernels.ts`, retiring the production TypeScript twins to frozen replay/oracle modules with documented per-gate failure policies. `exit_order` remains the documented pure precedence spec.
- c6dc70c: Make the `falling-knife` and `ta-profit-floor` Blood kernel families primary on the live paths (Phase 4 batch 20): the normal-lane falling-knife hysteresis gate dispatches the integer-bps/ms `falling-knife` kernel (fail closed), and the TA-exhaustion relative profit floor plus its P&L gate conjunction dispatch the integer-cents/bps `ta-profit-floor` kernel (fail safe, no exit). The mirrored TypeScript predicates (`evaluateFallingKnifeHysteresis`, `taExhaustionEffectiveMinNetUsd`, `taExhaustionPnlGateSatisfied`, `maybeTaExhaustionExit`) are deleted; the synchronous offline replay core keeps `ops/backtest/replay/ta-profit-floor.ts`, and the committed fixtures plus frozen oracles remain the parity contract.
- 0b0bb0b: Add the `fee-decay` Blood kernel family (`fee_decay_peak` + `fee_decay_fires`, cents/bps, Lean twins already in `Kernels.lean`), with a 295-row generated fixture, parity/Lean wiring and law replays, and make the live normal-lane 1h fee-decay EXIT Blood primary through the shared primary entry batch with no TypeScript twin. The retired live predicates stay in the frozen synchronous replay copy (`ops/backtest/replay/fee-decay.ts`) for `decidePool` and the offline backtest; worker absence fails safe (no EXIT, previous peak preserved).
- 8df6e53: Make the `fee-il` and `config-units` Blood kernel families primary on the live paths (Phase 4 batch 18): the fee/IL EXIT floor, `[fee-il-gate]` ENTER floor and ×1.5 candidate leg dispatch the Blood `fee-il` kernel over the integer-exact model projected at ingestion, and the volatility price-bps normalization/comparison and wall-clock cycle derivation dispatch the Blood `config-units` kernel. The mirrored TypeScript predicates (the retired fee-il exact oracle and float exit predicate, `volatilityPriceBpsMilli`/`isHighVolatilityPriceBpsMilli`, `effectiveCyclesForDuration`) are deleted; the offline replay core keeps the frozen `ops/backtest/replay/fee-il.ts` copy, and the committed fixtures plus frozen oracles remain the parity contract.
- 6faa1cf: Blood: add an opt-in GPU batch evaluation path (`bun run blood:gpu --gpu`) for the `pool-score`, `config-units`, and `fee-il` integer kernel families — PTX-compiled device C launched through the CUDA driver API, bit-identical to the Blood CPU binary on all 1,434 fixture rows, default-off with fail-open to CPU Blood then the TypeScript oracle, plus batch benchmarks and `docs/blood-gpu.md`.
- 347a812: Add per-family Blood kernel soak visibility for the 24h canary: `GET /v1/capabilities` → `bloodKernel.families` now carries `calls`, `mismatches`, `fallbacks`, `lastMismatchAt` and `p95LatencyMs` for each native family that executed (the aggregate shape is unchanged and backwards-compatible), and `bun run blood:probe [--family <name>] [--json]` dispatches a representative fixture per wired family through the worker + shadow path to prove it executes and agrees with the TypeScript oracle. Worker/shadow flags stay default-off and no TS math changes.
- 25f1610: Add the `launch-exit` Blood kernel family (`launch_exit_kernels.blood`) porting the five-rule launch-mode exit predicate from `engine/launch-position.ts` (timebox > volume-decay > drawdown > fee-il > stale-no-fee) with integer cents/bps/ms inputs and reason codes, a full Lean twin with laws, a 352-row generated fixture, parity module and tests. The family shipped fixture-covered and unwired at that time: the live `launchExitEvaluation` call site still computed float USD inputs, so `launchPositionExit` remained the production predicate until the Blood-primary wiring.
- 96052ed: Make the `launch-exit` Blood kernel family Blood primary: the live launch exit path (`launchExitEvaluation` in the cycle exit evaluation) now quantizes USD to integer cents, percentages to basis points and timestamps/durations to integer milliseconds at the edge and dispatches the five-rule chain (timebox > volume-decay > drawdown > fee-il > stale-no-fee) through the shared primary batch path with no TypeScript twin; the five mirrored TypeScript predicates are deleted from `engine/launch-position.ts` and the dust-fee freshness gate plus the `[launch-...]` reasoning string stay host projections. Worker absence, malformed responses and out-of-grid projections fail safe (no EXIT).
- 1e0e38e: Phase 4 batch 5: `market-gate` and `downtrend-guard` are Blood-primary. The market-scan admission compares and the non-major leg guard now mark their batch tasks `primary: true` on the shared `runBloodKernelBatchWithFallback` dispatch, independent of the opt-in worker flag, and the duplicated production TypeScript compares in `engine/market-gate.ts` and `engine/downtrend-entry-guard.ts` are retired (the module keeps only projection and reason formatting). `scan-diag` uses the same primary gate. Worker-absent or missing-decision failure policy is fail-closed: the snapshot admits no pools with `[blood-kernel-unavailable]` rejection reasons instead of falling back to floating point. The frozen parity oracles/fixtures and boundary tests remain.
- 2c9e244: Make the `market-stage` and `pool-score` Blood kernel families primary on the live paths (Phase 4 batch 22): the ENTER-only market-stage posture (crash block, thin fee-floor/size throttle) dispatches the `market-stage` kernel over integer stage codes and bps multipliers, and the pool-score composite dispatches the `pool-score` penalty ladder and final centi clamp. The mirrored TypeScript twins (`resolveMarketStageEntryPolicy`, `poolScorePenaltyBps`, `poolScoreFinalCenti`) are deleted; float classifiers/curves stay TypeScript, the frozen fixtures and fixture-authoring oracles remain the parity contract, and the live scan-set rebuild and scan-diag callers now await the kernel dispatch (fail-open posture for market-stage, fail-closed unscored result for pool-score).
- ae24bd2: Make the `ops-market-guards` and `normal-bidask` Blood kernel families primary (Phase 4 batch 23). All ten ops-market-guards kernels (rolling-PnL halt gate and signal, per-pool cap gate, RWA market-hours ENTER/EXIT, volume-auth fee-rate ceiling/outlier band, settlement dyadic-probe selection and retry state) and the four normal-bidask plan kernels dispatch through the shared primary batch path with no TypeScript twin on the live paths; the mirrored TS predicates are deleted and the frozen synchronous replay oracles (`ops/backtest/replay/ops-market-guards.ts`, `ops/backtest/replay/normal-bidask.ts`) back the pure replay core, fixture generators, parity gate and tests. Float/string-dependent projections (trailing sum, NYSE calendar, fee-rate bps quantization, dip-offset log math, transient error regex) stay TypeScript and are documented as skipped.
- 6259953: Blood primary take-over for the entry-geometry families `entry-band`, `runner-guards` (runner provenance) and `sol-bid` (research-lane active): their kernel decisions now drive `isRunnerLaunchEntry`, `resolveRunnerEntryGeometry` and `resolveRunnerBandGeometry`, dispatch even when the kernel-worker flags are off, and fail closed when the worker is absent (entry-band `fits: false`, provenance `false`, sol-bid `false`, runner geometry refused). The duplicated TypeScript `fitsBelowMarketBand` predicate and the inline runner-provenance truth table are deleted; fixtures, parity scripts and tests remain the oracle.
- 801c1bc: Phase 4 batch 6: flip the exit-cooldown kernel families (`cooldown`, `low-yield`, `cooldown-win`) to Blood-primary. `computeCooldownArmKernel` now always dispatches the persistent Blood worker (independent of the opt-in worker/shadow flags) and the mirrored TypeScript cooldown-arm helpers plus `resolveReentryCooldownMs` are retired; shared helpers used by heavy-loss arms and the backtest replay stay, and the fixture tables remain the frozen parity oracle. Worker-absent failure policy is fail-closed: the live cooldown arm call sites latch the pool in `poolCooldownWriteFailures` (ENTER blocked until a merged arm persists) instead of guessing a TS duration.
- 893003d: Extend `bun run blood:probe` from the original 23 primary kernel families to all 45 Blood-primary families, adding a representative probe row and production-wiring exercise for each newer family. The probe report shape is unchanged and no production kernel or TypeScript behavior changes.
- d33c4be: Make the `probe` and `robinhood` Blood kernel families primary and add the `robinhood-permissions` descriptor/permission family (Phase 4 batch 24). Settlement and fee-conversion dyadic chunking now dispatch the Blood `probe` kernel with no TypeScript twin (the engine mirror is deleted; frozen fixtures/parity/Lean tests remain). The read-only Robinhood EVM adapter evaluates the Blood descriptor guard before every pool read, and the new `robinhood-permissions` family pins chain-constant descriptor checks and transfer-restriction predicates with golden fixtures and parity. Keys, signing, settlement submission, RPC/TLS/auth and the SQLite ledger stay in TypeScript; all new gates fail closed.

  - **BREAKING:** settlement and fee-conversion dyadic chunking now fail closed when the atomic amount exceeds `Number.MAX_SAFE_INTEGER` (roughly 0.009 tokens at 18 decimals), because the Blood `probe` kernel uses the JSON-safe integer grid. Previously fee conversion attempted the full BigInt amount.

- 39740d1: Remove production TypeScript replay fallbacks: `evaluateRisk`, `evaluateAgentProposal`, `DLMMStrategy.checkVolumeAuthenticity` / `computeMetrics` and the shared quantized decision gates now require explicit Blood kernel verdicts and fail loudly or closed when an override is omitted. Relocate the eight frozen `engine/*-replay.ts` modules and the synchronous offline `decidePool` / `evaluateReplayPool` core into `ops/backtest/replay/`, where the offline backtest, fixture generators, parity scripts and replay tests inject frozen verdicts explicitly. Committed fixtures and parity gates are unchanged.
- b118818: Add the `small-predicates` Blood kernel family and make it Blood primary: max-position-age/fee-starvation exits, single-sided OOR-above profit lock and chase guard, per-token position cap, UTC session window gate, and consecutive-loss kill-switch streak/trips. The family ships 77 fixture rows, a frozen integer oracle/generator/parity module, Lean twins and laws, Blood kernel tests, and worker-absent failure policies per gate (fail-safe for EXITs and cooldown arming, fail-closed for the per-token ENTER cap and enabled session gate). The mirrored TypeScript predicates are deleted; float USD/percent quantization, mint-id mapping, text labels and pool grouping stay TypeScript.
- 586aae1: Make the `strategy-guards` (`drift_rejects`, `accrual_allowed`), `tx-priority` and `version-policy` (`blocks_action`) Blood kernels primary: they always dispatch through the persistent Blood worker regardless of the opt-in worker/shadow flags and carry no TypeScript twin. Delete the duplicated TypeScript predicates (`driftGateRejected`, `paperFeeAccrualAllowed`, `cappedPriorityFeeMicroLamports`, `versionPolicyBlocksAction`) and migrate their callers, with documented per-gate worker-unavailable failure policies (drift fail-closed reject, paper accrual fail-closed skip, priority fee fail-safe zero fee, version policy fail-open) while keeping the committed fixtures, parity harness and tests as the frozen oracle. The skipped `fee_known` and `blocks_enter` subkernels remain TypeScript.
- a27c879: Make the `systemone` promotion gate (`systemone_cohort_floor` + `systemone_promotion_ready`) Blood primary: `buildSystemOneReportKernel` always dispatches through the persistent Blood worker regardless of the opt-in worker/shadow flags and carries no TypeScript twin. Delete the mirrored System One promotion TypeScript helpers and migrate every caller (`buildSystemOneReport` now takes the kernel decisions as a required argument), with documented per-gate worker-unavailable failure policies (promotion fail-closed `false`, cohort floor conservative unattainable). The committed fixture, parity harness, fixture generator and Lean twins stay as the frozen oracle; float-dependent report arithmetic, observed-label ratios, API gate/rate-limit/budget state and SQLite persistence remain TypeScript.
- fc3771e: Make the `ticket-sizing` Blood kernel primary for the effective min-ticket gate (`belowEnterMinTicketEffect`), deleting the duplicated TypeScript `belowEffectiveMinTicket` oracle after migrating the live rotation, replay (`decide-pool`), and small-book experiment callers. Off-ppm-grid `MIN_ENTRY_SIZE_PCT` inputs stay on the exact TypeScript path; the worker-absent failure policy keeps the gate on the existing integer effective-min helpers (fail-open on absent/non-finite inputs, with a rate-limited primary-fallback warning), and fixtures/parity/tests remain as the frozen oracle.
- f7a9817: Blood: flip the Token-2022 raw-mint safety screen (`token2022` kernel family) to the Blood kernel as the primary computation and delete the duplicated TypeScript `screenToken2022Mint` reject predicate plus the duplicate raw-byte parser. `engine/token2022-screen.ts` keeps only the decode-only `decodeToken2022Mint` projection (TLV parsing, per-entry `config_unsafe` inputs, reject-reason diagnostics); the adapter per-mint read and batch prefetch call the async kernel directly. The screen fails closed (no mint declared safe, reported as a transient screen-unavailable failure so live ENTER rejects, paper skips and no persistent exclusion is written) when the Blood binary is missing, the worker crashes or times out, or the response is malformed or partial. The committed fixture expectations, parity script and Lean vectors remain the frozen oracle.
- a441672: Add the `trailing-tp` Blood kernel family (`trailing_tp_armed` + `trailing_tp_fires`, integer cents/bps over the positive-PnL-floored trailing take-profit) with a new Lean twin in `native/lean/PrismFormal/Kernels.lean` and its laws in `Laws.lean`, a 426-row generated fixture (`scripts/blood/gen-trailing-tp-fixtures.ts`, `oracle-trailing-tp.ts`, `parity-trailing-tp.ts`), Lean parity row checks, and `native/blood/kernel_tests.blood` law replays. The family shipped fixture-covered and unwired at that time because the live `evaluateTrailingTakeProfit` call site passed float USD/fraction inputs rather than integer cents/bps; wiring to Blood primary awaited an integer-exact host projection.
- 773c2e9: Make the `trailing-tp` Blood kernel family Blood primary: the live trailing take-profit gate in the cycle exit evaluation and the 30 s position-risk watchdog now quantizes USD to integer micro-USD and activation/drop fractions to basis points at the edge and dispatches `trailing_tp_armed` + `trailing_tp_fires` through the shared primary batch path with no TypeScript twin (the mirrored TypeScript predicate is deleted). Worker absence, malformed responses, invalid trail bands and out-of-grid projections fail safe (no EXIT), with a 60 s post-timeout cooldown so repeated worker hangs cannot delay later protective checks; display P&L fields and the `[trailing-tp]` reasoning string stay host projections.
- f34d655: Wire the cheap remaining unwired Blood subkernels through the shared primary path: `entry-band` `oor_side` (the retired `classifyOorSide` TS twin is deleted), `downtrend-guard` `chart`/`mcap`, `sol-bid` `width` (the retired `solBidWidthFeasible` twin is deleted), `ticket-sizing` `below_fixed_floor`/`pct_capped_micro` (the retired `applyEntryPercentageCeiling` twin is deleted) and `token2022_tlv_rejects`. The frozen fixtures, parity gates and Lean twins stay unchanged; `ticket-sizing` `entry_cap_micro`, `policy-guards` `active_depth_cap_cents`/`entry_range_compatible` and `strategy-guards` `fee_known` remain TypeScript for their synchronous callers.
- 59cb044: Wire the remaining integer-exact unwired subkernels in already-primary Blood families through the shared primary dispatch path (Phase 4 batch 19): `policy-guards` `cooldown_min_reentry_floor` and `reshape_due`, `version-policy` `blocks_enter`, `entry-band` `funded_bounds`, `runner-guards` `scale_in_band`/`scale_in_topup`/`net_bleed_range`, and `sol-bid` `entry`/`fill`. The mirrored TypeScript helpers are deleted and all callers migrated to the primary kernel verdicts with documented per-gate failure policies; float-dependent or synchronous-only subkernels (`oor_side`, `falling_knife`, `sol-bid` width, `strategy-guards` `fee_known`, and the remaining `exit-ta-guards` subkernels) stay TypeScript and are documented in `docs/blood-migration.md`. Frozen fixtures, parity checks and tests are kept.
- 441b5e4: Make the `clmm-paper` Blood kernel family primary for Raydium, Orca and DLMM Pro paper candidate admission, retiring the mirrored TypeScript admission predicates and failing closed on worker loss.
- dba6091: Add schema 2 config packs: nested Tier 0 body (`tier0Toml`), Tier 1-only override allowlist, `measuredFrom` window and `prismCompat` semver range, with versioned Ed25519 signing domains and merged local install TOML. Schema 1 verification stays intact.
- f0adffc: Derive Tier 1 T1-6 fee and profit thresholds from the modeled round-trip cost when `prism.toml` (Tier 0) is active, with explicit overrides winning and static fallback floors unchanged. `prism config show` reports T1-6 provenance.
- f5172fa: Derive Tier 1 T1-8 per-lane TVL floors from the Tier 0 `risk.min_pool_tvl_usd` safety floor and T1-9 scan topology (`MARKET_SCAN_TOP_K`, `MARKET_SCAN_UNIVERSE_PAGE_SIZE`, `SCAN_CYCLE_BUDGET_MS`) from `risk.max_open_positions` when `prism.toml` is active; explicit overrides win and profiles without Tier 0 stay byte-identical.
- 616864c: Lift DLMM Pro Paper admission and max-hold predicates into the Blood `clmm-paper` family (`dlmm_pro_candidate_admitted`, `VENUE_DLMM_PRO`, `clmm_timebox_hit`) with the TS predicates as the documented worker-absent fallback. The scan refresh now dispatches the candidate filters (pool-age cap, SOL-quote-only, 30m/1h volume + fee/TVL floors, base-fee floor, launchpad/fee-scheduler flags) and max-hold timebox through Blood primary; float-dependent API projections stay TS. Effective config is unchanged.
- 5092319: Add opt-in DLMM Pro Paper fast-window and launch filters (all default-off so the effective config is unchanged):

  - `DLMM_PRO_PAPER_MAX_POOL_AGE_HOURS` (0 = off) rejects old pools above the ceiling and fails closed on unknown age; `DLMM_PRO_PAPER_SOL_QUOTE_ONLY` restricts admission to SOL-quoted pools (tokenY = SOL) instead of two-sided `/USDC` pairs.
  - Short-window gates read the DLMM Pro API's real windowed prints: `DLMM_PRO_PAPER_MIN_VOLUME_30M_USD` (`volume["30m"]`, the shortest window the API publishes — it has no 1m/5m keys), `DLMM_PRO_PAPER_MIN_FEE_TVL_30M_PCT` and `DLMM_PRO_PAPER_MIN_FEE_TVL_1H_PCT` (`fee_tvl_ratio`), and `DLMM_PRO_PAPER_MIN_BASE_FEE_PCT` (`pool_config.base_fee_pct`). Unknown fields fail closed when armed.
  - Launch detection uses fields the API does expose: `created_at` (age ceiling), `launchpad` (`DLMM_PRO_PAPER_REQUIRE_LAUNCHPAD`), and `pool_config.has_fee_scheduler` (`DLMM_PRO_PAPER_REQUIRE_FEE_SCHEDULER`). Because the API carries the scheduler flag but not its decay curve, `DLMM_PRO_PAPER_SCHEDULER_MEASURED_FEE_BASIS` opts into admitting those pools on the measured short-window fee/TVL annualized.
  - `DLMM_PRO_PAPER_MAX_HOLD_HOURS` now accepts sub-hour values for DLMM Pro Paper (min 0.05) so quick launch trades can timebox in under an hour.
  - The DLMM Pro observation parser now carries `volume["30m"/"1h"]`, `fee_tvl_ratio["30m"/"1h"]`, `has_fee_scheduler`/`is_fee_scheduler_active`, and `launchpad`.

- 706b0e0: Normal-lane below-spot BidAsk resting bid: the opt-in entry now preserves its full-span depth floored at `NORMAL_BIDASK_MIN_BAND_BINS` (default 60, capped at one Meteora position), decouples its dip from `TA_LIMIT_DIP_PCT`, refuses a non-SOL quote instead of centering Spot, prices `[expected-profit]` on the real bid band, and stamps `positionMode: "normal-bidask"` for a resting-bid lifecycle that never chases the top, suppresses the premature OOR-above profit lock, releases unfilled bids via opt-in runaway/timebox exits, and logs the initial above-band OOR state instead of paging a critical alert.
- 3db9412: Fix the prism-new top-chasing rebalance and add opt-in OOR-above single-sided SOL profit locking.

  - `OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD <= 0` (or non-finite) now disables the recovery-force path entirely: the old `recoveryProb <= threshold` compare force-rebalanced at probability 0 and chased the LEAN-SOL/PILLY-SOL top. Normal min-benefit rebalances still run; no withhold telemetry for a disabled path.
  - `ENTRY_MAX_1H_PUMP_PCT` now also withholds an UPWARD rebalance when the measured ~1h change exceeds the ceiling (audited HOLD `[overextension-gate] upward rebalance blocked — …`), reusing the ENTER gate's snapshot window. Downward rebalances, EXITs and unknown 1h history keep their prior behavior; `0` stays inert.
  - New opt-in `SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED` (default `false`): a single-sided Y (quote/SOL) bid strictly above its upper bin holds 100% SOL + fees, so after `max(OOR_GRACE_PERIOD_MS, 5m)` out of range it EXITs with `[oor-above-profit-lock]` instead of chasing the top. Upward rebalances on the same shape are withheld while enabled; two-sided and OOR-below positions are unaffected.
  - Blood `rebalance-force` parity fixtures regenerated for the threshold-disabled eligibility rule; Lean parity vectors pin the zero-threshold case.

- d7c02ca: Add the read-only Robinhood Chain EVM chain seam: a `ChainContext` + read-only EVM JSON-RPC context (chain-id guard, latest block `baseFeePerGas`, `eth_call`), the `robinhood-evm` capability-only venue descriptor, and a read-only CLMM pool adapter that normalizes pool reads into `VenuePoolSnapshot` and `PoolFacts` with metrics the chain does not expose explicitly null (fail-closed gates). No signing, transaction construction, submission, or ledger writes.

### Patch Changes

- d8e0314: Bump the pinned Blood toolchain from 0.0.25 to 0.0.26, updating the verified SHA-256 digests across the parity, release and canary workflows (plus the pin tests and docs), and bump the locked `uint` dependency to the v0.0.26 ref. The 0.0.26 compiler/stdlib release needed no source migration in `native/blood/` (`blood rewrite --to 0.0.26 --from 0.0.25` reports 0 file changes): all 46 kernel families and 14 text renderers agree, `blood check` and `blood test` are clean with `blood lint` advice-only, and `blood lint --dead` flagged two unused copy-signal action constants that were removed.
- 9e7df46: Blood: unify the CLMM paper lane kernels (`native/blood/clmm_paper_kernels.blood`) into one venue-parameterized family shared by Raydium CLMM and Orca Whirlpool, with the `raydium_*` / `orca_*` entry points kept as thin wrappers and parity unchanged (112 fixture rows).
- 6241bc5: Blood: flip the companion chat command guard (`companion-guard`) to the Blood kernel as the primary and only decision computation, dispatched through the shared primary batch path regardless of the worker/shadow flags. Delete the duplicated TypeScript evaluation oracle (`evaluateCompanionCommandGuard` / `authorizeCompanionCommand`) from `engine/companion-guard.ts`, keeping the frozen command-code/verdict tables, hard-blocked key set and config-key/request projection data, and migrate every caller to `authorizeCompanionCommandKernel`. Worker-unavailable, malformed and non-integer-input failures fail CLOSED to verdict `unknown-command` (denied, no confirmation prompt). The frozen fixtures, parity harness, oracle copy and Lean twins remain.
- b5d31b4: Reconcile the stale Blood kernel counts across `docs/blood-migration.md` and `AGENTS.md` (46 kernel families, 45 primary / 1 unwired, 14 frame families, 60 subcommands plus `serve`, 352 named Blood tests, 17,310 fixture rows, complete subcommand list) and make `docs:audit` verify those counts against the parity list, Blood family table, test file, and committed fixtures.
- 9da7485: Blood: flip the maker-unwind policy to the Blood `maker-unwind` kernel as the primary and only computation, deleting the duplicated `evaluateMakerUnwind` / `makerUnwindGasCostBps` TypeScript oracle and its fallback paths. Remaining callers (exit/rebalance wiring, DLMM Pro limit-order planner, offline A/B benchmark) dispatch through the persistent worker; the wrapper fails safe to `force-taker-exit invalid-input` when the Blood binary is missing, the worker fails, or the response is malformed, so no unwind is synthesized from a missing verdict. The committed fixtures, parity script and Lean twin tests remain the frozen oracle; USD→micro-USD quantization and tick-band geometry stay TypeScript.
- 125886e: Docs: update `docs/blood-migration.md` for the post-Phase-4 state — remove stale TS-ownership claims, refresh the kernel/frame family counts, and document the fixture-covered unwired families plus the unwired subkernels in primary families. Docs only.
- 8bdf9b4: Blood: freeze the remaining Blood-primary parity harness oracles. The `entry-band`, `runner-guards` and `sol-bid` fixture generators and parity scripts now use frozen fixture-authoring copies (`scripts/blood/oracle-entry-band.ts`, `oracle-runner-guards.ts`, `oracle-sol-bid.ts`) and compare Blood against the committed fixture expectations instead of importing the live TypeScript helpers; the committed fixtures are unchanged and remain byte-for-byte reproducible. Remove the stale companion-card generator path from the parity workflow and document the frozen oracle map in `docs/blood-migration.md`. The open batch 6 cooldown family is left untouched.
- d3fc5f5: Blood: make the `volume-auth` and `bin-utilization` kernels the primary computation (dispatched regardless of the opt-in worker/shadow flags) across the pre-filter, candidate gate, screener lane and live volume-authenticity exit; retire the duplicated TypeScript predicates with fail-closed gate policy and a fail-safe exit policy when the worker/binary is unavailable; keep the committed fixtures, parity script and tests as the frozen oracle.
- 5faf24f: Blood: flip the three pre-entry `policy-guards` gates (`lane_cap_allows`, `should_hold_for_supervised_approval`, `rebalance_direction_ok`) to the Blood kernel as the primary computation and delete the duplicated `laneCapAllows`, `shouldHoldForSupervisedApproval` and `rebalanceDirectionOk` TypeScript predicates. All three dispatch through `runBloodKernelPrimary` regardless of the opt-in worker/shadow flags and fail open per gate (lane allows, decision not held, rebalance allowed) when the Blood binary is missing, the worker crashes or times out, the response is malformed, or the host input is out of domain. The committed policy-guard fixture expectations and parity script remain the frozen oracle; float/extra-semantics subkernels (`active_depth_cap_cents`, `entry_range_compatible`) stay TypeScript.
- 636b35b: Blood: add the Robinhood Chain scope spec and first pure integer kernel family (`robinhood`: EIP-1559 fee-cap/priority/budget checks, 18-decimal stock-token lot rounding, and UTC market-hours session checks) with golden fixtures, an independent BigInt reference, parity wiring, and tested overflow-safe width handling.
- b3d8699: Blood: flip the settlement sale-impact guard to the Blood `shortfall` family `settlement_shortfall_blocks` kernel as the primary computation and delete the duplicated TypeScript `settlementShortfallBlocks` predicate. The guard fails closed (blocks the quoted sale, stepping the settlement down the dyadic probe ladder) when the Blood binary is missing, the worker crashes or times out, or the response is malformed or out of the kernel's u64 domain. Quote probing, dyadic chunking, job persistence and settlement submission stay in TypeScript; the committed fixture expectations and the parity script remain the frozen oracle.
- 5035f06: Wire the remaining synchronous-caller Blood subkernels through the shared primary path with async seams: `ticket-sizing` `entry_cap_micro` (`maxEntrySizeUsdKernel` / `laneMaxSizeUsdKernel`), `policy-guards` `active_depth_cap_cents` and `entry_range_compatible`, and `strategy-guards` `fee_known`, retiring the production TypeScript twins to frozen replay modules with documented failure policies. `exit-ta-guards.exit_order` remains the documented pure precedence spec.
- a669b4a: Blood: flip the cycle `[ta-gate]` ENTER damper to the Blood `exit-ta-guards` `ta_enter_blocked` kernel as the primary computation and delete the duplicated TypeScript `isTaEnterBlocked` predicate. The guard fails open (allows the normal-lane ENTER through the remaining gates, with a warning) when the Blood binary is missing, the worker crashes or times out, or the response is malformed; `TA_GATE_ENABLED=false` disables the gate without dispatching. The committed fixture expectations and the parity script remain the frozen oracle.
- 50a2748: Blood: flip the cycle/watchdog `[tremor-exit]` gate to the Blood `tremor-exit` kernel as the primary computation and delete the duplicated `evaluateTremorStep` TypeScript state machine plus the `evaluateTremorExitTs` fallback. The gate fails safe (no exit, prior tremor state unchanged) when the Blood binary is missing, the worker crashes or times out, or the response is malformed, while disabled configs and non-finite inputs still return without dispatching. The committed fixture expectations and the parity script remain the frozen oracle.
- 8446924: Blood: de-duplicate kernel structs, shared contract types and TS parity projections (`shared_types`, `units.PPM`, CLMM admission flags, maturity cases, lp dimensions, watch/quarantine contracts) with behaviour and fixture rows unchanged.
- 120452e: Blood: flip the `wallet-reserve` integer decision math (portfolio drawdown, per-pool allocation cap/headroom, per-pool allocation gate, SOL entry lamport estimate, proposal sizing caps) to the Blood kernel as the primary computation regardless of the worker/shadow flags, delete the mirrored TypeScript helpers from `risk-service` and `entry-sol-budget`, migrate every live caller, and fail closed per gate when the kernel is unavailable. Fixtures, parity scripts, replay oracle copy, docs and tests remain.
- 904049a: Config layers: unify the §10.1 ladder slot fallback across the paper and live gate owners via the shared T1-7 helper (effectiveMaxPositionsPerPool), replacing the hardcoded ?? 2 with the derived slots only when lanes.ladder is on and the loader's one-slot default otherwise, and warn at config load when an explicit MAX_POSITIONS_PER_POOL=1 makes the ladder inert. Profiles with no prism.toml and no env override stay byte-identical.
- 73b5c8a: Config layers: derive the T1-2 `MIN_ENTRY_SIZE_PCT` default (0.001 of equity) when Tier 0 `prism.toml` is active and the key is unset (`config show` T1-2 provenance; legacy profiles with no `prism.toml` stay byte-identical), pin the §10.3 exit-vs-rebalance ordering invariant with tests, and align the `LAUNCH_SCAN_TOP_K` loader range with the declared `1..30` cap used by the wash-evidence window and shared limit registry.
- b8c3b64: Config layers T1-7: `lanes.ladder = true` derives `MAX_POSITIONS_PER_POOL = 2` when the key is unset (static fallback 1, explicit override wins), with `prism config show` derived provenance.
- e60761a: Config layers PR 5: add the Tier 2 research/experimental registry (`engine/config/research-registry.ts`, 534 keys with owner, expiry, paper-only marker, review cadence and doc anchor) plus the separate research doc (`docs/research/tier2-research-flags.md`). `bun run docs:audit` now fails on an unregistered Tier 2 key, missing metadata, an expired/over-horizon review date, a Tier 2 row in `docs/environment.md`, or a Tier 2 key in the Tier 0 launch surface; `docs/environment.md` keeps only the Tier 0/Tier 1 reference plus a pointer. No loader or AppConfig change.
- 34278d2: Back off repeated live DLMM Pro ENTER failures per pool (exponential from 15 minutes, capped at 4 hours, persisted) instead of re-attempting every scan cycle, and prove a failed `addLiquidity` after a successful `openPosition` closes the zero-liquidity position and releases its entry intent so ENTER stops blocking on the pool.
- d3d4ccf: Fix live Jupiter multi-hop swaps being rejected before signing. A multi-hop quote (`Pilly -> PUMP -> SOL`) builds wallet-owned ATAs for its intermediate hop mints, and the swap-transaction verifier only accepted ATAs for the input, output and SOL mints — so a valid `Pilly/SOL` settlement sale stranded the token as `terminal` on attempt 1 with `instruction 2: associated token mint pumpCmXq... is not a quoted swap mint`.

  The quote now records its declared route intermediate mints (`routePlan` hop mints plus Jupiter's `additionalIntermediateTokens`) and, for each hop mint, the atomic spend ceiling from the route's step input amounts. Both the v1 and Jupiter V2 verifiers accept an ATA of an intermediate mint only when the quote declared that mint and the ATA owner is the wallet itself (never the configured recipient, a fee account, or any third-party owner); wallet ATAs of those mints may be created, closed back to the wallet, and moved only between the wallet's own accounts. Simulation additionally permits an intermediate mint's hop transfer out of the wallet's temporary ATA only within the quoted per-mint amount, so an unquoted mint, a recipient/fee destination, or a spend beyond the route still fails closed. `expectedOutputDestinations` remains exclusively the real output mint.

  No `onlyDirectRoutes=true` re-quote is added on a verification miss: the settlement sale is already bound to a validated quote, and silently substituting a different economic route mid-flight would be worse than failing closed. Targeted tests cover the wallet-owned PUMP ATA on both token programs, the unquoted-mint rejection, wallet-only intermediate ownership, output-destination diversion, and the v2 path.

- f9ea7fe: Type-level cleanup: remove hand-written duplicate type declarations and derive them from the existing source of truth (`extends`/`Pick`/`Omit`/`Partial`/mapped mutables). No runtime behavior changes.
- bb07619: Multi-venue seam: add `venue`/`chain_id` identity columns on the positions, snapshots and paper tables (migration v63, backfilled to `meteora-dlmm` / `solana`) and fold the capability table and execution registry into a single venue descriptor in `engine/venue.ts` (chain, pool kind, capabilities, quoting entry point, execution spec) with the legacy readers kept as projections and unchanged capabilities.
- 4c44c98: Multi-venue seam: add the bps-normalized `PoolFacts` projection (`engine/pool-facts.ts`) with capability-gated bin/tick fields, move `quoteEnter`/`quoteExit` returning `VenueQuote` onto the venue descriptor and route the exit-impact and settlement-shortfall guards through it, and persist `chainId` from the descriptor into position writes.

## 0.30.0

### Minor Changes

- 6e7aec9: Make the DLMM Pro paper lane mirror live execution so canary paper results are trustworthy evidence. The lane now opens SOL-quoted pools as the live below-market single-sided SOL bid (out of range above at entry, $0 fees until price dips), values it with the exact single-sided-Y CLMM curve (100% SOL above the band, full token-X downside below it), accrues fees from the conservative stable windowed daily print at the flat `deposited / TVL` share instead of the scheduled forecast × silent 5× concentration, debits the live ~0.005 SOL entry overhead from realized PnL, ranks candidates by measured stable APR, and refuses blacklisted or freeze-enabled-unverified pools like the live cycle. Pre-change two-sided rows keep their legacy mark until `prism dlmm-pro-paper reset`; the shared Raydium/Orca paper model is unchanged.
- edf52f3: Add the opt-in 1h entry-overextension guard (`ENTRY_MAX_1H_PUMP_PCT`, default 0 = inert): a new `[overextension-gate]` ENTER rejection blocks entries when the pool's measured ~1h price change exceeds the configured percent ceiling, while unknown/cold 1h history fails open and EXIT/REBALANCE are never touched. Field basis (prism-new audit): entries after a >+8% 1h vertical pump lost $14.18 across 21 trades (Cheese +25.7%/+18.4%, TAPP +17.3%, SOLC +14.9%), versus +$8.86 across 61 entries at ≤+8%.
- 486e83d: Add two opt-in payoff-ratio upgrades proven by the Dec 1–27 live forensic audit (205 closed trades), both byte-identical at their defaults:

  - **`EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO`** (0–5, default `0`): the normal-lane `[expected-profit]` ENTER gate now also requires the modeled expected net to cover `ratio × positionSizeUsd × effectiveLossCapPct` — the dollars the stop can actually lose, using `SINGLE_SIDED_MAX_POSITION_LOSS_PCT` for single-sided entries when > 0. The shape is the EXECUTION-RESOLVED deposit form (below-spot BidAsk bid, TA limit-proxy/support dip, and TP-rearm single-sided Y all count; a two-sided support-range band does not), so the gate prices the same cap the open position will enforce. A shortfall refuses the entry with an audited `[expected-profit] [risk-reward]` row naming actual expected net vs required net. At `0` (or with a disabled loss cap) the gate is unchanged.
  - **`POSITION_LOSS_CAP_CONFIRM_POLLS`** (integer 1–10, default `1`): the fast risk watchdog's `[position-loss-cap]` exit can require N breached **fresh observations** so a single-tick wick is not sold at the local bottom. A poll only counts when it is at least 61 s after the previous counted one — past the adapter's 60 s `getPositionValueUsd` mark cache — so two 30 s polls can never confirm off the same cached mark; `2` means two fresh observations ≥ 61 s apart. Any healthy poll resets the per-position streak, streaks are cleared on close, and a drawdown at/over 1.5× the effective cap still exits on the first poll (rug bypass). Field basis: 62% of single-poll cap exits rebounded +5.6% within 1h and 75% were higher at +4h.

  Both knobs are hot-reloadable, DB-settable through the config sidecar, documented in `docs/environment.md` / `.env.example`, and registered in `KNOWN_CONFIG_KEYS`.

### Patch Changes

- 1939f2e: Bump the pinned Blood toolchain from 0.0.24 to 0.0.25 and update the verified SHA-256 digests across the parity, release and canary workflows (plus the pin tests). The 0.0.25 patch release needed no source change in `native/blood/`: all 40 kernel families (16,098 fixture rows) and 14 text renderers agree, and `blood check`, `blood test` and `blood lint` are clean.
- 62ed76d: Add a `batch` NDJSON request to `prism-blood-kernels serve` (one response line for the whole ordered batch with per-item error isolation), plus the opt-in `PRISM_BLOOD_KERNEL_SHADOW=1` comparison mode in `engine/blood-kernels-worker.ts` with mismatch logging, rate-limited redacted warnings, and soak counters exposed under `bloodKernel` on `GET /v1/capabilities`. Flags stay default-off; TypeScript remains the fallback.
- 9721d62: Clean up the Blood-only CLI renderers: remove dead internal exports and shrink the knip suppressions for the status, pnl-audit, portfolio, doctor, proposals, watch, report, forensics, audit-replay and venue-paper views. No output changes.
- d3491c9: Wire the integer-exact entry/screening/sizing Blood kernel families
  (`volume-auth`, `bin-utilization`, `market-gate`, `downtrend-guard`,
  `entry-band`, `runner-guard` provenance, `sol-bid` research lane, and
  `ticket-sizing`) into the scan/decision cycle through one batched NDJSON worker
  round-trip per stage, behind the default-off `PRISM_BLOOD_KERNEL_WORKER` and
  `PRISM_BLOOD_KERNEL_SHADOW` flags, failing open to the TypeScript oracles.
- fb3a054: Wire the already-ported Blood kernel families into the exit/risk/cooldown/rebalance pipeline behind `PRISM_BLOOD_KERNEL_WORKER=1` (with `PRISM_BLOOD_KERNEL_SHADOW=1` comparison): tremor-exit, low-yield, risk, cooldown-win, shortfall and maker-unwind dispatch through one batched NDJSON request, keeping the TypeScript computation as fallback and oracle. Exit-impact, ta-profit-floor and rebalance-force stay TypeScript because their production inputs are not integer-exact (`docs/blood-migration.md`).
- 398b3a5: Wire the already-ported Blood kernel families into the policy / ops / companion guard paths behind `PRISM_BLOOD_KERNEL_WORKER=1` (with `PRISM_BLOOD_KERNEL_SHADOW=1` comparison): policy-guards, companion-guard, wallet-reserve, tx-priority, strategy-guards, systemone, version-policy and token2022 dispatch through the persistent batched worker, keeping the TypeScript computation as fallback and oracle. Non-integer-exact subkernels stay TypeScript (`docs/blood-migration.md`).
- be20dc5: Count the native-SOL delta in live DLMM Pro close proceeds instead of dropping it: a 100%-SOL close (field `7nafFDet…`: `$25.00` deposited, zero token leg, `$25.13` native SOL) no longer books `-$25.00`, and a mixed SOL/token close (`Eurce6Gk…`) keeps its ~`$1.20` SOL/rent leg. `grossWithdrawnUsd` now means total gross proceeds (pool legs + native SOL), stablecoin legs stay counted exactly once (the direct-leg total is an audited subset, never added on top), and closed rows persist auditable `grossWithdrawnUsd`/`directLegProceedsUsd`/`closeCostsUsd`/`closeTxSignatures` (nullable, legacy rows read cleanly). Also adds a pure take-profit round-trip cost-hurdle helper and a redacted hook warning when a TP target cannot pay for its modeled round trip.
- 89ad920: Bind position-mark decimals to the pool's canonical mints instead of the mutable DLMM client mint objects, and add an absolute 50× ceiling to equity-peak corroboration. Field basis (prism-new, 2026-12-27 16:49Z): a `$47` single-sided-y TAPP/SOL position was force-rebalanced, then two fresh reads >61s apart returned `$26,444.77` and `$21,747.13` (TAPP 6 decimals / SOL 9; `10^(9-6) = 1,000×`). The raw amounts were real; the cached client's `refetchStates` mint objects had desynced, so the mark priced SOL's lamports with TAPP's 6 decimals and TAPP's base units with SOL's 9. The corroborator accepted the repeated error as a verified `46,170%` peak, and `[trailing-tp]` closed a `+0.33%` position at `-$0.055`. Marks now resolve decimals from `KNOWN_MINT_DECIMALS` + the persisted address-keyed metadata cache (Data API hints), apply those authoritative decimals, and fail closed to an unknown mark if a detected swap cannot be fully repaired or a leg no longer pins to `lbPair`. `EQUITY_PEAK_HARD_CORROBORATION_CEILING_MULT = 50` permanently rejects any single-step equity observation at or above `50× max(priorPeak, depositedUsd)` — even when repeated fresh reads agree — while realistic `5×–10×` moves still corroborate after the existing 61s fresh-read proof.

## 0.29.0

### Minor Changes

- 73a33d9: Render the `prism portfolio` text views in Blood (requires the Blood binary)

  The `prism portfolio` text views (default positions + summary, `summary`, `history` and `--charts`) now render through the Blood binary (`native/blood/portfolio_frame.blood`, subcommand `portfolio`) and the legacy TypeScript text formatter is deleted. - **BREAKING:** `prism portfolio` text output now requires the Blood renderer binary. With no binary or a failing one it exits 1 with an actionable message pointing at `--json`, which stays byte-identical and needs no binary.

- f70a5e0: Add opt-in live DLMM Pro capital-efficiency guards (all six new knobs default `0`, disabling the new gates and the range/hold/above-range overrides; measured stable-yield candidate ordering applies unconditionally whenever windowed fee data is present, falling back to `expectedFeeAprPct` when unmeasured)

  - `DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT` / `DLMM_PRO_LIVE_MAX_HOLD_HOURS` override the live range width and hold timebox (inheriting the paper values at `0`); a 3,200-tick band at 0.15 becomes 640 ticks at 0.03 on tick spacing 128.
  - `DLMM_PRO_LIVE_MIN_BASE_FEE_PCT` / `DLMM_PRO_LIVE_MAX_TVL_USD` add measured base-fee and maximum-TVL admission floors (`[base-fee-floor]`, `[max-tvl]`).
  - Stable multi-window measured-yield admission and candidate ordering (`engine/dlmm-pro-capital-efficiency.ts`): the MIN of the API's `fees.{1h,4h,12h,24h}` annualizations always ranks candidates (falling back to `expectedFeeAprPct` when unmeasured), and `DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT` (when `> 0`) additionally rejects under-payback tickets (`[overhead-payback]`, fail-closed on unmeasured windows).
  - `DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS` tracks `outOfRangeAboveSinceMs` and recycles an above-range idle position with a new `above-range-idle` EXIT instead of waiting out the full timebox.

- 7b12f4e: Retire the frozen Rust shadow host (`native/rust/`, `prismd`): delete the host and its tests/parity scripts, drop the `rust-host` CI/release jobs and `prismd` release asset, remove `systemd/prismd-shadow.service`, relocate the shared screener gold fixture to `bench/fixtures/`, and update the Blood migration docs.

  BREAKING: the `prismd` release asset (`prismd-<version>-linux-x64` and its checksum) is no longer published; the Rust shadow host is deleted with no replacement binary.

### Patch Changes

- 45ed388: Add a persistent NDJSON worker mode to the Blood kernel host (`prism-blood-kernels serve`) plus the opt-in `PRISM_BLOOD_KERNEL_WORKER` TypeScript client with timeouts, crash restart, and in-process fallback. The flag is default-off and the existing TypeScript kernel math stays in place pending a canary soak.
- 574fab1: Wire the opt-in Blood kernel worker into the cycle's `[ta-gate]` ENTER damper (`evaluateTaEnterBlocked`). With `PRISM_BLOOD_KERNEL_WORKER` unset the existing TypeScript predicate runs unchanged; with the flag enabled the persistent `prism-blood-kernels serve` worker evaluates the `exit-ta-guards` `ta_enter_blocked` kernel and falls back to TypeScript on any worker error or timeout. No TypeScript math is deleted.
- 6a9c952: Render the `prism status` human text and `--message` summary (`native/blood/status_frame.blood`) and the `prism audit-pnl` text report (`native/blood/pnl_audit_frame.blood`) in Blood from their frame documents, deleting the TypeScript text formatters while leaving `--json` output byte-identical.
- 7b481e8: Render `prism doctor`, the `prism propose --preview` card and the `prism watch` dashboard in Blood (`doctor_frame.blood`, `proposals_frame.blood`, `watch_frame.blood`) with committed golden frames; the old TypeScript text formatters are removed and the `--json` paths are unchanged.

## 0.28.3

### Patch Changes

- a0c1f3c: Make companion chat cards Blood-only: `prism bot card open|pnl` and the bot router's `/open` and `/pnl` replies render through the Blood `companion-card` frame via `requireBloodFrame`, and delete the old TypeScript text formatter (`renderCompanionCard` output leg, the TS-oracle golden generator and the hydration helper). The shared Blood binary resolver moved to `engine/blood-binary.ts` so the engine renderer can use it; `--json` output and the card layout are unchanged. Also deletes the unreachable duplicate `clmm_paper_kernels.orca_exit_reason` Blood function so `bun run blood:bandage` reports 0 errors.
- 2d50edf: Add the prismd strategy guard Blood kernel family (`drift_rejects`, `fee_known`, `accrual_allowed`) with fixtures from the live TS predicates, parity harness, negative control, and kernel tests.
- 33fdf00: DLMM Pro live equity now counts in live portfolio value (no false daily drawdown)

  - The live daily-drawdown gate compared the reconciled wallet against a
    baseline that only included classic tracked positions. Moving `$25.00` of
    wallet SOL into the first funded live DLMM Pro position
    (`dlmm-pro-live-position:*`) therefore read as a ~18.8% wallet drawdown and
    armed a false `daily_drawdown` safety pause on `v0.28.2`.
  - Live DLMM Pro rows now persist the principal mark and priced pending fees
    observed by the cycle monitor (`currentValueUsd` / `unclaimedFeesUsd`), and
    the pure `dlmmProLiveOpenEquityUsd` helper values the open book: mark + fees,
    falling back to `depositedUsd` while a mark is still unknown, ignoring
    non-finite/negative figures. The live hook publishes that total on the
    runtime at the top of every cycle (before wallet reconcile and pool
    evaluation), and `resolveRedeployPortfolioValueUsd` adds it to live portfolio
    value for the drawdown, entry sizing and compound headroom.
  - A funded live entry is now equity-neutral: `$133.10` wallet before,
    `$108.10` wallet + `$25` open position after, `dailyDrawdownPct = 0`, and an
    already-latched false pause auto-resolves on the next clean cycle. A genuine
    mark loss (`$25 → $5`) still produces a real ~15% drawdown and arms the
    pause. Paper mode ignores the persisted live book entirely (the DLMM Pro
    paper lane is its own virtual ledger and spends no wallet SOL).

## 0.28.2

### Patch Changes

- f20733f: DLMM Pro live: paced 429-resilient RPC and bounded add-liquidity backoff

  - The opt-in DLMM Pro live lane now routes its standalone `Connection` through
    `createPacedRpcFetch` (`engine/venues/dlmm-pro-rpc-fetch.ts`): one serial queue
    spaces every dispatch by `RPC_MIN_INTERVAL_MS` (including DLMM SDK-internal
    reads), HTTP 429/read-5xx responses retry up to three times with
    `Retry-After`-aware exponential backoff (600 → 1200 → 2400 ms cap), and
    configured `SOLANA_RPC_FALLBACK_URL` legs rotate in on a retryable failure.
    A `sendTransaction` retries 429 only (rejected before forwarding), never 5xx.
    Sequential SDK reads no longer burst the shared provider key — v0.28.1
    aborted a live ENTER after five consecutive HTTP 429s.
  - `addLiquidity` now retries a pre-BROADCAST `AccountOwnedByWrongProgram`
    (3007 / 0xbbf) preflight failure or HTTP 429 up to three times with real
    `[1500, 3000, 4500]` ms backoff so a lagging load-balanced replica can catch
    up past the open slot (the v0.28.1 `C3thN6…` `$25` open landed on one replica
    while the add preflight hit another). A throttled/timed-out visibility
    re-poll no longer aborts the remaining retry budget, broadcast/confirmation
    errors still never retry, and an exhausted budget rethrows the last error so
    the entry intent stays fail-closed for `cleanupEntryIntent`.

## 0.28.1

### Patch Changes

- 454fbcd: Add the SOL deep-bid paper lane guard Blood kernel family (`sol_bid_research_active`, `sol_bid_width_ok`, `sol_bid_entry_admitted`, `sol_bid_fill_evidence`) with fixtures generated from the live research-lane oracles, parity harness, negative control, and kernel tests.
- 73c1fd4: Add the System One promotion gate Blood kernel family (`systemone_cohort_floor`, `systemone_promotion_ready`) with fixtures generated from the live promotion oracles, parity harness, negative control, and kernel tests.
- 839e856: Fix live DLMM Pro ENTER recovery and cleanup:

  - `closePosition` now closes zero-liquidity orphans (open landed, `addLiquidity` failed) by deriving `tickRanges` from every initialized slot instead of the empty funded set, so the SDK no longer throws `PoolError 6037`; `removeLiquidity` still runs only over funded slots.
  - `cleanupEntryIntent` logs a redacted structured warning when the orphan close fails instead of silently returning `null`.
  - `openPosition`/`openMultiRangePosition` wait (bounded polling, confirmed commitment) until the new position account is owned by the DLMM Pro program before sending `addLiquidity`, and retry once after a preflight-only `AccountOwnedByWrongProgram` (3007 / 0xbbf) simulation failure — never after a broadcast.

## 0.28.0

### Minor Changes

- d1875bb: Add machine-readable discovery and full diagnostics to the read-only loopback companion API: `GET /v1/openapi.json` (self-contained OpenAPI 3.1.0), `GET /v1/capabilities`, `GET /v1/decisions` (`?limit<=200&pool=&action=` with bracket gate tags), `GET /v1/proposals` (`?status=pending|approved|all` with `sourceAgent` attribution), `GET /v1/settlements`, `GET /v1/config` (non-secret redacted snapshot), and `GET /v1/bug-bundle` (one-call deterministic redacted diagnostic packet covering config, gate-rejection histogram, recent decisions, settlement status counts and ledger summary). Every new route keeps the loopback-only GET/HEAD read surface, retains the 405 write rejection, and scrubs URLs/credentials so keys, wallet private keys and RPC URLs never leave the process.
- d2cd8dd: Add four opt-in upgrades to the `HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED` below-market SOL bid lane, derived from the 478-position / +136 SOL PMetaTrader study (all knobs default to the pre-existing behavior when unset):

  - `HOT_WINDOW_MIN_BASE_FEE_PCT` (default `0` = off, bounded 0–20): reject a hot entry whose measured base fee is below the configured tier, failing closed on an unmeasured base fee. Empirically 1% base-fee pools were break-even while ≥2% cleared and 5% returned ~27× more.
  - `HOT_WINDOW_SOL_BID_TOP_OFFSET_PCT` (default `0` = the original `activeBinId − 2` edge, bounded 0–0.75): push the bid's top edge a requested price drop below spot (the empirical `−8%..−24%` band with an empty gap above the range), never under-covered and never clamped — infeasible requests skip the ENTER with a `[hot-window-sol-bid]` reason.
  - `HOT_WINDOW_SOL_BID_RUNAWAY_PCT` (default `0` = off, bounded 0–5): close and re-center an UNFILLED bid left behind by a configured upside rally (the empirical +22% reset), measured from the persisted entry/re-anchor valuation bin with a fail-open on an unknown anchor.
  - `HOT_WINDOW_SOL_BID_EXIT_ON_BELOW_RANGE` (default `true` = the original immediate stop): `false` holds a blown-through dip until recovery, the `HOT_WINDOW_HOLD_MAX_MS` timebox, the daily halt, or the sovereign loss cap; on that path a below-range snapshot also counts as fill evidence so a gap-through-and-recover dip is sold as a filled recovery instead of looking "still resting".

- d1c0196: Add the continuous concentrated-liquidity LVR fee hurdle (`MIN_FEE_TO_LVR_RATIO`, default `0` = off): an ENTER with MEASURED (datapi) fees is rejected with an auditable `[lvr-gate]` row when its daily fee yield cannot cover the band's Milionis et al. loss-versus-rebalancing (`σ_daily²/8 × 1/(1 − 1/√(P_b/P_a))`), which roughly doubles for a 35-bin band versus 70 bins at the same volatility. The same model reports the Avellaneda–Stoikov inventory skew (`γ·σ²·T·q`) beside the ratio as a diagnostic (never a vote). Modeled/heuristic fees, a short volatility series and unusable inputs fail open; `MIN_FEE_TO_LVR_RATIO` is a DB-settable number bounded 0–20, and the shipped default keeps the pre-gate behavior.
- 25870f3: Multi-harness onboarding and MCP diagnostic parity: `prism bot init --target mcp|http-agent|all` prints copy-paste MCP stdio config for Claude Code, Codex, OpenCode and pi, the loopback `/v1` + SSE + OpenAPI recipe for OpenBot/Hermes/GrokBot/Muse/OpenClaw/custom scripts (same-server OS-user/container isolation, SSH and Tailscale/WireGuard tunnels, a hard "never bind `AGENT_HTTP_PORT` on `0.0.0.0`" warning, and the multi-connection concurrency contract: several `prism mcp` servers + up to 16 SSE subscribers + one Telegram bot), and the combined bundle with `sourceAgent` attribution and `AGENT_PROPOSAL_MODE=supervised`; `--channel telegram|discord` stays backwards compatible and output never echoes a real secret. Two new read-only MCP tools: `prism_scan_diag` (production market-gate rejection histogram, top admitted pools with scores, triage ordering, bounded) and `prism_paper_drift` (SQLite-readonly paper-vs-live drift verdict, matched-pool deltas and DLMM Pro low-TVL audit). Docs and skill updated with the multi-harness/remote connection model and both tools.
- a619453: feat(report): add calendar and single-position privacy-safe PnL card modes

  `prism report --card` now accepts `--card-kind summary|calendar|position` (default `summary`, unchanged) and `--position <positionId>` for the single-position mode. The calendar card is a 1080×1080 UTC daily PnL grid (green/red/neutral tiles, green/red day counts, win rate, trade counts); the position card is a 1600×900 open/closed card with USD/SOL net PnL, basis, fees, rewards, hold duration, lane badge, and UTC timestamps. Both keep the existing privacy contract: no wallet/pool addresses, pubkeys, RPC URLs, keys, hostnames, or local paths, and no scripts or external resources.

  feat(wallet): add read-only SPL dust inspection

  `prism wallet --dust [--json] [--dust-max-usd <usd>]` reads wallet SPL balances plus open DB positions and reports core holdings (SOL, stablecoins, active LP legs), leftover tokens, dust below the USD cutoff (unpriced tokens are flagged, never valued at $0.00), closeable empty ATAs, and estimated ATA rent reclaim. It submits no transaction and never prints a private key or raw RPC URL; sweep hints are non-custodial (`prism reclaim-rent` / Jupiter).

- f6596df: feat(proposals): add a rich dry-run preview and a stale-price approval recheck

  `prism propose --preview` now renders a structured preview card (or `--json`
  envelope) without enqueueing: quantized bin boundaries from the true DLMM
  `(1 + binStep / 10_000)^(bin - activeBin)` formula, deposit mode, position
  size, rent/reserve/tx/swap cost estimates, effective loss cap and
  trailing/take-profit guards, warnings, and the price snapshot anchor it was
  built from.

  Normal `prism propose` enqueues unchanged but attaches the same preview
  additively and persists the tiny `{ activeBinId, currentPrice, capturedAtMs }`
  anchor in the existing `metadata` table (no migration). `prism approve` now
  refuses a pending proposal whose pool price moved more than
  `--max-drift-pct` (default 5%) or whose preview is older than 3 minutes, with
  a structured `price_moved_preview_again` / `preview_expired` envelope naming
  both prices and the drift; `--force` bypasses the recheck. Proposals without an
  anchor (legacy rows, no snapshot) approve exactly as before. Anchor metadata is
  deleted with its proposal row on replace/delete/prune.

- 5873779: Add opt-in risk-budget and fractional-Kelly LP position sizing. `RISK_BUDGET_MAX_TRADE_RISK_PCT` caps every normal/fallen-angel entry so a stop-out loses at most that fraction of account equity, counting both the stop distance and modeled round-trip swap/tx drag (the stop is the widest configured loss cap, so wider single-sided bids size down automatically). `KELLY_SIZING_ENABLED` scales tickets by a conservative fraction of the closed-ledger Kelly edge (`KELLY_FRACTION_MULTIPLIER`, default 0.25, hard-capped at 0.5) after a 20-priced-trade minimum sample: a non-positive edge throttles to 0.25x and a confirmed edge restores up to 1x. Both knobs default off (byte-identical sizing), are DB-settable, and act as strict ceilings — neither can ever raise a ticket above `MAX_ENTRY_SIZE_USD`.
- 68172f2: feat(screening): tokenized-stock vs stock-lookalike classification

  Adds `engine/stock-lookalike.ts` (curated >= 3-character US stock/ETF ticker table, `$`/case/`TSLAx` normalization, official `RWA_MINTS` provenance wins over a symbol match) and wires it into live pool screening. `BLOCK_STOCK_LOOKALIKES` is opt-in and defaults to `false`: when enabled, a lookalike leg is rejected with an audited `[stock-lookalike]` decision naming the symbol, matched ticker and the `RWA_MINTS` remedy, while official tokenized-equity mints stay admitted; when left at the default the screen emits a session-once advisory warning and admission is byte-identical. `prism scan-diag --json` now carries additive per-pool `isTokenizedStock`/`isStockLookalike` flags, and `llms.txt` plus the Prism skill link the one-line `START.md` onboarding playbook.

- ee80ec0: Two opt-in exit upgrades, both default OFF and byte-identical when unset:

  - **Positive-PnL-floored trailing take-profit** (`TRAILING_TP_ACTIVATION_PCT` + `TRAILING_TP_DROP_PCT`): the trail arms once peak equity PnL reaches the activation fraction and fires only when the current equity PnL retraces the configured distance from the peak while still above the hard `+0.1%` profit floor versus the cost basis — it never mislabels a loss as a take-profit. It is wired into both the cycle exit evaluation and the 30s held-position risk watchdog, and only a mark-verified equity (`highestValueUsd` peak + current mark) may vote; unknown/stale marks never trigger or advance the peak. A misconfigured pair (`drop >= activation` or one side 0) warns and stays inert.
  - **Per-position market-cap thesis-break stop** (`THESIS_BREAK_MCAP_DROP_PCT` + `THESIS_BREAK_MIN_HOLD_MIN`): exits when the pool's measured non-major-leg market cap drops at least the configured fraction below the `entry_mcap_usd` stamped at ENTER, after the minimum hold and two consecutive confirmed breaches. The entry stamp is additive migration v62 (`entry_mcap_usd REAL`, nullable) and the position upsert COALESCEs it so rebalances never wipe the original thesis anchor. Unknown/cached caps fail open.

  Both knobs are hot-reloadable and DB-settable, documented in `docs/environment.md` and `.env.example`. Pure logic lives in `engine/trailing-tp.ts` and `engine/thesis-break.ts`; the mcap stamp reaches the live/paper executors from the Data API detail print, and the thesis-break breach streak is a bounded per-position runtime map pruned when the position leaves the book.

- 02c841e: Add the opt-in single-block whale-to-pool dump-impact ENTER gate (`MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT`, default `0` = off). It evaluates the worse of RugCheck's single-owner and insider holder shares against the pool's base-token reserve share of supply (`p = poolTvlUsd / 2 / tokenMarketCapUsd`) and blocks when the constant-product closed form `1 − (1 + s/p)^−2` predicts a one-block price drop above the configured limit. Wired into the existing holder-cluster screen (requires `HOLDER_CLUSTER_SCREENING_ENABLED`), with DB-settable config, fail-open handling for unknown market cap / RugCheck inputs, and a pure `engine/whale-impact-gate.ts` kernel.

### Patch Changes

- 1ec94e1: docs: add the one-line, pasteable `START.md` agent onboarding playbook

  Adds a short onboarding contract for AI agents: capability preflight, mandatory budget questions and loss disclosure, local-first self-custodial setup, honest live reserve math, the supervised proposal flow, custody/fee transparency, and inviolable safety rules. Adds `bench/start-md-audit.test.ts` so the playbook's risk/rule/secret invariants and every referenced CLI/env/path claim stay backed by the repo.

- f2d84ed: Bump the pinned Blood toolchain from 0.0.23 to 0.0.24: update BLOOD_PIN and the verified SHA-256 digests across the parity, release and canary workflows (plus the canary pin test), and re-verify the kernel lane on the new compiler. The 0.0.24 upgrade needed no source change in `native/blood/`: all 32 kernel families (15,000 fixture rows) and eight text renderers agree, and `blood check`, `blood test` (256 tests) and `blood lint` (0 findings) are clean.
- b4caf60: Integrate the pinned `anveld-dev/bandage` 0.2.0 analyzer (dead code, duplication, architecture, complexity) as an advisory Blood-lane tool: `bun run blood:bandage` resolves `PRISM_BANDAGE_BIN` → cached `~/.cache/prism-bandage/v0.2.0/bandage` → PATH → checksum-verified `--install` download, forwards bandage's own subcommands/flags, and skips with a warning (exit 0) when no binary is present. The non-blocking Blood parity job installs the same pinned linux-x86_64 artifact (SHA-256 verified) and runs it with `continue-on-error: true`. The first run matched `blood lint --dead` exactly (three dead definitions, now deleted with parity re-verified) and leaves only duplication/complexity advisories.
- 9583c7a: Add the CLMM paper Blood kernel family (`raydium_*` / `orca_*` admission, exit precedence, modeled close costs, and realized gain/loss) with fixtures generated from the live venue-paper oracles, parity harness, negative control, and kernel tests.
- 5d1e1e6: Add the copy-signal Blood kernel family (`blizz_verdict_disqualifies`, `blizz_boost_included`, `copy_signal_v2_follower_action`) with fixtures generated from the live TS oracles, parity harness, negative control, and kernel tests.
- d550226: Port the Token-2022 mint safety screen (`token2022_entry_rejects`, `token2022_tlv_rejects`, `token2022_screen_safe`) to a Blood integer kernel family with fixtures generated from the live `screenToken2022Mint` path, parity harness, negative control and kernel tests.
- e9efae8: Add the transaction priority-fee Blood kernel family (`priority_fee_micro_lamports` / `priority_fee_lamports`) with fixtures generated from `cappedPriorityFeeMicroLamports`, parity harness, negative control and kernel tests.
- 2283142: Add the version-policy Blood kernel family (`version_policy_blocks_action` / `version_policy_blocks_enter`) with fixtures generated from `versionPolicyBlocksAction` / `evaluateVersionPolicy`, parity harness, negative control and kernel tests.
- 0740a65: Harden database restore ordering and crash recovery: displace the WAL/SHM pair before the target DB, write an in-progress restore marker, and reconcile an interrupted restore when the database next opens.
- ec993ff: Normalize `token_candidates` lifecycle timestamps: clear `enteredAt` on cooldown/rejection and `eligibleAt` on enter/cooldown so every transition leaves coherent fields.
- 44acebf: DATA INTEGRITY — pool cooldowns keep the higher OOR count and later expiry, and execution operations never regress from confirmed or lose their tx signature.
- a4f6b96: Write the pending-ENTER intent before the entry broadcast and clear it after the position row is saved (or on a definite pre-broadcast failure), so a crash after a confirmed entry reconciles with its real cost basis instead of zero-basis adoption.
- 73cb68c: Close dangling entry `execution_operations` on both early-return branches (fail on planned-bounds error, mark submitted on an on-chain position with bounds failure) and age-bound active entry mints so stale operations stop pinning ATA rent forever.
- 872b5fb: Enforce one EXIT event per position with a partial unique index (deduplicating legacy rows) so settlement actualization and PnL readers always select the same event.
- e7379e0: Persist a write-ahead fee-claim intent (updated with the confirmed signature) before broadcasting a swap-fee claim and recover it on the next cycle, so a crash between claim confirmation and the ledger writes no longer loses the claim.
- 33971f3: Enforce one `fee_claims` row per non-empty transaction signature (deduplicating legacy rows), make fee-claim inserts idempotent, and give exit-sweep claims a deterministic id so retries do not double-count proceeds.
- 49f8ca6: Add a claim lease and persisted broadcast signature to the fee-conversion retry queue so retries resolve an already-broadcast swap instead of re-selling the same tokens, and keep a confirmed swap when output pricing fails.
- 98a2db2: Make Cloudflare feedback dedupe atomic: unique `(user_id, agent_id, hash)` index plus `INSERT OR IGNORE` so concurrent or retried submissions cannot create duplicate rows or fail on a repeated id.
- 2cfc861: Make manual `prism close` refuse while the daemon lock is active and write a durable close-pending marker before the on-chain exit (cleared on a pre-close failure), so a crash after withdrawal reconciles instead of losing the close.
- 8bbf7ab: Clear `approved_at` when proposals are retired/pruned as rejected and include `executing` rows in those sweeps.
- 12660e7: Atomically claim an approved supervised proposal (`approved` -> `executing`) before dispatch and release the claim on a definite pre-execution failure, so concurrent workers or crash-retries cannot double-execute it.
- ea8c8e3: Make the safety-pause upsert conditional so a stale arm cannot reopen a resolved pause, a resolution lands once, and a newer arm can still re-arm it.
- 216778d: Give exit, rollback, and orphan settlement jobs deterministic ids and add an idempotent `createSettlementJob` insert so duplicate creation cannot produce two jobs (which would inflate proceeds and double-sell).
- 5f705af: Persist the signed prepared-swap signature on the `prepared` settlement job row so a crash at broadcast can be resolved on-chain instead of expiring to operator reconciliation.
- cc002ef: Serialize the System One shared verdict-cache read-merge-write with a lock file so concurrent profiles cannot lose each other's cached verdicts.
- 52ab9ea: Repair a partially backfilled tx-history row on the next sweep: when the closed position row already exists, missing ENTER/EXIT events are written instead of treating the row as fully known.
- ecadac4: Fix DLMM Pro live opens dropping the ephemeral position-NFT mint signature (`Missing signature for public key [<nftMint>]`). The policy-guarded wallet signer now merges its signature with existing co-signers instead of replacing the signature array, and every ephemeral SDK signer is attached after the guarded wallet signature before the transaction is serialized.
- abd4176: Alert critically when an engine cycle fails (scheduled or initial) and when the persisted cycle heartbeat goes stale past three scan intervals, so a hung or repeatedly crashing loop is visible on push channels.
- a061fad: Fix the exit-impact gate failing open on thin pools. `quoteSwap` rejected any real Jupiter quote above the 100bps execution impact cap, so the AX-X exit-impact probe swallowed those quotes as `unavailable` and let exactly the high-impact pools it exists to block through (paper `HOT_WINDOW` INFR 3.9% / BCAT 5.9%). Add an explicit read-only `forMeasurementOnly` quote request: it skips only the impact cap (all other quote validation still applies), while `prepareSwap`/`simulateSwap`/`submitSwap` always re-enforce the hard cap so a measurement quote can never execute. The probe now requests measurement quotes and classifies the real output; a confirmed price-impact-cap refusal maps to `exceeds` instead of failing open, while transport/HTTP/429/timeout failures still resolve to `unavailable`.
- ba20325: Use the engine paper-cash ledger (seed + realized PnL − committed capital − locked rent) for the harness deployment plan's paper cash instead of `paperPortfolioUsd − deployedUsd`.
- 781fd92: Send a critical `pnl_audit` alert when the cycle-end ledger invariant audit finds drift or rent-unaccounted closes, instead of only logging the alarm.
- 90176df: Write a restorable pre-migration SQLite snapshot beside the database before pending migrations run, so a binary rollback after a schema bump has a previous-schema restore point without relying on a manual pre-deploy backup.
- 20eb4b7: Send a critical `safety_pause` alert when the wallet safety pause arms or resolves, instead of only persisting the row and emitting on the companion event bus.

## 0.27.1

### Patch Changes

- af552fe: Stamp the alert cooldown only after a sink actually accepts the alert, so a failed alert delivery is retried on the next cycle instead of being suppressed for the full cooldown window; report severity-filtered sinks as skipped instead of PASS in `prism alert test`.
- a247326: Trim the generated bin-utilization Blood parity fixture to distinct relation/flag classes (544 -> 15 rows) and regenerate it through its generator.
- f758b39: Trim the generated downtrend-guard Blood parity fixture to distinct threshold/branch verdict classes (1,266 -> 204 rows) and regenerate it through its generator.
- 312be65: Drop the duplicate `expected_guard_accepts` column from the entry-band Blood parity fixture (it always equaled `expected_fits`), the generator, the parity schema and the Blood case struct.
- 0ee2577: Trim the generated epoch Blood parity fixture to distinct branch-signature plus verdict rows (41 -> 26 rows) and regenerate it through its generator.
- e9eecdd: Trim the generated falling-knife Blood parity fixture to distinct behavior signatures (5,217 -> 84 rows) and regenerate it through its generator.
- 80b085a: Trim the generated market-gate Blood parity fixture to distinct comparison-relation classes (1,033 -> 16 rows) and regenerate it through its generator.
- 7e5cc13: Trim the generated normal-bidask Blood parity fixture to distinct eligibility classes and plan verdicts (3,145 -> 351 rows) and regenerate it through its generator.
- 38c7b83: Trim the generated policy-guard Blood parity fixture to distinct branch/verdict classes per family (1,385 -> 312 rows) and regenerate it through its generator.
- 4705fde: Drop the dead `effective_min_benefit_cents` input from the rebalance-force Blood parity fixture force_ok rows (it never affected the force verdict), the generator and the parity schema.
- c71d22d: Trim the generated ta-profit-floor Blood parity fixture to distinct floor/gate branch classes (1,453 -> 262 rows) and regenerate it through its generator.
- ff7f446: Trim the generated tremor-exit Blood parity fixture to distinct normalized-config/prior-state verdict classes (3,600 -> 570 rows) and regenerate it through its generator.
- d8c024a: Fail rollback preflight when `prism.toml` exists and the target binary predates config v3, requiring `prism config migrate --rollback` before downgrading.
- 2ed5e71: Fence the Telegram alert queue consumer with the same atomic claim token as the flush endpoint so redelivery or a concurrent flush cannot send duplicate messages.
- 17ee71f: Keep closed-position ledger fields monotonic on `savePosition` and refuse close-pending markers on closed rows.
- e2e2b4b: Exclude fully-recorded confirmed settlement jobs from the claim predicate and re-read the job row after claiming so a stale snapshot can never re-submit a confirmed settlement.
- a909a1a: Make settlement-job saves monotonic (no terminal revival, no submitted regression, no signature clearing, no finalize-marker rewrite) and latch `finalizeSettlementGroup` on unfinalized confirmed jobs so duplicate finalization cannot double-book.
- 4e0cd22: Allow terminal settlement jobs to unblock group finalization, pricing only confirmed jobs so an unpriced terminal leg prevents actualization instead of being booked as $0.
- b00f66d: Surface persistent SQLite lock contention during the schema guard as a distinct `DatabaseBusyError` instead of a schema-mismatch upgrade prompt, and raise the busy timeout while pending migrations run so a concurrent writer is not aborted after 5s.
- cdb4a0e: Align the DB-sidecar default for `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` with the loader default (2, armed) so `prism config get`/`config migrate` no longer report or treat 0 as the default.
- 7a96891: DLMM Pro live: enter SOL-quoted pools single-sided Y (below-market 100% SOL band) instead of a two-sided 50/50 deposit the SOL-funded wallet cannot fund; refuse underfunded entries with an actionable `[insufficient-balance]` before building a transaction or persisting an entry intent; log bounded, URL-redacted cycle warnings and stop web3.js 429 retry spam on the live hook's RPC connection.
- 69663f3: Send a critical `exit_failed` alert when a protective or cycle live EXIT fails, carrying the pool, position, reasoning, and error instead of only writing a warning log.
- ee8ddef: Extend `check:migrations` into an additive-only SQL guard: fail new migrations that drop/rename tables or columns, alter column types, create indexes without `IF NOT EXISTS`, or add columns without a `hasColumn` guard.
- 359c2ee: Cache validated address lookup table contents for 60 s in the swap adapter so the prepare decode and simulate key expansion read each table once per swap instead of twice.
- ab96bbd: Start the per-cycle bounded closed-ledger read at the small window its consumers actually need (trailing min-closed count or the streak window) instead of a flat 25 rows per pool; windows that are still ambiguous extend exactly as before.
- 6a39854: Hot-reload config history is recorded only when a SIGHUP reload actually applied, instead of replaying and decoding the whole config-history ledger on every scan cycle.
- e4f6a63: Skip the block-height expiry probe on the first confirmation poll so a swap confirmation no longer issues an extra `getBlockHeight` RPC before the first status poll interval.
- d3cef92: Cache `PRAGMA table_info` column-presence checks per SQLite connection, removing the seven schema probes the per-cycle close audit ran every cycle.
- 2413c79: `prism report` / the report read model load closed-position events in one batched query instead of one per-position query, removing a closed-ledger N+1.
- 9911eb2: Raise the negative route-probe cache cap from 10 to 30 minutes so definitive-unroutable mints are re-probed every three scan intervals at the default 10-minute cadence instead of every cycle.
- 3a9a463: The per-cycle sentinel audit rows (`[capital-policy]`, `[derived-money]`, `[market-stage]`) are written to the ledger at most hourly while their content is unchanged, instead of every cycle.
- 5daec0b: Narrow the per-pool snapshot anchor projection to the seven columns drift/24h-change/drain consume, cutting the per-cycle anchor payload by ~69%.
- da8f1bd: Token balance reads on the entry/settlement path query the wallet's token accounts filtered by mint in one RPC call instead of two program-wide scans, falling back to the per-program scan on RPC error.
- d2d7adc: Token-block metadata reads are batched into one `WHERE key IN (...)` query per pool instead of four `getMetadata` point reads.
- 7294072: Preload pools with a recent warning memory once per cycle instead of probing vec-memory tables per pool, removing ~95 SQL statements per 20-pool cycle.
- 6fca707: Add the missing Tier 0 capital-policy / rebalance / risk-poll keys to the bundled conservative, balanced and research profiles so `prism config profile` lands the same effective config as the preset, and pin preset/profile parity in the docs-profiles test.
- 9a2167f: Send a critical `settlement_failed` alert when a settlement job terminalizes or settlement actualization is skipped, instead of only writing log lines.
- 4a4a139: Unify closed-trade win-rate arithmetic in one shared helper (wins / priced trades, flats stay neutrals in the denominator) across report analytics, the companion harness, deploy-epoch regression and the CLI portfolio so the harness no longer reports 66.7% where the portfolio reports 40%.
- 9e561f1: Reconcile the `vec_memory_keys` shadow index when its row count diverges from `vec_memory`, so an old binary writing during a rollout overlap cannot silently desync dedupe/pruning.

## 0.27.0

### Minor Changes

- b3d1dc7: Add the W16 companion command-guard policy and deterministic chat-card renderers to the Blood + Lean parity lane. `engine/companion-guard.ts` is a pure, fail-closed authorization kernel for chat-driven companion bots (unallowlisted chats denied even for reads, reads always allowed for allowlisted chats, the read-only default denies every mutation, `config-set` on a blocked/sensitive key denied even with mutations enabled, and approve/reject/close requires a fresh confirmation with an expiry hard-deny). `engine/companion-cards.ts` is a pure integer-cents reference renderer for `/open` and shareable `/pnl` cards, including a `%`-only privacy mode that hides every USD figure, an optional tip hint, and a `Powered by Prism` footer. The Lean 4 `companion_cmd_guard` kernel ships with fail-closed laws and concrete verdict pins, and Blood gains the `companion-guard` kernel family (782 fixture rows) plus the `companion-card` frame (9 goldens), wired into `bun run verify:blood` and the non-blocking Blood parity workflow.
- 99e5773: `prism feedback`, `prism issue`, and `prism support` now work locally-first with GitHub issues by default

  Bare `prism feedback "..."` and `prism issue "..."` no longer require a registered Prism account or the undeployed Prism Cloud API: they build the sanitized diagnostic report and file it on GitHub, using the authenticated `gh` CLI first and a `GITHUB_TOKEN`/`GH_TOKEN` REST fallback (`POST https://api.github.com/repos/irfndi/prism-liquidity-agent/issues`) when `gh` is unavailable. When neither is configured, the command prints the pre-filled GitHub new-issue URL with an actionable auth hint. Tokens are never printed or echoed in results. `--github` remains an explicit alias for the default, `--cloud` preserves the legacy cloud feedback store, `prism support` now points at GitHub Issues and the issue/feedback commands, and `skills/prism/SKILL.md` documents the GitHub-default flow.

- 2867520: Add the local-first companion bot surface. `engine/companion-bot-router.ts` is a channel-agnostic command router that runs every chat command through the fail-closed companion guard before any HTTP read, is read-only by default, validates the loopback `/v1` API, refuses to render cards when `positionsReadFailed` is set, and formats structured SSE lifecycle alerts. `engine/companion-telegram.ts` runs a BYO BotFather bot directly against the Telegram API (no Cloudflare Worker) with env-only `TELEGRAM_BOT_TOKEN`, a mandatory integer `TELEGRAM_ALLOWED_CHAT_IDS` allowlist, loopback-only Prism URLs, token-scrubbed errors/logs, injectable fetch/signals for tests, and an SSE subscriber with reconnect backoff and `Last-Event-ID` replay. `prism bot init` prints placeholder setup instructions plus a systemd snippet and probes `/health`; `prism bot run` starts the read-only Telegram bot; `prism bot card open|pnl` renders deterministic cards from the loopback API. `GET /v1/summary?include=pnl` additively exposes closed-trade performance by period (`all-time`/`7d`/`30d`/`90d`) so `/pnl` cards never fabricate zeros.
- 7434bb1: Add the first-class read-only companion surface on the opt-in loopback `AGENT_HTTP_PORT`: versioned `GET /v1/summary`, `GET /v1/positions`, and `GET /v1/scan/latest` JSON envelopes (`schemaVersion: 1`) plus a local SSE event stream at `GET /v1/events/stream` for typed `position.opened`/`closed`/`rebalanced`/`oor`, `safety_pause.*`, `scan.completed`, and `proposal.created` events. The stream replays buffered events through `Last-Event-ID`, heartbeats every 30 s, caps concurrent clients (503 past the cap), and drops frames for slow readers so it can never block the scan loop. The existing status routes keep their behavior; the new surface is loopback-only and read-only.
- 8b1934c: Pin `@meteora-ag/dlmm-pro-sdk@0.2.0` and add an opt-in Meteora DLMM Pro live-execution seam (`DLMM_PRO_LIVE_ENABLED=false`): a plain-TypeScript SDK port, `PolicyGuardedSigner` DLMM Pro program allowlisting, and a fail-closed `DlmmProLiveAdapter` (the venue stays paper-only in the registry and is not wired into the scan loop).
- eefc016: Add Meteora DLMM Pro Slice 4: the opt-in live cycle coordinator
  (`engine/dlmm-pro-live-cycle.ts`) with exit-sovereign reconcile/stale-read
  handling, both-legs-or-NULL USD/SOL settlement, native limit-order unwind with
  mandatory market fallback, gated ENTER behind `DLMM_PRO_LIVE_ENABLED`, and the
  tiny canary caps `DLMM_PRO_LIVE_MAX_SIZE_USD` (default 25) and
  `DLMM_PRO_LIVE_MAX_OPEN_POSITIONS` (default 1). The live adapter's
  decrease/claim/close paths are now truly EXIT-sovereign: they stay signable
  and executable after the entry flag is turned back off. `DLMM_PRO_LIVE_ENABLED`
  stays default-off and the venue registry stays `paper-only`.
- a1c4783: Add Meteora DLMM Pro Slice 3: validated 1–45 tick-range positions
  (`validateDlmmProRanges`, multi-range open/add/remove on the opt-in live
  adapter), native limit-order unwind over `evaluateMakerUnwind`
  (`engine/venues/dlmm-pro-limit-orders.ts`, EXIT-sovereign cancel/close), and
  the `native/tla/DlmmProLive.tla` formal model with three negative controls.
  `DLMM_PRO_LIVE_ENABLED` stays default-off and the venue registry stays
  `paper-only`.
- 160ddad: Fix the DLMM Pro read-only provider against the real live API: default host
  `https://dlmm-pro.datapi.meteora.ag`, `page`/`page_size` pagination (the API
  ignores `limit`), live field mapping (`pool_config.tick_spacing`,
  `tick_current_id`, `current_price`, millisecond `created_at`,
  `add_liquidity_enabled`/`remove_liquidity_enabled`/`swap_enabled`,
  `pool_config.is_activated`), base-fee-derived `feePctNow` with a flat schedule
  only when `has_fee_scheduler === false`, real token safety fields, and
  fail-closed `is_blacklisted` rejection. Adds real captured API fixtures,
  updates the paper-lane admission to the live access model, and records the API
  contract plus the ADR live-promotion gate in `docs/dlmm-pro-live.md`.
- da5d8ed: Add the opt-in E2EE agent relay (#896 Phase 2B): X25519 + HKDF-SHA256 + AES-256-GCM envelopes, an Ed25519 operator command signer with a strict 5-minute expiry and nonce replay guard, `prism relay pair|status|unpair`, and a Cloudflare `AgentRelayDO` that forwards only opaque authenticated ciphertext over hibernating WebSockets. Local trading is unchanged and the relay is never required.
- b44cbaa: `prism forensics --paper-drift <paper.db|data-dir>` now reports a full paper-vs-live realism calibration: matched closed-position win rate, average return, fee yield and execution-overhead drift, explicit unpriced and null-overhead counts (never fabricated zeros), a sample-gated verdict with an advisory slippage/overhead buffer, and an optional DLMM Pro low-TVL block. The paper argument accepts a Prism data directory, the mode defaults to a 7-day window, and both databases are opened strictly read-only. The v0.26.0 spelling `--paper-drift --paper-db <path>` remains supported as a compatible alias (a bare `--paper-drift` with no path, or two differing paths, is rejected).
- 3cf67ae: feat(hot-window): opt-in single-sided SOL below-market bid (`HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED`)

  The hot-window lane's default entry is a symmetric 2-sided 50/50 deposit that an upside wick moves out of range immediately. This adds an opt-in entry shape that places a flat SOL (quote Y) ladder wholly BELOW the active bin, so the deposit is 100% SOL and the volatile token is only acquired when price actually falls into the bid.

  **Knobs (OFF by default — the symmetric lane is byte-identical when disabled):**

  - `HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED` (boolean, default `false`).
  - `HOT_WINDOW_SOL_BID_DEPTH_PCT` (number, default `0.35`, bounded `0.05`–`0.80`): lower-edge price drop from the active bin as a FRACTION (`0.49` == −49%), matching the `SOL_BID_RESEARCH_DEPTH_PCT` convention.

  **Geometry (`engine/hot-window-sol-bid.ts`, pure):**

  - The band's upper edge is `activeBinId − 2`: strictly below market (`−1`) plus the `entry-range-guard` empty-bin margin a forced single-sided band must keep (a flush `−1` band is refused by the adapter, so a live-capable bid cannot end at `−1`).
  - The lower edge is `activeBinId − ceil(ln(1/(1−depth))/ln(1+binStep/10⁴))`; the price drop at bin offset `−k` is `1 − (1 + binStep/10_000)^−k`.
  - **70-bin cap:** one Meteora position holds at most `MAX_SINGLE_POSITION_WIDTH_BINS` (70) bins. A −49% bid needs 68 bin offsets at `binStep=100` (fits) but 135 at `binStep=50` — a wider-than-feasible request is REFUSED with an audited `[hot-window-sol-bid]` reason naming the required offsets, the cap and the max achievable depth at that bin step (≈30% at `binStep=50`), never silently shrunk. The ENTER is skipped capacity-style at the ENTER quality gates and at dispatch.
  - A pool whose quote leg is not SOL is refused before any decision (`[hot-window-sol-bid] … requires token Y = SOL`), never funded single-sided in the wrong token.
  - The deposit uses the lane's `HOT_WINDOW_ENTRY_STRATEGY_TYPE` shape (default `spot`, matching the flat deep-bid research lane).

  **Exit lifecycle fix (`engine/hot-window.ts`):** a below-market bid opens ABOVE its own range, so the old "any out-of-range reading ⇒ exit" rule would have closed it on the very next cycle. For bid positions the OOR verdict is now geometric (`classifyOorSide`): an unfilled bid above the band keeps resting, a lower-edge breach stops out (the bid was blown through), a filled-and-recovered bag exits, and an in-range bid accrues fees until the timebox. Fill evidence is restart-safe: a booked fee or a persisted pool snapshot whose active bin sat inside the band since entry (`existsSnapshotInBinRange`). Classification reads persisted columns only (`position_mode = 'hot-window'` + the leg-implied deposit mode `entry_amount_x_usd = 0` + positive `entry_amount_y_usd`, via the shared `entryDepositModeFromLegs`). The daily-loss halt, the timebox, and — newly re-armed for bids — `[position-loss-cap]`, `[il-dominance]` and `[depeg]`/`[liquidity-drain]` still fire (the hot lane owns the pool, so those generic-exit arms are re-applied in a bid-scoped sovereign overlay). Symmetric hot positions keep their exact prior behavior.

  **Paper + live plumbing:** the lane attaches the shared explicit `BelowSpotBidAskPlan` (renamed/widened from `NormalBelowSpotBidAskPlan`, `strategySpec` now the lane's `HOT_WINDOW_ENTRY_STRATEGY_TYPE`) carrying the exact `lowerBinId`/`upperBinId` and `forceSingleSided: "y"`; the ENTER quality gates validate it (`[hot-window-sol-bid]` refusal for a non-SOL quote, a forced-X side, a band not strictly below market, or more than 70 bins) and both executors already prefer its bounds/side, so the screened range, the funded range and the recorded range cannot drift. Entry-prep receives `onlySide: "y"` and the adapter `forceSingleSided: "y"` through that same plan (and `entrySingleSidedSide`). Paper entry costs no longer charge a phantom entry swap for a forced single-sided deposit (the deposit leg is already in the wallet), and paper marks use the outside-anchor CLMM path so a filled bid's real IL is visible instead of hidden behind a flat HODL.

  `SOL_BID_RESEARCH_ENABLED` stays fully isolated: the research lane's config load gate, its band math, its cost model and its hot-lane suppression are untouched, and replay now refuses (`--source replay`) when the new bid lane is enabled because the replay driver does not model the bid geometry.

- 7116a65: Wire the opt-in normal-lane maker-unwind (`MAKER_UNWIND_ENABLED`, default `false`) into live and paper: a non-launch normal-lane position that filled out-of-range BELOW its band relists its acquired Token X as a single-sided Ask BidAsk range above the active bin (`MAKER_UNWIND_WIDTH_BINS`, default 6), holds an active window without thrashing, and forces a taker exit on timeout (`[maker-unwind-timeout]`) or the loss floor / downtrend break (`[maker-unwind-stop]`). `[position-loss-cap]`, `[tremor-exit]`, `[il-dominance]` and `[depeg]`/`[liquidity-drain]` always run before and override an active window; disabling the switch leaves behavior unchanged. Also registers `MARKET_SCAN_MIN_TOKEN_MCAP_USD` as a known config key (a positive alias wins over `MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD`) so `config.toml` and `prism config show` no longer warn on it.
- 1c3f262: Add the opt-in per-token open-position cap `MAX_POSITIONS_PER_TOKEN` (default `0` = off). When enabled, a non-major base/meme token may back at most that many open positions across DIFFERENT pools, so `TOKEN/SOL` bin-step variants or `TOKEN/USDC` can no longer stack one token's failure mode into several slots. SOL and `STABLECOIN_MINTS` are exempt; the gate is ENTER-only (EXIT and REBALANCE are never blocked) and rejections carry a `[token-position-cap]` audit row naming the blocked mint and `openCount/cap`.
- 28da199: Add opt-in `SINGLE_SIDED_MAX_POSITION_LOSS_PCT` (default `0` = inherit `MAX_POSITION_LOSS_PCT`) so wide single-sided entries — e.g. a 70-bin single-sided SOL bid on a high-fee choppy pool — can use a dedicated wider mark-to-market loss floor without weakening the tighter base cap on symmetric two-sided entries. Classification reads ENTRY state only (recorded entry leg USD values, else the entry/rebalance anchor vs the funded range), never the live drifting active bin, so a two-sided position that moved out of range keeps the base cap. Wired into the scan-loop `[position-loss-cap]` exit (policy + direct check), the rebalance loss-cap ordering guard, maker-unwind status, and the `[risk-watchdog]` poll. A dedicated cap `> 0` still applies when `MAX_POSITION_LOSS_PCT=0`.

### Patch Changes

- 4ffcb13: Fix two anti-slop Oxlint false positives: exact mapped types are no longer classified as open dictionaries, and a locally bound `console` identifier is no longer reported as the global console.
- 098be12: Backtest CLI now rejects missing or invalid `--source`/`--days`/`--pools`/`--db`/`--seed` values instead of silently ignoring them, the replay drift-exit path arms the pool cooldown, and the replay-limitations banner no longer claims six portfolios/$60K.
- d0bab7c: Fix benchmark/test tooling defects: IL-dominance negative tests filter the real tag, UTC session-gate tests freeze the clock, the prismd parity compare cleans its temp DB on every exit path, position invariants reject non-finite bin bounds, the SystemOne backtest handles an empty cohort, the swap-inner-decode fixture uses the SPL Token program id, and the audit-ledger query coalesces NULL fee/reward columns.
- 1ad2f9e: Fix batched bin prefetch decoding so a target whose window fails to decode still consumes all of its query slots, keeping the next pool's windows aligned with its own bytes.
- 6024ea0: Regenerate Blood boundary fixtures: fee-IL above/below probes cross the 100-nano quantization bucket (so strict transitions are exercised), and wallet-reserve short rows use the largest representable float below the exact lamport requirement instead of collapsing to the exact value.
- a513a53: Trim the generated Blood cooldown-win parity fixture to distinct (exit reason, eligibility, duration) verdict classes (547 -> 94 rows, no hand-edited JSON).
- 879c317: Trim the generated Blood cooldown parity fixture to distinct output tuples (103 -> 23 rows, no hand-edited JSON).
- 24dfcbe: Trim the generated Blood entry-band parity fixture to distinct input tuples (1,680 -> 1,525 rows, no hand-edited JSON).
- 7cfd4f9: Trim the generated Blood exit/TA-guard parity fixture to distinct behavior signatures (1,970 -> 1,385 rows, no hand-edited JSON).
- 0af3c41: Trim the generated Blood market-stage parity fixture to the distinct stage/enabled/verdict signatures (1,748 -> 62 rows, no hand-edited JSON).
- 91d1d41: Trim the generated Blood ops/market-guard parity fixture to distinct behavior signatures (1,042 -> 577 rows, no hand-edited JSON).
- ad8ab69: Trim the generated Blood rebalance-force parity fixture to distinct input tuples (2,328 -> 2,302 rows, no hand-edited JSON).
- f2c284e: Trim the generated Blood ticket-sizing parity fixture to distinct input tuples (879 -> 817 rows, no hand-edited JSON).
- 1f295f1: Trim the generated Blood tvl-threshold parity fixture to distinct input tuples (368 -> 348 rows, no hand-edited JSON).
- b366be2: Trim the generated Blood wallet-reserve parity fixture to distinct input tuples (1,237 -> 1,031 rows, no hand-edited JSON).
- 4d95852: Fix Blood text renderers: TUI frames now truncate to the 30-row contract, scan-diag/TUI slicing respects UTF-8 boundaries, and four kernel families JSON-encode case names.
- 576e31c: Port the W15 normal-lane maker-unwind policy (`engine/maker-unwind.ts`) to Lean 4 and the Blood `0.0.23` kernel lane: the conservative relist-gas bps ceiling (`maker_unwind_gas_bps`) and the full `evaluate_maker_unwind` decision kernel (loss-cap EXIT sovereignty, timeout supremacy, strictly-above-active Ask geometry, non-negative economic edge, non-quote/non-empty X guard) land in `native/lean/PrismFormal/Kernels.lean` + `Laws.lean` with zero `sorry`, `Main.lean` probes, `native/blood/maker_unwind_kernels.blood`, a 776-row fixture table (`scripts/blood/gen-maker-unwind-fixtures.ts`) and a new `maker-unwind` parity family. The Blood binary now exposes 38 subcommands (31 integer kernel families + 7 frames); `blood test` runs 244 tests and `blood lint` reports 0 findings.
- ac4902b: fix(bundle): bundle `@meteora-ag/dlmm-pro-sdk` into the release artifacts

  The release bundle verifier (`scripts/build-bundle.ts`) rejected both bundles
  with unresolved bare imports (`dist/index.mjs` and
  `dist/cli/config-service-*.mjs`: `@meteora-ag/dlmm-pro-sdk`), because the
  DLMM Pro SDK's dynamic import stayed external. A clean install without
  `node_modules` would crash on the first DLMM Pro SDK access. `deps.alwaysBundle`
  in `tsdown.config.ts` and `tsdown.cli.config.ts` now includes the pinned
  `@meteora-ag/dlmm-pro-sdk@0.2.0`, keeping the engine and CLI bundles
  self-contained.

- 8d3106c: Bundle `effect/*` subpath imports into both release bundles. PR #1017 switched the engine and CLI to Effect subpaths (`effect/Effect`, `effect/Layer`, `effect/Schema`, …), but the bare `effect` entry in `deps.alwaysBundle` only matched the barrel, so the canary release build failed `assertSelfContainedBundles()` with 114 unresolved bare imports. Both tsdown configs now match `/^effect(?:\/|$)/`.
- f605735: ci(canary): bundle the Blood renderer and force the rolling `canary` release out of draft

  Canary platform tarballs now ship `lib/prism-blood-kernels` on linux-x64,
  linux-arm64 and darwin-arm64, built with the same pinned, SHA-256-verified
  Blood 0.0.23 toolchain as `release.yml`; the cross-built darwin-x64 bundle
  stays unbundled. The manifest pointer flip also passes `--draft=false
  --prerelease` to `gh release edit canary`, so a rolling release left in draft
  state can never 404 `releases/download/canary/manifest.json` for installers.

- fdd034a: ci(canary): publish immutable canary prereleases and roll a manifest-only `canary` pointer

  Canary builds now run nightly (plus `workflow_dispatch`) instead of once per
  main CI run. Each build publishes an immutable `v<version>` prerelease, and
  only after every asset URL validates does the workflow flip the rolling
  `canary` release's `manifest.json` pointer (without deleting the `canary` tag
  or recreating the release). The `canary` release stays tiny — only
  `manifest.json` — while published tarballs are never rewritten in place, and
  legacy assets are cleaned up. Old immutable canary prereleases are pruned to
  the newest five. The linux-x64 builder is pinned to `ubuntu-24.04` (glibc
  2.39), matching `release.yml`, so bundled native artifacts such as
  `lib/prism-blood-kernels` keep working on Ubuntu 24.04 hosts.

- 560fdf9: Remove the legacy `delivered_at LIKE 'claim:%'` straggler UPDATE from the Telegram bot worker's `/internal/flush-alerts` endpoint; migration 0017 moved every legacy claim into `claim_token`/`claimed_at`, so the unindexed scan matched no row.
- d4136d9: ci: fail PR CI on unresolved bare release-bundle imports

  PR CI's `build` job compiled the engine bundle but never inspected it, so
  unresolved bare imports (`@meteora-ag/dlmm-pro-sdk` in #1009, `effect/*`
  subpaths in #1017) passed PR CI and only failed later in the canary
  `scripts/build-bundle.ts` step. `scripts/build-bundle.ts` now shares its
  `assertSelfContainedBundles` guard through `scripts/bundle-import-guard.ts`,
  and the new `bun run check:bundle-imports` runs that same guard right after
  `bun run build` in the PR `build` job. A failure names the
  `deps.alwaysBundle` entries in `tsdown.config.ts` / `tsdown.cli.config.ts`
  that must cover the unresolved specifier.

- b2f1cfd: Cross-build the `darwin-x64` release and canary bundle on `ubuntu-latest` instead of the scarce `macos-15-intel` runner: `scripts/build-bundle.ts` honours `PRISM_BUNDLE_PLATFORM`/`PRISM_BUNDLE_ARCH` so the tarball is JS + the lockfile's `sqlite-vec-darwin-x64` binary (no Blood prebuilt exists for darwin-x64), and the workflows fetch only that vec0 package for cross-built rows.
- 7363264: Local-first cloud cleanup: `prism feedback --cloud` now fails with an actionable error when `PRISM_API_URL` is unset or insecure, pointing at the GitHub-default `prism feedback` / `prism issue` instead of silently storing a local row. Confirms the shipped zero-fee revenue default (no 10% fail-closed platform fee) and the explicit-only workers.dev removal across revenue, error-reporting, feedback and alert paths.
- 5b24aaa: Cut engine and CLI cold start by importing Effect modules through their subpaths (`effect/Effect`, `effect/Layer`, etc.) instead of the barrel and loading `@meteora-ag/dlmm` lazily on first adapter use.
- df4e7cd: DAMM recorder eligibility and pruning now fall back to `first_seen_ms` when `created_at_ms` is NULL, so pools missing a Gecko creation date are still bar-recorded and eventually pruned.
- 2516132: Fix four engine config edge cases: config history `limit: 0` returns an empty list, `resolveConfigKeySource` reports a shadowed preset when prism.toml also sets the key, a blank `AUTONOMOUS_TOKEN_MODE` falls back to `off`, and `resolvePrimaryRpcUrl` reads the layered RPC value instead of `process.env`.
- 412767f: Fix four engine diagnostics/policy edge cases: LP score month-to-date windows use the sanitized clock, the v2-vs-v1 route comparison charges the platform fee on both sides, the models.dev cache writes through a unique temp file, and version-policy accepts valid ISO timestamps with non-UTC offsets.
- d0a27be: Fix replay network fidelity: binary response bodies are captured base64 and decoded to bytes, null-body statuses (204/205/304) replay with a null body, and capture cleanup removes the SQLite `-journal` sidecar.

  Also scan decoded binary response bodies for credentials during capture, match binary media types case-insensitively, and extract the scratch-database sidecar cleanup helper.

- dabcd0e: Fix `MAX_POSITIONS_PER_TOKEN` being misclassified as a credential. The `_TOKEN` suffix in its name is a Solana token/mint (a risk-tuning noun), not an auth token, so the key is now accepted from `config.toml` instead of being ignored as env-only, and `prism config show` displays its value instead of redacting it as `***`. Real credential keys (`GITHUB_TOKEN`, `GH_TOKEN`, `TELEGRAM_BOT_TOKEN`, `API_TOKEN`, `WALLET_PRIVATE_KEY`, ...) stay strictly env-only and redacted.
- f671ea6: Reject impossible position-share/bin-supply shapes in the sliced position mark: a positive share in a zero-supply bin or a share larger than the bin's total supply now returns null instead of inflating or under-reporting the mark, and a desynced pool's cached ±20 bins-around window is dropped and retried once from fresh bin-array slices before the full SDK fallback. Add a trailing-equity peak plausibility guard (max 5× `max(priorPeak, depositedUsd)` per verified step, non-finite/non-positive observations never advance) so one glitched mark can no longer latch a 1,489× peak and trip the trailing stop on the next real mark; rejections log pool, position, deposit, prior peak and observed equity. A rejected spike is kept out of `currentValueUsd` and marks the mark unknown, so paper/live compounding cannot re-latch it and the risk watchdog skips tremor/take-profit/loss-cap for that tick; legitimate >5× overnight appreciation is admitted only after a second genuinely fresh read (>= 61 s, past the adapter's 60 s mark cache) agrees with the first, so a cached repeat can never corroborate itself.
- f40a7f7: Pin the Linux release builders in `release.yml` to `ubuntu-24.04` (glibc 2.39) instead of `ubuntu-latest`, which rolled over to `ubuntu-26.04` (glibc 2.42): the linux-x64 bundle row's `prism-blood-kernels` and the `native-extras` job's `prismd` + `prism-kernels` linked against the newer libc, so released binaries failed on Ubuntu 24.04 LTS deploy hosts with `GLIBC_2.42 not found`. The pinned Blood 0.0.23 toolchain only requires `GLIBC_2.27`, so it runs on 24.04.
- aae558d: Add the fleet-failure eval suite (14 offline guardrail checks built from real CI/PR incidents) and per-suite score output in the evals runner.
- d3227d8: Spread GeckoTerminal OHLCV cache expiry across each series' TTL window (deterministic per-pool jitter) and coalesce concurrent same-key OHLCV requests into a single fetch, so warm TA caches no longer re-burst every pool through the shared 2.1 s pacer in one cycle.
- 9cadea5: Fix the small-book economics experiment's `usdc-only` idle-redeploy arm so it uses the paper cash ledger as idle USDC capital instead of always computing zero.
- 924dbbe: Logger emits validate the configured-secret env cache once per line, skip re-redacting already-sanitized echo/stdout chunks inside the emit scope, and serialize the sanitized audit entry without the bigint replacer, cutting the redaction hot path roughly 4x without changing log output or redaction guarantees.
- 3342504: Make `/v1/register` create the user, API key, and free subscription in one transactional D1 batch with the telegram binding, so a duplicate telegram_id cannot leave orphan rows behind.
- 475e96e: Speed up `parseRuleIdsJson` by replacing the per-call Effect Schema decoder with a validated `JSON.parse` (array of strings), cutting per-row parse overhead in `getRecentDecisions` while preserving invalid-input `null` handling.
- a40b3c1: Preserve the full requested position width when a normal symmetric entry executes as a balance-driven single-sided Y (SOL) or X deposit. A symmetric 69-bin range now becomes `[active - 68, active]` (Y) or `[active, active + 68]` (X) instead of being clipped to 35 bins, capped at the 70-bin Meteora position account. Explicit forced single-sided bands (runner, hot-window SOL bid, sol-bid research, maker unwind) and already one-sided bands keep their exact bounds.
- d15bf6c: Remove the orphan synthetic wire benchmark test and its now-unused `WireMethodStats` export.
- 2eaf007: Remove dead Cloudflare worker code and duplicate/stale worker tests (slop-audit cleanup).
- 381aa88: Remove dead code, unreachable branches and stale comments across `engine/` (low-risk slop-audit cleanup).
- bc2cc33: Deduplicate engine DB store and contract type declarations (low-risk slop-audit cleanup).
- 4dd3e48: Reuse risk-service's rebalance-param equivalence helper in proposal dispatch instead of keeping a second copy of the comparison, and preserve the trusted original's `strategySpec` when an echoed proposal omits it.
- aa2d0ba: Remove the test-only `applyEvolvedThresholds` helper from the backtest replay config (it had no production caller; replay too deliberately withholds evolved thresholds from out-of-sample evaluation).
- 5936fea: Remove the retired `/internal/deliver-alert` push endpoint from the Telegram bot worker; alerts are delivered through the `ALERT_QUEUE` consumer with `/internal/flush-alerts` as the fail-closed recovery path.
- aa3c888: Remove the unused raw-response-capture pipeline from the wire-byte meter (no production caller ever enabled it).
- d39a650: Remove unused constants/probes from the Lean kernels and unused TLA+ constants/variables (low-risk slop-audit cleanup).
- 14418ba: Remove stale comments, dead CLI wrappers and an orphan diagnostics script in ops/cli/scripts (low-risk slop-audit cleanup).
- 8535425: Skip the GeckoTerminal daily OHLCV fetch when the open-position cap leaves no room for a normal-lane entry and normal-lane rotation is disabled; the pool still records its normal-lane rejection, and rotation-enabled configs keep the TA signal.
- 3b95492: Strengthen the W15 fast-exit TLA+ model: the `GateBlocksExit` defect now suppresses an EXIT when either the ENTER gate or the cooldown is active, so regressions where one alone blocks an EXIT are detected.

  Also refresh the tla-blood canary's expected distinct-state counts for the two Cooldown negative controls after the Cooldown spec changes on main.

## 0.26.0

### Minor Changes

- 2b72240: Bump the pinned Blood toolchain from 0.0.22 to **0.0.23**, run every fixture generator in the parity workflow, and ship the release renderer binary on `linux-arm64` and `darwin-arm64` beside `linux-x64`.

  - `.github/workflows/blood-parity.yml` and `.github/workflows/release.yml` pin Blood 0.0.23 with the reviewed artifact digest (`BLOOD_SHA256 = 22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a` for `blood-0.0.23-linux-x86_64.tar.gz`) and installer digest (`BLOOD_INSTALL_SHA256 = efcfc001edd1fe2ca77705a0efbed7b780ce7efc7516ed6d64ec13699e1c6fc3`). The fixture-sync step runs all 21 `scripts/blood/gen-*-fixtures.ts` generators, including the five W8/W9 ones (entry-band, policy-guard, runner-guard, exit-ta-guard, ops-market-guard).
  - Release bundles now ship `prism-blood-kernels` on `linux-x64`, `linux-arm64` and `darwin-arm64`, built with the pinned Blood 0.0.23 toolchain from its official prebuilt archives (per-platform SHA-256 verified: `linux-arm64` `d91624e00ac7560d213b17b6e0e44bd147710971a15a4fbd6985bf6efb506d7e`, `darwin-arm64` `f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355`), staged at `lib/prism-blood-kernels` inside the platform tarball, and published as versioned standalone assets with checksums. `darwin-x64` has no upstream Blood 0.0.23 prebuilt archive and stays unbundled: set `PRISM_BLOOD_BIN`, or use `--json` on the text-only commands.
  - Verified on 0.0.23 with no source change in `native/blood/`: all 21 kernel families (12,434 fixture rows) and seven frame renderers agree, `blood check` + `blood lint` are clean, and `blood test` passes all 188 tests.

- 8f3d7d6: Add the calibration and promotion harness (#555 §1): four read-only, deterministic scripts with pure engine modules and fixture-DB tests.

  - **Out-of-sample holdout calibration (`calibration:holdout`)**: evaluates System One `depositPick`, `toxicFlow`, `recoveryHold`, and `regimeStress` Brier score, ECE, and net profit-factor lift strictly on a timestamp-split holdout window (straddling samples purged), joining closed positions, `systemone_verdicts`, and `signal_snapshots` from a read-only SQLite path. Fail-closed on insufficient samples or unmeasured judgments.
  - **Promotion readiness (`readiness:promote`)**: single machine-readable pass/fail gate for the #499 v1.0.0 graduation metrics (live days, priced closes, profit factor, positive mean net PnL, max drawdown, zero `prism audit-pnl` drift / rent-unaccounted, schema/binary compatibility) with explicit threshold constants and CLI overrides.
  - **Rollback preflight (`rollback:preflight`)**: read-only check of backup archive manifest/checksums/DB integrity, live DB integrity, schema migration compatibility, binary/bundle/config compatibility, and an explicit no-destructive-step guarantee.
  - **Bounded autoresearch (`autoresearch`)**: seeded, iteration-capped walk-forward threshold search over a profile with purged train windows, formal safety-floor/safety-switch/validator constraints that reject any relaxation, and advisory report/artifact output only (no automatic profile writes or promotions).
  - Docs in `docs/calibration-promotion-harness.md`; tests in `bench/calibration-holdout.test.ts`, `bench/promotion-readiness.test.ts`, `bench/rollback-preflight.test.ts`, and `bench/autoresearch.test.ts`.

- 4826d67: Add end-to-end SIGKILL crash-recovery chaos drills and paper-vs-live realism drift forensics (Issue #895).

  - **Chaos drills:** `bench/chaos-drills.test.ts` spawns real worker processes running the production scan program on a file-backed SQLite DB + deterministic recorded-chain adapter, kills them with `SIGKILL` at durable ENTER-pending, EXIT-pending, partial-settlement-chunk and fee-claim phase boundaries, restarts against the same DB/chain, and asserts zero double-broadcast, zero orphaned/phantom positions, no double-counted realized PnL, and `prism audit-pnl --json` drift 0. The normalized repeatable report is written to `bench/tmp-chaos/chaos-report.json`; run with `bun run test:chaos`.
  - **Test-only hooks:** new `engine/chaos-drill.ts` is a no-op unless `PRISM_CHAOS_DRILL_PHASE` and `PRISM_CHAOS_DRILL_READY` are set, keeping production behavior unchanged.
  - **Paper-vs-live drift:** new pure/read-only `engine/paper-drift.ts` + `prism forensics --paper-drift --paper-db <path> --live-db <path>` reports windowed drift on matched pools for fill rate, fee accrual error, swap/settlement slippage shortfall, priority-fee drag and net SOL PnL, with JSON + concise plain-text output and fail-closed unknown handling for missing/mismatched/unmeasured fields.
  - **Docs/tests:** `docs/chaos-paper-drift.md` documents the drill matrix, invariants, metric definitions and flags; `bench/paper-drift.test.ts` covers fixture identities, unknown handling, `fast-check` aggregation properties and CLI invocation.

- 5321895: Implement Issue #888 Phase 1 (`docs/config-layers.md` PR 1–3): Tier 0 `prism.toml`, presets, provenance, profile dir pairing, and config v3.

  - **Tier 0 schema + strict loader:** new `engine/config/tier0.ts`, `engine/config/prism-toml.ts`, `engine/config/presets.ts`, and `engine/config/limits.ts` define the nested `prism.toml` schema (`schema_version = 1`, `preset`, `risk`, `trading`, `lanes`, `kill_switches`, `data`, `rpc.provider`), shared numeric limits, and the `conservative`/`balanced`/`research` presets. Unknown/wrong-type/out-of-range/secret-shaped/env-only/path keys reject the whole file with one key+reason warning; no `prism.toml` leaves `AppConfig` byte-identical.
  - **Precedence + hot reload:** `prism.toml` (explicit > preset expansion) is injected before `.env`, yielding `prism.toml > process env > .env > config.toml > DB > default` for mapped Tier 0 keys only. SIGHUP reload rebuilds from all layers, rejects invalid `prism.toml` keeping last-known-good, and still enforces the existing hot-reloadable field set (restart-only changes report the existing diagnostic).
  - **Profile config↔data dir pairing:** `engine/paths.ts` derives `~/.local/share/prism-<name>` from `~/.config/prism-<name>` (and `prism-<basename>` for non-standard names), keeps explicit `PRISM_CONFIG_DIR`/`PRISM_DATA_DIR`/`SQLITE_DB_PATH` precedence, never silently moves an existing box's legacy data dir, warns with a one-line fix in `prism doctor`, detects sibling DB collisions, and refuses new colliding `prism-<name>` profiles in setup/profile creation.
  - **Presets + setup:** `prism setup` now writes/merges `prism.toml` (never secrets, preserves unknown keys, timestamped 0600 backup, shadowed warnings, `--preset conservative|balanced|research`, `--dry-run`) and writes explicit `PRISM_DATA_DIR`/`SQLITE_DB_PATH` lines to `.env`; config version marker is now v3.
  - **Show + doctor + migrate:** `prism config show` prints the `prism.toml` header/preset and provenance labels `toml`/`preset`/`derived`/`pack` (additive JSON `provenance`, toml-alias `--key`, shadow warnings); `prism doctor` adds `profile-pairing`, `prism-toml`, and `config-shadowed` checks; `prism config migrate` adds non-breaking v2→v3 that moves only Tier 0 keys to friendly `prism.toml` names (default-equal pins commented, conflicts resolved to `.env` and recorded, Tier 1/2 untouched, profile pairing lines, dry-run first, rollback restores the backup group including `prism.toml`). The canonical Tier 0 serializer is deterministic and round-trips through the strict parser.
  - Tests: `bench/config-layers-phase1.test.ts` covers schema rejections, presets, precedence, shadow warnings, hot reload keep-last-known-good, profile pairing/collision doctor warnings, setup write/merge/backup/presets, config show provenance JSON/human, migration dry-run/apply/rollback, and the canonical serializer.

- 1622daa: Implement Issue #888 Phase 2 (Unit fixes): scale-invariant volatility units and wall-clock cycle windows.

  - **Volatility price-bps normalization:** new `engine/volatility-units.ts` kernel (`stddev_bins × binStep` in price bps, integer milli-unit parity) replaces the raw-bin `VOLATILITY_EXIT_STDDEV` comparison. New canonical `VOLATILITY_EXIT_PRICE_BPS` (default `500` bps = 5%, clamped 0–10000) drives the live high-volatility gate and `recommendStrategy`; unknown/invalid inputs fail closed. Explicit legacy `VOLATILITY_EXIT_STDDEV` remains a verbatim raw-bin override and wins when set. Lean kernels/laws (`volatility_price_bps_milli`, `is_high_volatility_price_bps`) + Blood `config-units` fixture parity (881 rows) + regression tests cover binStep=1 vs 100 equivalence and boundaries.
  - **Wall-clock cycle windows:** `OOR_GRACE_PERIOD_MS`, `OOR_RECOVERY_LOOKBACK_MS`, `TRAILING_STOP_CONFIRM_MS`, and `MARKET_SCAN_RUNNER_CONFIRM_MS` replace cadence-coupled cycle counts. Effective cycles derive from `SCAN_INTERVAL_MS` via `durationMs == 0 ? 0 : max(2, ceil(durationMs / effectiveCycleMs))` (defaults preserve legacy 3/10/2/2 cycles at the default 10-minute cadence); explicit legacy `*_CYCLES` overrides are preserved verbatim and canonical `*_MS` keys win when both are set. The runner confirmation ring grows with the derived count; live vol/trailing audit rows include normalized/window provenance.
  - **Provenance + docs:** `prism config show` reports derived cycle windows as `derived` with rule/formula/inputs (`fallback: true` when the default duration supplied the value); explicit layers outrank derivation. Updated `docs/environment.md`, `.env.example`, `docs/config-layers.md` §2.2/§11, and verify skill coverage records (`verify-config-units`, cooldown-breaker, launch-runner).

- 3fe4f11: Implement Issue #888 Phase 3 (`D7`): venue paper-book config consolidation, Tier-0 preset promotion, and the EURC default stablecoin allowlist.

  - **Shared venue parser + structured `[venues.*]` tables:** the 42 duplicated Raydium / Orca / DLMM Pro paper-book and radar keys now parse through one registry and parser (`engine/config/sections/venue-paper-shared.ts`) instead of three copy-pasted blocks. `prism.toml` accepts `[venues.raydium]`, `[venues.orca]`, and `[venues.dlmm_pro]` tables (`paper_enabled`, `paper_portfolio_usd`, `paper_pools`, `radar_enabled`, …) mapped 1:1 to the canonical env keys, validated strictly, serialized canonically, and resolved env-first (`process env / .env > prism.toml > default`) with provenance attribution so existing flat `RAYDIUM_PAPER_*` / `ORCA_PAPER_*` / `DLMM_PRO_PAPER_*` pins keep winning. Numeric venue keys now uniformly reject non-finite explicit values across all three venues (previously Orca-only).
  - **Tier-0 preset promotion:** all built-in presets (`conservative`, `balanced`, `research`) now set `capital_policy_enabled = true` with `capital_per_position_pct` / `capital_deployed_pct` matched to their risk envelope, `rebalance_direction = "up"` (never chase a falling price into a new range), and `position_risk_poll_ms = 30000`; the new `risk.*` keys are strict Tier 0 schema fields while raw env-only defaults stay unchanged (`CAPITAL_POLICY_ENABLED=false`, `REBALANCE_DIRECTION=both`, `POSITION_RISK_POLL_MS=30000`).
  - **EURC stablecoin allowlist:** the default `STABLECOIN_MINTS` allowlist now includes Circle's Solana `EURC` mint (`HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr`) alongside USDC, USDT, and PYUSD so regulated EURC pools are not falsely rejected by the freeze-authority gate; `STABLECOIN_MINTS=""` still disables the allowlist entirely.
  - Docs (`docs/config-layers.md`, `docs/environment.md`, `.env.example`) and `bench/config-layers-phase3.test.ts` cover flat-vs-structured parity, env-first precedence/provenance, schema rejections, preset promotion, and the stablecoin default set.

- 817d719: Add the chart-proven micro-cap floor and dead-cat-bounce / macro-downtrend market-gate entry guard (`engine/downtrend-entry-guard.ts`, wired through `engine/market-gate.ts`).

  - `evaluateDowntrendAndMcapGuard` rejects a non-major leg when a known market cap/FDV sits below `MARKET_SCAN_MIN_TOKEN_MCAP_USD` (`[mcap-floor]`), when it trades ≥35% below its 24h high with a ≤-15% 24h change (`[macro-downtrend]`), or when a ≥+12% 1h bounce fires inside a ≤-10% 24h bleed (`[dead-cat-bounce]`).
  - `DEAD_CAT_BOUNCE_GUARD_ENABLED` defaults to `true`; major pairs are always exempt and missing/NaN chart or mcap metadata fails open. The integer-bps kernel (`downtrendGuardVerdictBps`) and micro-USD floor kernel (`mcapFloorVerdictMicro`) are pure and Lean/Blood-portable.
  - `DiscoveredPool` carries optional per-leg chart metadata (`tokenX/YPriceChange1hPct`, `tokenX/YPriceChange24hPct`, `tokenX/YDrawdownFrom24hHighPct`, `tokenX/YHigh24hUsd`) with zero extra RPC; absent fields never fabricate a rejection.

- 6f14ffb: Thin Cloudflare Edge Plane Phase 0–1 (#896): unified strict-default-OFF opt-in telemetry, anonymous usage/crash ingestion, opt-in fleet spool upload with k-anonymous public stats, retired legacy API/billing routes and alert-flush cron, Cloudflare Queues alert delivery, and a dead-man's-switch heartbeat watchdog.

  - `engine/telemetry-preference.ts` no longer defaults to enabled: crash reporting is the `crashes` category of the unified `telemetry-consent.json` store, and `usage`/`crashes`/`pool-intel`/`rpc-health` (plus existing fleet categories) all default OFF and gate independently. `cli/dev-telemetry.ts` and `cli/api.ts` require both `PRISM_TELEMETRY` and `usage` consent; anonymous opt-in `dev_start` pings are allowed without credentials.
  - `engine/fleet-telemetry.ts` adds the `usage` event schema, opt-in `uploadTelemetrySpool` (`prism telemetry sync`, `PRISM_TELEMETRY_ENDPOINT`), and strict default-off consent.
  - Cloudflare API worker split into focused route modules; retired `/v1/referral*`, `/v1/revenue*`, `/v1/fee-wallet`, `/v1/subscription*`, `/v1/config`, and `/v1/wallet` routes return 404. Anonymous opt-in `/v1/errors/report|batch` ingestion added; `POST /v1/telemetry/fleet` validates fail-closed, archives to R2/Analytics Engine, and maintains bounded D1 rollups; `GET /v1/stats/public` serves 5-minute edge-cached aggregate version adoption, Blood/TS runtime share, RPC scorecards, and `K >= 5` k-anonymous pool-intel priors.
  - Telegram alert delivery moves to Cloudflare Queues (`ALERT_QUEUE` producer in the API worker, `queue()` consumer in the bot worker with DLQ) and the alert-flush workflow is retired; fail-closed webhook/bot secrets are preserved.
  - New opt-in local heartbeat ping (`engine/heartbeat.ts`, `prism heartbeat`, `PRISM_HEARTBEAT_ENABLED`/`PRISM_HEARTBEAT_URL`) plus an edge Cron Trigger watchdog (`POST /v1/heartbeat`, `runHeartbeatWatchdog`) that sends coalesced, bounded, failure-isolated alerts for stale live instances via env-only Telegram/Discord/webhook secrets.
  - Docs: `docs/edge-plane.md`, updated `docs/environment.md`, `cloudflare/README.md`; verified/documented `scripts/cf-export.sh` export archive verification. No Cloudflare deployment is performed.

- ecd901b: Non-custodial Sign-In With Solana (SIWS / CAIP-122) and RFC 8628 device-flow auth CLI + edge routes (#896 Phase 2A).

  - Cloudflare API worker gains `/v1/auth/nonce`, `/v1/auth/siws/verify`, RFC 8628 `/v1/auth/device/start|approve|poll`, and session management (`GET /v1/auth/whoami`, `GET /v1/auth/sessions`, `DELETE /v1/auth/sessions/:id`, `POST /v1/auth/sessions/:id/revoke`) with migration `0019_siws_auth.sql`. Sessions store only SHA-256 bearer-token hashes; nonces are 60s single-use (atomic D1 consume, KV fallback); Ed25519 verification uses native Web Crypto and fails closed on malformed base58/bytes, expired timestamps, domain/URI/nonce mismatch, replayed nonces, and unknown scopes (`telemetry:write`, `alerts:write`, `relay:agent`, `signals:publish`, `signals:subscribe`).
  - Local client (`engine/siws-auth.ts`) signs canonical CAIP-122 messages with a dedicated Ed25519 identity keypair at `~/.config/prism/identity-keypair.json` (mode 0600, atomic write — never the trading wallet), persists scoped sessions at `~/.config/prism/auth-session.json` (mode 0600), and requires an explicit `PRISM_API_URL` (zero hardcoded workers.dev URLs). Local trading stays 100% offline/unregistered when unconfigured.
  - CLI (`cli/auth.ts`, registered in `cli/index.ts`): `prism login --siws|--device` with `--scopes`/`--api-url`/`--json` (bare `prism login` keeps the existing API-key path), `prism logout` (best-effort edge revoke + local session removal), and `prism auth whoami|sessions|revoke`.
  - Tests: `bench/siws-auth.test.ts` (identity keypair 0600, CAIP-122 signing/verification round-trip, session store, fail-closed unconfigured URL, mocked edge client calls, loopback CLI E2E) and `cloudflare/workers/api/auth-siws.test.ts` (valid/replayed/tampered/expired/domain/nonce/scope cases, RFC 8628 lifecycle, cross-subject revocation denial, body caps, rate limits). No Cloudflare deployment or data destruction.

- b94a7c8: Wire measured exit-impact slippage into the ENTER economic gates and add a durable claimed-fee conversion retry queue.

  - **Measured exit-impact in expected net profit**: a successful Jupiter exit-impact probe now feeds its measured shortfall fraction into `evaluateExpectedProfitGate` and `evaluateLaunchEntryNetGate` as `max(staticSwapCostPct, measuredExitSlippagePct)`, so a pool that passes under the static 0.5% swap-cost model is rejected when the real exit quote turns expected net profit negative (including the opt-in normal-lane probe via `EXIT_IMPACT_NORMAL_LANE_ENABLED`). Measured slippage is surfaced in the gate audit reasoning (`measured exit impact X% used as swap cost vs static Y%`).
  - **Durable `fee_conversion_pending` queue (migration v58)**: failed claimed-fee conversion legs (for example Jupiter's `>100bps` price-impact cap or transient quote errors) are enqueued/upserted with the unconverted atomic remainder, estimated USD, exponential backoff, and a 6-attempt budget. Subsequent fee-claim passes drain due rows fail-open with bounded dyadic chunking (full → 50% → 25% on price-impact errors, reusing the settlement probe chunk helpers), tracking `pending → partial → converted` and terminalizing after `max_attempts`. Converted chunks record `fee_accumulation` events (no double-counted gross fees), debit conversion shortfall against the tracked position, and never block EXITs or crash a cycle.
  - New adapter seam `convertFeeTokenAmount` converts a specific wallet fee-token atomic amount through the same validated Jupiter quote path; `unresolved` conversion legs are never enqueued (double-sell guard).
  - Tests in `bench/exit-impact-economic-gate.test.ts` and `bench/fee-conversion-queue.test.ts` cover the 3.2% vs 0.5% rejection, enqueue/upsert, dyadic `partial → converted`, terminalization, idempotent migration + `PRAGMA quick_check=ok`, and no-double-count accounting.

- 417da6d: Add falling-knife hysteresis and a relative TA-exhaustion profit floor.

  - **`[falling-knife-gate]` hysteresis + cooldown:** once a non-major pool trips the normal-lane drop floor (`NORMAL_LANE_FALLING_KNIFE_DROP_PCT`), it stays blocked for `FALLING_KNIFE_COOLDOWN_MS` (default 30 min) unless the known ~24h change recovers cleanly above `-(dropFloorPct - FALLING_KNIFE_HYSTERESIS_PCT)` (default −20% for the 25% floor). Fixes the SOLC/SOL 1-tick cliff where a −26.5% rejection was admitted 10 minutes later at −24.9%.
  - **`TA_EXHAUSTION_MIN_NET_PCT` (default 0.01 = 1%):** the TA-exhaustion EXIT now requires projected net P&L to clear `max(TA_EXHAUSTION_MIN_NET_USD, depositedUsd × TA_EXHAUSTION_MIN_NET_PCT)`, so a $50 position must clear $0.50 instead of harvesting $0.11 micro-wins. `0` disables the relative floor; replay applies the same effective floor.

- 357eb60: Fix remaining stranded fee-claim paths, track fee disposition visibly, and add the deterministic fee-realization paper A/B harness (#594).

  - `engine/cycle/live-claim-fees.ts`: convert any un-compounded claim remainder, post-claim compound refusal, failed rebalance or unpriced claim to SOL instead of leaving tokens in the wallet; record conversion failures/unresolved legs and missing conversion seams as durable `fee_conversion_failure`/`fee_conversion_unresolved` events with `bookedNetFeesUsd` and `pendingIdle`; stamp disposition metadata on CLAIM/COMPOUND/accumulation events.
  - `engine/fee-disposition.ts` + `engine/report-analytics.ts`: additive `feeDisposition` report block summarizing idle fee tokens, compounded fees, SOL/quote conversions, conversion shortfall and retention/efficiency from `position_events`.
  - `engine/fee-realization-ab.ts`, `engine/fee-realization-ab-fixtures.ts`, `scripts/fee-realization-ab.ts`: deterministic offline A/B harness comparing legacy claim-to-wallet, current default fallback, `AUTO_COMPOUND_FEES=true` and `FEE_DESTINATION=accumulate-sol` across normal/runner/hot fixed replay fixtures, with explicit PASS/FAIL thresholds documented in `docs/fee-realization-ab.md`.
  - Bundled profiles stay unchanged (`profiles/default.toml` keeps `AUTO_COMPOUND_FEES=false`); operator guidance for runner/hot profiles is documented rather than promoting defaults without live paper evidence.

- 3c6bc79: Clamp single-sided entry ranges to the bins the deposit can actually fund, track OOR side, and mirror single-sided leg/bounds parity in paper mode.

  - `engine/entry-range-guard.ts` adds `resolveFundedBinBounds` (single-sided-Y stops at the active bin; single-sided-X starts at it; fails closed when no funded bin remains), `classifyOorSide` (`"above" | "below" | null`), and legacy-position funded-bounds resolution.
  - Live entry planning/execution (`engine/adapter/entry-planning.ts`, `engine/adapter/live/position-entry.ts`, `engine/cycle/live-entry.ts`) clamps single-sided bounds before opening the on-chain position and persists the funded bounds. Legacy single-sided rows keep their persisted range but OOR/valuation tracking uses the effective funded bounds.
  - `engine/cycle/live-pool-valuation.ts` tracks and exposes `oorSide` on range-tracking output and position runtime state, so above-range (all-quote) and below-range (all-base) OOR are distinguishable.
  - Paper entries (`engine/paper-ledger.ts`, `engine/cycle/paper-execution.ts`) apply the same funded bounds and single-sided leg split as live entries instead of booking a 50/50 two-sided symmetric range.

- 1b606d7: Add bounded Jupiter Swap V2 shadow A/B evidence, promotion gate, and read-only report (Issue #498 Part 1).

  - `engine/jupiter-v2-evidence.ts` persists a compact, secrets-free, bounded shadow A/B ledger (newest 300 entries + lifetime counters, fallback-reason/router maps) in the existing SQLite `metadata` table through an injectable fail-open recorder wired into the detached shadow probe; v1 quote/swap behavior is untouched and `JUPITER_SWAP_V2_MODE` stays `off`/`shadow` only.
  - `engine/jupiter-v2-promotion.ts` adds the pure `evaluateJupiterV2PromotionGate` READY/NOT_READY evaluator over pre-registered thresholds (≥100 verified quotes, ≥14-day span, 100% invariant pass rate, ≤25% fallback-v1, positive mean net delta >0 bps, win rate ≥50%); missing/malformed/unknown evidence fails closed and the verdict never flips config or enables live execution.
  - `prism jupiter-v2 report [--json] [--db <path>]` exposes the evidence summary + promotion verdict/thresholds/reasons read-only; `docs/jupiter-swap-v2.md` documents the protocol and remaining live-execution follow-up.

- 91a2fcd: Add local-first direct alert sinks (Telegram Bot API, Discord/Slack incoming webhooks, generic HTTPS JSON webhook / `ntfy.sh`) beside the opt-in Prism Cloud relay.

  - `engine/alert-sinks.ts` fans out alerts with `Promise.allSettled`, a 5s per-request timeout, fail-open error isolation, HTTPS-only webhook validation (loopback HTTP allowed), `ALERT_MIN_SEVERITY` filtering, and secret-redacted error logs; no configured sinks means zero network calls.
  - New env-only config keys: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `ALERT_DISCORD_WEBHOOK_URL`, `ALERT_SLACK_WEBHOOK_URL`, `ALERT_WEBHOOK_URL`, `ALERT_WEBHOOK_TOKEN`, and `ALERT_MIN_SEVERITY`. Webhook URLs/tokens are marked secret (redacted in logs, `prism config show`, and replay fixtures).
  - `prism doctor` gains an `alert-sinks` readiness check and `prism alert test` (with `--dry-run`, `--json`, `--severity`) validates or sends one test ping through the configured local sinks.
  - Docs and `.env.example` document payload formats, `ntfy.sh` header mode, and readiness checks; tests live in `bench/alert-sinks.test.ts`.

- dfc69da: Add the normal-lane maker-unwind planner and deterministic A/B benchmark.

  - **Pure policy kernel (`engine/maker-unwind.ts`)**: integer-exact `evaluateMakerUnwind` places a single-sided Ask BidAsk range strictly above the active bin (`[activeBinId + minOffsetBins, + widthBins - 1]`) when a position filled out-of-range below and the taker-impact + maker-fee savings clear conservative gas overhead by `minExpectedSaveBps` (must be non-negative, and the net edge must be >= 0), holds an active window until timeout, and always falls back to `force-taker-exit` on loss-cap breach, timeout, downside break, quote/stable or empty X leg, disabled config, or malformed/inverted inputs. `enabled` defaults false for future opt-in live wiring.
  - **Deterministic A/B benchmark (`ops/maker-unwind-ab.ts`, `bun run maker-unwind-ab --json`)**: compares immediate taker exit against the maker-unwind policy across post-dip bounce, mean-reverting chop, slow-bleed timeout, and flash-crash loss-cap canonical trajectories, using SDK ascending Ask BidAsk bin weights, geometric compounded bin thresholds/proceeds, and exact mid-interval timeout deadlines on the last-observed price, reporting per-regime and aggregate net PnL, fee retention, worst-case loss, and average unwind duration.
  - **Tests (`bench/maker-unwind.test.ts`)**: exhaustive safety-invariant unit tests, fast-check property tests for exit sovereignty / timeout / above-active geometry, and deterministic A/B assertions (bounce + chop improve net PnL and fee retention; flash-crash exits on the loss-cap mark trigger with exit taker impact and gas applied on top, staying within the cap under the canonical fee input; slow-bleed never hangs past timeout).

- 0ae1e47: Add market-stage shadow telemetry and paper-first Crash/Thin ENTER throttling (Issue #574 Slice 2–3).

  - Always-on shadow telemetry wires the pure market-stage classifier once per scan cycle from pre-fetched inputs (persisted bounded SOL/USD daily ring, measured datapi aggregate fee altitude vs trailing baseline, shared herding assessment, optional SOL drawdown) and persists bounded history in SQLite metadata. `prism status` / `prism report` expose the current stage, known flags, reasons and recent history additively.
  - New opt-in, default-OFF ENTER-only policy keys `MARKET_STAGE_POLICY_ENABLED` (false), `MARKET_STAGE_THIN_FEE_FLOOR_MULT` (2) and `MARKET_STAGE_THIN_SIZE_MULT` (0.5): crash blocks new ENTERs only; thin raises the measured market fee-APR floor and scales ENTER size down while respecting the min-ticket rule. Unknown/unmeasured stages fail open; EXIT/REBALANCE/risk gates are untouched.
  - Formal coverage: Lean `market_stage_*` kernels/laws/parity vectors and `native/tla/MarketStage.tla` with a fixed config plus three single-defect negative controls.

- 77a98ff: Replace the uncapped `activeShareEstimate` (25×–50× concentration) in live economic and bleed gates with measured active-bin share, and price live rebalancing on forward incremental fee capture instead of past pending fees.

  - `engine/fee-capture.ts`: `runnerSignedNetVelocityUsd` / `expectedNetProfitUsd` / `expectedEnterProfitUsd` accept an optional pre-resolved `activeBinShare` (or `measuredActiveBinLiquidityUsd`) and otherwise fall back to the capped concentration share (`≤ 5×`, never the uncapped model). Added `rangeActiveShare`, `forwardRangeCaptureUsd`, and `forwardRebalanceBenefitUsd` (forward capture delta minus rent, gas and crystallized IL).
  - `engine/cycle/entry-economic-gates.ts`, `engine/cycle/live-rebalance-evaluation.ts`, `engine/cycle/live-entry-lanes.ts`: thread valued active-bin depth from the already-fetched `frame.cycleBinArray` (zero extra RPC) into `[expected-profit]`, `[entry-net-gate]`, `[net-bleed]`, and rotation fee estimates; normal rotation arms persist the resolved `shareEstimate` for revalidation.
  - `engine/adapter/live/position-exit.ts` + `engine/cycle/live-rebalance-evaluation.ts`: `simulateRebalance` keeps `estimatedFeesUsd` / `claimableFeeXAtomic` / `claimableFeeYAtomic` strictly as fill/claim telemetry and computes `netBenefitUsd` from forward incremental capture over the rebalance dwell horizon minus rent + gas + crystallized IL. Paper rebalance estimates use the same measured/capped share chain.
  - `engine/cycle/live-rebalance-evaluation.ts` (`buildPhase2RebalanceDecision`): recovery `forceRebalance` now requires strictly positive adjusted forward carry (`> 0`); non-positive carry is withheld with an explicit `[recovery-gate] force-rebalance withheld` audit note and falls through to HOLD/EXIT.

- ba1c45d: Upgrade the privacy-safe `prism report --card` SVG and add quote-mint cohorts with EURC depeg coverage.

  - `engine/report-analytics.ts` adds additive performance fields: `byQuoteMint` cohorts (`SOL`/`USDC`/`USDT`/`EURC`/`PYUSD`/`OTHER`) over closed live trades with `trades`, `wins`, `losses`, `winRatePct`, `netPnlUsd`, `feesUsd`, `depositedUsd`, `unclampedFeeRetentionPct` and `avgHoldHours`; aggregate `maxWinStreak`, `currentWinStreak`, `avgHoldHours`, `unclampedFeeRetentionPct`, clamped `retainedFeePct`, `bestWinUsd`, and a privacy-safe `equityCurve` (`closedAt`, `cumulativeNetPnlUsd`, `deltaPnlUsd`, `symbol`, `quoteSymbol`; no pool/wallet addresses). The harness report contract registers the new fields as optional so older payloads still validate.
  - `engine/pnl-card.ts` renders the Metina-inspired self-contained inline SVG: net PnL USD/SOL, win-rate arc with `W won / L lost`, best win, max win streak (`N in a row`), claimed fees, fee retention (`net / fees`), volume (deployed USD), positions, average hold, and a cumulative equity staircase chart with gradient fill and circular token-initial milestone badges. Privacy-safe contract preserved: no wallet/pool addresses, no scripts, no external URLs or `<image>` elements.
  - `engine/depeg-liquidity-detector.ts` exports the Solana Circle EURC mint and tags it as EUR-pegged (not `$1.00` USD): same-peg pairs check the ratio against 1.00, while cross-peg pairs (EURC/USDC) fail open unless an explicit `fxRatesUsd` reference is supplied, preventing false depeg alarms on normal ~1.05–1.15 EUR/USD moves.

- 0dbd094: Rank discovered scan-set candidates by the Blood-ported composite pool score and add an opt-in normal-lane below-spot one-sided BidAsk entry mode.

  - `engine/scan-set.ts` now computes `computePoolScore(poolScoreInputFromDiscoveredPool(pool, { nowMs }))` from the already-fetched market/launch universe rows (zero extra RPC) and orders discovered non-held candidates by composite score descending, tie-broken by measured `feeAprPct` then pool address. Held pools and explicit configured/pinned pools still lead the scan set, and a draining-TVL high-raw-APR trap no longer outranks a healthier composite-scored pool.
  - `engine/normal-bidask-entry.ts` adds the pure `resolveNormalBelowSpotBidAskPlan` resolver (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED=true` opt-in, disabled by default): non-major pools get a below-spot band with `upperBinId = activeBinId - MIN_ENTRY_EMPTY_BIN_MARGIN - dipOffsetBins`, decoupled band width (`bandBins = clamp(halfWidthBins, minBins, maxBins - 1)`), `strategySpec: "bidask"`, and `forceSingleSided: "y"`; major pools and invalid inputs fall back to centered planning.
  - Normal-lane entry planning (`engine/cycle/live-entry-lanes.ts`) attaches the plan to the decision, and paper/live execution (`engine/cycle/paper-execution.ts`, `engine/cycle/live-entry.ts`) plus gate screening (`engine/cycle/entry-geometry.ts`) honor its explicit funded bounds with the PR #887 forced-single-sided accounting.
  - Adds `bench/normal-bidask-entry.test.ts`, composite-score ranking tests in `bench/scan-set.test.ts`, and the planner in `bench/entry-dip-band-guard.tear.ts`.

- decc313: Add a fast held-position risk watchdog (`POSITION_RISK_POLL_MS`) and a repeated-tremor bounce-exit (`[tremor-exit]`).

  - **Fast held-position risk watchdog (`POSITION_RISK_POLL_MS`, default 30 000 ms; `0` disables):** the inter-cycle scheduler sleep is sliced so held positions are re-marked and evaluated for wall-clock / price-level protective EXITs (`[position-loss-cap]`, `[tremor-exit]`, `[il-dominance]`, `[tp-target]`) without waiting for the full scan loop. The watchdog inspects only tracked pool addresses, never writes `pool_snapshots`, never mutates OOR/cycle-counted windows, never emits ENTER/REBALANCE/claims/rotation, never overlaps a scan cycle (`cycleInFlight`), and executes exits through the existing live/paper executors with DB close, settlement, realized PnL, cooldown arm, `[risk-watchdog]` audit row, alert, and tremor-state cleanup. Fail-open per pool on RPC errors.
  - **Repeated-tremor bounce-exit (`engine/tremor-exit.ts`, pure integer basis points):** tracks fresh tremor crossings within a 45-minute window (`TREMOR_EXIT_MIN_DROPS`, default `2`; `0` disables), with `inDip` hysteresis so one prolonged dip counts once and severe single dips (`≤ dropBps × 1.5`, default −7.5%) arm immediately. Once armed, a bounce to `TREMOR_EXIT_BOUNCE_PCT` (default `0.025` = −2.5%) fires `[tremor-exit]` reason `bounce`; a re-break after recovery or a third fresh dip fires reason `rebreak`. Wired into both the fast watchdog and the normal scan-cycle exit evaluation (paper + live).

- 35b34a9: Add the Issue #889 Slice 1 foundations: `QuantizedPoolContext`, a unified pure `decidePool` core with live-vs-replay parity, and `StrategyLane` / `AdvisoryPlugin` contracts.

  - **Edge-quantized ABI (`engine/cycle/quantized-pool-context.ts`)**: one deeply-frozen `QuantizedPoolContext` built once at the IO boundary from hydrated pool/metrics/position/account/policy inputs. USD quantizes to micro-USD (1e-12 USD for small prices), rates to ppm/milli/bps, bin quantities to safe integers, durations to ms; explicit known flags and fail-closed `null` on NaN/non-finite inputs; `withQuantizedPosition`/`withQuantizedAccount`/`withQuantizedPolicy` return new frozen contexts.
  - **Unified pure `decidePool` core (`engine/cycle/decide-pool.ts`)**: shared by offline replay (`evaluateReplayPool` in `ops/backtest/replay/evaluate-pool.ts`) and live evaluation for the covered normal + hot-window slice — ENTER ordering (`[ta-gate]` → `[drift-gate]` → `[fee-il-gate]` → `[candidate-gate]` → `[weighted-score]` → sizing/floor → `[min-ticket]` → `[expected-profit]`), EXIT ordering (hot-window → loss-cap → TA-exhaustion → IL dominance → volume-auth → fee-decay → fee/IL → yield-regression → trailing-stop with confidence ladder and breach-counter semantics), HOLD skipping risk, and `evaluateRisk` verdicts over quantized account facts. Live builds `frame.quantizedPool` / `frame.quantized` once per pool-cycle and routes the covered gates and economic exit predicates through the same pure verdicts.
  - **Contracts**: `StrategyLane` (`match`, `sizeAndRange`, `exitOverlay`) with read-only adapters for the covered lanes (normal, hot-window, launch, fallen-angel) and `matchStrategyLane` wired into live lane resolution; optional default-off `AdvisoryPlugin` seam with a systemone stress-halve adapter used by `resolveNormalEnterSize`, and `LivePoolFrame` advisory state consolidated under one `advisory` object.
  - **Parity + tests**: recorded-cycle fixtures replay byte-identically (`traceText`/digest) and agree with `decidePool`; `bench/live-vs-replay-parity.test.ts` asserts `decidePool` and `evaluateReplayPool` are field-identical on ENTER/EXIT/HOLD/reject fixtures plus live candidate-gate boundary parity; `bench/quantized-pool-context.test.ts` covers quantization boundaries, immutability, fail-closed NaN handling, property tests, lane adapters and advisory plugins.
  - **Docs**: `docs/architecture-evolution-slice1.md` records the slice boundary, ABI/quantization contract, parity results and remaining #889 slices (full 14-mutator retirement, all lanes, full lane dispatch, `VenueRange`/`VenueApi`/`ChainContext`). Not a full #889 completion.

- ea9ce5a: Remove the legacy fail-closed 10% platform-fee fallback and hardcoded `prism-api.irfndi.workers.dev` URLs.

  - `RevenueConfigService` resolves the revenue API only from an explicit `PRISM_API_URL` (config-first, env fallback). Unconfigured, unreachable, or insecure endpoints yield the local zero-fee default (`platformFeeRate: 0`, `revenueShareEnabled: false`) instead of enrolling live wallets at 10%.
  - Alerts, feedback, error reports, revenue telemetry, engine status, and install pings no longer default to the undeployed Workers hostname; each optional cloud call no-ops locally when `PRISM_API_URL` (or its explicit endpoint override) is unset.

- 7d6d856: Pre-v1.0 security hygiene slice of #551:

  - **Fail-closed live keystore permissions** — live trading (`PAPER_TRADING=false`, non-Windows) now refuses to load a group/world-readable `wallet.json` with an actionable `chmod 600 <path>` error instead of warning and continuing; paper mode keeps the warning-only behavior. `prism dev` preflight and `ConfigLive` both enforce this.
  - **Non-root systemd units** — `systemd/prism-profile@.service` and `systemd/prismd-shadow.service` now run as a dedicated unprivileged `prism` user/group from `/home/prism`, with `UMask=0077`, `ProtectSystem=strict`, `NoNewPrivileges=true`, `PrivateTmp=true`, and setup/migration guidance in `docs/migration-2gb-host.md`.
  - **`SignerService` extraction** — new `engine/signer-service.ts` defines the `Signer` / `LocalKeypairSigner` contract and `SignerService` Effect interface; the harness read model and `prism wallet show` derive wallet addresses through it with zero live-signing behavior change.

- c409b5c: Add `PolicyGuardedSigner` (#551 Slice 2), a fail-closed wrapper around the `Signer` boundary that inspects every legacy and versioned transaction before signing:

  - **Strict program allowlist** — System Program, SPL Token, Token-2022, Associated Token Program, Compute Budget, Memo v1/v2, Meteora DLMM and Jupiter v6, plus caller-supplied `extraProgramIds`. Unknown programs fail closed with `SignerPolicyViolationError` before the inner signer runs.
  - **Address lookup table fail-closed** — a versioned instruction whose `programIdIndex` points into an unresolved lookup table is rejected unless resolved lookup accounts are supplied and verified.
  - **Authority-change rejection** — SystemProgram `assign` / `assignWithSeed` against the signer wallet and SPL Token / Token-2022 `SetAuthority` against signer-controlled accounts are rejected (with per-account explicit opt-in for SetAuthority targets).
  - **Per-transaction native SOL outflow cap** — signer-funded transfers (and account-creation rent) are capped at `maxNativeSolOutflowLamports` (default 50 SOL); self-transfers do not count.

  `LocalKeypairSignerLive` now provides a policy-guarded signer through `SignerService` (with optional policy overrides), and violations carry exact `code`, `programId`, `opcode`, `lamports` and `instructionIndex` audit fields.

- 798e80f: Small-book capital/fee efficiency (#590): SOL-aware idle-capital helper, refundable-rent vs sunk-cost overhead decomposition, honest min-viable-book doctor warning, additive fee-efficiency reporting, and a deterministic offline sizing/hold/idle-redeploy experiment. No live config defaults or safety/EXIT gates were changed.

  - `engine/book-economics.ts`: pure SOL-aware idle capital (USDC at par, priced SPL holdings, free native SOL after the gas/fee reserve, fail-closed on unknown prices, paper cash ledger unchanged); ENTER/EXIT metadata overhead decomposition separating refundable rent from sunk costs with honest partial/legacy fallbacks; fee-efficiency metric helper.
  - `engine/report-book-economics.ts` + `engine/report-analytics.ts` + `cli/report.ts`: additive `feeEfficiency` report block with capital deployed %, gross fee yield on deployed capital, and net-after-cost PnL overall, per lane, and per ticket-size bucket; ticket-size cohorts also expose refundable rent vs sunk/unallocated overhead. Existing fields/parsers stay intact.
  - `cli/lib/doctor-book.ts` + `cli/doctor.ts`: `min-viable-book` doctor warning (never fail, fail-open when config/equity unknown) derived from configured ticket bounds and measured/default fixed entry overhead; live equity from the local cycle heartbeat + open marks, paper equity from `PAPER_PORTFOLIO_USD`.
  - `engine/book-economics-experiment.ts` + `scripts/small-book-economics.ts` + `bun run small-book-economics`: deterministic offline experiment over a fixed $127 book and 224-opportunity fixture set comparing $10/$15/$25/$35 floors, `MAX_ENTRY_SIZE_PCT` 0.4/0.5/0.6, slot-aware sizing, 1h/2.1h/4h holds, and USDC-only vs SOL-aware idle redeploy, with explicit PASS/FAIL thresholds documented in `docs/small-book-economics.md`.
  - Idle-redeploy lane remains removed (#806); its SOL/SPL-aware idle-capital behavior from #675 is preserved as a tested pure helper and experiment input, not a revived runtime lane.

- f2edf73: Add `prism export --tax` audit-grade tax & accounting ledger export (#549): deterministic CSV/JSON over the read-only local ledger with capital disposals (fifo/lifo/hifo cost-basis lots, short/long-term holding periods), ordinary fee/reward income, deductible execution overhead (gas/rent), UTC year/date window and live/paper/all mode filters, `generic`/`koinly`/`cointracker` CSV presets, RFC 4180 quoting with CSV formula-injection neutralization, and a SHA-256 integrity manifest with `--out` atomic mode-0600 writes.
- a595d89: Fix the volume-authenticity turnover inversion, the launch/runner candidate TVL dead-zone, and Darwinian signal-weight evolution.

  - `checkVolumeAuthenticity` no longer penalizes healthy DLMM turnover: 5x–30x `vol/tvl` scores 1.0 (previously >5x lost 0.15 and >10x lost 0.30, hard-killing every high-turnover pool at the default 0.85 ENTER floor). Only wash extremes are penalized: 30x–50x subtracts 0.10 (0.90, still passing 0.85 unless compounded with another wash flag) and >50x subtracts 0.30 (0.70, failing 0.85). Fee-rate-band outlier (-0.20) and low-TVL wash (-0.50) penalties are unchanged. Mirrored in the Rust host `check_volume_authenticity` and the Blood volume-auth fixtures.
  - Launch/runner candidates use their lane TVL floor (`LAUNCH_SCAN_MIN_TVL_USD`, default $5k) in both the entry pre-filter and `evaluateCandidateGates` instead of the normal-lane `MIN_POOL_TVL_USD` / `2 × MIN_POOL_TVL_USD` floors, so $5k–$100k launch pools no longer burn scan RPC only to die at `[candidate-gate]`; normal pools keep the 2× candidate floor.
  - Signal-weight evolution (`computeSignalWeights`) now uses signed quartile PnL expectancy (high-signal quartile mean PnL vs low-signal quartile mean PnL) instead of boosting on the latest signal value blind to `pnlUsd`: a losing top-quartile trade never boosts a weight, underperformance decays it, and boosts require positive high-quartile mean PnL beating the low quartile. `computeSignalLift` is PnL-weighted so scratches cannot outweigh real wins/losses. Evolved `volumeAuthThreshold` is capped at 0.85 (default ENTER floor) so evolution cannot trigger self-inflicted EXITs on healthy turnover pools; the read-repair band stays Lean-pinned at 0.90.

- 0a5b461: Win-aware re-entry cooldown, profit-gated `[tp-target]`, and default-on loss-cap ordering guard (P0-2).

  - **Win-aware re-entry cooldown:** verified profitable wins on win-eligible exit tags (`ta-exhaustion`, `tp-target`, `trailing-stop`, `ta-profit-lock`, profitable `volatility`) use the new `WIN_REENTRY_COOLDOWN_MS` (default 5 min) instead of the blanket `MIN_REENTRY_COOLDOWN_MS` churn throttle (2 h), capped at `min(win, minReentry)` and requiring realized net PnL ≥ `WIN_REENTRY_MIN_NET_USD` (default $0.05). Unknown/non-finite/losing PnL always falls back to the full floor; loss-cap/OOR/low-yield/heavy-loss trigger cooldowns merge by max and are never shortened. TP re-arm now requires a profitable `[tp-target]` close, so losing TP exits never bypass the cooldown.
  - **Profit-gated `[tp-target]`:** `TAKE_PROFIT_MIN_NET_USD` (default $0.05) requires the projected net PnL (mark + claimed fees/rewards + pending live income − basis − modeled close costs) to be known and at or above the floor before `[tp-target]` fires; unknown or below-floor projections skip the exit instead of closing at a loss claiming take-profit.
  - **Loss-cap ordering guard default on:** `EXIT_LOSS_CAP_ORDER_GUARD_ENABLED` now defaults to `true`, so a position breaching the position-loss cap exits through `[position-loss-cap]` before `[volatility]` can preempt it.

### Patch Changes

- 1744e06: Extend the empty-ATA rent-reclaim wallet-accounts cache TTL past multiple scan cycles so it stops missing every cycle and re-fetching token accounts each scan.
- 5b0419f: Document `blood-anything` as an optional TypeScript→Blood porting/verification aid (#890 follow-up).

  - `docs/blood-migration.md` records the evaluated `blood-anything` workflow (plan → convert/manual port → record/props → differential gate), its narrow scalar-contract coverage on Prism's kernels (`manual`/`outside_contract` only), hard boundaries (drafts never bypass fixture parity, negative controls, Blood law checks, `verify:blood`, Lean/TLA+ proofs, or the `native/rust/` freeze; planning is read-only, execution is unsandboxed; verification is sampled, not proof), the Blood 0.0.19 vs pinned 0.0.23 compatibility caveat tied to `bun run blood:check-latest`, and similar tools (`QromaDigital/blood-anything`, `cmdr-chara/blood-anything`).
  - `AGENTS.md` notes `blood-anything` as optional porting/verification tooling with no repo dependency.

- 7206700: Port the Wave 1 P0 cooldown and funded-bounds kernels to Blood (W10).

  - **P0-2 win-aware re-entry (`cooldown-win`)**: new `native/blood/cooldown_win_kernels.blood` ports `cooldown_win_reentry_ms` against `resolveReentryCooldownMs` / `isWinReentryEligible`, with 547 generated fixture rows (`scripts/blood/gen-cooldown-win-fixtures.ts`, `native/blood/fixtures/cooldown-win-cases.json`), a sibling parity module (`scripts/blood/parity-cooldown-win.ts`), and 3 Blood law replays in `native/blood/kernel_tests.blood`.
  - **P0-1 funded single-sided bounds + OOR side**: new Lean kernels `funded_lower_bin`, `funded_upper_bin`, `funded_bounds_valid` and `classify_oor_side` plus laws/pins in `native/lean/PrismFormal/Kernels.lean` / `Laws.lean` and probe dispatch in `native/lean/Main.lean`; differential parity vectors in `bench/lean-parity.test.ts`; Blood ports in `native/blood/entry_band_kernels.blood` with 405 new fixture rows (274 `funded_bounds` + 131 `oor_side`) in `native/blood/fixtures/entry-band-cases.json`, parity in `scripts/blood/parity-entry-band.ts`, and 4 Blood law replays.
  - `prism-blood-kernels` now exposes 29 subcommands (22 integer kernel families + 7 renderer frames), covering 13,388 fixture rows across twenty-two families; `verify:blood` is green, `blood check`/`blood lint` are clean, and `blood test` passes 195 tests.

- fdf7b4b: Port the Wave 1 P0-3 rebalance-benefit and recovery-force kernels to Blood (W11).

  - **Rebalance crystallization debit + recovery-force (`rebalance-force`)**: new `native/blood/rebalance_force_kernels.blood` ports `adjusted_rebalance_benefit_cents`, `rebalance_benefit_ok` and `rebalance_force_ok` against `adjustedRebalanceBenefitUsd` / `phase2RebalanceVerdict` (with the effective minimum-benefit floor and positive-carry force-withhold guard), with 2,328 generated fixture rows (1,123 `adjusted_benefit` + 965 `benefit_ok` + 240 `force_ok`) via `scripts/blood/gen-rebalance-force-fixtures.ts` in `native/blood/fixtures/rebalance-force-cases.json`, a sibling parity module (`scripts/blood/parity-rebalance-force.ts`), and 10 Blood law replays in `native/blood/kernel_tests.blood`.
  - `prism-blood-kernels` now exposes 30 subcommands (23 integer kernel families + 7 renderer frames), covering 15,716 fixture rows across twenty-three families; `verify:blood` is green, `blood check`/`blood lint` are clean, and `blood test` passes 205 tests.

- 0343d98: Port the market-stage ENTER posture integer kernels to Blood (W12).

  - **Market-stage ENTER posture (`market-stage`)**: new `native/blood/market_stage_kernels.blood` ports `market_stage_entry_action`, `market_stage_blocks_enter`, `market_stage_fee_floor_mult_bps` and `market_stage_size_mult_bps` against `resolveMarketStageEntryPolicy` (disabled/unknown/growth/reversal and out-of-range stage codes fail open to action 0 with unit multipliers; crash blocks ENTER only; thin throttles and clamps the fee-floor multiplier to [1x, 10x] and the size multiplier to [0.05x, 1x]), with 1,748 generated fixture rows in `native/blood/fixtures/market-stage-cases.json` via `scripts/blood/gen-market-stage-fixtures.ts`, a sibling parity module (`scripts/blood/parity-market-stage.ts`), and 6 Blood law replays in `native/blood/kernel_tests.blood`.
  - `prism-blood-kernels` now exposes 32 subcommands (25 integer kernel families + 7 renderer frames), covering 18,345 fixture rows across twenty-five families; `verify:blood` is green, `blood check`/`blood lint` are clean, and `blood test` passes 213 tests.

- 77388c0: Port the W13 profitability kernel families to Lean and Blood.

  - **Falling-knife hysteresis (`falling-knife`)**: new Lean kernels `falling_knife_recovery_floor_bps`, `falling_knife_fresh_trip`, `falling_knife_active_window`, `falling_knife_change_recovered`, `falling_knife_recovered`, `falling_knife_mode`, `falling_knife_blocked` and `falling_knife_tripped_at` plus laws/pins in `native/lean/PrismFormal/Kernels.lean` / `Laws.lean` and probe dispatch in `native/lean/Main.lean`; Blood twin in `native/blood/falling_knife_kernels.blood` against `evaluateFallingKnifeHysteresis` with 5,217 generated fixture rows in `native/blood/fixtures/falling-knife-cases.json` via `scripts/blood/gen-falling-knife-fixtures.ts` and `scripts/blood/parity-falling-knife.ts`.
  - **Normal-lane below-spot BidAsk (`normal-bidask`)**: Lean kernels `normal_bidask_eligible`, `normal_bidask_band_bins`, `normal_bidask_upper_bin` and `normal_bidask_lower_bin` with laws proving eligible bands sit strictly below the active bin with the empty-bin margin and stay non-empty; Blood twin in `native/blood/normal_bidask_kernels.blood` against `resolveNormalBelowSpotBidAskPlan` with 3,145 generated fixture rows in `native/blood/fixtures/normal-bidask-cases.json` via `scripts/blood/gen-normal-bidask-fixtures.ts` and `scripts/blood/parity-normal-bidask.ts`.
  - **TA-exhaustion relative profit floor (`ta-profit-floor`)**: Lean kernels `ta_min_net_pct_cents`, `ta_effective_min_net_cents` and `ta_pnl_gate_relative` with floor-monotonicity / `>= minNetUsdCents` laws; Blood twin in `native/blood/ta_profit_floor_kernels.blood` against `taExhaustionEffectiveMinNetUsd` / `taExhaustionPnlGateSatisfied` with 1,373 generated fixture rows in `native/blood/fixtures/ta-profit-floor-cases.json` via `scripts/blood/gen-ta-profit-floor-fixtures.ts` and `scripts/blood/parity-ta-profit-floor.ts`.
  - `prism-blood-kernels` now exposes 35 subcommands (28 integer kernel families + 7 renderer frames), covering 28,160 fixture rows across twenty-eight families; `verify:blood` is green, `blood check`/`blood lint` are clean, and `blood test` passes 225 tests including 12 W13 law replays.

- 7b21a4c: Port the Wave 3 P0 downtrend/micro-cap entry guard and repeated-tremor bounce-exit kernels to Lean and Blood (W14).

  - **Downtrend + micro-cap entry guard (`downtrend-guard`)**: new Lean kernels `downtrend_guard_verdict_bps`, `mcap_floor_verdict_micro` and `downtrend_and_mcap_guard_verdict` plus laws/pins in `native/lean/PrismFormal/Kernels.lean` / `Laws.lean` (major-leg exemption, disabled/unknown fail-open, exact macro/dead-cat threshold boundaries, mcap token-antitone / floor-monotone laws) and probe dispatch in `native/lean/Main.lean`; Blood twin in `native/blood/downtrend_guard_kernels.blood` against `downtrendGuardVerdictBps` / `mcapFloorVerdictMicro` / `evaluateDowntrendAndMcapGuard` with 1,266 generated fixture rows (614 chart + 302 mcap + 350 combined) in `native/blood/fixtures/downtrend-guard-cases.json` via `scripts/blood/gen-downtrend-guard-fixtures.ts` and `scripts/blood/parity-downtrend-guard.ts`.
  - **Repeated-tremor bounce exit (`tremor-exit`)**: new Lean kernels `tremor_prune`, `tremor_advance`, `tremor_exit_reason` and `tremor_step` plus laws/pins in `Kernels.lean` / `Laws.lean` (`minDrops = 0`/invalid fail closed, in-dip no double count, severe dip immediately arms, armed bounce recovery exits, window-prune and sequence pins) and probe dispatch in `Main.lean`; Blood twin in `native/blood/tremor_exit_kernels.blood` against `evaluateTremorStep` with 3,600 generated fixture rows in `native/blood/fixtures/tremor-exit-cases.json` via `scripts/blood/gen-tremor-exit-fixtures.ts` (shared projection `scripts/blood/tremor-exit-projection.ts`) and `scripts/blood/parity-tremor-exit.ts`.
  - `prism-blood-kernels` now exposes 37 subcommands (30 integer kernel families + 7 renderer frames), covering 33,026 fixture rows across thirty families; `verify:blood` is green, `blood check`/`blood lint` are clean, and `blood test` passes 236 tests including 11 W14 law replays. Negative controls (reverted to green) failed 218 rows (tremor bounce `>=` → `>`), 35 rows (mcap floor `<` → `<=`) and 2,550 rows (in-dip double-count guard removed).

- cced360: Update the `BUSL-1.1` Additional Use Grant to permit free self-hosted production use by an individual or single legal entity managing its own capital, while requiring a commercial license for hosted/managed SaaS, paid Copy-LP / signal-brokerage platforms, and third-party B2B liquidity-management / POL services until the Change Date (December 22, 2030 → Apache-2.0). Sync the README license section and add a `docs:audit` guard against reverting to `Additional Use Grant: None` or stale MIT claims.
- 7025d37: Bound the Meteora Data API per-pool fallback fan-out to 16 concurrent detail fetches instead of serializing a failed 100-pool batch chunk one request at a time (measured 50 pools at 150 ms RTT: 7.79s -> 0.81s, ~9.6x).
- 702ab5c: Stop `prism dev` from blocking startup on online credential validation.

  - `prism dev` now reads stored credentials offline (`requireRegistered(false)`) instead of calling `/v1/login` with a 5s timeout on the startup critical path. Registered installs no longer stall up to 5s before the engine starts when the Prism API is unreachable or slow; the opt-in `dev_start` telemetry ping still uses the stored key and reports its own failure.
  - Adds `bench/cli-dev-startup.test.ts` covering offline credential read, unregistered local-first silence, and telemetry opt-in ping behavior.

- e32be30: perf(scan): batch cold-path DexScreener/GeckoTerminal stats fallbacks and mint-authority lookups per cycle — replacing serial per-pool single GETs and per-mint RPCs with multi-pool / multi-account batches while keeping fail-open nulls, provider breakers, statsSource tagging, and the 1h mint-authority cache intact.
- 9c65cbd: Bound DLMM client-prefetch fallback fan-out to 16 concurrent per-pool `DLMM.create` calls when `DLMM.createMultiple` fails, instead of serializing a whole chunk one create at a time (measured 32 pools at 150 ms RTT: 5.26s -> 0.71s, ~7.5x; a full 128-pool chunk scales further).
- 57381d8: Speed up `bun run docs:audit` ~15x (7.15s -> 0.48s on a warm host): environment-variable claims are checked against one token set built from a single regex pass over the repo source instead of compiling and running a whole-repo regex per claim. The audit's verdicts are unchanged.
- 34758a3: Fix the migration-version guard to parse single-line inline migration objects (`{ version: 57, ... }`) and add a regression test.
- 87522e8: perf(engine): memoize USD decimal quantization and threshold compares, and binary-search ascending price observations for markouts and close prices. Gate, replay, and markout hot paths speed up without changing any decisions or outputs.
- 9a79eb7: fix(telemetry): append fleet telemetry spool events in O(1) instead of rewriting and re-validating the whole NDJSON spool on every enqueue, with lazy cap compaction that keeps atomic replacement, 0600 permissions, and torn/corrupt line tolerance.
- f65c603: Extend the daily GeckoTerminal OHLCV cache TTL from 6h to 12h to halve per-pool daily bar refetches and the Gecko pacer wall-clock they block.
- 1afec31: Add `bun run check:pr`, a local pre-push gate mirroring the fast CI checks (toolchain, import boundaries, file-size ratchet, unused-export audit, migration-version guard, lint + knip, format:check, docs:audit, anti-slop rule tests, agent evals, changeset gate), and document the gates in AGENTS.md / CONTRIBUTING.md.
- 649228f: Trim the logger emit hot path: redact a logger's `component` once at `createLogger` instead of on every line, short-circuit `redactSecrets` for sub-8-char identifier text (all configured secret candidates are >= 8 chars and URL-credential shapes require `=` or `://`), and skip the duplicate `getAuditFd` call when no rotation is due. Emit cost on the audit device drops from 13.66 us to 7.42 us per `info` line with data and from 7.25 us to 4.28 us per bare `debug` line (best-of-interleaved A/B), with identical redaction output.
- 8f21b17: Add a SQLite migration version guard (`scripts/check-migrations.ts`) that validates the live migration list in `engine/db.ts` and `engine/db/*.ts` for duplicates, gaps, and non-integer versions, keeps `MAX_SUPPORTED_DB_MIGRATION_VERSION` in sync with the highest migration, and fails when a branch adds a migration version already taken on `origin/main`. Covered by `bench/check-migrations.test.ts`, including a check against the real repository migration files.
- ad324f9: Read a narrow four-column snapshot series for TA and hot-volume consumers instead of the 27-column light projection.
- c83cf1a: The orphan-settlement sweep reuses the cycle's already-listed settlement jobs and reads only the attribution-window slice of the closed-position ledger instead of the full history.
- 202e12a: Run `bun run lint`'s oxlint pass as a single invocation across `engine ops cli scripts bench evals` instead of four separate process launches. Same rules and diagnostics, one type-aware parse instead of four: median of 3 runs drops 25.4 s -> 16.2 s wall and 97.5 s -> 64.3 s CPU for the full lint script, at ~1.1 GB peak RSS (was ~0.95 GB).
- 043a79d: perf(db): index the closed positions ledger for the per-cycle PnL guards. Expression and partial covering indexes remove full closed-ledger scans from the pool kill-switch/System One reads, rolling-halt windows, and realized-PnL sums; the harness position snapshot fallback now aggregates in SQL instead of materializing every closed row.
- 229d87a: Read only the bounded trailing window for `prism resume --pnl-halt` instead of materializing the entire closed-position ledger.
- 5ca98a7: Query the daily realized PnL sum only on day rollover instead of once per pool per cycle.
- ff1a285: Freeze `native/rust/` to bugfix/parity-only maintenance (#890) and codify the Blood pre-alpha continuous-upgrade policy.

  - `native/rust/src/main.rs` carries a header note pointing new native work to `native/blood/`; `AGENTS.md` and `docs/blood-migration.md` record the freeze, the Stage 5 `native/rust/` (`prismd`) retirement target, and the policy to always upgrade to the latest `anomalyco/blood` release with verified SHA-256 pins across `.github/workflows/blood-parity.yml`, `.github/workflows/release.yml` and local toolchains until Blood 1.0.
  - Added `bun run blood:check-latest` (`scripts/blood/check-latest.ts`), a read-only helper that parses `BLOOD_PIN` from `.github/workflows/blood-parity.yml`, queries the latest `anomalyco/blood` GitHub release, lists the new tag and asset SHA-256s, supports `--json`, and exits 1 with `--check` when the pin is behind.
  - Unit tests in `bench/blood-check-latest.test.ts` cover pin parsing, semver comparison, status formatting and cross-workflow pin agreement offline.

- 6fed1da: Treat an unset `PRISM_API_URL` as a silent no-op in engine status reporting so the local-first default stops warning and retrying every cycle.
- 2ae37f0: Skip the per-cycle wire-bytes info log when the cycle saw no wire traffic.
- d95b8aa: Keep `prism status --offline` (and the `--json`/`--message` rendering paths) off the Solana SDK graph: offline runs on the SDK-free `buildCliAuditLayer`, and the wallet-pubkey derivation in `cli/wallet.ts` is imported lazily only for the online human summary. Measured `status --offline` on the audit device: CPU-profile duration 3.79 s -> 0.46 s (samples 821 -> 222), wall 1.5 s -> 0.6 s, RSS 112 MB -> 95 MB, with byte-identical output.
- 27cf66e: Test-suite purge, flake fixes and a sharded CI test job.

  - Deleted 9 un-failable / duplicate / framework-level test cases and trimmed 28 tautological or self-derived assertions across the vitest suite; fixed three flaky tests (`db-config` hardcoded `/tmp` paths, the tx-history sweep-guard race, and two wall-clock redaction bounds).
  - Removed three dead exports whose only remaining consumer was a trimmed assertion (`BIN_CROWDING_SHARE_THRESHOLD` un-export, `VEC_MEMORY_MAX_AGE_MS` re-export, `SYSTEMONE_QUESTIONS` un-export) and pruned them from the unused-exports ledger.
  - CI now runs the vitest suite across three `--shard` jobs with blob reports and merges them with `--coverage` in the required `test` job, so the coverage thresholds stay enforced while the critical path drops.

- 954dc72: Speed up `bun run verify:tla` ~14x (226s -> 16s on a 12-core host) by running the 168 everystate configs through a bounded worker pool (`TLA_JOBS`, default CPU count) and giving each search `-workers auto` (override with `TLA_EVERYSTATE_WORKERS`). Results replay in registration order and every must-pass/must-fail validation is unchanged.
- 65c3b4f: Extend the cycle-top Jupiter token-risk prefetch to include every pool in the active scan set so watchlist and autonomous pools stop issuing per-pool token-risk requests.
- f57d389: perf(cli): read status in-process for `prism watch` and `prism tui` and keep `prism status --offline` off the adapter/Solana SDK graph — per-refresh status reads drop from a full CLI spawn (~1.2s) to ~15ms on a 50k-row DB, and `prism status --json --offline` runs without importing the adapter layer. Online `prism status --json` keeps its live wallet/SOL reads, now run concurrently under one 1.5s bound (null = unknown).
- 66a3fc0: perf(db): index vec_memory dedupe, warning checks, and pruning with a transactional shadow keys table

  `MemoryService.upsert` dedupe, `hasRecentPoolWarning`, and `pruneMemory` previously scanned the vec0 virtual table (including 384-float embeddings) because auxiliary columns are unindexed. A real `vec_memory_keys` table is now maintained alongside every vec_memory insert/delete and backfilled by migration v57.

## 0.25.0

### Minor Changes

- e603b7a: Render the `prism report` text output in Blood

  `prism report` now renders its human text report through the Blood binary
  (`native/blood/report_frame.blood`) from the `{ report, charts }` wrapper document, pinning
  full and minimal golden frames before deleting the TypeScript formatter stack in
  `cli/report.ts` and the snapshot-comparison formatter in `engine/lp-score-calibration.ts`.
  `--json`, `--card` and `--fabriq-snapshot` are unchanged and need no binary; with no Blood
  binary or a failing one, text mode exits 1 with an actionable message pointing at
  `prism report --json`.

- 4509f7a: Render the venue paper-book reports in Blood from one shared frame

  `prism dlmm-pro-paper status|list|history`, `prism orca-paper` and `prism raydium-paper` now render their human text reports through the Blood binary (`native/blood/venue_paper_frame.blood`), pinning per-venue golden frames before deleting the TypeScript formatters. `--json` is unchanged and needs no binary; with no Blood binary or a failing one, the text mode exits 1 with an actionable message pointing at `--json`.

- d7df60a: Record-and-replay of one scan cycle: `prism capture-cycle` records a paper cycle's input surface (redacted config, seeded database rows, every adapter/Data-API/venue/revenue/alert call, and the HTTP calls issued outside those services) plus the decision trace it produced; `prism replay-cycle` restores that state, answers the recording under a frozen clock, and re-runs the production scan loop through the unchanged decision chain, exiting 1 on the first divergent decision. The determinism gate pins both directions: an identical replay, insensitivity to fixture re-serialization, sensitivity to a changed decision gate, and independence from the capture source.
- 4e880fa: Recalibrate the LP-score diagnostic profit, capital-efficiency, and fee-efficiency curves against the 2026-12-23 Fabriq month/week anchors (#726)

  - `profit_earned` now scores positive net PnL (reference $50 / 0.5 SOL) instead of gross profit, so a net-negative month scores 0 rather than 27.5.
  - `capital_efficiency` now uses gross profit / total deposited capital (reference 1.33%) instead of the churn-inflated time-weighted average-capital denominator that pinned at 100; time-weighted metrics stay reported as diagnostics plus an additive `capitalEfficiencyDepositReturnPct` metric.
  - `fee_efficiency` now decays exponentially in the IL/fee burden ratio (`max(0, -liquidityPnl) / fees`, decay 0.65), preserving partial credit when liquidity losses reach or exceed fees instead of clamping to 0.
  - Lever sensitivities and curve inversions in `engine/lp-score-levers.ts` differentiate the same recalibrated formulas; `docs/lp-score-diagnostic.md` documents the anchors and the two-snapshot fit limitation. Diagnostic-only (`official: false`) and JSON shapes stay additive.

- 24e43bc: feat(market-stage): add pure deterministic market-stage classifier (Issue #574 Slice 1)

  Adds `engine/market-stage.ts`, an observation-only, zero-IO classifier returning
  `growth`, `reversal`, `crash`, `thin`, or `unknown` from a pre-fetched SOL/USD
  daily series, measured datapi aggregate fee altitude vs its trailing baseline,
  cross-pool herding (`assessHerding`), and optional drawdown/ATR crash inputs.
  Missing or non-finite required signals resolve to `unknown` with explicit
  `known` flags and deterministic reasons; crash has highest precedence, thin
  requires sustained low measured fee altitude, reversal covers herding or a
  confirmed SOL downtrend, and growth requires a confirmed uptrend plus healthy
  measured fee altitude. No gate, sizing, exit, risk, or engine-loop wiring is
  changed.

- ab48090: Add observation-only RPC credit-weight telemetry (`#609`)

  The wire meter now estimates provider credits per logical Solana JSON-RPC call
  using a deterministic table in `engine/rpc-credit-weight.ts`: standard methods
  are 1 credit, `getProgramAccounts` is 10, `getProgramAccountsV2` is 1 credit per
  page, Helius DAS methods are 10, and unknown methods fall back to 1. JSON-RPC
  batches sum credits per logical item while still counting as one physical HTTP
  request. `WireMethodStats.credits` exposes the estimate per host/method row,
  `WireBytesSnapshot.wireCredits` carries the external window total, and the
  `Scan cycle complete` line logs `wireCredits` alongside `wireBytes` and
  `wireRequests`. Weights are observational only: no budget enforcement, pacing
  change, or request shedding.

### Patch Changes

- 2561b59: Add Blood parity families for core policy and runner integer guards

  Port the high-safety Lean→Blood integer guards into two new Blood kernel families:
  `policy-guards` (`cooldown_min_reentry_floor`, `active_depth_cap_cents`,
  `lane_cap_allows`, `should_hold_for_supervised_approval`, `rebalance_direction_ok`,
  `reshape_due`, `entry_range_compatible`; 1,385 fixture rows) and `runner-guards`
  (`runner_provenance`, `scale_in_band_side`, `scale_in_topup_x` / `_y`,
  `net_bleed_in_range`, `falling_knife_blocks`; 507 fixture rows), with TS oracle
  generators, sibling parity modules, 17 new Blood law tests (163 total) and
  documented negative controls. `prism-blood-kernels` now exposes 26 subcommands
  (19 integer kernel families plus 7 renderer frames).

- 81bff38: Add Blood parity families for exit/TA and ops/market-guard integer kernels

  Port the next two cohesive families of integer-exact Lean→Blood kernels: `exit-ta-guards` (`exit_order`, `capital_exit`, `loss_magnitude_fires`, `dust_exit_fires` plus all 19 integer-exact `ta_*` kernels; 1,970 fixture rows) and `ops-market-guards` (`halt_blocks_enter`, `pool_count_blocks_enter`, `halt_armed`, `halt_armed_since`, `rwa_market_hours_blocks_enter`/`rwa_market_hours_exits`, `volume_auth_fee_rate_ceiling_bps`/`volume_auth_fee_rate_outlier`, `resolve_probe_aux`, `settlement_retry_state`; 1,042 fixture rows), with TS oracle generators, sibling parity modules, 25 new Blood law tests (188 total) and documented negative controls. `prism-blood-kernels` now exposes 28 subcommands (21 integer kernel families plus 7 renderer frames), covering 12,434 fixture rows across twenty-one families.

## 0.24.0

### Minor Changes

- 9f80a92: Render the `prism audit-replay` text report in Blood from the calibration document

  `cli/audit-replay.ts` now renders its text report through the Blood binary (`native/blood/audit_replay_frame.blood`), pinning full and empty golden frames before deleting the TypeScript formatter. `prism audit-replay --json` is unchanged and needs no binary; with no Blood binary or a failing one, the text mode exits 1 with an actionable message pointing at `--json`.

- 3b86713: Render the `prism forensics` text report in Blood from the forensics document

  `cli/forensics.ts` now builds one forensics document (the `--json` payload plus the ledger path and row limit) and renders its text report through the Blood binary (`native/blood/forensics_frame.blood`), pinning full and empty golden frames before deleting the TypeScript text formatters. `prism forensics --json` is unchanged and needs no binary; with no Blood binary or a failing one, the text mode exits 1 with an actionable message pointing at `--json`.

- d4c8991: Add `prism config reset-thresholds` to clear persisted evolved thresholds (global keys, every lane row, and the evolution counter) so a restart re-seeds gates from `config.toml`/env. Startup now emits a warning when persisted evolved thresholds override configured values, and a cleared database re-seeds cleanly without writing stale values back.
- 0d32b69: Add an active/range-band USD depth share cap for entry sizing (`ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION`, default 0.15, `0` = off) backed by measured bin reserves (`valueBinsUsd`/`activeBandDepthUsd`) in both wallet-fraction and slot-aware sizing plus the shared ENTER tail, a Lean `active_depth_cap_cents` kernel with monotonicity/cap-bound laws and parity vectors, and a `MIN_RANGE_HALF_WIDTH_PCT` config-conflict diagnostic that flags coverage floors impossible under the 70-bin single-position cap and names the implied minimum binStep.
- 32252cd: Per-pool consecutive-loss breaker materiality floor + stale-close guard

  `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` now ignores immaterial scratch closes: a negative close counts as a material loss only when `abs(realizedPnlUsd) >= POOL_PNL_KILL_SWITCH_MIN_LOSS_USD` (default $0.50) OR `abs(realizedPnlUsd) / depositedUsd >= POOL_PNL_KILL_SWITCH_MIN_LOSS_PCT` (default 1%; both floors 0 restores count-every-negative-close). Immaterial negatives are skipped, neither counting toward nor breaking the streak. Consecutive-loss cooldowns are also anchored to the newest material losing close (`min(now + cooldownMs, latestLossClosedAt + cooldownMs)`) and skip stale closes older than the cooldown, so tightening the limit or widening the cooldown can never retroactively ban a pool from historical closes.

### Patch Changes

- 9eca9d3: Delete dead backtest-summary preformatting and the unused CLI fixed helper

  `BacktestSummaryRow` carried `exitWinRates` and `avgHoldHours` fields that no renderer read (the Blood backtest summary frame renders neither), and the CLI fixed helper existed only to format those two dead fields. Removing them leaves the rendered summary byte-for-byte identical.

- 8443039: Add the `entry-band` Blood kernel family for the below-market entry-band margin contract

  Port `minDipOffsetBins`, `fitsBelowMarketBand`, `guard_accepts_below_market_band` and `clamp_dip_offset_to_guard` into `native/blood/entry_band_kernels.blood` with generated fixtures (`scripts/blood/gen-entry-band-fixtures.ts`, 1,275 rows) and a `scripts/blood/parity-entry-band.ts` parity module, keeping `scripts/blood/parity.ts` under the file-size cap. The Lean entry-band laws are replayed as Blood tests, and the margin negative control turns the gate red.

- c3369bb: Support Solana v1 transactions in tx-history and adapter meta reads

  Every `getTransaction` call site (tx-history keyless sweep, landing monitor, confirmed swap output/fee reads) now shares `MAX_SUPPORTED_TRANSACTION_VERSION = 1`, so v1 transactions decode instead of failing with JSON-RPC `-32015`. The tx-history RPC pool also classifies `-32015` as a non-transient capability error: it rotates once across untried endpoints without parking them or retrying the full 4-round budget, while all other `-32099..-32000` server errors remain transient.

## 0.23.3

### Patch Changes

- ca4b832: fix(cooldown): route `[il-dominance]` exits to the escalating OOR cooldown

  An IL-dominance EXIT is a capital-protection stop that fires only while out of range, but it previously fell through `classifyExitCooldownTrigger` to the generic 2h `MIN_REENTRY_COOLDOWN_MS` churn throttle. It now classifies as an `oor` exit, arming `OOR_COOLDOWN_MS` and escalating to `REPEAT_OOR_COOLDOWN_MS` like other OOR exits. Every trigger-derived exit cooldown (OOR, low-yield, loss-cap) is now floored at `MIN_REENTRY_COOLDOWN_MS` in live (`applyMinReentryFloor`, shared with replay) and a disabled loss-cap falls back to the generic buffer, so routing an exit to a trigger can never shorten the churn throttle. The replay cooldown model (`ops/backtest/cooldowns.ts` `replayCooldownTrigger`) mirrors the mapping so replay and live cannot drift.

## 0.23.2

### Patch Changes

- 20d5868: Bump the pinned Blood toolchain from 0.0.21 to **0.0.22** in the parity job, the release build-bundles job and `docs/blood-migration.md`. The artifact digest (BLOOD_SHA256, from the release's `SHA256SUMS.txt`) and the installer digest (BLOOD_INSTALL_SHA256, from `tools/install/install.sh` at tag `v0.0.22`) are bumped in the same commit. No source change in `native/blood/`: all 14 kernel families (3,985 fixture rows) and the TUI, scan-diag and backtest-summary frame goldens agree on 0.0.22, and the release bundle still stages `lib/prism-blood-kernels` built with the pinned toolchain.
- 7aca633: Make the F12 market-gate fee-APR / turnover admission compares integer-exact over the shared micro-USD contract (`engine/fixed-usd.ts`): `feeAprBelowFloorMicro` (fee-APR floor and the stable-window spike guard), `turnoverBelowFloorMicro` and `turnoverAboveCeilingMicro` cross-multiply quantized micro-USD operands against integer ppm thresholds (`feeAprThresholdPpm` / `turnoverThresholdPpm`), with the absolute fee/volume floors on `usdBelowUsdThreshold`. Missing/unknown metadata keeps failing open exactly as before; ranking projections (`feeAprPct`, `volumeTurnover`, `score`) stay float because they only order pools. Adds a seeded integer-vs-float equivalence sweep (`bench/market-gate-exact.test.ts`) pinning the half-micro-USD and half-ppm bands, plus a Blood `market-gate` kernel family (1,033 fixture rows from the TS oracle, parity gate entry, overflow-free 64x64->128-bit cross-multiply) and updates the money-float audit and Blood migration docs.
- 51df9a0: Make the F10 ticket/sizing compares integer-exact over the shared micro-USD contract (`engine/fixed-usd.ts`): the effective min-ticket skip (`belowEffectiveMinTicket`: fixed floors quantized once, `equity × MIN_ENTRY_SIZE_PCT` cross-multiplied in exact decimal, no float product before the compare), the percentage ceiling cap (`applyEntryPercentageCeiling`, never raising and capped at the once-rounded product), the dynamic entry/lane maxima (`dynamicMaxEntrySizeUsd`, `dynamicLaneMaxUsd`, `dynamicMinEntrySizeUsd`) and `applyMintAuthorityRunnerCap`. Unknown/non-finite/non-positive sizing keeps failing closed exactly as before; TS stays the source of truth. Adds a seeded integer-vs-float equivalence sweep (`bench/ticket-sizing-exact.test.ts`) pinning the half-micro band and the IEEE-754 drift cases, plus a Blood `ticket-sizing` kernel family (879 fixture rows from the TS oracle, parity gate entry, replayed Lean `min_ticket_blocks` / dynamic min-max / pct-cap laws) and updates the money-float audit and Blood migration docs.
- af59044: Add the shared USD quantization contract (`engine/fixed-usd.ts`: provider USD -> integer micro-USD, shortest-decimal exact, one half-away-from-zero rounding, explicit rounding bound) and make the F8 TVL compares integer-exact over it: pre-filter floor, candidate `2 ×` floor, hot-window depth band/share cross-multiply and market-gate TVL floor/ceiling. Provider TVL is quantized once at the ingestion boundary (`PoolState.tvlUsdMicro` / `DiscoveredPool.tvlUsdMicro`) while the float stays for display; unknown/fail-closed semantics are unchanged. Adds a seeded float-vs-integer equivalence sweep (`bench/fixed-usd.test.ts`) documenting the half-micro-USD difference band, plus a Blood `tvl-threshold` kernel family with fixtures, parity gate entry and replayed Lean laws. TypeScript stays the source of truth.
- bcb53fe: Make the F11 wallet/reserve compares integer-exact over the shared micro-USD contract (`engine/fixed-usd.ts`): the portfolio drawdown gate cross-multiplies portfolio × 10% against the loss (`portfolioDrawdownExceeded`), the per-pool allocation/position-size gates cross-multiply size + exposure against portfolio × pct in exact integer arithmetic (`withinAllocationCap`, `allocationCapUsd`, `allocationHeadroomUsd`, `evaluatePerPoolAllocation`, `checkPositionSizeGate`), and the SOL-budget resize converts USD to lamports with an exact BigInt ceiling over micro-USD (`usdToLamports`, `fitEntrySizeToSolBudget`, `resizeEnterToFreeSol`). Unknown/non-finite/non-positive values keep failing closed exactly as before; TS stays the source of truth. Adds a seeded integer-vs-float equivalence sweep (`bench/wallet-reserve-exact.test.ts`) pinning the half-micro band and IEEE-754 drift cases, plus a Blood `wallet-reserve` kernel family (1,237 fixture rows from the TS oracle, parity gate entry, replayed Lean allocation/size-gate laws) and updates the money-float audit and Blood migration docs.

## 0.23.1

### Patch Changes

- 2caf7fa: Bin utilization (F7) is now compared integer-exactly via cross-multiplied bin counts and an integer-bps threshold, with unknown provenance semantics unchanged, a seeded float-vs-integer equivalence sweep, and a Blood `bin-utilization` kernel family with fixtures, parity gate entry and replayed Lean laws. bps-grid thresholds compare identically to the float quotient; off-bps-grid thresholds round to the nearest bp, so a configured threshold such as 0.30001 can admit a pool whose float quotient sits within the ≤0.5 bp quantization band (e.g. 3/10 bins). TypeScript stays the source of truth.
- 2edf667: Volume-authenticity floor compare is now integer-exact in milli units (no `/1000` before the ENTER, exit, candidate or pre-filter compare), with a Blood `volume-auth` kernel family, fixture table, parity gate entry and replayed Lean laws. No behaviour change; TypeScript stays the source of truth.
- 39ebfbe: Capital-protection exits: make the position stop-loss (F2) and equity trailing-drawdown (F3)
  comparisons integer-exact (1e-12 USD BigInt cross-multiplication, integer bps caps), add
  seeded float-vs-integer equivalence sweeps, and port both to the Blood `capital` kernel family
  with fixtures, parity entries and negative controls. No behaviour change beyond exactness.
- 093705d: Make the AX-X exit-impact entry guard integer-exact (1e-12 USD fixed legs, integer bps cap,
  exact cross-multiplied inequality) with a seeded float-equivalence sweep, and port the
  comparison to a Blood kernel family with fixtures, parity gate entries, negative control and
  replayed Lean laws. No runtime wiring; TypeScript stays the source of truth.
- 3970d95: Make the low-yield fee-density cooldown integer-exact: quantize measured density to integer ppm at the derive point and interpolate in integer milliseconds (BigInt cross-multiplication, floor), with a seeded float-equivalence sweep and a Blood/Lean parity family.
- f77a87d: feat(blood): add the integer-exact fee/IL decision kernel family (`engine/fee-il-exact.ts` + `native/blood/fee_il_kernels.blood`)

  Pins the fixed-point model behind the fee/IL EXIT floor, ENTER floor and ×1.5 candidate gate, adds a seeded equivalence suite against the float oracle, and ships 241 Blood parity fixtures with negative controls. Production gates stay float (no live behaviour change).

## 0.23.0

### Minor Changes

- c392504: `prism scan-diag` and the `prism backtest` summary now default to their Blood renderers (`native/blood/scan_diag_frame.blood`, `native/blood/backtest_summary_frame.blood`) when the Blood binary resolves, using the same resolution order as `prism tui` (`PRISM_BLOOD_BIN`, bundled `lib/prism-blood-kernels`, `PATH`, then the source parity build). When no binary resolves (or it fails to render), both commands fall back to the TypeScript formatter with one line on stderr; the committed goldens remain unchanged.
- ddf21eb: Blood is now the only renderer for `prism tui`: the Solid dashboard component tree (now `cli/tui.ts`), its golden harness (scripts/blood/tui-frame.tsx) and the Solid-oracle golden test were deleted, and `@opentui/core`, `@opentui/solid` and `solid-js` are removed from the root project. The golden frames under `native/blood/golden/tui/` stay as the contracts. When the Blood binary does not resolve (or cannot render), `prism tui` exits 1 with an actionable message — reinstall Prism (or set `PRISM_BLOOD_BIN`) in a release install, or run `bun run scripts/blood/parity.ts --build` in a source checkout — and points at `prism watch`. `--renderer solid` now exits 1 naming the removal, and `auto`/`blood` both select Blood.
- 11741c2: Blood is now the only text renderer for `prism scan-diag` and the `prism backtest` summary: the TypeScript formatter legs, their golden generators, and their TS-oracle tests are deleted, and the committed goldens under `native/blood/golden/` are the contracts. When the Blood binary does not resolve (or cannot render), both commands exit 1 with an actionable message — reinstall Prism (or set `PRISM_BLOOD_BIN`) in a release install, or run `bun run scripts/blood/parity.ts --build` in a source checkout — and point at `--json`, which needs no binary.

### Patch Changes

- 31300d4: Blood kernel lane: port the settlement sale-impact guard (integer-exact in TS since #831) and
  the epoch-regression integer comparator layer, with fixture tables, parity gate entries,
  replayed Lean laws and negative controls. No runtime wiring; TypeScript stays the source of
  truth.
- 43238dd: `prism tui` now fails honestly when a poll cannot render and no Blood frame has ever rendered: it restores the terminal, prints the repair guidance, and exits 1 instead of sitting on the waiting message. A later render failure still keeps the last good frame when one exists.

## 0.22.0

### Minor Changes

- c4e6402: `prism backtest` now builds a plain `BacktestSummary` document per pool and prints one readable block from it (configuration table, bootstrap CIs, walk-forward split, stress grid) instead of the interleaved JSON log lines; Blood renders the same document (`native/blood/backtest_summary_frame.blood`) against goldens the TypeScript formatter pins.

  Money in the backtest output prints as `+$12.34` / `-$4.05` without locale grouping, and config rows are fixed-width aligned.

- 176610e: Blood lane stage 3: the `prism scan-diag` text report is rendered in Blood (`native/blood/scan_diag_frame.blood`) against goldens the TypeScript formatter pins, through a new `scan-diag` family in the parity gate.

  `prism scan-diag` now builds its `--json` document first and renders both output modes from it. Two output changes fall out of making the report a pure function of that document: TVL prints as a plain integer instead of a locale-grouped number, and the top-admitted fee APR carries one decimal (`82.4% APR` rather than `82% APR`).

- f8fc4ed: feat(blood): make the Blood TUI renderer the default and ship its binary in the release bundle

  `prism tui` now defaults to `--renderer auto`: it draws the dashboard with the Blood renderer
  binary when one resolves and falls back to the Solid dashboard with the existing one-line stderr
  notice when it does not. `--renderer solid` and `--renderer blood` keep their explicit behavior.

  - Binary resolution order is documented and fixed: `PRISM_BLOOD_BIN` (explicit override; a
    missing path fails closed), bundled `lib/prism-blood-kernels` (`$PRISM_INSTALL_DIR/lib` or
    the install root next to the CLI bundle), `prism-blood-kernels` on `PATH`, then the
    `native/blood/.out/prism-blood-kernels` parity build in a source checkout.
  - The release workflow builds the Blood TUI binary with the pinned Blood 0.0.21 toolchain
    (linux-x86_64 sha256 pinned like the parity job), stages it into the linux-x64 bundle tarball
    at `lib/prism-blood-kernels`, and publishes it as a versioned release asset with a checksum.
  - The renderer binary is a pure frame function over the `prism status --json` payload: no
    credentials, no database, no persisted state. The Solid path stays as the fallback and golden
    oracle (no stage-5 deletion in this change).

- 279dc9a: `prism tui --renderer blood` (or `PRISM_TUI_RENDERER=blood`) draws the dashboard with the Blood renderer binary from the Blood lane instead of the Solid component tree. Opt-in and default-off: with no Blood binary — or one that cannot render a frame — the command prints one line and runs the default dashboard, so nothing changes for a user without a Blood toolchain. `PRISM_BLOOD_BIN` points at a specific binary; the parity build at `native/blood/.out/prism-blood-kernels` is used otherwise.
- 87de260: Blood lane stage 2: the TUI renderer (`native/blood/tui_frame.blood`) reproduces both pinned 100x30 golden frames cell for cell, gated by `bun run verify:blood`, and the Blood parity CI job pins its release artifact by sha256 alongside the version.

  Money and percentages on the dashboard now round half-up over the value's decimal text (`fixed` in `cli/tui.tsx`) instead of through JS `toFixed`, so an exact-half percentage prints `2.2%` where it printed `2.1%`. The shared rule is what lets both lanes emit identical cells.

- 8e38c7a: Ship the three starting-point presets and let setup install one

  A fresh profile had no "pick a profile" step: `prism setup` wrote `.env` only,
  and the one bundled profile (`profiles/default.toml`) enables no pool source,
  so a new keyless user had to hand-write a TOML profile to change anything.

  `profiles/conservative.toml`, `profiles/balanced.toml`, and
  `profiles/research.toml` now ship the presets specified in
  `docs/config-layers.md` §8 in the ENV-style form `prism config profile`
  accepts today: market scan on, paper trading, conservative/balanced with every
  speculative lane OFF, research paper-only with every lane ON.

  `prism setup --preset conservative|balanced|research` installs the chosen
  preset as `config.toml` and the setup summary names it (without `--preset`
  the profile is unchanged and the summary points at the command). Existing
  configured profiles are untouched.

### Patch Changes

- 7e25d57: feat(blood): pin the Blood lane to 0.0.21 and port the stats-source provenance kernels

  The lane moves from Blood 0.0.20 to **0.0.21** (`#ecd70744`). The CI job now installs a pinned
  version instead of `latest`: pre-alpha has no back-compat, so a compiler bump is a commit that
  re-verifies the lane rather than something that lands unannounced. The upgrade needed no source
  change in `native/blood/` — 0.0.21's breaking list does not touch this package — and parity
  stayed at 100% after `blood update`.

  - `native/blood/provenance_kernels.blood` ports `stats_source_measured` /
    `stats_source_comparable` from the Lean kernels against `engine/types.ts`
    (`isMeasuredStatsSource`, `hasCompatibleMeasuredStatsSource`): only datapi and the shared
    geckoterminal tag are measured, two observations are comparable only when both are measured
    and from the same source, and unknown ids fail closed. 19 fixture rows.
  - 510 fixture rows across four families now agree; the package's own suite is 34 Blood tests
    with 0 lint findings.
  - `docs/blood-migration.md` records the next-stage blocker analysis for the Rust host (RPC
    credential / unaudited TLS, the SQLite ledger, the float projection) and notes that the TUI
    needs a golden-frame harness before a Blood renderer can be diffed against it.

- 041e948: Open a deploy epoch on the first boot that carries a stamped identity after a marker recorded without one, so stamping PRISM_GIT_SHA/PRISM_BUNDLE_SHA actually starts measuring same-version redeploys.
- 839878a: feat(epoch-regression): surface deploy/config epoch regressions to users and agents

  - Engine cycle-boundary watch reuses the #813 `evaluateEpochRegression` thresholds for both deploy epochs (close-time attribution) and config epochs (entry-time attribution), raising one idempotent warning per epoch (keyed by kind + epoch id) plus the existing Telegram alert path when configured.
  - `prism status` exposes `currentEpochRegression` (human line + additive JSON field), typed in `engine/harness-contracts.ts` and documented in `docs/agent-harness.md`.
  - New agent surfaces: MCP `prism_epoch_regression` / `prism_epoch_regression_file` and CLI `prism epoch-regression [--json|--file|--dry-run]` build a maintainer-ready, redacted, bounded evidence payload and file it to GitHub idempotently per epoch id using `gh` auth or `GITHUB_TOKEN` (actionable failure when unauthenticated; never closes issues or opens PRs).

- 58a2071: feat(cooldown): add a heavy-loss pool cooldown trigger (`HEAVY_LOSS_COOLDOWN_MS`)

  Any exit that closes at a mark loss of at least `HEAVY_LOSS_COOLDOWN_PCT` (default 3%) of
  its deposit now arms a per-pool cooldown of `HEAVY_LOSS_COOLDOWN_MS` (default `0` = off),
  whatever its trigger class. The arm merges with the trigger-derived cooldown by max
  horizon, so an exit that already armed OOR / low-yield / loss-cap keeps the longer of the
  two.

  The loss is the same mark identity the position loss cap uses (current value + claimed
  fees + claimed rewards − deposited), exposed as `positionLossFraction`.

  Field basis (2026-12-24 ledger, 178 priced closes; 108 unpriced excluded): the next close
  on a pool after a losing close of ≥3% was net −$19.88 over 15 closes against +$1.19 of
  foregone winners — +$6.69 incremental over the current cooldown rules. Default off keeps
  every existing profile unchanged until the knob is set.

- bef9945: feat(audit): money float audit and an integer-exact settlement sale-impact guard

  `docs/money-float-audit.md` enumerates every float-derived value that reaches a host decision
  (fee/IL, stop-loss, trailing drawdown, settlement shortfall, exit impact, cooldowns, sizing),
  its source and precision, and ranks it by decision risk. The gate named in
  `docs/blood-migration.md` is the float boundary: a Blood host has nothing integer-exact to diff
  against.

  The first slice moves the settlement sale-impact guard from float-compared to integer-compared:
  `settlementShortfallBlocks` compares spot and quoted value as integer USD (1e-12-USD units)
  with the exact BigInt inequality of the Lean twin `settlement_shortfall_blocks`, against the
  cap in integer basis points. Decisions are bit-identical on the existing settlement fixtures
  and a seeded sweep; the guard keeps its fail-open behaviour for unpriceable legs and premiums.

- 8f55733: feat(strategy): add three opt-in loss-cluster gates from the PRIS-18 ledger study

  All three default off; nothing changes live until enabled:

  - `ENTRY_UTC_SESSION_GATE_ENABLED` (default `false`): refuse new ENTERs opened
    inside a configurable UTC hour window (`ENTRY_UTC_SESSION_START_HOUR` /
    `ENTRY_UTC_SESSION_END_HOUR`, default `0`/`8` = 00:00–08:00 UTC). Audited as
    `[utc-session-gate]` naming the window and pool.
  - `POOL_LOSS_MEMORY_GATE_ENABLED` (default `false`): refuse an ENTER on a pool
    that has ANY prior PRICED losing close (NULL realized never counts, no
    cooldown window). Audited as `[pool-loss-memory]` citing the prior loss row id.
  - `EXIT_LOSS_CAP_ORDER_GUARD_ENABLED` (default `false`): when a position breaches
    the position-loss cap, the cap branch fires before the drift-volatility branch
    (`[loss-cap-order]`). Exit settlement logs `[exit-quote-vs-mark]` (decision mark
    vs realized exit proceeds) for overshoot measurement.

  Field basis: 178-close ledger 2026-11-27 → 2026-12-24 — 00:00–08:00 UTC closes
  n=63 net −$32.77 vs −$11.45 outside; prior-loss re-entry n=92 net −$32.08; loss-cap
  overshoot ≈$4.5 across 5 caps (11.1–14.0% realized vs 10% floor) plus one −$13.04
  volatility exit.

- 8f62f19: Reserve the tail of the daily RPC allowance for held positions

  A profile's daily RPC allowance (`RPC_REQUESTS_PER_DAY`) was spent first-come:
  by the time a later cycle in the same 24h window needed to read a held pool's
  state, every leg's allowance was gone and the dispatch failed closed — so the
  capital-protection path went blind while new-pool scanning had used the last
  of the budget.

  `RPC_HELD_RESERVE_PCT` (percent of the daily allowance, `0` = off, the
  default) keeps a share for held pools. Once the read pool's remaining share of
  its allowance drops to that percentage, NEW-pool evaluations stop for the
  cycle and one `[rpc-budget]` log records the skip (`rpcReserveSkipped` on the
  scan-cycle line, `poolsRpcReserveSkipped` on the cycle). Held pools are never
  skipped, the pending-tail bookkeeping still leads the next cycle with the
  skipped pools, and with nothing held the reserve sheds nothing. The share is
  read from the live per-endpoint budget state (`engine/rpc-endpoint-budget.ts`
  `poolRemainingBudgetFraction`), so a hot-reloaded allowance takes effect
  without a restart. No behaviour changes at the default `0`.

- 10f6dee: Remove personal-box references from the public repository

  The audit ledger helper takes its database path from an argument or
  `SQLITE_DB_PATH` instead of hardcoding one machine's path, and two test
  comments no longer name a host or an internal artifact path. No behaviour
  change.

- c0d1bee: Add a partial `position_events` EXIT-by-time index (migration v55) so close-reason rollups range-seek instead of full-scanning the ledger, mirror the highest applied migration into `PRAGMA user_version` for foreign readers (contract documented in `docs/schema-contract.md`), and pin the `vec_memory` 5000-row cap with a test.
- 0bc74af: feat(tui): golden-frame harness for the dashboard, the parity seam for a Blood renderer

  The TUI is the next Blood candidate with no capability blocker, but it had no way to be
  compared against anything: a SolidJS component tree over a live poll produces no text a test
  can diff. This adds the harness that makes the comparison possible, without porting the TUI.

  - `scripts/blood/tui-frame.tsx` renders the real dashboard headlessly — a real renderer
    writing into an in-memory stream at a fixed 100x30 viewport, with polling pinned to a
    fixture `WatchStatus` — and reads the rendered cell grid back as plain text. The frame is a
    pure function of the payload: no clock, no DB, no filesystem.
  - `native/blood/golden/tui/` holds two fixtures (`full`, `empty`) and their golden frames.
    The contract: input is the `prism status --json` payload, viewport is fixed, output is cell
    text with trailing padding trimmed, colour is out of scope.
  - `bench/tui-golden.test.ts` asserts both frames equal the goldens, checks the frame is
    sensitive to the payload (clearing positions changes the frame and renders the empty state),
    and pins the viewport, so a wording, ordering, alignment or dropped-row change is a diff that
    has to be deliberate.
  - `cli/tui.tsx` exports `App` with an optional pinned `status` prop; with no prop the
    `prism tui` path polls exactly as before.
  - `knip.json` tracks `scripts/**/*.tsx` so the harness's import of `App` counts.

  Regenerate the goldens with `bun --conditions=browser run scripts/blood/tui-frame.tsx --write`.

## 0.21.0

### Minor Changes

- af12390: Deploy epochs: `prism report` can now answer "did performance drop after the
  last deploy?" in one command, so a redeploy that changes no config still opens
  its own epoch.

  The config-history journal only opens an epoch when a non-secret config value or
  the Prism version changes, so redeploying the same build — the most common case
  after a fix — recorded nothing and left no boundary to compare against. Boot
  now writes a deploy-epoch marker (`deploy_epoch:<id>` in the local metadata
  table) when the running release identity differs from the last recorded one.

  Identity is `prismVersion` + commit sha + BUNDLE sha, never the version string
  alone: several builds ship under one frozen version while a Version Packages PR
  is held (the live agent's 2026-12-23 deploy went out as 0.20.0 at commit
  8dedb2a3 / bundle 6abea7c8), and keying on the version would fuse them into a
  single epoch. A different commit, a different bundle, a version bump or a
  rollback each open an epoch; repeated restarts of one build never split one. A
  sha is compared only when both sides know it, so a build without metadata
  cannot flap an epoch per boot. The commit comes from
  `PRISM_GIT_SHA`/`COMMIT_SHA`/`GIT_SHA`, else the checkout's own `.git` (loose
  ref, packed-refs, detached HEAD, `gitdir:` worktree pointer); the bundle sha
  comes from the deploy's `PRISM_BUNDLE_SHA`/`BUNDLE_SHA` stamp — the only
  evidence a bundle install without `.git` has — and `recordDeployEpoch` also
  accepts explicit values for a deploy tool that already knows them.

  `prism report` gains an additive `deployEpochs` block (`--json`) and a human
  table: per epoch its start/end, Prism version + short commit/bundle sha,
  closed/priced/unpriced closes with W/L/N, net realized PnL, win rate, fees
  captured, capital-days and return per capital-day, plus the delta against the
  previous epoch (net PnL, win rate in percentage points, return per capital-day)
  and a `regression` flag. A closed trade is attributed to the epoch it CLOSED in
  (the question is about results realized after a deploy) and capital-days accrue
  only for the share of each position's lifetime overlapping the epoch window.
  Closes with no realized PnL are counted as `unpricedTrades` and excluded from
  PnL and win rate — never folded in as zero — an epoch with no closes reports
  null, and trades closed before the first marker stay an explicit `pre-marker`
  row instead of disappearing.

  The regression thresholds are constants, documented at their definition and
  echoed in the block and the human footnote: `DEPLOY_EPOCH_MIN_PRICED_TRADES` (5
  priced closes in BOTH compared epochs — the live agent closes in the low tens
  per day, so smaller samples are noise), `DEPLOY_EPOCH_WINRATE_DROP_PP` (10pp
  absolute), and net PnL must fall by both `DEPLOY_EPOCH_PNL_DROP_RELATIVE` (50%)
  and `DEPLOY_EPOCH_PNL_DROP_MIN_USD` ($5 absolute, because a $20-ticket ledger
  turns one close into a large percentage swing). Diagnostic only: no decisor,
  gate, sizing or execution path reads these numbers.

  Checked against the real 60-day ledger export (282 rows, captain handoff
  2026-12-23): the report cohort resolves to 180 closes / 177 priced, and the
  epoch rollup reproduces the headline win rate and net PnL exactly (48.0%,
  -$12.33) with the three unknown-PnL rows counted as unpriced rather than as
  flat closes. A deploy epoch is only as good as its stamp: the deploy hook
  should export `PRISM_BUNDLE_SHA` (or `PRISM_GIT_SHA`) so a same-version
  redeploy is distinguishable.

- d429659: feat(gates): measure fee yield against realised bin volatility, and gate ENTERs on it (off by default).

  `feeIlRatio` prices fees against the recent price DRIFT, so a pool that is violently volatile while
  ending its sampling window flat reads as cheap risk — and the 2026-12-23 losses were exactly the
  "strong fee/loss ratio, next leg down" class. This adds the measurement that was missing:

  - `engine/fee-volatility.ts` turns the per-cycle active-bin series into a per-step return σ, scales it
    to the expected hold with random-walk √t, and prices the IL of a one-sigma adverse move through the
    engine's own IL curve plus its bin-concentration multiplier. The result is a fee-to-IL ratio over the
    hold, using MEASURED (datapi) fees only.
  - `[fee-volatility]` logs that ratio for every evaluated normal-lane pool, so the calibration data the
    threshold needs starts accruing now (it does not exist in the 60-day ledger: no entry-time fee APR
    and no σ are recorded there).
  - `[fee-volatility-gate]` rejects an ENTER when the ratio falls below the floor — with
    `FEE_VOLATILITY_GATE_ENABLED` **false by default**, so today's behaviour is unchanged until a floor
    is set from forward data. `FEE_VOLATILITY_MIN_RATIO` defaults to `1` (the mathematical break-even,
    explicitly not a calibrated number) and `FEE_VOLATILITY_HOLD_MS` to 1 h (the ledger's median hold is
    93.5 min).

  Unknown inputs fail open: short bin history, unmeasurable σ, zero IL risk, and any non-measured fee
  source. `impermanentLossFraction` and `computeConcentrationMultiplier` are now exported from
  `engine/strategy-service.ts` so the screen and the existing `feeIlRatio` share one IL model.

- 8dedb2a: fix(strategy): cool a pool for 12h after a loss-cap exit, and arm the consecutive-loss breaker at 2.

  Field basis (2026-12-23, server DB, all times UTC): Cheese/SOL closed three times at its −10% cap
  (12-23 05:16, 15:01) and SAPLING/SOL twice, and the engine re-entered each pool 2h20m–4h later because
  a loss-cap exit only armed the generic `MIN_REENTRY_COOLDOWN_MS` (2h) churn throttle. Both tokens were
  still falling, so every re-entry rode the next leg down (−$4 to −$6 per round). Exits and the pool
  level breaker worked; the gap was the _re-entry window_ after a capital-protection stop.

  - **`LOSS_CAP_COOLDOWN_MS`** (new, default `43200000` = 12h, `0` disables): a `[position-loss-cap]`
    EXIT — the hard stop that closes a position at `MAX_POSITION_LOSS_PCT` — now classifies as its own
    `loss-cap` cooldown trigger (`engine/cooldown.ts`, `classifyExitCooldownTrigger`) and arms that
    duration instead of the 2h churn throttle. It merges with any existing cooldown by max horizon, never
    advances the OOR escalation counter, and falls back to `MIN_REENTRY_COOLDOWN_MS` when disabled.
  - **`POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` default 0 → 2**: the per-pool consecutive-loss breaker is
    now armed by default (independent of `POOL_PNL_KILL_SWITCH_ENABLED`, `0` still disables it). On the
    2026-12-23 evidence a limit of 2 would have stopped both pools one losing round earlier (~$10
    saved), and its cooldown still defaults to the trailing-sum `POOL_PNL_KILL_SWITCH_COOLDOWN_MS`
    (48h). The native `prismd` parse-or-default constant is aligned.

  Both are pure cooldown/breaker changes: no ENTER/EXIT threshold, sizing or risk gate is touched.
  `docs/environment.md` documents the new knob and the new default.

- f17483f: LP-score lever report: `prism report` now emits `lpScore.levers.{usd,sol}`, an additive,
  explicitly non-official audit of the five Fabriq-shaped dimensions. For each dimension it reports
  Prism's own v2 score next to Fabriq's reported number, the missing points against the external
  Fabriq snapshot (2026-12-23: 24/100 — profit <0.01, capital 8, fee 1, consistency 76, loss 73) and
  the public healthy-LP example, the exact derivative of the curve (weighted points per unit of input,
  evaluated at the level Fabriq reports so a saturating curve cannot flatten the lever), and the input
  level the curve inverts to for the target. A ranked backlog names the real engine knob behind each
  lever (`FEE_DECAY_EXIT_*`, `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES`, `MAX_ENTRY_SIZE_PCT`,
  `MIN_ENTRY_SIZE_USD`, `TRAILING_STOP_PCT`, …) and labels every item measured / heuristic /
  speculative, with `expectedPoints` null rather than guessed when the delta is not measurable.

  The five curves and their reference constants move into `engine/lp-score-curves.ts` so both the score
  and the lever derivatives use one formula; the score itself, its cohorts and every existing report
  field are unchanged, and nothing in the engine reads the lever block.

- 2d9b0ea: feat(gates): block falling-knife ENTERs on the normal lane while the bin-drift ring is cold.

  `[drift-gate]` reads the in-memory recent-bin ring, so on a cold ring (fresh process, young pool) it
  fails OPEN and a pool already proven to be bleeding over the last day could still be admitted. The
  normal lane now uses the same `isKnownFallingKnife` predicate the runner/launch lanes rely on, anchored
  to the DB snapshot instead: when drift is unknown, the known ~24h snapshot change (≥ 20 h anchor span)
  is a drop beyond the floor, and the pool carries a non-major leg, the ENTER is rejected with an audited
  `[falling-knife-gate]` row (confidence 0, not executed).

  - `NORMAL_LANE_FALLING_KNIFE_BLOCK_ENABLED` (default `true`) — the gate's own switch; `false` restores
    the pre-gate behaviour exactly (cold-ring drift stays fail-open).
  - `NORMAL_LANE_FALLING_KNIFE_DROP_PCT` (default `0.25`, accepted 0.01–0.9) — the drop floor, sharing
    the runner/launch default constant.

  Fail-open is preserved where it matters: an unknown change (true cold start, < 20 h anchor span) never
  blocks, and the runner/launch lanes keep their own drift floors untouched. Field basis (2026-12-23):
  Cheese/SOL re-entered at 05:16 — ~24 h after a loss-cap close, with the token −36 % on the day — for
  −$4.70, an entry the 12 h pool cooldown cannot reach because the gap exceeded it.

- a51211f: BREAKING: Relicense new Prism versions from MIT to the Business Source License 1.1 (`BUSL-1.1`), with `Additional Use Grant: None`. Baseline non-production use is unrestricted and remains free — including personal use, internal business evaluation, testing, research, development, and simulated paper trading. Production use (live trading with real funds, production operation by or for a business, or hosted or managed services) requires a separate commercial license from irfndi at join.mantap@gmail.com. Versions previously released under MIT remain MIT; each version first distributed under `BUSL-1.1` converts to Apache License 2.0 four years after its first distribution under this License (no later than December 22, 2030).
- 8486a01: BREAKING: remove the idle-redeploy lane, its four config keys and `prism setup --idle-redeploy`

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

- 2d8e940: feat(rpc): give every RPC endpoint its own budget, pace and health duty cycle

  One profile-level spacing was charged to EVERY configured endpoint, so a
  three-endpoint pool ran at three times the profile's rate and each provider was
  overshot by the number of legs. Dispatch also preferred the first configured leg
  while it was healthy, so under a per-provider limit one host absorbed the profile
  and the others sat idle. Measured on this box (three keyless providers, each with
  its own 20 request/min limit, 240 s windows) in docs/rpc-endpoint-budgets.md.

  - Each endpoint now carries its own budget: its share of the profile allowance
    (equal split, or a provider's own published limit via RPC_ENDPOINT_BUDGETS),
    its own spacing, its own 24h window and a health duty cycle. The transport
    pacer reads the endpoint's spacing per reservation, so a 429 halves that
    endpoint's duty and widens only its spacing: the profile sheds a throttled leg
    instead of re-hammering it, and a clean dispatch walks the duty back up.
  - Selection picks the healthiest endpoint that has budget (earliest feasible
    slot, then higher duty, then the rotation cursor) instead of the first leg.
  - A spent allowance fails the dispatch closed: no unpaced traffic, no silent
    overshoot. With every leg spent the pool returns the existing
    CircuitBreakerOpenError, so callers keep their fail-open handling.
  - The sum of per-endpoint allowances can never exceed RPC_REQUESTS_PER_DAY —
    scaling is applied and warned when a per-endpoint list outspends the profile.
  - A degraded-RPC window is now visible to the audit and the operator: the cycle
    heartbeat carries rpc429s, rpcFailovers and rpcBudgetExhausted, a degraded
    cycle logs an RPC degraded window warning with its cycleId, and `prism status`
    (plus the JSON/MCP/HTTP read model) reports the same counters and an
    `rpcDegraded` flag, so a decision recorded under that cycleId is
    distinguishable from one taken with every leg available.
  - The per-endpoint policy is re-derived from the live config on every
    reservation, so a SIGHUP reload applies the new allowance and spacing from the
    next dispatch while preserving each leg's spent total, window and health.

- 894483c: feat(rpc): pace every dispatch at the transport and derive the spacing from a per-profile request budget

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
    dispatch crosses (the dynamic priority-fee estimate, which is a plain JSON-RPC
    POST rather than a `Connection` read, now reserves into the same slot state), and
    is metered underneath as before. The Effect-level hook remains as a courtesy
    pre-wait and no longer double-consumes a slot.
  - A reservation observes its caller's cancellation: an already-aborted dispatch
    takes no slot, and one aborted while queued hands its slot back, so a timed-out
    operation cannot borrow rate budget from later calls. Waiters re-check the slot
    when they wake instead of claiming it when they arrive, so an event-loop stall
    cannot release several dispatches into the same instant.
  - Pacing queue time is discounted from the request attempt deadline: a compound
    read (one logical operation, several dispatches) is bounded by 15 s of network
    time instead of by its own queue. Measured at the shipped default (250 ms), a
    4-dispatch wallet position read queues 750 ms and keeps ~14,250 ms of headroom;
    at 14,400/day the same read queues 18 s and previously expired before its fourth
    dispatch. The attempt timeout itself is unchanged.
  - `RPC_REQUESTS_PER_DAY` (default 0 = off) states a profile's share of the quota;
    the derived spacing (`86400000 / allowance`) is clamped up with the explicit
    interval, so a budget can only slow traffic down. Like the interval, the
    allowance is per configured endpoint. Spacings above 7.5 s still warn, because one
    compound read's dispatches then queue longer than a whole attempt. Both knobs are
    hot-reloadable and take effect on the next dispatch.
  - Shedding was measured and rejected: skipping the new-pool tail on a spent allowance
    cut 88 % of the scan coverage for 12 % fewer attempts, because a cycle's fixed work
    dominates its per-pool work. The budget buys rate, never coverage.

### Patch Changes

- eec2cec: Order the positionless candidate tail by measured fee APR

  A cycle evaluates its candidate tail in discovery order and a 3-slot book
  fills from the first three admissible rows, so a measured-hot pool further
  down the tail is never reached: measured 2026-12-23, a 746.7 % APR pool was
  refused 59 times in 20 minutes by `[alloc-gate] Max open positions reached
  (3/3)` while the book held three lower-yield normal positions.

  `engine/scan-set.ts` now owns the ordering rule end to end: `buildActiveScanSet`
  takes the per-pool fee observations (`feeAprByPool`) and ranks the tail
  descending by the last **measured** fee APR. Provenance lives in the module
  (`rankableMeasuredApr`), so no call site can rank a modeled (gecko/DexScreener)
  or fabricated (heuristic) APR, and a non-finite print is unknown. Pools with no
  rankable print keep their discovery order at the END — an unmeasured value never
  outranks a measured one — and ties fall back to discovery index, so the order is
  deterministic.

  The cycle-budget resume is now by POOL IDENTITY, not by index: a
  `SCAN_CYCLE_BUDGET_MS`-truncated sweep records its unvisited remainder
  (`positionlessPendingTail`) and the next rebuild leads with it. A positional
  cursor was only a stable resume point while the tail was discovery-ordered —
  with a tail re-sorted each cycle the same index names a different pool, which
  can leave a skipped candidate unevaluated indefinitely (measured failure mode:
  a one-evaluation budget re-evaluating `A,B,C,C,A,C,C…` and starving `B`).

  Held pools still scan first. Ordering only — no lane gains a size or a posture
  change.

- 2b8bc34: feat(blood): port the pool-score integer kernels to Blood with a fixture parity gate

  Stage 0 of the Blood migration (docs/blood-migration.md): Blood runs as a second
  lane beside TypeScript and Rust, and nothing is replaced, deleted, or wired into a
  runtime path. The pool-score penalty and final-clamp kernels now have a third
  implementation, checked against the TypeScript oracle over a committed fixture
  table, because Blood is pre-alpha (unaudited crypto/TLS, no backward compatibility
  before 1.0) and only pure integer logic is safe to move.

  - `native/blood/` holds the port: `pool_score_penalty_bps` keeps the same tier
    ladder in the same order as the Lean twin and the TS implementation, and
    `pool_score_final` the same integer-centi clamp. The four known/measured flags
    travel in a `PenaltyInput` struct (Blood's `bool_param_flag` lint), with the
    scalar projection unchanged.
  - The named Lean laws (`pool_score_*` in `native/lean/PrismFormal/Laws.lean`) are
    replayed as Blood tests, plus a property test for `penalty ≤ 10000` and
    `final ≤ 10000` in place of the Lean `∀` bound.
  - `native/blood/fixtures/pool-score-cases.json` carries 312 generated cases:
    both sides of every tier threshold, worst-tier-wins combinations, and the
    unknown-input (unmeasured fees, unknown depth, unknown age) paths.
  - `scripts/blood/gen-pool-score-fixtures.ts` regenerates that table from the
    TypeScript oracle, and `scripts/blood/parity.ts` (`bun run verify:blood`) gates
    on it: it fails on a stale fixture as well as on a disagreeing row, and skips
    with one warning when no Blood toolchain is present.
  - `.github/workflows/blood-parity.yml` runs the gate as an OPTIONAL, non-blocking
    job (every step `continue-on-error`, not a required check, weekly drift canary),
    so the pre-alpha leg can never turn main red.
  - `engine/pool-score.ts` exports the two kernels the live score path already calls
    (`poolScorePenaltyBps`, `poolScoreFinalCenti`), so the fixture is a snapshot of
    production behaviour and not of a test double. No behaviour changes: the score
    path calls the same functions it did before.

- fb9dbf8: feat(blood): widen the Blood parity lane to the cooldown and settlement-probe kernel families

  Stage 1 of the Blood migration (docs/blood-migration.md). Still a second lane: nothing is
  replaced, deleted, or wired into a runtime path.

  - `native/blood/risk_kernels.blood` ports the OOR cooldown ladder, the escalation counter,
    the cooldown merge (max horizon, max count, tie keeps the persisted reason) and the
    consecutive-loss streak/trip. Its 103-row fixture comes from the live `engine/cooldown.ts`
    and `engine/pool-pnl-kill-switch.ts`; the streak expectation is read out of the live
    detector itself (the largest threshold it still trips on), so the rule is not reimplemented
    in the harness.
  - `native/blood/probe_kernels.blood` ports the settlement dyadic probe (floor chunk,
    remainder, chunk usability, probed-size ladder) against a 76-row fixture from
    `engine/autonomous/settlement-execution.ts`.
  - The Blood binary now dispatches one subcommand per family (`pool-score`, `cooldown`,
    `probe`), and `scripts/blood/parity.ts` gates every family: a stale fixture fails as well as
    a disagreeing row. 491 rows agree; the three mutation controls (tier constant, breaker
    comparison, chunk divisor) each turn the gate red.
  - `native/blood/kernel_tests.blood` grows to 32 tests, replaying the Lean laws for every ported
    family plus the property bounds.
  - The float boundary is recorded rather than forced: `cooldown_low_yield_ms` (fee-density
    interpolation) and `settlement_shortfall_bps` (USD-float shortfall) stay in TS/Rust because
    the production computation is floating point and the kernels are integer.

- b967d02: CLI cold start: keep the Solana SDK graph out of command groups that never touch a pool. The adapter
  layers moved to a dedicated `cli/runtime-adapter.ts` that only the live-read commands (portfolio,
  report, close) import statically and that `status` awaits at run time, so `cli/runtime.ts` — imported
  by every command group — no longer drags `@meteora-ag/dlmm`, `@coral-xyz/anchor` and
  `@solana/web3.js` into `proposals`, `mcp`, `feedback`, `resume`, `config` and friends. `status` now
  reads its wallet/SOL delegates from `cli/lib/portfolio-state.ts` instead of `cli/portfolio.ts`, so
  registering that group stays off the adapter graph; it still reaches `@solana/web3.js` through
  `cli/wallet.ts` for the pubkey display line, and that exemption is recorded in the boundary check.

  The status read model imports `@solana/web3.js` at the wallet-derivation call instead of module scope
  and reports the outcome as a discriminated result: an SDK LOAD failure is no longer flattened into
  "no wallet" and then into the `paper` wallet namespace. A live agent fails that read closed; a paper
  agent proceeds and the model carries `walletAddressError` so the paper-scope read cannot be mistaken
  for a deliberate paper run. Healthy derivation is unchanged: same `Keypair.fromSecretKey` →
  `publicKey.toBase58()` address, and an unparseable key still reports no wallet without an error.

  Measured on commit 7a8c2c5 (7 cold runs per case, median): `prism proposals --help` 0.56 s / 93.8 MB
  RSS -> 0.25 s / 67.1 MB, `prism config --help` 0.51 s -> 0.26 s, `prism mcp --help` 0.53 s / 99.7 MB ->
  0.31 s / 80.2 MB, `prism proposals` 0.62 s / 137.1 MB -> 0.38 s / 114.4 MB, `cli/runtime.ts` import
  442 ms / 91 MB -> 249 ms / 63 MB. Engine bootstrap (`engine/program.ts`) and backtest imports are
  unchanged — they use the SDK at cycle one by design — and `prism status --offline` is unchanged at run
  time because its wallet and settlement reads are chain reads.

  `bun run check:boundaries` now fails if a guarded cold-start root regains a static SDK import chain,
  matching package subpaths, comment-injected imports and same-line statements while ignoring type-only
  statements; negative controls live in `bench/import-boundaries.test.ts`, the wallet-scope decision is
  pinned by `bench/harness-wallet-scope.test.ts`, and `bun run perf` reports the CLI graph cost next to
  the engine probes.

- 6d8ba5a: Resolve compiled inner-instruction program/account indexes against the simulated message's keys (static + address-lookup-table order) so fee-conversion and settlement swaps stop failing closed with "createAccount accounts could not be resolved" / "inner SPL token instruction could not be decoded". Verification stays fail-closed: an index that cannot be resolved is still an empty slot the verifier rejects.
- c14338c: Fee realization is now derived, and a claimed fee can no longer be stranded.

  A claimed dollar re-enters its pool only when the position's measured fee rate
  plus its measured mark drift is positive. Both terms are the ones the engine
  already computes for the fee-decay and yield-regression exits (the fee side is
  the same measured rate the claim cadence and rebalance dwell derive from), read
  over a position age of at least ten minutes. Every outcome records a
  `[compound-gate]` audit row naming the two rates, their sum and which bound
  decided it; an unmeasured fee rate or an unverified mark refuses and names the
  missing term rather than reading it as zero.

  Two consequences for the shipped configuration. `MIN_COMPOUND_FEES_USD` drops
  from 0.5 to 0.05 and is now only a dust floor — at the measured accrual rates
  the old value put the compound floor 1.4-12.9 hours away against a 90-minute
  realized median hold, so it silenced compounding rather than gating it. And
  `AUTO_COMPOUND_FEES=false` with `FEE_DESTINATION=compound` now converts claimed
  fees to SOL instead of leaving them in the wallet: that combination previously
  reached the compound branch, returned immediately because compounding was off,
  and never reached conversion, so every claim became an idle token balance. A
  measured non-positive gate settles to SOL the same way. This is a behaviour
  change for any live book running the default pair of knobs.

  Also fixes the accrual window behind the fee rate: a pending balance divided by
  a window shorter than one claim poll reported an unbounded rate (a just-claimed
  position measured about 2,000 %/h on a 5 ms window, enough to approve a compound
  on a pool losing 8 %/h). Such a window falls through to the pool's measured fee
  APR instead.

- a415c5f: Swap caps declare the ceiling they enforce

  `MAX_SWAP_SLIPPAGE_BPS` and `MAX_SWAP_PRICE_IMPACT_BPS` advertised a maximum of
  10 000 while the code hard-caps them at 50 and 100 bps (`HARD_MAX_SWAP_*` in
  `engine/adapter/types-and-constants.ts`). The slippage knob was clamped silently
  in the loader (`Math.min(configured, 50)` after `validatedNumber`), so
  `MAX_SWAP_SLIPPAGE_BPS=300` became 50 with no diagnostic at all; the impact knob
  was clamped only at the adapter.

  Both now declare their hard cap as the validated maximum, so an over-cap value
  produces the standard out-of-range config warning naming the applied value
  instead of silently becoming it. The effective value is unchanged for every
  input — the loader and the adapters already clamped to these numbers, and
  `bench/config-service.test.ts` already pinned "clamps values above 50 to the
  hard adapter cap".

- 1aaea4a: Paper entry SOL stamp: a paper ENTER no longer carries the static SOL_PRICE_USD
  fixture as its entry SOL price, on either ENTER path. When the cycle had no
  validated cycle SOL price the paper path stamped that config value into
  `entry_sol_price_usd`, which contradicts the documented contract for that
  column (it is an event-time measurement, never the config fixture) and — because
  the SOL-denominated launch take-profit compares exit proceeds at a validated
  live SOL price against the entry basis at the stamped entry price — turned the
  denomination ratio into a phantom SOL move. With the shipped fixture of 150
  against a roughly $59 market, a +15% SOL take-profit fired at a 54.6% loss.

  The same invalidation now covers the identity-reuse path: `savePosition`
  upserts with `COALESCE`, so a reused live row (same position id) kept the
  previous entry's stamp even though the new position tracked none, and a restart
  re-hydrated the phantom stamp. A reused row now has its stamp refreshed from
  the validated cycle price or explicitly cleared, so a non-null
  `entry_sol_price_usd` always describes that row's own entry. Paper matches live
  ENTER throughout: validated price, else NULL (SOL-denominated figures stay
  unknown). No live path changes.

- 35ff79d: Record a `PNL_UNSCORED` event (with its reason) on every close `ledger-repair` cannot price, and report `unscorable` counts in the repair output, so an unpriced `realized_pnl_usd` is attributable instead of silently NULL. `ledger-repair --mark-unscorable` is apply-only and idempotent; no scoring maths or schema changes.
- 166aea7: fix(errors): name the real failure on swap, rebalance and fee-conversion errors instead of `[object Object]`.

  Solana reports on-chain failures as plain objects (`{ InstructionError: [2, { Custom: 6001 }] }`),
  and the old formatter fell back to `String(value)` for anything that was not an `Error`, so a failed
  atomic rebalance logged `Failed to atomically rebalance position: [object Object]` and a failed fee
  conversion logged the generic `swapToken failed: …`. `engine/errors.ts` now renders a non-Error
  failure structurally (bounded JSON, prototype tag when unserializable) through `errorDetailText`, and
  `underlyingErrorMessage` walks the `.cause` chain preferring the deepest readable detail — an Error
  message or that structural form — so the rebalance path, the fee-conversion legs
  (`claims-and-rewards`, `live-claim-fees`), the ENTER wrapper, the swap quote/confirm wrappers and the
  rebalance-simulation warning all carry the actual cause.

  Swap simulation failures also carry the simulation's program log tail (`programLogTail` keeps the last
  lines and drops compute-unit/return trailers): `Swap simulation failed: {"InstructionError":[…]}; logs:
  Program log: AnchorError … / … failed: custom program error: 0x1771`. The confirmation path renders a
  structured `TransactionError` the same way instead of `[object Object]`. Message text for Errors keeps
  its `ErrorName: message` shape, so existing operator regexes and tests are unaffected.

- e9988d5: Replay parity for the AX-X pool cooldown and consecutive-loss breaker, so cooldown policy can be
  measured offline before it ships. The replay kernel had no cooldown model and no position loss-cap
  exit at all, so `LOSS_CAP_COOLDOWN_MS` (#809) could only be argued from the closed-row ledger.

  `ops/backtest/cooldowns.ts` models the arm/merge/block sequence over the engine's own
  `computeCooldownForExit` (no second copy of the duration math): an EXIT arms the cooldown its live
  trigger class deserves (loss-cap, OOR with its repeat escalation, low-yield), the generic re-entry
  throttle arms on every exit, and a per-pool consecutive-loss streak arms the breaker cooldown at the
  Nth priced loss and resets on a priced win or flat. Blocks merge by max horizon and never shorten an
  active block, matching the live persisted cooldown. The driver arms on EXIT and rejects a cooled
  ENTER with an audited `[cooldown]` census tag instead of a phantom hold.

  The replay kernel also gained the age-free `[position-loss-cap]` EXIT (`--max-position-loss-pct`,
  live default 0.35, absent = off) with live confidence and the shared
  `isPositionLossCapBreached`/`positionLossCapReasoning` helpers, because a loss-cap cooldown knob with
  no loss-cap exit would be dead. Every new duration defaults to 0, so an unconfigured replay keeps its
  previous close sequence exactly.

  `bench/backtest-cooldowns.test.ts` pins the model (defaults, trigger mapping, max-horizon merge, OOR
  escalation, breaker trip/reset) and measures the #809 counterfactual on the recorded 2026-12-22/23
  window: `handoffs/lp-ledger/2026-12-23.json` Cheese/SOL + SAPLING/SOL closed 6 times for −$24.80 net,
  and the shipped 12h loss-cap cooldown blocks the two re-entries that sit inside it, leaving 4 closes
  and −$15.12 (−$9.68 avoided). That fixture is a LEDGER replay of the recorded open/close times, not a
  tick replay: real ticks for the window are not available offline. A separate synthetic tick series
  asserts the kernel wiring (cooldown rejections and fewer closes).

- 01a49dc: Retire the dead Pyth config surface

  `PYTH_ENABLED`, `PYTH_MAX_STALENESS_MS`, `PYTH_BASE_URL` and `PYTH_API_KEY` were
  read into `AppConfig` and consumed by nothing: `rg '\bpythEnabled\b' engine cli
  ops` matched only the loader and the type declaration, and the Pyth module takes
  its staleness and endpoint from per-call options rather than from config. The
  two CLI price-repair paths already read `PYTH_API_KEY`/`PYTH_BASE_URL` straight
  from the process environment (`.env` is loaded into it), so they keep working
  unchanged.

  The four reads and their `AppConfig` fields are deleted and the names move to
  `RETIRED_CONFIG_KEYS`, so an existing `.env`, profile or DB sidecar carrying one
  now gets the retired-key diagnostic (`retired and ignored — safe to delete`)
  instead of silence. `docs/config-audit.md` records the evidence for this and for
  every other knob on the surface.

- 02661a0: **Contended ENTER slots are allocated to the higher-expectancy lane instead of the first mover — a
  reachability and correctness fix. Measured on the branch's own A/B it did NOT raise expectancy in a
  20-minute window (fee capture per dollar-hour 0.109 % → 0.095 %, deposit-weighted mix APR 2083 % →
  1878 %); read the numbers before treating it as an improvement.**

  At a 3-slot book the normal lane took every slot in the first scan cycle, so the launch/runner lane
  arrived at a full portfolio and was refused on every later cycle: 59 `[alloc-gate] Max open positions
  reached (3/3)` refusals in 20 minutes for a **746.7 % APR** pool while the book held three lower-yield
  normal positions (lane mix 3 normal / 0 launch). The lane was not merely full, it was unreachable: the
  runner confirmation ring re-served one measured print for a whole universe-refresh interval, so
  `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` could not be satisfied at scan cadence.

  - `engine/cycle/runner-slot-claim.ts` resolves a contested slot: the normal lane defers a
    runner-qualified pool whose confirmation window is still open (`[runner-defer]`) and never consumes
    the LAST free slot while another pool's runner claim is open (`[slot-hold]`). Both rows name the
    measured APR, the runner floor and the slot clamp that bound the decision.
  - Claims are derived, not configured: only a positionless pool inside the runner ADMISSION scope with
    a datapi-provenanced APR (the last scan's measured print, or a universe-refresh row whose
    `statsSource` is `datapi`) can claim. Modeled gecko/heuristic fees, held pools and pools outside the
    runner scope never reserve a slot; the path is inert with `MARKET_SCAN_RUNNER_ENABLED` off and
    releases as soon as the launch lane has had its chance with the pool.
  - A pool already measuring at/above the runner floor takes a detail read instead of the reused
    discovery row, so its APR ring advances on scan cadence (measured: 1 ring entry across 59 cycles
    before, 4 entries in 21 cycles after). The discovery row's blacklist verdict is preserved on that
    path, and a failed forced read keeps the cached row rather than losing the measured stats.

- 1d7d983: Derive the GoPlus token-risk cache TTL from Jupiter's

  The token-risk overlay had two freshness knobs for one question — a mint's risk
  verdict — both defaulting to 30 minutes. `GOPLUS_TOKEN_RISK_CACHE_TTL_MIN` now
  defaults to `JUPITER_TOKEN_RISK_CACHE_TTL_MIN` instead of a separate pinned
  constant, so the overlay has one cache lifetime to reason about.

  `GOPLUS_TOKEN_RISK_CACHE_TTL_MIN` keeps working as an explicit override for this
  release: setting it is honoured, reported by the config warnings as an override,
  and the variable is removed next release. An invalid value (non-integer, below
  1. warns and falls back to the derived TTL rather than to a guess.

  No trading behaviour changes: with both keys unset the effective TTLs are the
  same 30 minutes as before.

## 0.20.0

### Minor Changes

- 9bf7c80: feat(config): derive the four money-path fields from live state and demote their literals to clamps

  Four money-path fields duplicated a decision the engine already makes from
  measured state. Each is now DERIVED, and the configured value survives only as
  an absolute clamp. One audit row per cycle records the inputs and the clamp that
  bound each value, in the style of the capital-policy row.

  - **claim cadence** — the claim interval is derived per position from
    its measured fee rate (its own realized accrual, else the pool's measured fee
    APR against this position's size) reaching the harvest-gate floor. A pool that
    accrues the floor every few minutes no longer waits on a 24h grid, and a thin
    pool no longer burns tx cost on gate rejections. The configured value is now
    the CEILING on that wait (and the fallback before any rate is measurable), plus
    a poll floor of the lesser of 60s and that ceiling. Only a MEASURED fee rate
    moves the derivation: a DexScreener, GeckoTerminal or heuristic APR is a model
    and never drives a money path.

  - **ENTER minimum expected net** is one modelled round trip on the candidate
    ticket, instead of zero. The gate's expected profit is a point estimate priced
    by the same cost model, so requiring only "above zero" admitted entries whose
    whole margin sat inside the model's own error.

  - **rebalance dwell** is the same break-even identity the economic-exit maturity
    uses: the time this position's own realized fee rate needs to cover one
    modelled round trip, priced over the position's own age (a completed claim
    cannot erase the holding period from the cost side). The configured interval
    is now the floor. The derived dwell applies only to a position that is IN
    range: the identity prices fees an out-of-range position is not earning, so
    OOR rebalances keep the static dwell and the OOR grace owns them. Volatility
    exits keep the static dwell too, so a derived maturity can never postpone a
    capital-protection exit.

  - **SOL lamport reserves** follow the measured cost of the transactions the
    engine actually submitted: the median measured entry overhead for the entry
    reserve, and the median measured per-transaction fee (rent excluded) times the
    legs a cycle must still submit for the gas reserve. The shipped constants are
    now floors, so a priority-fee regime change raises the reserve instead of
    freezing it. Each sample is normalised to lamports at the SOL price recorded
    WITH it, and a recorded cost that carries no usable price is counted and named
    in the audit row rather than silently dropped — "no sample" and "every sample
    unpriceable" stay distinguishable.

  This is a breaking config change for two knobs, and one knobs semantic shift:

  - `FEE_CLAIM_INTERVAL_MS` no longer sets a fixed cadence; it CAPS how long the
    engine may wait between claims. An operator who set 24h keeps 24h as the
    maximum, but a hot pool will claim sooner. There is no setting that restores a
    fixed interval: raising the value raises the cap, and the derived wait stays
    below it whenever the accrual reaches the harvest floor sooner.
  - `MIN_REBALANCE_INTERVAL_MS` is now a floor rather than the dwell itself, so a
    cold position rebalances later than before (never sooner).
  - `EXPECTED_PROFIT_MIN_NET_USD` accepted only negative-to-zero values and could
    therefore loosen the gate but never tighten it. Negative values are now
    clamped to zero with a config warning and no longer loosen the gate (the
    derived round trip always binds above them); positive values up to $5 are
    accepted and RAISE the derived floor. The micro-experiment pattern of
    admitting modelled-negative entries is no longer reachable through this knob.
    A profile that still carries a negative value keeps parsing and hot-reloading —
    it is normalised, not rejected.

  `SOL_MIN_ENTRY_LAMPORTS`, `SOL_GAS_RESERVE_LAMPORTS` and `FEE_CLAIM_INTERVAL_MS`
  keep their config surface and their defaults; they simply stop being the
  authority. Nothing new is configurable.

  Paper A/B (paper mode, one config dir per arm, both arms on the same fixture
  universe and the same production maths) and its caveats are reported in the
  thread; the measured fields are the claim cadence and the ENTER floor, while the
  rebalance dwell and the SOL reserves are inert at the shipped market-gate band
  (>=100% fee APR) unless priority fees spike.

- 82d96d2: A derived capital policy now owns the entry ticket, and the entry-cap diagnostic
  reads the bounds the execution tail actually enforces.

  Measured on a $127 paper book (HOME-363, tree `be4a7d1`): with the shipped 5 %
  per-position percentage the derived policy could not enter once — 30
  consecutive `[entry-size]` refusals and 0 entries in 22 minutes — while its own
  audit row advertised a $43.72 ticket. Two clamps did it: the sizing path took the
  minimum of the derived ticket and the fixed percentage ceiling ($6.35), and the
  shared execution tail re-applied that same percentage to the finalized decision.
  The derived ticket then sat below the policy's own measured-overhead floor, so
  the policy could only ever shrink a trade, never size one.

  - An enabled, derived policy now supplies the ENTER ceiling (`resolvePolicyEntryCeilingUsd`), and the global per-entry percentage ceiling stands down while the policy is derived: its per-position percentage is that percentage and its floor is measured, both already clamped by the static per-ticket ceiling. Policy off, or a refused policy, leaves the percentage ceiling exactly as it was.
  - The entry-cap diagnostic takes the engine's effective minimum ticket and entry ceiling when the caller supplies them, so a small book is diagnosed against the floor the tail enforces (naming the derived floor) instead of a static $10 floor the engine was not applying, and its remedy can actually be followed.

  Behaviour is unchanged at every book whose derived ticket already sits under the
  percentage ceiling, and wherever the policy is off.

- c931a6e: Make the ENTER volume-authenticity floor a real knob.

  The ENTER candidate gate compared volume authenticity against a hardcoded 0.8
  constant while the visible knob (VOLUME_AUTH_THRESHOLD, default 0.70) drove only
  the pre-filter skip and the volume-authenticity EXIT. An operator lowering the
  knob changed nothing and no audit row said why; the `[candidate-gate]` row
  reported `required: 0.8`, a threshold no config value could move.

  - New config key ENTRY_VOLUME_AUTH_MIN (default 0.85) is the ENTER floor at every
    candidate-gate site (live ENTER, idle-redeploy capture, replay). It is raised to
    VOLUME_AUTH_THRESHOLD — with a recorded config warning naming both values — when
    configured below it, so the stricter gate can never sit under the looser one.
  - The volume-authenticity leg is now inclusive (auth >= floor). The score is a sum
    of fixed penalties, so its reachable tiers are 1.00 / 0.85 / 0.80 / 0.70 / …; the
    old strict `>` made the floor's own value unaddressable (0.70 could never admit a
    0.70 print). The shipped default 0.85 is the SAME bar as the old strict `> 0.8`
    on every reachable tier, so nothing changes at default; an operator can now set
    0.80 to admit the fee-rate-outlier tier, or 0.70 for the turnover tier.
  - The other candidate legs (fee/IL ×1.5, bin utilization 0.4, TVL ×2) stay strict —
    they are multipliers, not operator-set thresholds, and their floors derive from
    MIN_FEE_IL_RATIO / MIN_POOL_TVL_USD.
  - Lean kernel `candidate_gates` takes the floor as an operand instead of the
    embedded 0.8, with laws for at-floor (passes), one basis point under (fails)
    and an operand-governs case, and the TS/Lean parity vectors pass the same value.

### Patch Changes

- 6416fd2: Prevent settlement actualization from overwriting a booked spot close with a phantom loss when surviving settlement job sales cover less than half of the exit's non-direct withdrawn token leg. Orphan-revived jobs clamped to residual wallet dust (or after manual operator sweeps / shared-mint wallet clamping) could confirm a tiny sale ($0.33 against a $27 token leg), be treated as a fully priced group, and rewrite `realized_pnl_usd` to a fabricated loss with a huge synthetic `modeledCostsUsd` residual — polluting PnL, SOL rolling halt inputs and `audit-pnl` drift. Such groups now finalize with the booked spot realized preserved.

## 0.19.0

### Minor Changes

- 6f3b49b: Make the flat dollar caps stop binding so sizing scales with equity

  Stage 1 derived the capital policy from equity, then the A/B showed it was
  INERT at the shipped defaults: a $500 per-entry ceiling clamped the derived
  ticket and the static position count capped total deployment, so a $5k book
  and a $500k book committed the same $1,500. The derived policy needs the flat
  caps to stop being the source of truth before it can do anything.

  The per-entry ceiling is now a fraction of equity by default. MAX_ENTRY_SIZE_PCT
  defaults to 0.05, so the ticket is min(equity x 0.05, MAX_ENTRY_SIZE_USD) and the
  existing wallet-fraction and pool-TVL-fraction terms still bound it per pool (a
  $100k pool still caps a ticket at $500; only deep pools get bigger tickets).
  MAX_ENTRY_SIZE_USD keeps exactly one job and changes meaning to do it: the
  absolute clamp no percentage can cross, defaulting to $10,000. It bounds a
  pathological input — a mis-set percentage or a bad equity read: $1e9 x 5%
  would otherwise size a $5e7 ticket — and binds only above a $200k book at the
  default. Raising it is the operator's explicit choice; no percentage can.

  The same treatment reaches the other flat caps where the derived policy already
  has an equivalent. The launch, idle-redeploy and mint-authority-runner lane
  ceilings each gain a percentage form (IDLE_REDEPLOY_MAX_SIZE_PCT,
  LAUNCH_POSITION_MAX_SIZE_PCT, MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_PCT,
  all 0 = off) and every lane ceiling is now additionally clamped by the derived
  ticket, so no lane can exceed the per-position limit. They default to off on
  purpose: a lane cap is a deliberate SMALLER bet than the ticket, not the general
  sizing rule. The per-pool ceiling already scaled (MAX_PER_POOL_ALLOCATION_PCT is
  a fraction of portfolio value), and the position count stays the derived value
  with MAX_OPEN_POSITIONS as its absolute clamp.

  A launch scale-in — a REBALANCE carrying rebalanceParams.topUp — never reached
  the ENTER gate, so it was sized off a flat per-lane dollar cap and the derived
  policy had no vote. evaluateCapitalPolicyGate gains a top-up arm: the derived
  count is not re-checked (the position already exists), the ticket is measured
  against the position's RESULTING size so a full position gets no room, and a
  top-up the policy will not fund is dropped while the band move still executes —
  a clamped scale-in can never block a reposition.

  Measured with the production sizing math, equal position ceilings and a
  wallet-bounded cash model: the pre-change defaults deploy $1,500 at every
  equity from $5k to $500k, while the stage-2 defaults deploy $750 / $3,750 /
  $7,500 / $15,000 as equity grows to $100k and then hold at $29,000 where the
  $10,000 absolute clamp binds. Raising that one number to $50,000 restores
  scaling to $55,000 at $500k equity.

  Three review findings on the mechanism, fixed here:

  - The idle-redeploy lane is EXEMPT from the per-entry percentage ceiling. Its size
    is its own IDLE_REDEPLOY_MAX_SIZE_USD (or the equity-scaled
    IDLE_REDEPLOY_MAX_SIZE_PCT) plus the per-pool allocation. Applying the
    percentage capped the lane's widened size to a normal entry, so its
    widened-size guard skipped it every cycle: at a 5% default on a $10k book a
    $2,000 redeploy ceiling met a $500 pct-capped normal entry and deployed nothing
    where it used to deploy $2,000.
  - A band-only scale-in (the policy dropped the top-up) leaves the entry legs
    exactly as they were. A reconciled runner can carry null legs, and the old
    `?? 0` rewrote "unknown" as a measured zero cost basis.
  - The entry-cap warning resolves CAPITAL_TIER before comparing, so a tier's
    dollar ceiling is the one the warning judges.

### Patch Changes

- 5f29497: fix(config): single-source the depeg, harvest-gate, market-gate and paper cost knobs

  Stage 3 of the config sweep: the narrow partial-input seams each carried their
  own literal fallback for knobs the config parser already resolves, so a caller
  holding a partial config silently got a different number from the same knob.

  - `DepegLiquidityConfig` used a 0.5 drain threshold and a 2-snapshot lookback
    while the parser defaults are 0.9 and 12; the four depeg numbers are now
    required, so the detector can no longer invent them.
  - `HarvestGateConfig` re-defaulted its own 0.02 / 0.15 / 0.001 triple. Both
    executors now take one required `harvestGate` group resolved by the program,
    which also removes a duplicated copy of the whole live dependency shape in
    the rebalance dispatcher.
  - `resolveMarketScanConfig` defaulted minimum TVL to $250k and minimum fee APR
    to 25% against parser defaults of $50k and 100%, so the gate admitted a
    different universe than the operator documented. The resolver no longer
    defaults: admission thresholds are required and the parser is the only
    authority.
  - Paper close costs (`runnerSwapCostPct`, `feeCaptureHarvestCostUsd`,
    `feeCaptureConversionCostPct`, `harvestTxCostUsdEst`) are required on the
    paper executor, and the two call sites that built paper dependencies inline
    now consume the shared `paperCloseCostDepsFromConfig` wiring, so a paper
    close is priced from the operator's knobs rather than the module's defaults.

  Fixtures that had encoded a cost-free or default-valued close now state the
  intent explicitly: suitemates that assert attribution pin zero costs by name,
  and suites that model a close use the production-like values.

- 7065e37: fix(prismd): align MAX_POSITIONS_PER_POOL shadow default with TS default 1

  The Rust shadow host still defaulted MAX_POSITIONS_PER_POOL to 2 when unset, so
  `pool-capacity` reported `at_capacity`/`capped` against 2 while the TS engine
  refuses a second position on a held pool by default (default 1 since #782).
  The host default and its unit pins now mirror
  `validatedNumber("MAX_POSITIONS_PER_POOL", 1, 1)`, and the remaining stale
  default-2 lines in `AGENTS.md` and `native/rust/README.md` are corrected.

- 5c78370: Fix `realized_pnl_sol` on settlement actualization and NULL-settlement fill to convert at the position's EXIT-time SOL price (from the EXIT event's `exitSolPriceUsd`, matching `pnl-audit`) instead of the later finalization-time SOL price. Previously, a delayed settlement sale finalized at a higher SOL price could reduce `realized_pnl_sol` even while USD realized rose, tripping `audit-pnl` `solTwinDrift` drift alarms on sound closes.
- a23368c: fix(token-block): honor RUG_TOKEN_BLOCK_MS on live closes and never block base legs on read

  Stage 4 of the config-seam sweep (continuing #784 and #789) for the token-block
  and live close-cost seams, plus a read-side base-leg guard:

  - **Live rug exits ignored RUG_TOKEN_BLOCK_MS.** Both live call sites omitted
    `rugTokenBlockMs` when building the rug-block input, so live closes always
    hardcoded the 7-day fallback (604,800,000 ms) while paper mode honored the
    configured window. Live and paper rug blocks now share one persistence
    helper (`persistExitRugBlocks`) with required fields, so neither executor can
    drop or re-default the operator's window.
  - **Base legs are exempt on READ too.** `findBlockedToken` checked `token_block`
    and `token_rug_block` metadata rows on both pool legs with no allowlist check.
    A stale or legacy row on USDC/USDT/PYUSD/SOL (for example written under an
    explicit `STABLECOIN_MINTS=""` run before the operator restored defaults)
    would block every pool holding that base leg. The new shared pure predicate
    `tokenBlockRowBlocksEnter` skips SOL and allowlisted stablecoins on read, with
    a Lean twin (`token_block_row_blocks_enter`), universal and boundary laws,
    and differential parity vectors.
  - **Parser-populated config and executor cost knobs are required on the types.**
    `STABLECOIN_MINTS` (`stablecoinMints`), `TOKEN_FAILURE_BLOCK_MS`
    (`tokenFailureBlockMs`) and `RUG_TOKEN_BLOCK_MS` (`rugTokenBlockMs`) are always
    populated by the config parser and are now required on `AppConfig` (and
    `stablecoinMints` required on the pure mint-list helpers), removing the
    optional `undefined` state that partial callers treated as "no stablecoins
    allowlisted". `LiveExecDeps` close-cost knobs `runnerSwapCostPct` and
    `feeCaptureHarvestCostUsd` (already required on `AppConfig`) are now required
    on `LiveExecDeps` and `PaperExecDeps`'s rug knobs likewise, eliminating the
    executor-local `?? 0` / `?? 0.5` / `?? 604_800_000` fallbacks. Two duplicate
    `paperCostDispatchDeps()` spreads in paper dispatch literals are removed.

## 0.18.1

### Patch Changes

- d033a4b: fix(db): stop reading a locked database as an unreadable schema version

  Opening a database raced the forward-safety schema guard. `createDatabase` opened the
  handle, ran the guard read, and only then set the connection's busy timeout, so the read
  ran at SQLite's default zero timeout. Any second connection holding a write lock at that
  instant (another Prism process, a spawned CLI reading the same file, a restart during a
  commit) made the read fail with `database is locked`, which the guard folded into an
  unreadable version and reported as "Database schema version could not be compared with
  this binary's supported schema version … upgrade Prism" on a database whose schema was
  exactly current. Shipping evidence: two CI runs on one sha disagreed only on a spawned
  `prism report` against a seeded database, and a held-lock repro reproduces the message on
  demand.

  The busy timeout is now set on the handle before the guard reads, so contention waits
  instead of failing, and the version read retries a lock-class error before giving up.
  Genuinely newer schemas and genuinely unreadable migration metadata still fail closed
  with their own messages.

## 0.18.0

### Minor Changes

- 53a2605: AX-CAP: replace the fixed capital constants with a derived capital policy. Total deployment was
  `MAX_OPEN_POSITIONS` times `MAX_ENTRY_SIZE_USD` — $1,500 whether the wallet held $5k or $500k — because
  neither configured percentage bound it. A new pure module (`engine/capital-policy.ts`) derives, per cycle
  from live equity and MEASURED fixed entry overhead:

  - ticket = clamp(equity × per-position pct, overhead floor, static ticket ceiling)
  - deployed ceiling = equity × deployed pct
  - max positions = clamp(floor(deployed ceiling / ticket), 1, static position ceiling)
  - min ticket floor = fixed overhead × multiple / (1 − prep slippage), with fixed overhead measured from the
    executor's own rent lock, entry transaction buffer and wSOL wrap buffer at the cycle SOL price

  Every existing static value survives as a clamp or safety ceiling and is only ever tightened, never
  loosened. With the percentages unset the policy reports "off" and the engine is bit-identical to before.

  Degenerate input refuses loudly instead of trading a fallback ticket: zero/negative/unmeasured equity, an
  unmeasured overhead component, or a static ceiling below the overhead floor each produce a named refusal
  code. One audit row per cycle records the inputs (equity, percentages, measured overhead, which clamp
  bound) and the outputs, or the refusal reason — derived sizing is never silent. Slot gates now read one
  runtime accessor, so no lane can re-read the raw configured count and bypass the policy.

  A paper A/B holds the risk budget AND the safety ceilings identical in both arms, so the policy is the only
  variable. Measured result, stated plainly: with the shipped ceilings the derived policy is provably inert
  (identical $1,500 deployment at every equity) and with any ceiling raised it acts as a BOUND rather than a
  booster — at $5,000 equity with a 12 x $2,500 ceiling the static arm puts the entire book to work (100%)
  while the derived arm holds to the configured 75-80% share. Raising deployment at large equity requires
  raising the static ticket ceiling, which stays the operator's explicit choice.

  The money-path constant inventory (what should be derived next and what must stay fixed, one-line reason
  each) ships in `reports/capital-policy-inventory.md`.

### Patch Changes

- 36afc94: BR 31: push the market gate's conservative fee/TVL, turnover and volume floors into the Meteora Data API `filter_by` query, shrinking each market-scan universe refresh by 51% measured wire bytes (201 -> 90 rows, 106,710 -> 52,313 B br) while preserving the JS gate and operator-filter/fallback behavior.
- b7badb4: BR 32: stop market-scan universe pagination as soon as page 1's Data API envelope `total` proves every filtered row fits on that page (one HTTP request instead of the full tvl/fee/created fan-out), and trim trailing empty axis pages to `ceil(total / page_size)` otherwise.
- 10be55d: BR 33: fetch large account slices as `base64+zstd`, cutting the wire bytes of
  the dominant DLMM bin-window reads by ~80% with no behavior change.

  Bin arrays are mostly zero padding, so the server-side zstd payload of a
  ±20-bin window slice is 3-10× smaller than the base64 of the raw slice. The
  JSON-RPC batch path now requests `base64+zstd` for every slice at or above
  1 KiB (bin-array windows, position liquidity-share arrays), inflates the
  payload with the same exact-length validation as before, and keeps plain
  base64 for the tiny slices (6 B active-bin slice, 8 B position range tail)
  where a zstd frame would cost more than it saves. A provider that ignores or
  refuses the encoding is handled once: the payload is decoded per its own tag,
  a failed batch is retried a single time on base64, and a process-wide latch
  then keeps every later slice read on base64, so an unsupported endpoint pays
  one round-trip rather than one per pool per cycle.

  Three fallbacks keep the change invisible when a provider disagrees. A
  transport failure on one bin array of a boundary-crossing window still
  propagates to the SDK path instead of decoding as an absent account (an absent
  account zero-fills that array, which reported an incomplete window as known
  reserves). An encoding refusal is no longer mistaken for a batch-protocol
  capability gap, so a single-endpoint profile keeps batching its downgraded
  retries instead of disabling batches for the rest of the process. An
  undecodable frame is rejected and retried on base64, never served as data.

  Measured: a whole 40-pool scan cycle through the real adapter drops from
  383,396 B to 76,089 B (80.2%) with the request count unchanged; live mainnet
  spot checks were 8,129 B → 826 B on an idle pool and 8,129 B → 2,793 B on a
  stocked one. `bench/br33-bin-window-zstd.test.ts` proves the reduction against
  a frozen fixture, and the encoding-latch and payload-tag fallbacks; the three
  failure paths above are pinned by `bench/br33-zstd-fallback.test.ts` and
  `bench/br33-zstd-corrupt-frame.test.ts`.

- c85a56f: Make twelve `AppConfig` knobs required where two call sites disagreed about what an unset value meant.

  Each field below is always populated by the config parser, yet call sites re-invented a fallback with `??`. Where two sites disagreed, the effective value of a knob depended on which code path priced the trade:

  | field                           | parser default | contradicting call-site fallback         |
  | ------------------------------- | -------------- | ---------------------------------------- |
  | harvestTxCostUsdEst             | 0.001          | 0 (live EXIT close costs, `prism close`) |
  | runnerSwapCostPct               | 0.005          | 0 (live EXIT close costs, `prism close`) |
  | feeCaptureHarvestCostUsd        | 0.01           | 0 (live EXIT close costs, `prism close`) |
  | rpcMinIntervalMs                | 250            | 50 (adapter RPC pacer)                   |
  | churnMaxEntriesPerPoolPerDay    | 4              | 0 (disabled the churn cap)               |
  | fallenAngelMinTvlUsd            | 50 000         | 0 (disabled the TVL floor)               |
  | minReentryCooldownMs            | 2 h            | 0 (no cooldown)                          |
  | maxPositionAgeMs                | 7 d            | 0 (disabled the age backstop)            |
  | feeStarvationAgeMs              | 3 d            | 0 (disabled the starvation exit)         |
  | liquidityDrainLookbackSnapshots | 12             | 2                                        |
  | entrySizeFloorUsd               | 10             | 0                                        |

  The close-cost trio is the sharpest case: the live EXIT debited nothing on one path and the configured per-tx cost on another, inside the model that feeds realized PnL, the realized-PnL halt and the per-pool kill switch. A live close now always debits the exit-swap leg, the entry/exit transactions and the daily claim transactions, so a restarted e2e close books 7.962 net of 8.062 gross-minus-deposit and the settlement records its `settlement_actualized` CLAIM row (the post-swap figure differs from the close-time booking by exactly the swap leg the settlement path does not re-debit — previously both agreed because both were cost-free).

  The twelve fields are required on the config type, so `tsc` enumerates every consumer, and the `??` defaults are gone from every call site that holds the config. The manual-close helper takes the three close-cost knobs as required inputs, so an unpriced close states its zero cost explicitly instead of borrowing a comment-defaulted fallback. No behaviour changes for a parsed config — the parser already supplied these values on every path; only callers that could never receive one (partial fixtures and the narrow cost-free seams) now have to say so.

  One fixture-level consequence, recorded rather than papered over: the live economic-exit maturity floor is cost-aware (`resolveExitMaturityMs` scales it by the modeled round-trip cost) while the replay kernel carries no close-cost model. `bench/live-vs-replay-parity.test.ts` only agreed before because its shared fixture omitted the cost knobs entirely; that one scenario now pins them to zero with a comment naming the gap, which stays open for a follow-up rather than being silently widened into the harness.

  Deliberately out of scope: the narrow partial-input interfaces that mirror these fields (`LiveExecDeps`, the paper parity/ledger deps, the depeg and market-gate config sources, the doctor check inputs) keep their own optional fallbacks. They are a separate seam and are the next stage's baseline — 24 `??` sites remain on these twelve fields across them.

- 2abb160: Keep a pool cooldown's recorded reason when a second writer only ties its
  horizon.

  `computeCooldownForExit("low-yield", …)` returns the static `oorCooldownMs`
  whenever fee density is unavailable or the density feature is off — the same
  duration an OOR exit arms. Two positions exiting one pool in one cycle produce
  identical horizons, and the tie handed the row to the second writer, rewriting
  an OOR-escalation cooldown's reason to `low-yield`. `reason` is the only record
  of why a pool is blocked, so that relabel erased the escalation history the
  merge exists to protect. A tie now keeps the persisted reason; a longer horizon
  still takes over.

- 4079fb3: Second dependency sweep after the toolchain bump: move `@meteora-ag/dlmm` to
  1.9.16 and the `packages/opencode-prism` plugin's `@opencode/plugin` pin to
  2.6.7. The DLMM SDK's own dependency graph is unchanged in that release apart
  from a wider `@solana/spl-token` range, and its Solana SDK pins (anchor 0.31.0,
  web3.js 1.x) still govern the adapter, so the root Solana pins stay put.

  The five remaining gaps to latest are upstream-bound, not preference:
  `@solana/web3.js` 3.x and `@coral-xyz/anchor` 0.32.x because 1.9.16 still
  requires 1.x and exact 0.31.0; `solid-js` 2.x because the latest
  `@opentui/solid` imports Solid 1.x export names and the `solid-js/store`
  subpath that 2.x removed; `oxlint` 1.99.0 because the latest `@effect/tsgo`
  supports 1.97/1.98 only; and the `cloudflare` workspace's vitest 5 because
  `@cloudflare/vitest-pool-workers` peers 4.1.

- 7502739: Make the doctor read the engine's effective min ticket instead of recomputing it.

  `engine/config-conflicts.ts` re-derived `max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT)` locally while `engine/entry-sizing.ts` owns that definition for the execution tail. The two formulas agree today, so the doctor could only become wrong later — and when it did it would advise an operator to change a knob the engine no longer reads. The module now calls `effectiveEntryMinTicketUsd` and keeps the individual terms purely to attribute which knob is binding in the operator-facing message.

  A grid test pins the doctor's value against the engine's across floor × min × pct × equity (including 0, negative, NaN and fractional inputs), and a source pin fails if a local re-derivation reappears.

- 9de1212: Finish the promise-boundary migration: no `Effect.promise` remains anywhere in the engine or the CLI. `Effect.promise` types its error as `never`, so a rejection becomes a fiber defect that no `Effect.catch` can see, and a defect reaching the top of the scan cycle ends the engine process (`flushAndExit(1)`) instead of failing one pool — the same `unhandledRejection` handler also turns a defect inside a detached fiber into a process exit.

  The ten remaining seam declarations `Effect<_, never>` over a promise boundary were the secondary-source and venue readers (`GeckoTerminal`, `DexScreener`, `Orca`, `Raydium`, `DLMM Pro` pool/batch stats). They documented "never throws" while nothing enforced it; one removed inner catch would have exited the daemon. All of them, plus the pool-OHLCV and TA reads, the Jupiter quote-error detail, the Jupiter V2 shadow probe, the Blizz copy-signal overlay, the version-policy fetch, the token-risk prefetch, the HTTP read-only endpoints, and the fallen-angel discovery pass, now cross a single `failOpenPromise` seam: the rejection lands on the typed channel as a `PromiseSeamError`, the documented fail-open value is returned, and the seam warns with its own label.

  Behaviour change is limited to paths that previously could not happen at all: a rejecting seam now degrades to the value its contract already promised (empty stats, no candidates, no boost, stored policy) instead of exiting the process. The detached Jupiter V2 shadow probe also gets its own (previously unreachable) cause handler, so an advisory shadow comparison can no longer end a live run.

  `bench/effect-promise-boundary.test.ts` now bans the constructor outright across every engine and CLI source (comment-only lines excluded, with negative controls), and pins `failOpenPromise` in three directions: the fail-open value on rejection, pass-through on success, and a synchronous throw in the thunk — the case `Effect.promise` turned into a defect.

- 6011c96: Report promise-seam rejections through the typed error channel in the scan cycle. `Effect.promise` types its error as `never`, so a rejection became a fiber defect that `Effect.catch` cannot observe: three fail-open handlers (`holder-cluster` screen, SystemOne shadow/batch consult) could never run, and a defect escaping a per-cycle seam ends the engine process through `run-engine.ts`'s top-level cause handler. The affected seams now use `Effect.tryPromise` — behind one `consultTokenRisksFailOpen` helper for the ENTER-gate token-risk consults — so a failed consult yields "no signal" and the cycle continues, and the fallen-angel discovery lane keeps its previous candidate set instead of dying. "Fall back to no signal" for the holder-cluster screen and the runner/token-risk gates is unchanged intent, now actually reachable.

  Also marks the cycle-teardown telemetry block non-fatal (a failure there replaced the cycle's own result) and gives the independent hot-path reads (token metadata, reserve balances, mint authorities, wallet composition) explicit `Effect.all` concurrency, per the repo's `Effect.all` rule.

- 2abb160: Keep forced single-sided dip bands one empty bin clear of the active bin.

  `entry-range-guard` refuses to broadcast a forced single-sided band with no
  empty-bin margin from the active bin (`active - upper - 1 >= 1`), but the TP
  re-arm planner, the TA limit proxy and the runner half-width clamp all reached
  `active - 1` — legal by the letter ("wholly below market"), zero empty bins in
  practice. Live entries on those lanes were therefore planned and then rejected
  by the guard at dispatch (paper lanes skip the guard, which is why simulation
  looked healthy), and a modeled dip shallower than the band could carry made it
  unconditional on coarse (`binStep > 25`) pools.

  `MIN_ENTRY_EMPTY_BIN_MARGIN` plus `minDipOffsetBins` / `fitsBelowMarketBand`
  now live in `entry-range-guard.ts` and every dip-band planner clamps against
  them, so the planner and the guard cannot drift again. A runner dip too shallow
  to hold any band with the margin now fails closed with a `[runner-band]` reason
  instead of planning a band the guard refuses.

- 0aae12f: Give the fee/IL EXIT one definition and put the launch lane back behind it.

  The 0.5 fee/IL exit floor was written three times — the replay lane, the live lane and the launch lifecycle — and the launch copy had silently dropped the bin-utilization veto the other two carry. With the bin reserves unknown the IL concentration multiplier falls back to its 1x minimum, which inflates the ratio, so the launch lane could fire a capital-protection exit on a number the engine considers untrustworthy (and, symmetrically, could not be read as removable). Nothing about the launch posture justified the divergence: a launch position is mature by construction (its timebox owns the downside), but an untrustworthy ratio must not vote on any lane.

  The rule now lives in `engine/fee-il-exit.ts` as one predicate — measured (Data API) fees, maturity, known bin utilization, ratio strictly below the floor. All three lanes call it, and all three gates are inputs of the Lean kernel it mirrors rather than a TS guard bolted beside it: `fee_exit_fires` takes `(known, mature, bin_known, ratio)` so the bin-utilization veto is part of the proven predicate (the TypeScript function mirrors the kernel and is pinned to it by the parity sweep; the engine does not execute the kernel), with laws `fee_exit_requires_bin_known` and `fee_exit_launch_lane_requires_bin_known` stating it and a proof-carrying control (`bin_veto_is_the_only_difference`) showing a veto-less twin differs from the spec exactly on unknown bins. The parity vectors now compare the kernel against this predicate itself, not against a private mirror. Only provenance stays TypeScript-side: whether the ratio was measured, and the null-ratio path the Nat-typed kernel cannot take. A grid test pins that the replay and launch lanes return exactly the predicate's verdict across measured x bins-known x ratio, and a source scan fails if a private floor comparison reappears anywhere under engine/ or cli/, naming the three files it protects.

  Behaviour change to note: a launch position whose bin reserves are unknown no longer fires the fee/IL exit; the timebox, volume-decay and drawdown rules are unchanged and still vote.

- a0f77b2: Remove the dead toxic-gap default-constants export and its stale unused-exports baseline row, which the newly merged knip gate flags as the last unreferenced export on `main`.
- 76ba2ca: Fix Jupiter swap simulation verification for real RPC parsed inner instructions: map System `createAccount`'s `newAccount` field, and accept Token/Token-2022 `getAccountDataSize` and `initializeImmutableOwner` ATA-setup instructions. Settlement and fee-accumulation swaps no longer fail closed on legitimate Jupiter ATA creation, stranding wallet tokens.
- e55e470: Formalize the money-path invariants that changed this month in Lean 4 and in
  Everystate TLA+, with a negative control for each.

  - **Below-market entry-band margin contract.** New kernels
    (min_dip_offset_bins, fits_below_market_band, guard_below_market_bins,
    guard_accepts_below_market_band, clamp_dip_offset_to_guard) and laws prove
    that the band-fits predicate and the entry-range guard's own slippage budget
    are the same predicate, and that a planner clamped to the shared floor can
    never emit a band the guard rejects — for every raw offset and every half
    width. Proof-carrying controls show the unmargined floor (the shape the
    live-only break shipped) is rejected for every width. Differential parity
    vectors pin the kernels against the TypeScript guard.
  - **Cooldown merge determinism.** New CooldownMergeTie spec: two positions
    exiting one pool in one cycle merge the persisted row by max horizon and max
    OOR count, and a horizon tie keeps the reason already persisted, so a
    same-duration second exit cannot relabel an active OOR cooldown. Controls
    fail exactly TieKeepsPersistedReason and HorizonIsMax. The reason choice is
    also kernelized (cooldown_merge_keeps_existing_reason) with a law tying it
    to the horizon winner.
  - **Settlement sale-impact prefix split.** New SettlementPrefixProbe spec: the
    half/quarter/eighth probes spend at most three extra quotes after the
    full-size quote, a breaching-but-quotable eighth dust floor still sells
    rather than stranding the remainder, and a partial prefix is strictly
    smaller than the full amount. Controls fail exactly NeverStrands and
    ProbeBudget. Kernel laws prove the three-quote budget and that the resolver
    never strands a quotable remainder.
  - **Pool-score integer penalty tiers.** Laws closing the worst-tier-wins
    structure around the existing pool_score_penalty_bps / pool_score_final
    twins: the final score is monotone in both the weighted score and the
    penalty tier, and can never exceed the raw weighted score or the ceiling.

  Skills verify-cooldown-breaker and verify-settlement-composition are extended
  and a new verify-entry-band-margin skill is added.

- 095bbac: Dependency freshness sweep: bump the `@oxlint/plugins` anti-slop bundle base to
  1.99.0 (bundles rebuilt) and `oxfmt` to 0.84.0, and move the separate
  `cloudflare` workspace (hono 5.0.5, wrangler 4.176.2, TypeScript 7.1.2) and
  `packages/opencode-prism` (`@opencode/plugin` 2.6.6) to their latest releases.
  The Solana SDK (`@solana/web3.js` 1.99.0, `@coral-xyz/anchor` 0.31.0) and
  `solid-js` 1.9 stay pinned to the versions `@meteora-ag/dlmm` and
  `@opentui/solid` require, and the Effect toolchain stays on the single 4.2.1
  release.
- f994c33: fix(risk): refuse a second ENTER on an already-held pool by default

  The per-pool position cap now defaults to 1 instead of 2, so the global slot count
  means distinct pools. A cap-3-vs-6-vs-10 paper A/B showed that raising the slot count
  added duplicate positions on pools already held rather than new pools: 3 distinct pools
  at cap 3 against 4 at cap 10 for 2.7x the capital, with the second tranche of capital
  earning 21% of the first tranche's fee rate and the third earning nothing.

  The refusal is audited as pool-held inside the allocation-gate census and names the pool
  plus the position ids already held. It is an ENTER admission policy only: REBALANCE,
  launch and runner scale-in, idle-redeploy of a new position, and positionless pools are
  unaffected, and the multi-position machinery stays reachable by raising the knob to 2 —
  which the ladder tight-and-wide legs need.

- 7cd2736: Delete 589 baselined dead exports (surplus `export` keywords, unreferenced declarations, and test-only helpers) so the unused-export ledger shrinks from 965 entries (467 values + 498 types) to 376 (304 + 72). No runtime behavior changes: symbols used only within their own module lost the `export` keyword, declarations with no reference anywhere were removed with their now-orphaned helpers, and symbols reachable solely from a dedicated test were removed with that test. Lean-parity anchors, `*ForTest` cache/reset hooks and live internals that are directly unit-tested stay in the ledger.
- a62c3c3: Teach the replay kernel the close-cost model so the economic-exit maturity gate compares with live.

  The live economic-EXIT maturity floor is cost-aware: the age an economic exit must wait for is derived from one modeled round trip at the configured close costs against this position's own realized fee rate. The replay kernel took the verdict as a caller-supplied boolean instead, and the only driver that modelled costs restated the whole composition locally — so a replay caller without a cost model said "mature" with no cost basis, and live and replay disagreed on the fee/IL exit.

  One composition now lives in `engine/hold-policy.ts` (`economicExitMatureAt` / `economicExitRoundTripCostUsd`), and both sides call it:

  - live's `economicExitMature` is a thin adapter over it (its config knobs are required, so the round trip is always priced);
  - the replay kernel accepts `closeCosts` plus the position age and computes the same gate from the position's accrued fees. A driver with no cost model keeps supplying `yieldMature` — an explicit caller verdict, not a second policy;
  - the backtest driver passes its cost knobs to the kernel and its local `buildYieldMature` copy is deleted, so the formula exists once.

  The live-vs-replay parity scenario that used to pin its cost knobs to zero now runs the production close costs on both sides and still reaches the same `[fee-il]` EXIT, and a new test set pins the maturity behaviour: an immature position holds even when the caller asserted mature, a position whose fees cover the round trip exits, and the caller's verdict still governs when no cost model is supplied.

- bc3440c: Report: add an `avgEntryOverheadUsd` column to the range-width and ticket-size cohort blocks, so the per-bucket fixed-cost drag that issue #590 is calibrating is visible in `prism report` instead of only in the raw ledger. The average is taken over closes that recorded a measured overhead; a bucket with none reports null rather than a fabricated zero. Purely additive to the JSON envelope and the text report.
- c786cea: Record every fresh fee-APR print in the runner confirmation ring, and make the
  ring's append step a pure, testable contract.

  `recordRunnerAprObservation` both decided whether a print was new and wrote the
  newest-first ring inline. Its dedupe keys on the print's own `observedAtMs` —
  which a fresh detail fetch does not publish (it sends null and the ring stamps
  the cycle clock instead). After a restart whose corrected clock sits at or
  behind the persisted head, a fresh print was therefore refused as a duplicate:
  the head kept its old observation and the new one was never persisted, so a
  boundary-crossing print could leave the streak count reading 1 where the real
  history says 0. `appendRunnerAprObservation` now owns that step: a print with an
  identity is deduped against the recorded identities (the same universe print
  served twice is still refused), and a print without one is a distinct
  observation that is always recorded. A fresh print whose clock reading sits at
  or behind the persisted head means the clock moved BACKWARDS, so the real time
  since those prints is unmeasurable: the ring restarts from the fresh print
  (streak 1, with a warning) instead of stamping it past the head, which would
  turn an unknown gap into a one-millisecond one and let a single print satisfy
  the confirmation window on top of a stale history.

- b93bf83: Static analysis: route every engine log line through the logger and ban the two
  escape hatches that let the gap reopen.

  34 engine modules and 161 call sites wrote to the console directly, so their
  lines reached stdout with no level, no component tag, no secret redaction and no
  JSONL audit-trail row. All of them now emit through `createLogger(component)`
  (`logger` from `cycle-support` inside the cycle modules), so a cycle's warn/error
  output lands in `logs/engine.log` and the audit trail with the component that
  produced it. Message text and payloads are unchanged. Three exemptions keep the
  console deliberately: the logger's own stdout sink, the module that patches
  `console.warn` to drop a noisy SDK warning, and the direct-execution guard that
  runs before any logging exists.

  The logger's echo is now level-faithful — info lines emit on `console.info`
  instead of `console.log`, so an info line is distinguishable from a debug line on
  stdout, and cycle-observing harnesses keep matching the line they always watched.
  The scan-cycle-complete marker is matched as a suffix of the formatted line,
  since the logger prefixes its echo, through one shared test helper.

  Two new Oxlint rules keep both closures closed: `anti-slop/no-explicit-any`
  rejects the `any` type keyword wherever a value's contract belongs, and
  `anti-slop/no-console` (scoped to `engine/**` by an override, CLI output is
  user-facing stdout by design) rejects direct console use. Each ships with
  RuleTester cases in the existing Node-only lint-rule suite and with CLI negative
  controls in the plugin-bundle test, so a rule that stops reporting fails the gate
  instead of passing silently.

  The 14 `any` annotations that remained were all in test helpers; each is replaced
  by a real type, a JSON-value contract, a properly generic Effect layer helper, or
  a single SAFETY-justified assertion at the fixture boundary.

- 477ec53: Stop a provider switch from reading as a real TVL move.

  `statsSource: "geckoterminal"` is a trust class shared by two producers that measure TVL differently: DexScreener's `liquidity.usd` and GeckoTerminal's `reserve_in_usd`. A cycle where DexScreener answered, followed by one where it failed and GeckoTerminal answered, produced two snapshots tagged identically but measured differently — and TVL velocity banked the measurement gap as a real liquidity move into the capital-protection EXIT (floor 30%) and the depeg/drain detector, contradicting the compatibility helper's own docstring. It could force a spurious EXIT but never an ENTER, so it was bounded; it was still wrong.

  The producer is now carried beside the tag: `StatsProvider` on `PoolState` and `PoolSnapshot`, stamped by each secondary enrich path (`enrichPoolFromDexscreener` / `enrichPoolFromGecko`), persisted in a new nullable `pool_snapshots.stats_provider` column (schema v53) and read back through the full and light projections. `hasCompatibleMeasuredStatsSource` takes both observations and requires the producer to agree as well as the tag, so a fail-through between the two secondary providers computes zero velocity instead of a fake move. Rows captured before v53 record no producer, and a comparison where BOTH sides are unrecorded keeps the previous tag-only behaviour — replay of existing history is unchanged, and an unknown producer is never guessed.

  This is the minimal fix, not the tagged-union refactor: the tag keeps its meaning for every gate, only comparability gains the producer dimension.

- 2722989: Keep `TpRearmPlan` module-private. The dead-export purge (#764) regenerated the ledger shrink-only, and this row — seeded because the interface had no production importer outside its own module — was dropped when the regeneration ran, leaving one unledgered dead type behind. Making the interface private restores the type-side ledger to exactly the entries it had before the purge: no export loses an importer, and no behavior changes.
- 2232023: bench: add `bench:public`, a re-runnable public-data benchmark that compares captured paper fees against the pool's own published fee APR, cross-checks 24h volume and TVL across Meteora, GeckoTerminal and DexScreener, and joins DefiLlama yields on the token-mint pair plus binStep. Measurement only — it reads the paper database and calls public APIs, and no engine behaviour changes.

## 0.17.1

### Patch Changes

- 9725011: Batch per-cycle diagnostic persistence (audit rows + pool snapshots) into one SQLite transaction during the pool-decision loop; fails open on flush error and leaves execution-critical position/event/settlement writes immediate.
- 13506b7: BR 29: read live position marks from two minimal slices (1,192 B shares + 8 B range tail) in one JSON-RPC batch instead of the 7,920 B full-position slice, cutting per-mark wire bytes by ~75% with the same validation and SDK fallback. Owner validation is preserved on the batched slice path.
- 8f7571e: BR 30: prefetch all tracked live-position leg mints in one batched Jupiter Price v3 request at the top of the pool loop, so per-position mark reads hit the price cache instead of issuing one 2-mint request (and one 2.5 s Jupiter pacer slot) per position.
- 8975b53: Reduce CLI/backtest cold-start import cost by validating Solana public keys with `bs58` instead of importing `@solana/web3.js` in config, DB-config, revenue-config and profile paths; add a cold-start probe to `bun run perf`.
- c9437f5: Bundle the remaining runtime dependencies and subpath imports (`@coral-xyz/anchor`, MCP SDK, `zod`, OpenTUI subpaths) into release CLI/engine bundles, and fail bundle builds on any unresolved bare import so installed CLI commands like `status` and `report` cannot crash on missing `node_modules`. Also flush `prism audit-pnl --json` output before exit so large audit reports are not truncated at the 64 KiB pipe buffer.
- 14d5090: Never degrade wallet valuation to native SOL only when SPL token enumeration fails: propagate the read failure so the cycle reuses its last measured balance, block new live entries, and skip daily-drawdown evaluation when this cycle's wallet valuation is unmeasured. Treat RPC providers that exclude token-account secondary indexes as capability failures so reads rotate to the next endpoint instead of fabricating a portfolio collapse and safety pause.

## 0.17.0

### Minor Changes

- a6e2e9a: Add an opt-in, advisory, fail-open Blizz wallet-quality overlay for the copy-signal consumer: a known `do_not_copy` verdict removes an allowlisted wallet from the bounded ≤0.05 boost only, with every other verdict and every fetch failure keeping the legacy boost. Includes the env-only Blizz config keys, a read-only `prism blizz assess` CLI, TLA+/Lean formal coverage, and deterministic tear simulation. Local EXIT, sizing, and the v2 cap clamp are unaffected.

### Patch Changes

- a150622: Refactor Helius asset caching to construct `Effect.cachedInvalidateWithTTL` inside the Effect service instead of calling `Effect.runSync` from `prices-and-metadata.ts`; behavior unchanged.
- fc9fb9b: Fix `CircuitBreaker` half-open trial ownership so stale pre-open executions finishing with non-retriable errors can no longer clear the active half-open trial flag and allow concurrent half-open probes (#738).

## 0.16.0

### Minor Changes

- 50ad548: Add ticket-size cohorts (`ticketSizeCohorts`) to `prism report` (`--json` + text): `<$15`, `$15-25`, `$25-40`, `$40-60`, and `$60+` deposit buckets over closed trades with net realized PnL, claimed fees, IL-adjusted PnL, win rate, profit factor, median hold, and unknown-deposit coverage.

## 0.15.0

### Minor Changes

- 0216fd6: Add a Revert-style range-width cohort diagnostic to `prism report` (`rangeCohorts` in JSON plus a text section): micro (<5%), narrow (5-20%), wide (20-50%), and ultra-wide (50%+) buckets over closed trades with net realized PnL, claimed fees, IL-adjusted PnL, win rate, profit factor, and median hold, plus explicit unknown-range coverage.

## 0.14.1

### Patch Changes

- 79e0511: Chunk bins-around prefetch JSON-RPC batches to four slices so free-tier RPC providers no longer return 429 and open the circuit breaker during a scan cycle.

## 0.14.0

### Minor Changes

- db32ab5: feat(launch): add the stale out-of-range no-fee launch EXIT (`LAUNCH_STALE_EXIT_MINUTES`, default 20, 0 disables) — a held launch position continuously out of range past the threshold with fresh datapi-measured 1h fees at or below the $0.01 dust floor exits via `[launch-stale-no-fee]`; unmeasured/non-datapi/stale-state fees, in-range positions, within-grace durations and healthy fees fail closed, and existing launch exit rules retain priority. Adds TLA+ (`LaunchStaleNoFee.tla`), Lean kernel/laws + parity, and E2E/boundary coverage.

## 0.13.2

### Patch Changes

- e207a6f: fix(close): make manual `prism close` reconcile-safe and record the full exit ledger. The manual close path booked realized PnL on the position row but skipped the EXIT event, so `audit-pnl` classified the row as `unpriced` (no trusted withdrawal) and excluded it from trusted totals, and forensics/report analytics lost the withdrawal/modeled-cost provenance. The CLI now appends the same EXIT event (withdrawal USD/SOL, modeled costs, overhead, tx signatures, pricing provenance, and reason) as the autonomous exit path, and credits swept exit fees/rewards into the position cumulatives plus `fee_claims` and CLAIM events (`exit_sweep` / `exit_sweep_reward`). Closing is now single-shot: `closePosition` refuses to overwrite an already-closed row, and chain-absent reconciliation skips rows that are already closed, so a running daemon cycle cannot replace a manual close's booked realized PnL with NULL.

## 0.13.1

### Patch Changes

- 1b54577: feat(diagnostics): calibrate LP score v2 against Fabriq snapshots and add manual snapshot comparison

  `engine/lp-score.ts` moves to `prism-lp-diagnostic-v2` (still `official: false`, diagnostic only) with partial-credit curves calibrated to the 2026-12-21 manual Fabriq snapshot: positive gross-profit profit/capital inputs (capital over time-weighted average capital at work, fallback total deposits when open timestamps are absent), retained-fees fee efficiency, concave consistency (`raw^0.45`), and snapshot-anchored 3.5% loss-control decay. Coverage/evidence expose the $100 / 1 SOL qualifying-profit target as diagnostic evidence without gating status. Active positions stay out of the default closed-only score but are summarized in `activeScope` (USD+SOL) and can be explicitly included with `prism report --lp-include-open` (`scope: "closed-plus-open-diagnostic"`). `policyCoverage` reports Fabriq quality-policy exclusions as honestly unavailable locally (null counters, `estimated: false`) and distinct from local ledger coverage. `engine/lp-score-calibration.ts` parses manual JSON/CSV Fabriq snapshot fixtures locally (no network, paywall, or wallet addresses) with Effect Schema validation; `prism report --fabriq-snapshot <path>` attaches `snapshotComparisons` (deltas, period overlap, coverage/active comparison, notes) to the report envelope, whose contract gains additive optional fields. No trading, risk-gate, sizing, or System One changes; fixtures and invariant tests live in `bench/lp-score-calibration.test.ts`, docs in `docs/lp-score-diagnostic.md`.

## 0.13.0

### Minor Changes

- 43ea79d: Productized chain-evidence ledger cleanup for all users. Non-economic closed rows (synthetic `tx_history_backfill` rows, empty reaps, zero-basis rows) are now classified once (`engine/ledger-classification.ts`) and quarantined consistently: kept in the ledger/audit trail, excluded from closed-trade performance, LP-score, lane/fee metrics, rule attribution and hold buckets, with explicit counts/reasons/provenance on `prism audit-pnl`, `prism report`, `prism forensics` and `prism audit-ledger` (additive JSON only). New `prism ledger-repair` command previews/applies reconstruction of missing USD+SOL realized PnL on unpriced/legacy rows from on-chain evidence (keyless standard-RPC `getTransaction` pre/post balances primary, Helius enhanced optional fallback) priced at event time (Pyth historical for SOL/USDC/USDT — now attempted unauthenticated when no key is set — plus GeckoTerminal pool OHLCV, fail-closed otherwise), preserving the both-legs-or-NULL like-measured identity; apply is transactional, backup-first (`VACUUM INTO`), and idempotent, and anything unmeasurable stays NULL with a reason. The Meteora Data API gross-history block now reports whether a fetch was attempted (`fetched`/`reason`) and remains clearly read-only gross LP PnL, never net realized. No risk, gate, exit, or settlement behavior changes.

### Patch Changes

- 9534384: fix(accounting): persist event-time per-flow SOL valuation on claims, rewards, and exits

  Migration v52 adds nullable per-flow SOL columns: `positions.cumulative_fees_claimed_sol` / `cumulative_rewards_claimed_sol`, `position_events.value_sol` / `fees_sol` / `sol_price_usd`, and `fee_claims.net_fees_usd` / `sol_price_usd` / `net_fees_sol`. Fee claims, reward claims, exit sweep fees/rewards, paper accruals, and exit withdrawals are valued at the validated dynamic SOL price observed for each flow (never the static `SOL_PRICE_USD` fallback); when that price is unavailable the SOL fields stay NULL. `realized_pnl_sol` consumes exact prior fee/reward SOL components when present (component-wise, with the existing exit-price conversion kept as the explicit legacy fallback), and settlement actualization, the cycle PnL audit, and overhead repair derive with the same components. `engine/lp-score.ts` SOL `fees`/`rewards`/`liquidityPnl` consume exact per-flow SOL when present and keep the explicit entry-price fallback for legacy rows without zero-filling unknown SOL. Legacy rows are never backfilled; no strategy/risk defaults or report schemas change.

## 0.12.0

### Minor Changes

- 44e8794: Live SOL/stable/token pricing is now fully dynamic: the static `SOL_PRICE_USD` config fallback no longer prices any live path (SOL-funded budget reserves, gas-aware gates, slot-aware sizing reserve, scale-in reservations, gas top-ups, and rebalance-simulation rent all price at the validated live cycle SOL price and fail closed when it is unavailable), the adapter price chain no longer assumes $1 par for stablecoins (USDC/USDT/USDS price from live providers or resolve to 0), idle-capital valuation prices USDC dynamically, and entry-prep USDC receipts price at the dynamic USDC print (null when unavailable). `SOL_PRICE_USD` remains only as an explicit paper/offline fixture for walletless paper modeling. EXIT paths are unchanged and never blocked by a missing price; SOL-denominated realized PnL stays NULL when no dynamic price resolves.
- 73eb3b2: Add an opt-in normal-lane fast 1h-fee decay EXIT (`FEE_DECAY_EXIT_ENABLED`, default off): `[fee-decay]` fires when Data-API-measured 1h fees (`feeTvlRatio1h / 100 × tvlUsd`) fall below `FEE_DECAY_EXIT_PCT` of the per-position peak observed since entry. The peak is tracked in memory per position from the first post-entry observation (no historical lookahead), unmeasured/non-datapi data fails closed, a minimum age (`FEE_DECAY_EXIT_MIN_AGE_MS`, default 15m) plus positive-cent peak guard prevents zero-fee start-up churn, launch/hot-window lanes keep their own lifecycles, and `HOLD_BIAS_ENABLED` suppresses the exit for in-range non-underwater positions. The exit classifies as `low-yield` for cooldown/`MIN_REENTRY_COOLDOWN_MS` semantics and never blocks capital-protection exits. Adds replay (`ops/backtest` + shared kernel) parity, Lean kernels/laws + parity vectors, TLA+ `FeeDecayExit.tla` with fixed and per-defect negative-control configs, and tests.
- 89d8382: feat(pool-score): additive certified-data pool momentum score diagnostic (#709)

  Add a pure internal pool-level score (`engine/pool-score.ts`, Fabriq-style inputs, not an official Fabriq score) over four components — recent trading activity (volume windows/turnover + acceleration, tx/uniques only when caller-supplied), LP activity proxy (snapshot TVL trend net of price moves + bin utilization, unknown under 15m/insufficient history), LP fees (fees minus protocol fees per window where plumbed, stable min/harmonic across windows, anti-outlier vs the configured base+dynamic fee ceiling from #710), and log-scaled liquidity depth — with component/known/coverage flags, integer anti-wash/anti-thin penalty tiers, and unknown components renormalized out instead of fabricated. Modeled (non-Data-API) fees never score. The Data API gross/protocol fee USD windows already present in the universe payload are now carried on `DiscoveredPool` at zero extra RPC.

  `prism scan-diag` surfaces the score additively (per-pool `poolScore` in JSON, a human section, and a held > watchlist > score triage ordering with an exploration slot); `triagePoolCandidates` guarantees held/watchlist pools are never deferred. This is diagnostic only — no ENTER/EXIT gate, sizing, or System One authority changes, and no live-scan wiring pending forward-return calibration. Adds Lean penalty/final kernels + laws + parity vectors (scratch-break verified) and unit/E2E tests.

### Patch Changes

- bdfdb85: refactor(gates): audit candidate-gate rejections and stop stamping HOLD execution errors

  The measured ENTER candidate conditions (fee/IL > 1.5x minimum when measured, volumeAuth > 0.8, binUtilization > 0.4, TVL > 2x minimum) are now one pure verdict helper (`evaluateCandidateGates` in strategy-service.ts) returning `{passed, failures: [{leg, actual, required}]}` with the floors as named constants, shared by the live ENTER slot, idle-redeploy capture, and replay (`evaluate-pool.ts`) — replacing `passesMeasuredCandidateGates`. A failing live candidate now writes an explicit `[candidate-gate]` ENTER audit row naming every failing leg's actual/required values (consuming the slot like `[weighted-score]`) instead of silently falling through to the default HOLD, so gate forensics no longer bucket the largest rejection class as `other`. HOLD decisions return error-free from both the live and paper executors (HOLD executes nothing by design), so HOLD audit rows no longer carry a `No live/paper execution path for action: HOLD` error. ENTER/EXIT decisions are unchanged; the Lean `candidate_gates` kernel and parity vectors are untouched and remain green.

- d5598bb: fix(history): dynamic SOL/fee-rate/cost provenance instead of static assumptions

  Hold-bucket forensics now reports SOL expectancy beside USD expectancy, tallied from the stored event-time `realized_pnl_sol` (stamped at close from validated live SOL prices) instead of omitting SOL entirely; legacy/unpriced closes stay unknown in the SOL subset — never converted at a static or current price. The Pyth historical price book no longer caches transient null results forever (a later call retries) and bounds its cache. The modeled secondary/heuristic base-fee rate is resolved by one dynamic precedence (Data API `baseFeePct` → on-chain base fee → binStep model) with explicit provenance, replacing three duplicated `0.0025 + binStep/1e4` sites; modeled fees remain unmeasured for every gate. Paper entry-overhead rent valuation now tags whether its SOL price was provided or the static fixture default, paper parity no longer treats an unset SOL price as configured, and paper ENTER metadata records the source. No risk thresholds, report schemas (additive fields only), or live accounting identities change.

- f90db21: perf(strategy): memoize bin-stats scan per BinArray identity (#581)

  `computeBinStats` is memoized in a `WeakMap` keyed by the `BinArray` object, guarded by bins-array identity, bin count, `activeBinId`, and `reservesKnown`. `computeBinUtilization` now reuses the same single-pass scan instead of its own stocked-bin loop, so snapshot capture followed by `computeMetrics` on the same fetched array scans the bins once per cycle, and repeated sweep scoring of one loaded history hits the memo. Behavior is identical: the stocked predicate is unchanged, and replacing the bins array, moving the active bin, or flipping `reservesKnown` recomputes. Adds seeded equivalence and invalidation-guard tests.

- f90db21: perf/audit: projected recent-audit read for the harness status surface (#580 residual)

  `getRecentAuditSummaries` now also selects the scalar decision fields the harness read model projects (`paperTrading`, `error`, `ruleIdsJson`, `positionId`), and `readCycleState` prefers it over the full `getRecentAudit` (`SELECT *`) read, falling back to the full read only for partial `DbApi` doubles without the projected method. Status/MCP/HTTP recent-decision output is unchanged; the per-status metrics/risk JSON fetch is gone. Adds DB-level assertions for the new fields and a harness CLI check that `paperTrading`/`ruleIds` survive the projected path.

## 0.11.4

### Patch Changes

- f7847ea: fix(strategy): respect configured base+dynamic fee rates in volume-authenticity band

  `checkVolumeAuthenticity` previously applied a hardcoded 2% fee/volume upper band to measured Data API fees, which penalized legitimate high-fee pools (binStep-100 base fee 2% plus dynamic fee) by 0.2 down to exactly 0.80 and silently failed the strict `volumeAuth > 0.8` ENTER candidate gate (e.g. SOLC/SOL with fee/IL 15.16). The measured fee-rate band is now basis-point quantized and its ceiling is `max(2%, baseFeeRate + dynamicFeePct + 1pp headroom)` when the pool carries fee metadata, falling back to 2% otherwise; true outliers still take the penalty. Adds TS/Rust tests, Lean kernels + laws + parity vectors for the band/ceiling, and updates the AGENTS provenance note.

## 0.11.3

### Patch Changes

- 1108f87: Fix `overheadNullRate` guardrail false positives: exclude zero/unknown-deposit `tx_history_backfill` rows and ENTER rows recorded with `fillVerified: false` (unverified zero-fill phantom positions) from the live overhead cohort. Funded verified closes with missing overhead still count toward the 5% alarm.

## 0.11.2

### Patch Changes

- 40482de: Allow `audit-pnl --apply-overhead-repair` to recover pool token mints from an unambiguous `pool_snapshots` pair when legacy position rows have NULL `token_x_mint`/`token_y_mint`. Conflicting or missing snapshot mints still fail closed (no fabricated overhead), and SOL-leg deposit handling remains fail-closed.
- fabf5a9: Add an additive `economicAccounting` block to `prism report`: reports closed-trade net realized PnL alongside synthetic settlement recovery (`rollback:` / `orphan:` confirmed jobs, recovered proceeds, and unbooked `execution_cost_usd` swap spread) with explicit provenance and an `economicNetIncludingSettlementSpreadUsd` adjusted-net field. Closed-trade performance cohorts and the Fabriq/LP-score diagnostic are unchanged.

## 0.11.1

### Patch Changes

- 2540f7b: Fix dead auto-compound when a position is at its per-pool allocation cap: `claimPositionFees` previously skipped the swap-fee claim entirely when compound headroom was ≤ 0 (`[compound-wait]`, live evidence: 1 COMPOUND event / 67 exit-sweep claims in 7 days). It now claims normally and converts the claimed fees to SOL via `accumulate-sol` instead of leaving them pending/idle until exit. OOR/stale-mark/below-threshold compound prechecks still defer claims as before.
- 03f649c: Add per-mint quote-failure backoff for live ENTERs: when `prepareEntryTokens` fails with `SWAP_QUOTE_FAILED`, the non-major pool mint(s) now enter the same exponential backoff as the pool address, so sibling pools sharing an unquotable token stop retrying the doomed swap every cycle (live 7d: 86 approved ENTERs failed execution, ~55 `SWAP_QUOTE_FAILED` across a handful of repeated mints). The normal ENTER gate and idle-redeploy pass both honor the mint backoff; a successful ENTER clears it. Native SOL and allowlisted stablecoins are never mint-backed-off.
- e641ea3: `prism forensics` now reports synthetic settlement recovery (`rollback:` failed-ENTRY rollbacks and `orphan:` stranded-token sweeps): confirmed job proceeds and swap spread (`execution_cost_usd`) plus rollback operation failure/retry counts, surfaced as a human section and additive JSON `syntheticSettlements` field so unbooked failed-entry recovery costs are visible without changing realized-PnL accounting.
- 1bea23c: Add trailing 7d/30d windows to the `prism report` LP-score diagnostic (`lpScore.windows.trailing7d` / `trailing30d`, each with SOL + USD results and coverage) and render them in the human report section for regime comparison alongside the month-to-date score.
- 9864435: Reconstruct missing live entry overhead from chain evidence (`prism audit-pnl --apply-overhead-repair`), guard recent overhead-null rates above 5%, persist adapter-overhead/exit-SOL-price provenance on ENTER/EXIT events, and keep zero-basis / rent-unaccounted rows out of report performance cohorts while surfacing rent-unaccounted counts in the LP-score coverage line.
- 2420d78: Fail closed in `audit-pnl --apply-overhead-repair` when a SOL-leg position has no recorded SOL deposit USD amount: previously the SOL deposit leg defaulted to 0, so the confirmed entry transaction's full native SOL spend (including the deposit) could be misclassified as entry overhead.
- 3a5cec6: Extend `prism audit-pnl` with SOL dual-PnL parity and settlement-actualization provenance checks: a stored `realized_pnl_sol` that disagrees with the entry/exit SOL prices, or a realized USD/SOL figure that disagrees with the EXIT event's `settlementActualized` provenance, is now reported as ledger drift.
- 3eec4f1: Allow a once-finalized confirmed settlement group to re-finalize when its direct leg was unpriced and persisted direct-leg atomics can now be repriced (e.g. a live SOL price/price source recovered). Previously `settlementGroupReady` rejected any group whose jobs all carried `finalized_at`, making the unpriced/null booking permanent and leaving booked spot realized unactualized. The revisit path only fires when `repriceDirectLegFromAtomics` returns a newly priced direct leg, so ordinary finalized groups (and legacy overhead-unknown rows) are not rewritten or duplicated.

## 0.11.0

### Minor Changes

- 428b0f7: Make strategy changes and Prism upgrades legible across the portfolio lifecycle:

  - `prism config history [--json]` journals every strategy/config change in the existing metadata table (timestamp, source, Prism version, config-version marker, redacted key diffs) and distinguishes applied changes from CLI changes pending engine restart/hot-reload.
  - `prism report` / MCP `prism_report` gain an additive `strategyTimeline` block that attributes closed trades by ENTRY time to the applied config epoch, with per-epoch PnL/win-rate/fee performance and Prism/config versions; `prism status` diagnostics surface `config-version-drift` and `config-change-pending-restart`.
  - Engine startup records baselines, detects manual config edits and Prism version upgrades, and marks CLI-recorded pending changes as applied; `prism config set|unset|profile|migrate` record their own events.
  - Config-version visibility: startup warns on outdated/newer config markers and unknown `config.toml` keys (with typo suggestions), `prism doctor` adds a `config-version` check, `prism config show` surfaces version state, and `prism update` prints/returns a non-destructive config-migration advisory (never rewrites or auto-migrates).
  - `prism config profile` stamps installed `config.toml` files with the current `# prism-config-version: 2` marker.
  - GitHub feedback diagnostics gain a sanitized `configHealth` block (detected vs expected config version, migration/legacy state, unknown config.toml key names — never values) so maintainers can distinguish regression from config drift.

### Patch Changes

- ca7c917: Perf: add a projected `getRecentAuditSummaries` DB read and use it in the per-cycle `refreshAgentState` snapshot (and perf-bench) so the agent-state/status refresh selects only the scalar decision fields instead of parsing every row's metrics/risk/rule JSON. Full `getRecentAudit`/`getRecentDecisions` behavior and all status/MCP/HTTP output stay unchanged; partial test doubles fall back to the full read path.
- e18c4af: Keep a previously booked `realized_pnl_sol` when settlement finalization or actualization runs without a live SOL price (`realizedPnlSol: null`): both UPDATE branches now use `COALESCE(?, realized_pnl_sol)`. Previously a missing cycle SOL price wiped a valid exit-time SOL figure to NULL on re-finalization/actualization; measured non-null SOL figures still replace the old value. Regression test added.
- 1c00084: Fix the live EXIT execution-failure token breaker (`armTokenFailureBlock`): it now blocks only the non-major legs (like the rug-block path), never native SOL or allowlisted stablecoins. A single failed exit on an X/SOL pool previously wrote `token_block:<SOL>` and rejected every SOL-paired ENTER market-wide for the block window (observed: 220 ENTER rejects in 7 days citing the SOL mint). Unit coverage added for SOL/stablecoin/ordinary-leg combinations.

## 0.10.0

### Minor Changes

- b961893: Add a Fabriq-aligned internal LP score diagnostic to `prism report`: month-to-date UTC closed-position scoring in SOL and USD with the documented five dimensions/weights (profit earned 30 / capital efficiency 20 / fee efficiency 20 / consistency 15 / loss control 15), fee breakdown, retained-fee and profit-source metrics, coverage exclusions, and win-rate/consistency/loss-control evidence. Clearly marked as an internal heuristic (Fabriq's exact curves are not public), additive to the frozen report JSON contract, and read-only with no execution or risk-gate changes.
- 0962298: Add a pure, diagnostic-only capital deployment planner: `prism status` now reports the binding per-ticket cap, structural max deployed at full slots, idle capital under caps, and TVL required for the configured max ticket; `prism doctor` gains a `capital-deployment` check for structural under-deployment and the ticket-band/TVL mismatch. Also corrects stale profile comments about the entry-size TVL fraction and the dual-axis market-scan fetch. No sizing defaults, risk gates, or execution behavior change.
- 65f9a4d: Public-repo hygiene: ship exactly one bundled profile (`profiles/default.toml`, a conservative paper baseline at code defaults) and remove the tuned/research profiles and internal research/strategy docs from the public tree (preserved locally by the operator). User-owned profiles now have a clean local path contract: `prism config profile` accepts absolute, relative, or `~/…` paths to a regular `.toml` file anywhere on disk, refuses directories/unreadable files, malformed TOML, and non-`.toml` extensions with named errors instead of crashing or misreporting "not found", and refuses paper-only lane keys (`SOL_BID_RESEARCH_ENABLED` / `SUPPORT_RANGE_ENABLED` / `HEDGE_SHADOW_ENABLED`) on a live box by value regardless of filename. `bun run docs:audit` now also fails if anything other than the single default profile is committed under `profiles/`. No config defaults, risk gates, or execution behavior change.

### Patch Changes

- 5207dbb: Wire the vendored anti-slop Oxlint rule tests into CI: the 16 `*.test.ts` files under `tools/oxlint/anti-slop/` (17 `RuleTester.run` cases) previously ran nowhere — they error under Bun, so they sat outside the vitest suite with no other gate. A new Node-based runner (`tools/oxlint/anti-slop/run-rule-tests.mjs`, exposed as `bun run test:lint-rules`) discovers and executes each file in its own Node >= 22 process, and the CI lint job now pins Node 26 and runs it, so a rule regression fails CI instead of silently drifting. `scripts/verify.sh` runs the same step locally.
- 6ef9d16: Harden risk, settlement, token-safety, copy-signal, paper-accounting, entry-geometry, and tx-history paths from the clawpatch audit: gate fresh-capital REBALANCE top-ups under the rolling-PnL halt and portfolio drawdown, trust the deterministic original decision for proposal EXIT-downgrade/ENTER-promotion bans, validate rebalance bin bounds and defensive-downgrade confidence, fix proposal commit comparison, fail closed when settlement broadcast status is unavailable or persistence fails, defer orphan sweeps on unreadable job ledgers, honor chunk-remainder expiry/backoff, retain stale hard-risk caches across failed refreshes, reject malformed GoPlus result maps, retry blacklist loads after transient read errors, reject private Ed25519 key material in public-key slots, clamp future-skewed feed health age and reject non-GET `/health`, harden oversized `copy-feed` bodies, validate keystore secretKey arrays and EPERM process liveness, preserve paper fee fallback and cross-pool EXIT pool fields, clear SOL realized PnL on rent backfill, exclude fee-conversion failure events from CLAIM reconciliation, enforce idle-redeploy widened-size and forced-Y nearest-edge guards, fail closed on non-finite slot-sizing caps, price compiled priority fees against the largest compute-unit limit, reject missing order takers, redact `/health` errors, interleave inner instructions, parse i32 DLMM initialize ranges, dedupe claim signatures, fix macOS boot-id sysctl, and wire `buildLayer`/SIGHUP/stream-callback guards.
- c540dad: Address CodeRabbit review findings on the clawpatch audit hardening: recover a confirmed settlement parent when its chunk remainder child is already durable instead of terminalizing it at expiry, reject lock PIDs outside the signed 32-bit range, guard the rent backfill SOL-column clear on pre-v33 databases, keep unresolved fee conversions in PnL reconciliation activity counts, retain rpc-pool inner groups with non-integer parent indices, and strengthen the orphan-sweep deferral test with a job-creating control case.
- 8619d34: Thread layered config into the services that previously read `process.env` directly, so a parsed `AppConfig` value is never silently ignored: DexScreener/GeckoTerminal base URLs, Gecko OHLCV (cache now keyed by endpoint), adapter DefiLlama/DexScreener-token base URLs and the CoinGecko API key, Raydium/Orca DexScreener metadata bases, and the Prism Cloud trio (alerts, feedback, engine status) now consume `config.prismApiUrl` / `config.prismCredentialsFile` through shared `resolvePrismApiBaseUrl` / `resolvePrismCredentialsFile` helpers (config-first, process-env fallback only when the field is undefined). The CLI credential store resolves `PRISM_CREDENTIALS_FILE` per call instead of a module-init constant. Env-only classification is now single-sourced (`isEnvOnlyConfigKey` / `ENV_ONLY_KEYS` in `engine/config/fields.ts`: secrets, `*_URL` overrides, credentials/vec0 paths, account ids, and the module-only `PYTH_*` set), enforced at config.toml/profile/DB admission and by a new `docs:audit` check that every explicit env-only key is documented as env-only.
- 1e4fd19: Fix a cooldown horizon-shrink bug: when the existing pool-cooldown read fails transiently at an arm site (trailing-sum kill switch, consecutive-loss breaker, exit cooldown), the arm now defers and latches the fail-closed ENTER block instead of treating the unreadable row as empty and INSERT OR REPLACE-ing a shorter desired horizon over a longer active one.
- e71cf3d: Consume signed copy-signal v2 envelopes in the live engine instead of ignoring the feed's `v2Signals`: verify each envelope against env-only pinned Ed25519 creator/feed keys (`COPY_SIGNALS_V2_PUBKEYS`, any-of) bound to `COPY_SIGNALS_V2_FEED_ID` and the creator-wallet allowlist, enforce expiry/future-skew/staleness and a DB-persisted per-feed replay high-water mark (`copy_signal_v2_last_seq:<feedId>`), and fail closed (cap zero with an explicit warning/reason) whenever trust or replay persistence is unavailable. Verified non-EXIT signals join the existing bounded confidence boost, a verified ENTER `weight` clamps the explicit entry size down only (never above `MAX_ENTRY_SIZE_USD`), and a creator EXIT is an advisory hint that never overrides a local EXIT — risk gates still run unchanged. Both new trust keys are secret-classified (redacted, env-only) and forbidden in config packs. Includes trust-boundary tests, docs, and skill updates; envelope crypto and the offline follower compiler are unchanged.
- 8d2c40c: Remove deprecated compatibility paths with no backward-compatibility shims: delete the symbol-based claim-fee conversion helper (live claims already price both legs mint-based via the adapter's net-fee total; tests now pin the per-leg decimal math and the adapter's two-leg/unpriceable-leg behavior), and remove the deprecated plural RPC fallback alias from config loading, known-key/secret classification, RPC redaction, and doctor — the singular comma-separated fallback variable is the only one supported. Operators still setting the plural spelling must rename it to the singular name.
- 21c0d58: Harden the Fabriq-aligned LP score diagnostic and cohort analytics in `prism report`: live closes after the 2026-08-09 rent epoch without measured entry overhead are excluded as rent-unaccounted, unknown/non-positive deposits count as incomplete (never dust), `excludedOpen` reflects the real open ledger, and the score stays provisional when over 25% of the scored cohort is incomplete or rent-unaccounted (`coverageComplete`). Add a per-lane priced breakdown (net USD/SOL, fees, rewards, liquidity PnL, retained-fee %, average ticket, unpriced count, modeled close costs), `neutrals`/`solPricedTrades`/`solBasisTrades` performance counts, and priced/total `capitalTime` interval counts — all additive to the frozen report JSON contract with enum/bounds/integer validation, and no trading or risk-gate changes.
- af7931f: Reject non-integer or unsafe v1 `transactionConfig.priorityFee` values as invalid instead of truncating them before the priority-fee cap check, closing a fractional-lamport cap bypass.
- af7931f: Harden the Raydium CLMM live seam: an unreadable position liquidity or owed-balance atomic now fails closed before any decrease/close/claim transaction, instead of treating unreadable liquidity as zero and burning the position NFT without a full-liquidity decrease.
- 354818e: Fix a fail-open settlement pause: when persisting the `settlement_overdue` safety pause failed, the settlement phase's unconditional DB re-read overwrote the newly armed in-memory pause with the stale DB row, so the agent could submit ENTER/REBALANCE while settlements were stuck. The arm/resolve apply now tracks write success — a failed arm stays armed fail-closed in memory and retries the write next cycle, and a failed resolve reverts to armed instead of lifting the pause — with warning logs for both.
- 1b7c21a: Isolate System One breaker/budget state per provider:model so a hot provider switch (e.g. Clef-2 → OpenCode Go Gemini) never inherits the previous provider's cooldown; persist per-day local-skip counts (`localSkipsToday` in `prism status`); account OpenCode Go `usage.list_cost`/`cost` instead of fictitious list pricing; isolate batch answers per pool, add one transient retry and 429 diagnostics; coalesce shared-cache writes per batch with per-prefix caps.
- 66e6640: Improve free-tier RPC reliability and cut request demand without weakening safety or EXIT freedom: learn JSON-RPC batch-incapable endpoints (Pocket 400 `-32600`) without circuit strikes and route batches only to capable legs; raise the DLMM client LRU bound from 32 to 128 so an 80-pool active set stays warm across cycles; add a 60 s negative cache for failed mint-authority reads so outages do not retry the same mint per pool; add a cached safety-rejection fast path that skips `getPoolState` for positionless still-rejected pools while re-running the real safety screen and keeping held positions on the full path; add opt-in `RPC_POOL_STRATEGY=spread` to load-balance across independent free provider quotas (default stays `sticky`). Includes tests, docs, and the free-tier research note.
- bea3871: Close fail-open paths found in the deep audit: stale Jupiter/GoPlus hard-risk signals now survive repeated failed refreshes past the TTL (cache pruning removed, bounded entries retained); failed exit-cooldown writes latch a per-process fail-closed ENTER block and failed TP re-arm stamps fall back to the normal cooldown; proposal structural gates trust the deterministic original decision over a harness-supplied `originalAction`; and the herding regime gate now also covers hot-window, fallen-angel, and idle-redeploy ENTER lanes.
- f853fbd: Count priced wallet holdings in live idle capital for the opt-in idle-redeploy pass: USDC at par, SPL holdings with a known live USD price, and free native SOL after the gas reserve at the live SOL price now feed idle capital (SOL-funded modes use the remaining cycle SOL budget). Unknown or failed token/SOL prices contribute 0 (fail closed, never a fabricated idle USD figure); paper mode, the default-off switch, the threshold, and every risk gate are unchanged.
- 6cd4c4f: Finish lane docs/semantics: the Raydium paper lane now has a lifecycle-owned background refresh loop reusing the shared Orca/DLMM-Pro pattern (forked from the program fiber, interrupted on shutdown, deduped by the schedule interval + single-in-flight guard), and enabling any venue paper lane (Raydium/Orca/DLMM Pro) outside `PAPER_TRADING=true` is refused at config load by one unified guard. Add `docs/dlmm-pro-paper-lane.md` and AGENTS/llms mentions for the DLMM Pro paper lane. Fallen-angel TP-ladder semantics are now stated truthfully everywhere (exit reasoning, module header, lane and state-machine docs): any reached rung is a FULL exit at confidence 1, rung fractions are nominal only, and no remainder is automatically re-opened. Fix stale `MARKET_SCAN_UNIVERSE_SORT="tvl"` profile comments (paper-aggressive, paper-runner, live-bidask) that claimed a single-axis fee fetch — `"tvl"` is the dual-axis sentinel.
- fd398e9: Anchor the previously unanchored Lean kernels to their TS counterparts: dispatch `stats_source_measured`, `stats_source_comparable`, and `settlement_retry_state` in the `prism-kernels` probe CLI (with the numeric encodings documented: stats source 1=datapi / 2=geckoterminal / 0=unmeasured, settlement outcome 0=terminal / 1=retryable / 2=prepared-no-signature), add direct correctness/monotonicity laws for `alloc_headroom_c` (`max(0, cap-exposure)`), and add TS parity probes covering all stats-source pairings plus invalid ids, every settlement-retry input combination at the expiry boundary (including signed prepared jobs), and direct alloc-headroom vectors at/over the cap. Kernel semantics were verified against the current TS (`isMeasuredStatsSource`/`hasCompatibleMeasuredStatsSource`, `retryableJob`, per-pool allocation headroom) — no behavior change.
- fa9780e: Surface when a present `HELIUS_API_KEY` is shadowed by an explicit keyless public `SOLANA_RPC_URL`: startup config warnings now record the masked public primary and point operators to unset `SOLANA_RPC_URL` to prefer Helius, and `prism doctor` now fails live builds for any keyless public primary (Solana Labs, PublicNode, Pocket), not only the Solana Labs hosts. Also fix the expected-profit rejection audit reason to print the configured minimum net instead of a hardcoded `$0`.
- bf5f579: Bound the three venue paper books: closed rows in `raydium_paper_positions`, `orca_paper_positions`, and `dlmm_pro_paper_positions` older than `PAPER_BOOK_RETENTION_DAYS` (default 30, 1–365) are now pruned in bounded chunks by the daily retention tick and by `prism db compact` (reported as `closed_paper_rows`); open rows are never pruned. `prism raydium-paper reset` and `prism orca-paper reset` join `prism dlmm-pro-paper reset`: each atomically deletes only its own isolated book and bumps a persisted reset generation, and the engine's Raydium/Orca paper refreshes now capture that generation before fetching observations and abort stale conditional writes after a concurrent reset. The DAMM recorder gains an opt-in `--prune [--retention-days <n>]` mode (default 90 days) that chunk-deletes old bars and stale pools from its own database.
- 540119b: Fix SOL-denominated live realized PnL pricing (#620): `entry_sol_price_usd` and the exit SOL price now use the full validated live cycle SOL price at every live close site — ledger exits, attributed settlement stamps/finalization, launch SOL take-profit denomination, and manual `prism close` — in USDC-funded mode too. Previously the price was only resolved in SOL-funded mode, capped at `min(config, live)` for the reserve estimate, and otherwise fell back to the `SOL_PRICE_USD` config price, so the SOL twin was denominated at a stale/config price whenever the live price exceeded config. The budget-capped estimate still drives the SOL-reserve gate only; an unavailable/non-positive live price now leaves `realized_pnl_sol` NULL while USD realized books unchanged.
- f4068b6: Position snapshot read failures no longer masquerade as an empty healthy ledger (issue #628): `readPositionSnapshot`'s fallback legs now record their own failures and the snapshot carries `readFailed`, propagated additively as `positionsReadFailed` through the harness read model (status JSON, MCP `prism_status`/`prism_positions`), a `positions-unreadable` diagnostic, and human CLI status. HTTP `GET /health` and MCP `prism_health` now report `positionsReadFailed: true`, `readFailed: true`, `healthy: false`, and `dbReadable: false` when open exposure or realized PnL could not be read, while successful legs still contribute their partial rows/totals. Envelope contracts for `/health`, `/positions`, `prism_health`, and `prism_positions` gain the additive field.
- 6b40ed8: Fail closed when an applied proposal's consumption cannot be made durable: `finalizeAppliedProposal` previously only logged "a replay is possible" and returned normally when the delete, reject and consumed-marker writes all failed, leaving the approved row to read as not-consumed next cycle and potentially dispatching a second ENTER/REBALANCE. Consumption failures now fail the finalizer effect; call sites record the proposal in a runtime blocked set, resolvers retry consumption instead of ever re-dispatching a blocked proposal, and the `ProposalConsumption` TLA+ model covers marker-write failure with the fixed config passing at `MarkerWriteCanFail=TRUE` while the ignored-failure control still fails.
- add86ef: Proposal reject is now bound to the reviewed row, like approval already was: added `rejectProposalIfReviewed`, an atomic conditional UPDATE keyed on `(proposal_id, status='pending', proposed_at, expires_at)`, and the `prism reject` CLI now uses it instead of a status-only update after a stale read. A proposal deleted and recreated under the same id can no longer be rejected by a review of its predecessor; on a lost race the CLI re-reads the row and reports `not_found`, `not_pending`, or the new `superseded` code truthfully. Rejecting a stale pending row stays allowed (freshness gates approval only). Closes #626.
- 8b7f944: Harden public read-only providers (Orca, Raydium, DLMM Pro, DexScreener) against stale breaker denials and wedged half-open trials:

  - Breaker denials are no longer cached as provider results in the Orca/Raydium/DLMM Pro/DexScreener request caches (outcome `cacheable: false`, mirroring DeFiLlama), and DexScreener enrichment caches skip maps produced under a breaker denial, so a recovered provider is retried immediately instead of after the request-cache TTL.
  - `PublicProviderBreaker` half-open trials now carry a bounded lease (30s default): an abandoned trial (caller threw or returned without recording an outcome) is reclaimed by the next probe after the lease instead of wedging the breaker until restart; added `releaseTrial()` for outcome-free release. Call sites also now pace inside their try/catch outcome recording.
  - Empty `DEXSCREENER_TOKEN_API_URL` now falls back to the default token endpoint via the shared base-URL resolver, matching the pool-stats path. No token-price cache was added: the adapter price cache already dedupes to missing mints before calling.
  - Tear model strengthened with a mirror oracle (post-cooldown liveness + abandoned-trial lease expiry) and service-level denial-not-cached tests for Raydium, Orca, and DLMM Pro.

- eec0590: Cut free-tier RPC demand in the bin/mark hot reads without weakening freshness: stop clearing the immutable per-(pool, binId) bin-price cache on mutating transactions (active ids still re-read every cycle; only the immutable price survives invalidation); batch-prefetch the ±20 bin windows at cycle top — one JSON-RPC batch per ≤100 heterogeneous slices across the scan set plus one `getMultipleAccountsInfo` verify round — recording only verify-matching pools into the bins-around memo so moved/malformed pools fall back to the existing per-pool verified torn-window path unchanged; and read position marks with a single 7920 B slice instead of separate head/tail reads, decoded locally with identical validation, owner, and exact-total semantics (anomalies still fail closed to the SDK read).
- 4ae91b7: Fix landing-monitor sends and RPC timeout aborts (#621, #623): `TxLandingSendOptions` now ride through the landing ports into the adapter sends, pinning `maxRetries: 0` at web3 and disabling the pool backoff retry for landing sends, with deterministic refusals classified as `TxSendRefusedError` on both the dedicated and read-pool seams (including when no dedicated send pool is configured) so refused bytes never fail over to the read pool. Per-attempt RPC connections bind their fetch to the attempt's `AbortSignal`, so a `withRpcTimeout` interruption now actually aborts the in-flight (and subsequent sequential) fetches through the metered fetch instead of abandoning them.
- 66e6640: Cache and deduplicate wallet position/token-account RPC reads and use Helius `getProgramAccountsV2` (1 credit/page) for wallet position discovery, cutting free-tier RPC credits without changing position, exit, or reclaim safety.
- c3b041d: Fix runner-lane provenance and scale-in top-up legs: `launchRunner` is now set only for actual launch/runner lane entries (dispatcher-resolved), not from any dip offset, so normal-lane TA/TP-rearm entries no longer inherit runner scale-in, bonus-stage or chase-up behavior; runner scale-in top-ups now size and pass the leg that actually funds the target band (token Y for wholly below-market dip bands, token X above market, split when centered) and credit the matching cost-basis fields, with legacy guarded checks requiring launch position mode.
- d10622c: Add Lean kernels/laws and parity coverage for runner-lane provenance (#599) and scale-in band legs (#600): `runner_provenance` (runner identity requires runner mode + launch decision + managed-lane membership, never a dip offset alone), `scale_in_band_side_c` (tokenY-only at/below the active bin including the touching upper edge, tokenX-only above, both legs straddling), and `scale_in_topup_x_c`/`scale_in_topup_y_c` cent splits, with live winner scale-in and paper below-market scale-in leg-credit tests.
- fbfb152: Close lane audit gaps: warn at config load when `RWA_MARKET_HOURS_GUARD_ENABLED=true` with an empty `RWA_MINTS` list (the guard is inert; no default RWA mints are invented), refuse `prism backtest --source replay` when the effective config enables unmodeled opt-in lanes (fallen-angel, support-range, sol-bid, bidask flip, bonus stage, TP re-arm, rotation) with an actionable message and warn on synthetic runs, and document that the System One stress-halve applies only to the in-slot normal-lane ENTER (never idle-redeploy).
- f4aafcf: Security hardening from the deepsec audit:

  - MCP `prism_feedback` is now read-only/draft-only: it never invokes `gh` or submits external GitHub issues (a human runs `prism feedback --github`), eliminating prompt-injected external writes and the blocking subprocess call.
  - `PRISM_API_URL` overrides are validated fail-closed in engine alert delivery, proposal dispatch, engine status reporting, and cloud feedback (HTTPS, or HTTP only on loopback), so bearer credentials are never sent to an insecure endpoint.
  - Secret redaction now covers the full configured secret-env set (including provider/Telegram/GitHub tokens and RPC URL lists) in error reports, sanitized feedback, and `/health` read-model errors.
  - `prism setup` and `prism login` no longer accept secrets on argv: setup rejects credential-bearing `--rpc-url`/`--rpc-fallback-url` values and removed `--helius-key`/`--jupiter-api-key`; login reads the API key from `PRISM_API_KEY`, piped stdin, or a hidden prompt.
  - Release downloads re-validate every redirect hop (manual redirect handling, bounded hops, HTTPS-or-loopback) and stop echoing malformed checksum bodies in errors.
  - The v1 Jupiter swap verifier now inspects SPL Token/Token-2022 instructions (rejects Approve/ApproveChecked/SetAuthority/Burn/TransferFeeExtension/unknown tags, validates wallet-originated transfer destinations and checked output-recipient ATAs, restricts CloseAccount/WithdrawExcessLamports to the wallet); simulated balance deltas reject wallet token drains outside the quoted input/output mints; the v1 adapter passes the quote mints into verification.

- 8f1e388: Close two settlement fail-open paths: a failed `settlement_overdue` pause persist no longer lets the cycle's DB re-read overwrite the in-memory safety latch (the pause stays armed, blocks ENTER fail-closed, and the write is retried each cycle until it lands), and settlement jobs now take an atomic SQLite claim/lease (migration v50 `claim_owner`/`claim_expires_at`) before quote/submit with a pre-submit fencing revalidation and fenced release — a rival worker loading the same due row skips it untouched, a crashed worker's lease expires for steal-recovery, and a claim lost mid-quote aborts before broadcast instead of double-selling.
- 7650482: Fail closed on an infeasible paper SOL deep-bid research band instead of silently funding the normal entry range (#618): `resolveRunnerEntryGeometry` now returns an explicit infeasible result (with the `[sol-bid-range]` reason) and `resolveEntryGatePlan` propagates it, so the pre-risk quality gates, the in-slot execution tail, idle redeploy, and runner rotation all skip the entry — audited, with no execution failure/backoff — rather than opening a centered range the research lane never approved. Valid research bands and all non-research runner/normal entries are unchanged. Formal coverage: new `sol_bid_entry_admitted` Lean kernel/laws ("an active research lane admits only a feasible band; no fallback") with parity vectors against `resolveSolBidBand`.
- 2dfe34f: Harden the formal stale-read models with no production behavior change: `StaleRead.tla` now distinguishes a verified mark (`valueMarkKnown`) from the duration-based stale flag and models the trailing-equity peak, paper fee accrual/compounding, and launch take-profit/drawdown provenance gates plus the mark-independent timebox and forced-exit liveness (`Forced ⇒ <>exitAttempted`), with six new negative controls each violating exactly its named invariant; add `W15FastExit.tla` proving mark-independent depeg/drain/session/timebox/fee-IL exits are never suppressed by a stale/unknown mark, a re-entry cooldown, or ENTER-only risk gates (with suppress-while-stale and gate-block negative controls), and register all configs in `scripts/tla-verify.sh`.
- ae88142: Strengthen the Settlement TLA+ model (formal verification only, no production behavior change): the overhead-cover clause now bites (`EntryOverheadC` exceeds both direct-leg amounts), `jobsConfirmed` is a modeled input to finalization instead of a hardcoded true, and the actualization lane models the full plan gate (epsilon diff, measured overhead, withdrawn anchor) with its residual identity and negative-residual flag. Adds five negative controls — unconfirmed-job finalization, overhead-cover drop, actualization residual drift, actualization gate drop, and negative-residual flag suppression — each failing on exactly its named invariant, alongside the verify-settlement-composition skill coverage update.
- 51c6ef0: Harden Jupiter swap verification (#612, #624): decode and strictly validate every top-level instruction instead of trusting program allowlists — SystemProgram is transfer-only from the wallet, SPL Token/Token-2022 mutations (Approve/SetAuthority/Burn/Mint/Freeze/unknown tags) are rejected, token initialization and SyncNative are restricted to wallet/recipient ATAs, associated-token creation/recovery is payer/owner/derivation-checked, ComputeBudget instructions are tag-decoded with duplicate/range checks and optional priority-fee caps (the adapter now re-verifies the guarded bytes under `MAX_PRIORITY_FEE_LAMPORTS`), and address-lookup-table mutation instructions are rejected. Versioned (v0) transactions now resolve their address lookup tables via RPC before verification and fail closed on unresolved tables/accounts, with canonical multi-table account ordering shared with the Jupiter V2 verifier. Simulation is fail-closed on partially-present balance metadata and now mandates and verifies the simulation's inner (CPI) instructions, bounding wallet-token movement to the quoted input and requiring the output mint to arrive at the wallet/recipient output account for at least the quoted minimum (so an opaque CPI cannot keep the input and send the output to a third party); the Jupiter V2 verifier shares the same decoded-instruction core and inner-instruction checks.
- 19c894d: Make System One promotion measurement sound: observed-event labels (drain/wash/spike derived from pool snapshots at close, migration v51) now stamp verdict rows so Brier scores pair predictions with events that actually happened; every executed ENTER lane (normal/runner/launch/hot/cache-hit/idle-redeploy) links its verdict to the position for outcome attribution; coverage reports linked closes over all window closes separately from verdict linkage; and `readyForPromotion` requires per-cohort sample floors, a positive per-sample PnL lift with non-negative win-rate delta and profit-factor lift, positive high-cohort average PnL, available calibration beating the base-rate Brier, and a single provider/model/contract — the report also distinguishes an unwired label pipeline from wired-but-unknown labels.
- 8f91e80: Attribute System One report metrics per provider/model so a discontinued provider's history no longer hides the active provider's health: additive `providers` breakdowns (by provider and by provider/model: total/ok/failed/localSkips/failureRate/cacheHits/coverage/halve/spend) plus `filter`, `configured`, and `cache` note fields on the report; new `prism systemone report --provider/--model` filters applied consistently in the SQL loaders (reservations attributed via the shared request id) and the pure builder; human CLI output shows the configured provider/model and breakdown lines. Also scope shared verdict-cache hydration to the requested provider/model prefix (foreign entries no longer occupy the LRU), and scope `getSystemOneDailyStats` (status calls/spend) by the configured provider/model. Shadow-only authority unchanged.
- 7f5a13d: Require a verified current mark (`valueMarkKnown === true`) before the TA `[ta-profit-lock]` EXIT can vote. A cached/snapshot paper mark (unknown provenance from a degraded pool read) no longer locks profit on a stale price; live blind marks were already suppressed by the stale-read guard. Adds regression coverage for the cached-vs-fresh profit-lock split and a PositionsRisk TLA+ total-open-cap negative control.
- baed80f: Harden two CLI security gaps: the updater now rejects tarballs containing symlink, hardlink, device, FIFO, or other non-regular entries before extraction (and extracts with `--no-same-owner --no-same-permissions`), failing closed instead of letting a link entry redirect writes outside the install directory; and `prism wallet import` no longer accepts inline keypair JSON via argv — it is rejected with a `--file`/`--stdin` directive, while `--file`, `--stdin`, and a positional path to an existing keypair file continue to work.
- b58ce41: Harden cooldown, rotation, copy-signal and metadata-cache edge cases found by the tear/mutation audit:

  - Pool cooldown exit writes (OOR, low-yield, churn throttle) now merge the persisted horizon and OOR count by max via `mergePoolCooldown`, so a shorter later exit can no longer overwrite an active longer cooldown when a pool holds multiple positions. Formal coverage extended in `Cooldown.tla` / `CooldownExitHorizonBuggy.cfg`, Lean kernels (`cooldown_merge_until`, `cooldown_merge_oor_count`) and parity vectors.
  - Rotation arms stamped in the future (clock rollback or edited `rotarm:` metadata) are rejected as stale instead of a negative age extending the TTL indefinitely.
  - Copy-signal feed `/health` clamps accepted future-skewed v2 envelope ages to 0 (never negative) and retention overflow keeps the newest rows by `observedAt` rather than arrival order; the follower consumer negative-caches feed fetch failures (bounded 30s backoff) and invalidates cached feed data when the endpoint/token changes, preventing an unreachable feed from retrying for every pool decision.
  - Persisted token-metadata timestamps in the future now fail closed as stale/refreshable, and metadata-price promotion rejects prices with missing, non-finite or future `priceFetchedAt` instead of restamping them as fresh.
  - Proposal enqueue uses an IMMEDIATE SQLite transaction, matching the approval boundary so concurrent daemon/CLI writes cannot fail a deferred read-to-write lock upgrade.

- eda0918: Bring the Resilience TLA+ model in line with the runtime RPC classes (`isCircuitBreakerFailure` strikes rate-limit/timeout/endpoint only; capability, auth/quota and local errors never strike; `isRetriableError` also retries timeouts; terminal rate-limit/auth failures park the leg via `RateLimitCooldown`, a parked leg rotates or rejects without a call when every leg is parked), add six negative controls pinning each exclusion/fragment, and harden `scripts/tla-verify.sh`: registry/per-spec preflight before any run, a per-config timeout (`TLA_PER_CONFIG_TIMEOUT_S`, default 120s), and an accurate first-violation comment for everystate's halt-at-first semantics. Formal/script-only; no runtime behavior change.
- ddfd6ad: Fix two tx-history backfill correctness defects (#630, #632): deterministically undecodable transactions (malformed envelope/token-balance meta for one signature) are now classified separately from transient fetch failures, retried within a bounded budget, then quarantined with a bounded audit record (`tx_history_undecodable:<signature>`, counted as `skippedUndecodable`) so newer closes can backfill instead of the watermark wedging forever; and enhanced-path token deltas honor per-token completeness (`tokenComplete`), so a partial measurement (unattributable transfer or decimals disagreement) persists as null/unmeasured instead of being recorded as complete, while a native-only fee-payer gap no longer discards measured token deltas.
- 2ee7320: Persist deterministic safety exclusions so permanently unsupported Token-2022 / transfer-fee pools stop dominating the market-scan active set (#591): a positionless pool rejected by the pre-runner Token-2022 or transfer-fee screen on a successful mint read now records a bounded 24h, mint- and config-fingerprinted exclusion in the metadata table. While active, the market gate rejects the pool before ranking (freeing TOP_K slots for tradable pools), the scan set drops it, and Data API / token-risk / active-slice prefetches skip it — later cycles cost zero pool-state or mint RPC and no repeat safety audit for that pool. Expiry, a changed mint pair, or an `ALLOW_TRANSFER_FEE_TOKENS` flip forces a full re-screen; transient mint-read failures and runner-exemption-dependent gates never persist an exclusion, held positions always bypass exclusion and keep full exit evaluation, and the full per-pool safety screen remains fail-closed and unchanged for every pool that is scanned. Also threads `ALLOW_TRANSFER_FEE_TOKENS` through `resolveMarketScanConfig` so the market gate honors it exactly like the per-pool screen. Includes tests and docs.
- 5b87e90: Harden the vitest quality gates against flakes and silent skips: eight
  program-loop suites now wait on the deterministic cycle-complete latch
  (`runProgramCycle`) instead of racing the scheduler with a bare wall-clock
  sleep, and join the integration project (one retry) since they still cross
  the real scheduler/timer seam end-to-end (the already-integration
  `cycle-budget-loop` suite's last bare-sleep race is converted the same way;
  only `v08-program-wiring`'s two documented fixed-window fee-harvest runs
  remain). Remove stale coverage exclusions
  for `logger.ts`, `adapter-service.ts`, `program.ts`, and `load-env.ts`
  (the scan loop and adapter were modularized and all four now have dedicated
  tests, including a new `buildLayer` composition-root wiring test). Missing
  `prism-kernels` or sqlite-vec now warns once on stderr instead of silently
  skipping the Lean-parity / vector-memory suites locally; CI required-mode
  behavior is unchanged. Test infrastructure only — no trading behavior change.
- 454772a: Fix the wire meter's blindness to JSON-RPC batch arrays (#608): batch bodies (e.g. web3 `_rpcBatchRequest` via the Connection's injected metered fetch) are now keyed physically once under `host|POST|rpc:batch(len=N)` with full bytes counted once in totals/byHost/byKey (those counts stay HTTP-request counts, so batching wins remain provable as HTTP reductions), while logical per-item calls are counted and byte-attributed per method in byRpcMethod with shares apportioned by per-item serialized size (response streams are still drained chunk-wise, never buffered). Hosts and RPC methods are normalized (lowercased host bucket, trimmed method), the bounded-prefix path extracts all visible batch methods, and malformed/empty batches stay visible in the batch bucket. Non-batch accounting is unchanged.

## 0.9.2

### Patch Changes

- b768c1e: Rename the Bun-compiled TypeScript engine output to `dist/bin/prism-engine` (profile `engine`) so it no longer collides with the Rust `prismd` shadow host and its release asset; build compiled binaries to a temporary path and publish only after the smoke test passes (with an isolated smoke environment and startup-exit detection); add `--bun <path>` / `PRISM_BUN_BIN` to test candidate Bun builds; and stop staging unverified compiled binaries into release tarballs.
- ebc95fb: Fail closed in `computeSlotAwareEntrySizeUsd`: non-finite TVL/allocation caps (NaN or -Infinity) now resolve to a 0 cap instead of being treated as unbounded, so invalid inputs cannot widen an entry past the configured caps. Absent and +Infinity caps keep their existing unbounded behavior.
- e2be7a8: Add the PAPER-ONLY `profiles/paper-sol-bid-shallow.toml` research profile — a single-variable shallow (`SOL_BID_RESEARCH_DEPTH_PCT = 0.30`) A/B counterpart to `profiles/paper-sol-bid.toml` (`0.71`) for the wide one-sided Spot depth hypothesis (positions down to about −30% vs deeper bands). Every other key is identical to the deep profile; the lane stays paper-only by code (config load dies outside `PAPER_TRADING=true`).
- dcb9e78: Speed up hot paths with measured before/after benchmarks: cache prepared SQLite statements per connection (writes ~1.2-1.55x faster, read paths ~1.05-1.08x), skip redundant secret-redaction work and cache configured-secret candidates in the logger (~1.75x per log emit), compute strategy bin stats in one pass (~1.5x), and skip unused TA/maturity/expected-profit replay inputs plus the regular-cadence median sort in the backtest simulator (~1.55x faster with byte-identical replay output).
- 32745f2: Add a first-class `opencode-go` System One provider for Gemini Decision 2 via the OpenCode Go subscription endpoint (`SYSTEMONE_PROVIDER=opencode-go`, `OPENCODE_API_KEY`, optional `OPENCODE_ORG_ID`), support OpenCode Go responses and built-in `gemini-decision-2` capabilities, and clean up System One observability: local breaker/budget/limit refusals are no longer persisted as failed verdicts and are reported separately as `localSkips` excluded from total/failed/failureRate, while persisted breaker state is scoped per provider/model so switching providers cannot inherit an unrelated cooldown or failure streak.
- 1e001b5: Wire the opt-in RWA market-hours guard into the live decision loop: while the US equity session is closed (including the pre-close buffer and NYSE holidays/early closes), every ENTER path on a pool holding an `RWA_MINTS` leg is rejected with an audited `[rwa-market-closed]` decision (normal, launch/runner, hot-window, fallen-angel, idle-redeploy and applied agent proposals, paper and live) and every open position on that pool receives a deterministic confidence-1 EXIT independent of mark freshness. Disabled default stays fully inert; docs and notes now match the wired behavior.

## 0.9.1

### Patch Changes

- bc9ab8d: Upgrade the runner `[net-bleed]` EXIT to Model 1: it now requires measured fees, a really in-range position (above-range unfilled dip bids / round-tripped SOL and below-range directional positions never fire), a genuine realized in-range observation window with strictly positive time-in-range (never the empirical pool fallback or 0%/unobserved), known inputs, and strictly negative unfloored signed net daily carry. The signed net velocity is computed without the 0 floor (ENTER/rotation keep `RUNNER_NET_FLOOR_PCT` via the floored wrapper unchanged), so clamped `0.00%/day < 1%/day` can no longer kill a position; the 15-minute minimum age grace stays capped by a shorter explicit `MIN_YIELD_EXIT_AGE_MS` (including 0 in tests). Backed by Lean kernels/laws and a native everystate TLA+ model with fixed, liveness, and four negative-control configs.
- d8c3168: Extract the realized time-in-range observation-window floor (`resolveRealizedTimeInRangeMinTrackedMs`) and the `[net-bleed]` minimum-age clamp (`resolveNetBleedMinAgeMs`) into pure helpers shared with Lean parity kernels, and formalize the runner dip-entry lifecycle (fill evidence, net-bleed/chase-up/relist gates) with a native everystate TLA+ model (fixed + three negative controls), Lean kernels/theorems, and fast-check property tests.

## 0.9.0

### Minor Changes

- f147483: Add local marketplace foundations (Part of #500): signed paper-first strategy config packs (`engine/config-pack.ts`) with strict strategy allowlists, Ed25519 verification, deterministic diff previews, and forced `PAPER_TRADING=true` installs; plus the signed copy-signal v2 wire envelope (`engine/copy-signal-v2.ts`) with canonical payload signing, expiry/replay protection, follower local-cap/fail-open compilation, additive v1-compatible feed routing, and local `prism copy-feed` sign/verify/compile modes.
- fd76322: Freeze multi-harness envelope contracts (CLI JSON, MCP stdio tool catalog/input schemas, read-only HTTP status API) with golden contract coverage and a DB schema-version forward-safety guard (`SchemaVersionMismatchError`), and add a privacy-safe shareable SVG PnL card export via `prism report --card [outputPath]`.
- 686e061: feat: Jupiter Swap V2 groundwork (Issue #498 §2) — typed `/order`, `/build`, and `/execute` schemas/client routed through the shared `jupiterFetch` choke point with per-endpoint bucket telemetry, pure net-expected-output comparison (`v2` / `v1` / fail-closed `fallback-v1`), local pre-submit transaction invariant verification (signers, program allowlist + ALT resolution, compute/priority-fee caps, blockhash/expiry, recipient/authority/transfer guards, simulation deltas, JupiterZ RFQ immutability), observational shadow A/B comparison metrics, and disabled-by-default config knobs (`JUPITER_SWAP_V2_MODE`, `JUPITER_SWAP_V2_BASE_URL`, `JUPITER_SWAP_V2_MAX_PRIORITY_FEE_LAMPORTS`). Live V2 execution stays disabled; v1 behavior is unchanged.
- f471aaf: Add the Meteora DLMM Pro P1 read-only inspector and isolated paper-only adapter (Part of #521):

  - Register `meteora-dlmm-pro` in the typed venue capability registry as `paper-only` (`supportsLiveExecution: false`, `clmm-ticks`, 45-range NFT cap, separate `dlmm-pro-api`/`solana-rpc` provenance).
  - Add the fail-closed read-only DLMM Pro client (`engine/venues/dlmm-pro-readonly.ts`) parsing scheduled fee curves (`feePctAt`/`expectedAverageFeePct`), activation state, and circuit-breaker/action-disabled state through `poolEnterEligibility`.
  - Wire `meteora-dlmm-pro` into `prism venue inspect <pool> --venue meteora-dlmm-pro [--json]` / `engine/venue-triage.ts` with tick spacing, scheduled-fee average over the hold horizon, native limit-order support, and plain-language unactivated/circuit-broken/cliff-fee warnings.
  - Add the isolated paper-only lane (`engine/dlmm-pro-paper-service.ts`, `engine/dlmm-pro-market-service.ts`) over the shared CLMM paper kernel with scheduled-fee admission/accrual, fail-closed access gating, isolated `dlmm_pro_paper_positions` ledger (schema v49), config knobs, and `prism dlmm-pro-paper status|list|history|reset [--json]` reporting.

- b329930: feat(telemetry): local-first strict opt-in fleet telemetry consent (Part of #496 §1) — `PRISM_TELEMETRY` master opt-in plus per-category consent in `~/.config/prism/telemetry-consent.json` (atomic, mode `0600`, rotatable pseudonymous `installId`), privacy-safe bucketed event schemas for `pool_observation` / `rpc_health` / `systemone_verdict_outcome` with fail-closed Zod + PII rejection, a bounded local NDJSON spool (`~/.config/prism/telemetry-spool.ndjson`, mode `0600`, default 500 entries, wiped on disable), and `prism telemetry status|enable|disable|preview|export|rotate-id`. Nothing is uploaded by default; no network send path exists.
- 61483b6: Replace the force-update `process.exit(1)` shutdown with an enter-only version halt: add `engine/version-policy.ts` (schema v1 signed `version-policy.json` with Ed25519 verification, grace window, fail-open staleness/override/unverified handling, and the `versionPolicyBlocksAction` ENTER-only invariant), enforce `[version-gate]` on every new ENTER in the shared decision tail and idle-redeploy path while leaving EXIT/REBALANCE/settlement/claims/reconcile/`prism close` free, persist `versionPolicyForceHalt` metadata instead of exiting, add `prism update --check-policy [--json]`, and add Lean kernels/laws + TLA+ `VersionPolicy` fixed/buggy models with differential and program tests.

### Patch Changes

- bd39042: Harden the paper-only Meteora DLMM Pro lane from PR #537 review findings (Part of #521): correct migration ordering, guard exponential fee-floor math against hangs, constrain in-flight refresh writes with reset generations, validate activation timestamps and pre-activation fee horizons, evaluate scheduled fees at `nowMs`, load `DLMM_PRO_API_URL` through canonical config, and add DLMM Pro TLA+ fixed/buggy models plus Lean kernels/laws and parity coverage.
- f4b74ef: Preserve autonomous candidate health when a route probe is deferred past the per-cycle probe cap instead of treating it as `route_unavailable`, extend positive route-probe cache TTL across a full rotation, and only negatively cache HTTP 400 quote errors whose message/code is a known unroutable verdict.
- a1daf2d: Harden the frozen harness contracts and PnL card: close the SQLite handle and refuse newer schemas before any migration/PRAGMA write (corrupt versions fail closed), validate CLI/MCP error envelopes and optional fields, add `code`/`message` to the HTTP read-model 503 error, surface structured approve/reject failure envelopes, guard the PnL card/report against non-finite metrics, invalid or far-future timestamps, and broader secret/path/host/control-character redaction, and keep report analytics failures typed.
- 964ee5f: Add formal verification coverage for Jupiter Swap V2 (Part of #498 §2): Lean 4 net-output preference, route-selection, V1/legacy fee-cap, and RFQ immutability/submit kernels with proved laws, differential parity vectors against the compiled kernels, a TLA+ quote→verify→compare→execute/fallback model with fee-cap-bypass and mutated-RFQ negative controls, and the `verify-jupiter-v2` skill.
- e56fb80: fix(jupiter-v2): harden multi-ALT account resolution, SPL/Token-2022 drain guards, fail-closed simulation/RFQ checks, shadow probe single-flight cap, and Lean verifier laws
- 4aa475c: docs: refresh the README for v0.8 with the hero banner, architecture diagram, verified quality-gate table, capabilities overview, and updated documentation index.
- 558db98: perf(systemone): context-scope batch questions (core regime set only; OOR/freeze-token/rotation/proposal/alert questions requested only when relevant), compact wire state by omitting null optional fields with units only for present fields, use regime-meaningful drift/volatility cache buckets, hydrate unexpired ok verdicts on startup, and add an opt-in fail-open cross-profile shared verdict cache (`SYSTEMONE_SHARED_CACHE_PATH`).
- 7d24018: Cap autonomous-candidate route probes per cycle, cache negative route results with a bounded TTL, and rotate deferred probes fairly so unroutable mints no longer serialize through Jupiter and starve live scan cycles. Pin tx-history `getTransaction` to the winning RPC leg with soft demotion for retention-shallow null legs, page signatures forward from the watermark with `until`, skip permanently pruned transactions and bounded unresolved pools instead of wedging the watermark forever, and hydrate the last sweep timestamp from persisted metadata on startup.
- 1792d98: Short-circuit batch RPC prefetch fallbacks when circuits are open, treat provider account-count batch-limit rejections as endpoint capability errors instead of quarantining the endpoint, and allow benign Token-2022 `MetadataPointer` and `TokenMetadata` extensions while keeping unknown/dangerous extensions fail-closed.

## 0.8.0

### Minor Changes

- a159048: Capital-efficiency and compounding pass: add a `capitalEfficiency` block (deployed/idle cash, deployment %, slot utilization, largest-position share) to `prism status` JSON/human output; add `compoundAllocationHeadroomUsd`/`resolveCompoundTargetUsd` and a live auto-compound pre-check that keeps below-threshold, out-of-range, stale-mark, or headroom-exhausted fees pending and caps top-ups at per-pool headroom (with a paper auto-compound simulation whose compounded fees are excluded from liquid exit cash credit so they are never double-counted); add normal-lane challenger rotation with persisted real time-in-range arm revalidation and slot-aware replacement sizing; add configurable `ENTRY_SIZE_WALLET_FRACTION` / `ENTRY_SIZE_TVL_FRACTION` (threaded through wallet-fraction and slot-aware sizing); and add `NORMAL_LANE_ROTATION_ENABLED` / `NORMAL_LANE_ROTATION_APR_MULT`.
- e84b56e: Add pure execution, profitability, safety, and portfolio-analytics modules:

  - `engine/tx-priority.ts` now scans every compute-unit-limit instruction and
    prices priority fees from the LARGEST explicit limit (the conservative
    worst-case CU basis) — a smaller leading limit can no longer let the lamport
    cap buy fees above the ceiling. The last scanned value is exposed only as a
    diagnostic (`lastLimit`), since a compiled transaction with two limits is
    invalid and the runtime default for an absent limit depends on the
    instruction mix. Adds a 10s-cached dynamic fee estimator (portable
    `getRecentPrioritizationFees` percentiles or Helius `getPriorityFeeEstimate`)
    with a static fallback and the same hard cap. The 10s cache is bounded and
    keyed on the same canonical account set the request prices.
  - `engine/tx-landing.ts` broadcasts signed bytes with `maxRetries: 0`,
    rebroadcasts until the configured wall-clock ceiling or blockhash expiry,
    treats an "already processed" reply as durable evidence that a copy exists
    (the status/`getTransaction` reads still decide the outcome, and the hint
    keeps the signature out of `expired` when the read pool is blind to it), and
    reports `landed` only on durable evidence — a status at `confirmed`/`finalized`
    or a `getTransaction` execution read. A `processed` status is fork-possible:
    it keeps polling for a durable level and otherwise leaves the transaction
    unresolved, never booked as landed. Block height is probed BEFORE the
    authoritative status/`getTransaction` reads. `expired` is returned only when
    blockhash expiry is proven AND those negative reads completed with no
    observed signature and no already-processed or processed evidence. The reads
    prove non-execution only as far as the read pool can see a landed signature —
    a blind or lagging pool cannot prove it — so safe replacement depends on the
    read pool's completeness. Every other unresolved transaction returns
    `unknown` (never `expired`), so callers must not replace it.
  - `engine/sibling-pool.ts` computes pair route shares, selects the dominant
    route pool, and confirms a lower-fee sibling vampire across ticks, always
    computing shares over the full observed pair so a dominant third pool cannot
    inflate the named sibling's share.
  - `engine/bin-crowding.ts` scores active-bin density and visit-decay-weighted
    per-bin pro-rata share behind an opt-in ENTER-only verdict that blocks when
    the entrant's share is below the floors (incumbent-dominated bins) or too
    many bins are contested.
  - `engine/holder-cluster.ts` screens top-10/insider/single-owner concentration
    and thin LP-provider sets, and `engine/rugcheck-service.ts` parses the
    supporting optional RugCheck fields.
  - `engine/markout.ts` measures 15m/1h/4h markouts (mean ± SE), the
    variable-only Meteora dynamic-fee regime (burst damper + fee-death), and
    trailing-stop/converted-range/PnL-by-denomination helpers.
  - `engine/meteora-history-service.ts` adds a paced, cached keyless client for
    the public history endpoints, tagging every record as gross LP PnL, plus
    pure USD/SOL capital-time metrics.
  - `engine/ascii-charts.ts` adds dependency-free bin/range/sparkline/calendar
    renderers for CLI and reports.

- fffa185: v0.8.0 memory, config, and release hardening. **RSS:** bound full DLMM client retention to an LRU active set and cache immutable pool metadata separately; lean SQLite pragmas (4 MB page cache, no mmap, file temp store, 32 MiB WAL ceiling); budgeted backlog-draining retention prunes; bounded oldest+newest price-anchor snapshot reads; streaming gzip log rotation; and a capped wire-meter. **Config:** declarative `engine/config` field registry (known keys, secrets, hot-reloadability, static defaults, typo suggestions); `prism config show --sources` provenance; opt-in `CAPITAL_TIER` (default `manual`); opt-in cycle-boundary SIGHUP hot reload (`CONFIG_HOT_RELOAD_ENABLED=false`); removed four dead legacy environment keys (see `docs/environment.md`); `AGENT_PROPOSAL_MODE=veto|suggest|full` now fails fast with migration guidance instead of silently falling back to autonomous; legacy `portfolio --json` summary field removed. **Runtime:** SQLite boundaries now use typed `Effect.try` errors and `persist()`/cycle boundaries recover from causes; unused Pyth service wiring removed; SOL-budget and position-mark helpers extracted from `program.ts`. **Release:** non-stable channels publish as GitHub prereleases (beta/dev/rc, never overwriting `releases/latest`), canary asset validation retries, derived `min_cli_version`, explicit tarball `.asc` pairing, and an algorithmic NYSE holiday/early-close calendar (observed weekend rules, Good Friday, 13:00 ET half-days; any year) for the RWA market-hours guard.
- c25b547: Wire the v0.8 profitability analytics and strategy modules into the engine, read model, report/portfolio CLI, and MCP (all strategy gates opt-in and off by default):

  - Active-bin crowding ENTER gate (`engine/cycle/bin-crowding-gate.ts`) in the shared ENTER tail, using the cycle's USD-valued bins and the finalized size/range; capacity-style `[bin-crowding]` skip with warning memory, never consulted on EXIT.
  - Per-pool dynamic-fee regime (`engine/cycle/dynamic-fee-regime.ts`): bounded LRU ratio ring driving a self-p95 burst damper and a confirmed `[fee-death]` signal (`DYNAMIC_FEE_REGIME_ENABLED`, `FEE_BURST_*`, `FEE_DEATH_*`); ENTERs skip on a burst/death and mature held positions take the fee-death EXIT. `PoolState.dynamicFeePct` now carries the Data API variable-fee component.
  - Pair-level sibling route/vampire guard (`engine/cycle/sibling-guard.ts`) for known pair siblings, skipping a twice-dominated route (`[sibling-route]`) and warning on a lower-fee vampire (`[sibling-vamp]`).
  - Holder-cluster / thin-LP RugCheck screen (`engine/cycle/holder-cluster-gate.ts`) after the blacklist/freeze gates, skipping major pairs, blocking concentrated/rugged/thin-LP tickets, and failing open outside operator-listed strict lanes.
  - Execution quality: opt-in dynamic priority-fee estimator (clamped by `MAX_PRIORITY_FEE_LAMPORTS`, static fallback) and sign-once rebroadcast landing with an authoritative final status/`getTransaction` check (`expired` requires proven expiry, otherwise `unknown`).
  - Fee harvest hardening: claimed-fee legs convert independently, so one failed leg no longer abandons the other; failures emit a structured warning, warning memory, and a durable `fee_conversion_failure` CLAIM event.
  - Opt-in runner sell ladder (`engine/cycle/runner-sell-ladder.ts`): above-market single-sided Token-X ask bands for runner entries, reusing the existing range guard.
  - Profitability report: `prism report` (markout cohorts at 15m/1h/4h, capital-time metrics, ASCII PnL charts, optional Meteora Data API GROSS history tagged `meteora-datapi-gross`), a `prism_report` MCP tool, a `portfolio history --charts` section, and an opt-in `includeAnalytics` block on the harness read model.
  - Every new env key is registered in the config registry, `docs/environment.md`, and `.env.example`; runner harvest posture (`FEE_DESTINATION=accumulate-sol`) documented.
  - Review hardening: an UNRESOLVED live ENTER (broadcast, landing not provable) is persisted as pending verification and freezes further entries for the cycle instead of rolling back funded prep swaps (a retry would duplicate the entry); the dynamic priority-fee estimate refreshes in the background, is retired on failure/static fallback, accepted at a valid zero, and applies to versioned transactions too; landing reads are bounded by the full provider-rotation budget; crowding screening treats a range outside the fetched bin window as unknown and screens the paper ladder's funded legs; the sibling guard requires both volume and fee-yield dominance; the sell ladder compares its deposited width against the range cap and normalizes the gap the adapter cannot fill; report markouts stay UNKNOWN when the per-pool history cap discarded their prints, open positions get snapshot capacity first, and SOL PnL renders in SOL units; fee-harvest legs distinguish an unresolved submission from a known non-conversion and keep per-leg evidence.
  - Final review pass: a multi-provider send keeps an earlier ambiguous attempt's evidence when a later provider answers with a definite refusal (the swap/ENTER stays UNRESOLVED, and a payload a provider already refused never reaches the read pool); an unmeasured converted-fee receipt makes the harvest aggregate UNKNOWN instead of pricing a partial subtotal as complete; a pending-ENTER context that failed to persist stays available in memory and is retried at reconcile, a failed lookup holds the pool unresolved instead of adopting a zero-basis row, a failed row save keeps the context, and the configured TP ladder + invalidation stop are restored when the landing is resolved; a consumed proposal whose delete and status writes both fail gets a durable non-replayable marker; and the report coverage line separates the range-bar render cap from closed-cohort truncation.

### Patch Changes

- 59a0087: Fix live accounting-truth, pool-discovery depth, and hot-window freshness bugs: keep healthy per-axis universe depth with a server-side TVL floor, persist position leg mints and direct-leg atomics, attribute orphan settlement sweeps back to recently closed positions, use authoritative adapter mints on scan disagreement, reprice unpriced direct legs at finalization, ignore unused zero-amount legs in exit pricing, hold settlement groups unconfirmed when a chunk-remainder persist fails, capture partial-close deltas, surface empty hot-window depth bands as config conflicts, refresh stale hot-window candidate stats, and guard volatility exits against blind/stale reads while adding bounded retry on post-close delta reads.
- b6e8955: BR 19/21: batch active-bin slice reads across the scan set, serve immutable cached bin prices without redundant slot reads, and fetch split bin-array windows in one JSON-RPC batch.
- 28e5421: BR: reuse launch-radar Data API rows (BR: 22), defer GoPlus token-risk to the per-pool gate (BR: 24), trim Gecko intraday OHLCV requests, and hydrate token metadata from Data API rows (BR: 25b).
- 3ea96ef: BR 23/25a/27/20: sliced position-mark reads (1,192 B shares slice + 8 B range slice, cached ±20 bin-window reuse, minimal covering bin slices, fail-closed full SDK fallback), 72-byte SPL token-account `dataSlice` reads, 82-byte batched mint-authority slices, one wallet-wide position-head fetch per cycle, Data-API gate-before-RPC fast rejects for positionless pools, bounded HTTP `getSignatureStatuses` confirmation polling (no unmetered WebSocket handshake), and a measured >=50% total wire-byte reduction proof on both `paper-rotation` and `live-bidask`.
- cf799e9: BR 18: raw-wire byte meter and full-cycle scan benchmark baseline — tracks decoded vs wire response bytes (Content-Length or opt-in raw decompress capture), realistic HTTP request overhead, per-host/per-RPC-method breakdowns with cache hits, and a `recordWebSocketBytes` hook, plus deterministic paper-rotation and live-bidask wire baseline fixtures.
- 5e40287: BR: 26 — Rust `prismd` now reuses one pooled HTTP client with gzip/brotli/zstd compression and replaces full-account LbPair, BinArray (`getProgramAccounts`), and wallet token-account reads with PDA-derived/`dataSlice` reads plus bounded TTL caches, cutting `prismd` wire bytes substantially.
- e1a3b92: BR: 28 — Meteora Data API `filter_by` discovery + comma-delimited multi-pool detail batching, DexScreener 30-pair batch + ETag/304 revalidation, GeckoTerminal `/pools/multi/` + native `aggregate=15` OHLCV with local 2h aggregation and a shared pacer, `DLMM.createMultiple` cold-client prefetch, exact zero-RPC `getFeeInfo()` base-fee rates, Jupiter Price v3 50-ID chunking, Helius DAS `getAssetBatch`, and broadened token-risk prefetch.
- ad8566e: chore(toolchain): upgrade to Bun 1.5.0 and adopt `bun check --no-script`

  - Bun pins moved together to `1.5.0`: `packageManager`, `engines.bun` (`>=1.5.0`), `bun-types`, both Dockerfile `FROM` tags, `BUN_VERSION` in every workflow, the `prism.sh`/`install.sh` runtime gates, `prism doctor`'s `checkRuntime` floor, and the install/semver tests.
  - `bun run lint` now runs `bun check --no-script` (Bun's native multi-threaded type checker) before `oxlint`. `tsc --noEmit` stays available as `bun run typecheck:tsc`. The `@effect/tsgo`/TypeScript/oxlint/tsgolint cluster is unchanged.
  - Daily DB retention now calls a guarded `Bun.gc(true)` after the prune + SQLite lifecycle maintenance, returning freed prune pages to the OS once per day on small boxes.
  - `rust-host` CI gained `cargo clippy --all-targets -- -D warnings` (host is at zero warnings since #510).
  - The compiled-binary/AOT path stays informational: Bun 1.5.0 still reproduces `exports_esm is not defined` (JIT) and `exports is not defined` (AOT) via the anchor ESM bundle — oven-sh/bun#42664 / oven-sh/bun#51171.

- a09ad43: Harden the Cloudflare workers: least-privilege bindings (remove unused `BACKUPS`/`MEMORY`/`TELEGRAM_BOT_TOKEN`/dead bot URL env from the API worker, add `TELEMETRY_ARCHIVE` to generated test bindings, use `satisfies ExportedHandler<Env>` with `ExecutionContext`), bounded JSON request bodies (413 on oversized Content-Length or streamed payloads), payload validation for error telemetry/feedback/revenue/installs/fee-wallet, strict 32-byte base58 Solana address and `platformFeeRate` (≤10%) validation, fail-closed `/v1` auth middleware with explicit public/admin/bot-secret allowlists, SHA-256 digest `crypto.subtle.timingSafeEqual` secret comparisons, no runtime DDL in `rateLimitHit`, deferred sampled `api_keys.last_used_at` writes via `ctx.waitUntil`, structured JSON logging with redacted URLs/tokens, and Workers Observability logs/traces enablement.
- 3e0c716: Storage and log lifecycle hardening for long-running boxes: chunked SQLite retention pruning (audit, snapshots, Raydium snapshots, new `signal_snapshots` retention), hard TTL/row bounds for `vec_memory`, 64 MiB WAL journal limit + periodic optimize/checkpoint/incremental vacuum + 0600 DB files, offline-safe `prism db compact` (lock-guarded, legacy audit JSON compaction, VACUUM, incremental auto_vacuum, dbstat/row reports), lock-guarded restore with `--force` warning and `--keep` backup rotation, gzip audit/engine log rotation with configurable size/count and 0600 permissions, full secret redaction on console/setup/engine output, and bounded process-lifetime Map/Set caches in the engine and adapter.
- c830dc9: Fix profitability, execution-capacity, and paper-parity leaks: six-window stable expected-profit fees with single-charged swap cost, hot-window churn-guard exemption, SOL budget reservation committed only after the exit-impact gate, paper mark leg-share preservation across rebalance, round-robin positionless pool rotation under `SCAN_CYCLE_BUDGET_MS` plus TVL-drop pool-state reuse, bounded post-entry wallet-delta snapshot retry, `TA_EXHAUSTION_MIN_NET_USD` buffer, and doctor surfacing invalid config fallbacks.
- 65ec959: fix: resolve recent PR review regressions — refuse/redact credential-bearing RPC URLs in profiles and config show, serialize TX-history sweeps and preserve dispatch pacing after late timer wakes, gate launch net yield on the post-`MAX_ENTRY_SIZE_PCT` size, correct min-ticket conflict remedies, exempt `release/*` branches from the changeset gate, and isolate canary publishing from main CI cancellation.
- 931cacc: chore(formal): reconcile the Lean `dynamic_max_ticket_cents`/percentage-ceiling kernels with production semantics, wire all previously unlinked kernels and parity vectors, add Settlement/PositionsRisk/Proposals/Cooldown everystate TLA+ models (zero Java) with negative controls and a real trace-conformance test, and harden the verification gate (Lean soundness grep, `LEAN_PARITY_REQUIRED=1`, complete `.cfg` registry).
- 4d88a99: Formal coverage for the merged Wave 3/4 financial & safety invariants: add Lean 4 kernels and universal laws (zero `sorry`/`axiom`) for time-in-range bounds and monotonicity (#504), the σ-adaptive range half-width under the 70-bin single-position ceiling, slot-aware equal-slot entry sizing bounds, the hard-capped priority fee (#506), compound allocation headroom/target caps and the paper liquid-fee conservation identity (#509), the 4-part PnL decomposition and B1 equity-conserving rebalance (#511), and deterministic Token-2022 dangerous-extension rejection soundness (#514) — plus `prism-kernels` CLI probes and differential TS↔Lean parity vectors in `bench/lean-parity.test.ts`.
- 1f9d305: Add opt-in live execution protections with inert/off defaults: env-only secret `SOLANA_SEND_TX_RPC_URL` for dedicated private transaction submission, hard-capped priority fees (`PRIORITY_FEE_MICRO_LAMPORTS`, `EXIT_PRIORITY_FEE_MICRO_LAMPORTS`, `MAX_PRIORITY_FEE_LAMPORTS`) with optional Jito dontfront marker (`JITO_DONTFRONT_ENABLED`), and a pure US-equity market-hours guard for RWA pools (`RWA_MARKET_HOURS_GUARD_ENABLED`, `RWA_MINTS`, `RWA_PRE_CLOSE_BUFFER_MINUTES`).
- d5ae23c: Fix OOR overstatement and equal-slot small-equity sizing: add pure range-stats (`estimateEmpiricalTimeInRange`, exact geometric total-width gate with `[range-width]` skips under the 70-bin cap, realized lifetime inRangeMs/trackedRangeMs metadata), require explicit time-in-range in expected-profit/runner net math with stable-window runner bleed fees, add `MIN_REBALANCE_NET_BENEFIT_PCT`, add `ENTRY_SIZING_MODE=slot-aware`, thread `ENTRY_SIZE_FLOOR_USD` and `MAX_OPEN_POSITIONS` equity conflicts into config diagnostics, add `MARKET_SCAN_EXCLUDE_STABLE_PAIRS`, opt-in `EXIT_IMPACT_NORMAL_LANE_ENABLED`, and net-if-closed PnL analytics.
- 51bc8e5: Harden ops surfaces: atomic identity-checked dev lockfiles (compiled-binary detection, corrupt-lock grace, orphan temp cleanup), updater safety (refuse update while engine runs unless `--force`, atomic staged install swap, profile-scoped `version-installed-at`, HTTPS-only download/manifest URLs, canary pre-publish `curl -fsSL` asset validation, installer WAL/SHM preservation + rollback copy, derived manifest `min_cli_version`), systemd unit fixes (stop timeout/signal + shadow prose comments), backup restore path-traversal containment and PRISM_DATA_DIR/profile DB discovery with missing-source warnings, config migration preservation for `.env` default-equivalent values shadowing non-default `config.toml` values plus single-query config metadata reads, wallet/setup/keystore/API/error-reporter security hardening, and HTTP status server DNS-rebinding protection with defect-to-500 handling and engine unhandledRejection/graceful-interrupt handling.
- c05f9df: Paper & backtest live-fidelity calibration (W3-FIDELITY): shared execution-reality + fidelity-calibration modules; paper entry overhead and refundable rent-lock cash accounting; non-major exit settlement shortfall with dyadic chunking; conditional fee-conversion cost; conservative stable-window measured fee basis and zero tick-0 accrual; distribution-aware/current-value paper fee share with separate farm-reward accrual; fixed `applyEconomicRebalance` equity conservation (B1), capped legacy replay fee share (B2), removed invented drift re-entry (B11), AppConfig-driven risk/range defaults (B4), walk-forward train/test splits with no-lookahead config selection (B6), block-bootstrap CIs and a 3×3 slippage × fee-haircut stress grid (B10), 4-part LVR PnL decomposition in paper exits and backtest output (`--json`), and the `prism audit-replay` live-cohort calibration CLI.
- 55081f4: Add the paper-only Shadow Hedge & Net-After-Hedge Attribution overlay (`engine/hedge-model.ts`, `HEDGE_SHADOW_*` config): a pure simulated short sized to the actual token-X quantity held in each paper LP position, with funding drag, fee/slippage rebalance costs, metadata-persisted state, net-after-hedge attribution stamped on paper EXIT events (unhedged `realized_pnl_usd` baseline untouched), optional `shadowHedge` CLI JSON output, and a fail-closed config guard refusing `HEDGE_SHADOW_ENABLED=true` when `PAPER_TRADING=false`.
- 073498b: Add Phase 0 modularization guardrails: a shrink-only file-size ratchet, a static unused-export audit with a burn-down baseline, a pinned gitleaks secret-scan CI job, and an offline agent contract eval suite. Bump `tsdown` to 0.23.11; hold `@solana/web3.js`, TypeScript/oxlint (Effect tsgo support), and the Cloudflare vitest 4 pool per the documented dependency review.
- e6b6627: Phase 1A god-file modularization: extract the helper and execution prefix above
  `program` in `engine/program.ts` into focused `engine/cycle/*` modules
  (System One runtime, proposal dispatch, paper economics/execution, position
  reconcile, live entry/exit/rebalance dispatch, pool-state hydration and shared
  policy/context helpers) while keeping `AllServices` and `buildLayer` in
  `engine/program.ts`. Replace the remaining raw `try/catch` parsing boundaries
  with the shared safe JSON/Effect helpers, shrink the unused-export baseline, and
  tighten the `engine/program.ts` file-size ratchet from 25,990 to its measured
  17,862 lines. Move-only for behavior; no decision or accounting changes.
- a7056d9: Phase 1B god-file modularization (move-only): extract the pure adapter leaves
  (`engine/adapter/types-and-constants.ts`, `discovery.ts`, `entry-planning.ts`,
  `withdrawal-settlement.ts`) out of `engine/adapter-service.ts` and the pure
  config parsing/warning policy (`engine/config/parse.ts`,
  `engine/config/warnings.ts`) out of `engine/config-service.ts`, then tighten
  both file-size caps to their measured close (9,302 and 4,490 lines). No logic,
  signature, warning-text, or public-surface change; settlement/PnL arithmetic is
  unchanged and still pinned by `bench/lean-parity.test.ts` and
  `bench/pnl-cycle-audit.test.ts`. The import-boundary allowlist stays at the
  single 17-module SCC: effectful config validators that need `errors.ts` stay in
  `config-service.ts` until the Phase 6 section split. The plan ADR now assigns
  every allowlisted file an owning phase (D1/D2) and records the validator
  boundary (D3).
- 9ef5b9f: refactor(phase2): split `engine/services.ts` into domain contract modules under `engine/contracts/*`, compose `DbApi` and `AdapterApi` from cohesive domain/capability sub-interfaces, and remove the last 17-module SCC allowlist so the engine/CLI/ops import graph is cycle-free.
- 1ab2e94: Phase 3 god-file modularization: extract the live per-pool `evaluatePool` scan
  kernel and cycle orchestration helpers out of `engine/program.ts` into focused
  `engine/cycle/*` modules (cycle state/startup, scan universe, idle redeploy,
  pool screening/valuation/exit/rebalance/entry lanes, decision tail, fee claims
  and post-cycle maintenance). Add a live-vs-replay parity harness over synthetic
  scenarios (`bench/live-vs-replay-parity.test.ts`). `engine/program.ts` drops to
  a thin composition root and its file-size ratchet entry is deleted. Move-only
  for behavior; no decision or accounting changes.
- ec4e2be: Phase 4 god-file modularization: split `makeAdapterLive` into explicit capability factories under `engine/adapter/live/*` (runtime context, prices/metadata, bin slices, market/pool reads, wallet/positions, swaps, entry, exit, claims/rewards) so `engine/adapter-service.ts` is a thin composition and drops off the file-size ratchet. Move-only: no behavior, retry, breaker, or fail-closed semantics change.
- 070cd2e: Phase 5 god-file modularization: split `DbLive` into domain stores under
  `engine/db/*` (positions, position events, settlements, proposals, snapshots,
  signals, audit/memory/System One, candidates/operations, paper lanes) over a
  shared connection/row-mapping context. `engine/db-service.ts` is now a thin
  composition root and drops off the file-size ratchet. Move-only: no schema, SQL,
  or behavior changes; every statement, row mapper, transaction, and
  `COALESCE(closed_at, ?)` / `BEGIN IMMEDIATE` approval guard is preserved.
- 7ab7b38: refactor(phase6a): split `ops/backtest.ts` and the largest CLI modules (`config`, `portfolio`, `doctor`, `update`) into cohesive modules under `ops/backtest/*` and `cli/lib/*`, bringing every module below 1,000 lines and removing `ops/backtest.ts` and `cli/config.ts` from the file-size ratchet.
- c31e692: Phase 6B god-file modularization: split `engine/config-service.ts` into
  `engine/config/types*.ts` and cohesive `engine/config/sections/*` loaders,
  `engine/autonomous-runtime.ts` into `engine/autonomous/*` (safety pauses, daily
  baseline, settlement retry/execution/actualization, orphan sweeps), and
  `engine/tx-history-reconcile.ts` into `engine/tx-history/*` (types, DLMM
  decoding/event folding, sweep, RPC endpoint pool, HTTP chain). Each entry point
  is now a thin composition/barrel under the 2,000-line default cap and all three
  `FILE_CAPS` entries are removed. Move-only: no behavior, schema, or public
  export-surface changes; import boundaries stay at the same single allowed SCC.
- 47a7164: Harden engine resilience and secret hygiene: unified RPC URL/text redaction across logs, errors, config display and doctor; sticky-primary RPC pool with long 401/402/403 quarantine and `-32601` capability rotation; no silent public fallback injection behind paid/keyed primaries; preserved multi-key Helius URLs and `SOLANA_RPC_FALLBACK_URLS` alias; multi-leg send-RPC pool with read-pool fallback on the same signed bytes; chunked mint-decimal batches and slower confirmation polling; direct single-account pending-close resolution; durable prepared-settlement guard and non-transient settlement terminalization; held-position EXIT evaluation when entry gates fail, with paper marks priced from cached pool state no longer voting on mark-dependent exits; graceful SIGTERM cycle drain with WAL checkpoint and clean DB close; Jupiter advisory/execution breaker split (one shared pacing schedule, per-lane 429 breakers); and measured-source/zero-TVL false-EXIT guards.
- f7ae999: Add fail-closed runtime invariant assertions for core money and position-state boundaries (`engine/invariants.ts`: finite/non-negative/positive numbers, non-empty identities, position records, entry-size outputs, settlement inputs, fee-conversion outputs) and adopt Effect v4 `Schema.TaggedError` for `InvariantViolationError` and the engine's pure domain errors.
- d6f6041: Harden the Rust `prismd` host (kill/reap + breaker + env-scrubbed Lean subprocesses, centralized SQLite WAL/permission/retention policy, secret URL redaction in every error path, bounded HTTP bodies, RPC commitment/`error: null`/Jupiter batching, bin-history lock/prune and status-listener timeouts, zero clippy warnings) and formally verify the Shadow Hedge (`#493`) plus merged `#490`/`#491` invariants in Lean 4 with universal theorems and TS differential parity vectors.
- 26d4f2c: feat: empty ATA rent reclaim (`prism reclaim-rent` + live sweep), deterministic raw-TLV Token-2022 safety gate, remote Jupiter swap transaction/simulation verification with dynamic CU + blockhash expiry, GoPlus transfer-hook hard risk decoupled from Jupiter, platform-fee Token-2022/rent guard, reward-claim rent floor, and pre-broadcast 1232-byte tx-size guard.
- 7a0b30f: Pruned low-value tests and added high-value E2E restart, property/fuzz, API fixture contract, deterministic Tear lifecycle models, and expanded mutation-smoke coverage; wired `test:tear` into verify and CI.
- 925cf67: System One upgrade: models.dev capability/limit guardrails, versioned atomic judgment contract, Clef-2 + Gemini Decision 2 + TypeSafe/OpenRouter/Ollama multi-provider adapters, 64–1,000 question single-pass multi-pool batching, SQLite verdict persistence with outcome linkage, durable pre-dispatch budget reservations (restart-safe spend caps), `prism systemone report` (Brier/reliability/expectancy lift), and `prism status --json` System One summary.
- 413d97c: Fix five TLA↔TS divergence sites, add formal specs for PR #523's proposal-consumption, transaction-landing, and daily-drawdown protocols, and de-flake the RPC redaction complexity tests: cap the entry-size floor by the hard ceiling, approve proposals only for the reviewed row instance under the write lock with a post-lock freshness clock, fail closed on unsized/non-finite ENTERs (Lean AX-P synced for zero-floor zero-size), require recovery evidence before any daily-drawdown pause resolves (canary rollover no longer clears a still-breached pause; resolve/arm never share a pass), preserve `closed_at` across settlement re-finalization, and add `ProposalConsumption`/`TxLanding`/`DailyDrawdownLatch` everystate models with must-fail negative controls.
- de37b0f: chore(tooling): harden build packaging, boundaries, and test hygiene

  - Production bundles drop sourcemaps and unused type declarations: `dist/` falls from **39 MB to 13 MB** for the full engine + CLI release build (`bun run build` alone: 16 MB → 5.15 MB). Nothing in the repo, CI, or the installer consumes `.map`/`.d.mts` files.
  - `bun run verify` now runs `bun run build`, so a broken production bundle fails the local gate.
  - `scripts/check-import-boundaries.ts` detects static circular dependencies across `engine/`, `cli/`, and `ops/` (Tarjan SCCs, `.js`→`.ts` NodeNext resolution). The real cycles it exposed (support-range/types, logger/services/state-service) are removed; the remaining `services.ts` type-only hub is explicitly allowlisted by its FULL SCC membership (not a representative path, so a new module joining it fails the check), with the follow-up to move those shapes into `types.ts` (PR #515 owns the `db-service` edge).
  - `scripts/check-toolchain.ts` proves `effect-tsgo patch --oxlint` is actually active by asking the installed CLI for its `effecttsgo` rules, so a swallowed `prepare` failure cannot silently disable Effect lint.
  - Vitest retries are scoped to integration suites that spawn subprocesses or drive wall-clock budgets; unit tests get zero retries.
  - `bench/raydium-cli.test.ts` closes its seeded SQLite writer deterministically, removing the WAL sidecar race that intermittently produced `SQLITE_CANTOPEN` in the `--stored` subprocess.
  - `bash bench/install.test.sh` is hermetic (curl stub, no live GitHub) and aligned with the current installer (fail-fast Bun check, end-of-install `bun`/`prism` verification, current env defaults).
  - New `bench/anti-slop-plugin.test.ts` exercises the built anti-slop Oxlint bundles through the CLI (registry + all five representative rules), and the import-boundary negative controls now cover cycle detection.
  - Removed dead `RevenueState`/`FeeCalculation` exports from `engine/revenue.ts`; `engine/venue-paper.ts` stays (imported by `bench/venue-paper.test.ts` and the Lean parity vectors). AGENTS.md points at `node_modules/effect/AGENTS.md` for Effect idioms.

- 19215e5: W3-AX UI/UX, multi-harness AX, automated GitHub feedback reporting, and operator playbooks: add a unified DB-backed harness read model shared by `prism status --json`, MCP, the agent HTTP API, TUI, and watch (active + pending-close positions from ONE SQLite read snapshot, closed-ledger realized PnL in USD and SOL, safety pause, active proposals, settlements with unknown-vs-zero notional, last-cycle health, diagnostics, instance/profile fingerprint); extract `cli/runtime.ts` and route `--json` logger/stdout noise to stderr with bounded `status --json --limit` and zero-RPC `--offline`; surface safety-pause/proposal banners and preserve last-good frames with stale badges in reactive TUI/watch/OpenCode plugin (non-TTY ANSI-free, compiled-binary safe self-spawn); make MCP read tools truly read-only (SQL-side expired filtering, no pruning), report `healthy` only on a known fresh cycle with readable pause/settlement state, add compact filterable decisions, structured MCP errors, new read-only `prism_diagnostics`/`prism_health`/`prism_settlements`/`prism_managed_pools` tools, `sourceAgent` attribution validated after precedence/trim, and hardened HTTP `/health`/`/status`/`/proposals`/`/diagnostics`/`/settlements` (pool-filtered decisions before limiting); add `prism feedback --github` + MCP `prism_feedback` with best-effort secret/PII redaction (configured secret env incl. send-TX/history RPC endpoints, whole URLs to scheme+host so path-embedded QuickNode/Triton/Alchemy keys never leak, userinfo/query/fragment, quoted JSON credential fields, private keys, wallet addresses, common USD balance shapes, local paths/usernames), sanitize diagnostics string values before serialization, non-zero `--json` exit on error, and safe `gh` argv submission; expand `prism doctor` with custom-SQLite-before-open `PRAGMA quick_check`, identity-checked stale `dev.lock` in the engine's resolved config dir, full-`0700` permission repair, comma-split RPC-pool host classification, TX-history public-RPC, unknown `PRISM_*` env/config typos, honest `--fix` reporting, and `ENTRY_SIZE_FLOOR_USD`/hot-window conflicts; add read-only `prism audit-ledger --json` (the fidelity calibration command keeps `prism audit-replay`); and add operator playbooks for humans and System Two harnesses.
- 57f4bbc: chore(docs): unify agent instructions into `AGENTS.md` (`CLAUDE.md` and `GEMINI.md` symlinks), modernize Effect v4 / testing / formal-verification guidance, refresh the `prism` skill, and harden `docs:audit` checks.
- b4174e2: chore(deps): upgrade all upgradeable dependencies to latest

  - Root: `@opentui/core`/`@opentui/solid` 0.9.19, `everystate` 0.4.13, `@modelcontextprotocol/sdk` 1.32.3, and `fast-check` 5.0.1 (migrated property/fuzz tests to namespace imports and awaited `fc.assert`). Kept the `@effect/tsgo`/TypeScript/oxlint cluster and DLMM Solana peer pins intact.
  - Cloudflare: Effect 4.2.1 across workers/infra, Alchemy 2.0.0-beta.88 with the split `@alchemy.run/cloudflare` provider, Hono 5.0.3, Vitest 4.1.12, `@cloudflare/vitest-pool-workers` 0.23.0, Wrangler 4.176.0, esbuild 0.28.2, and Bun 1.4.5.
  - OpenCode plugin: pinned `@opencode/plugin` 2.6.4.
  - Rust: rusqlite 0.44.0, base64 0.23.1, rustls 0.23.49, serde_json 1.0.157.
  - Lean toolchain bumped to v4.37.1 across `lean-toolchain`, CI, release workflow, and README; proofs and parity vectors pass.

- 3f1e03e: Add the typed, versioned venue protocol capabilities registry (`engine/venues/registry.ts`) with a fail-closed live-execution guard (only Meteora DLMM is live-enabled; Raydium CLMM, Orca Whirlpool, and Meteora DAMM v2 are paper-only by construction, with `RAYDIUM_LIVE_ENABLED` forced off at config validation), and extract the duplicated CLMM paper simulation math into the shared `engine/venues/clmm-paper-kernel.ts` used by the Raydium CLMM and Orca Whirlpool lanes.
- fe49b4b: Retarget the curated mutation smoke entry for the proposal store split and tighten the live-vs-replay parity harness to derive replay metrics from the same scenario fixture as live inputs.

## 0.7.3

### Patch Changes

- edaf1d0: Treat pre-chain `SWAP_QUOTE_FAILED` entry-prep failures as entry funding conditions: in SOL-funded mode they no longer count as pool failures or arm the `execution_failures` safety pause, and they now arm the existing 30min–6h per-pool entry-failure backoff so an unfillable quote (e.g. guaranteed output below the token deficit) cannot retry every cycle and stall the scan loop.

## 0.7.2

### Patch Changes

- 354c0e4: Preserve normal-lane TP ladders at the accepted `TRAILING_STOP_PCT` boundaries `0` and `1` (invalid stops still fail closed), keep breaker-denied DefiLlama chunks out of the request cache so a concurrently closed breaker can serve later requests, and record the credited priced partial reward sum on autonomous exit sweeps so settlement prior-reward subtraction matches the cumulative credit even when another swept reward was unpriced.
- 2cfeb23: Settlement finalization no longer double-counts exit-swept fees or LM rewards: sale-derived realized PnL and actualization residuals now use pre-sweep cumulative fees/rewards because the sweep proceeds are already inside the settlement withdrawal/sale total. Held-position pools also count as managed pools for the ENTER guard, so a second position up to `MAX_POSITIONS_PER_POOL` is no longer skipped as unmanaged.
- 6833787: Fix four engine validation/cache bugs surfaced by a Tear scan: TP-ladder configs reject negative/non-finite rungs, fractions, and invalid invalidation stops (persisted ladders normalize ascending targets and unit-bounded fractions); token-metadata cache deserialization rejects non-finite/malformed numeric fields and treats non-finite timestamps as stale; DexScreener normalized cache keys include the resolved endpoint so alternate base URLs never cross-serve pool stats; hot-window ENTER fails closed on non-finite TVL/entry size or invalid depth config.
- 16a5449: Fix four stateful guard bugs surfaced by Tear models: stale in-flight fetches no longer repopulate `BoundedTtlCache` or evict newer fetches after `clear()`, future-dated copy-signal observations are pruned instead of bypassing retention, bid-ask flips fail closed when the 24h price change is unknown, and `PublicProviderBreaker` admits only one concurrent half-open trial.
- 477974c: Corroborate Data API TVL-drop exits against on-chain reserve TVL: a transient Data API TVL glitch while pool reserves are intact (observed as a $103.6k → $57.6k → $103.6k bounce with unchanged price/bins in paper A/B) no longer triggers a capital-protection EXIT. A failed or unusable on-chain corroboration read fails open to the existing exit, and genuine on-chain drains still exit.

## 0.7.1

### Patch Changes

- dfb69e4: Make TA exhaustion exits profit-only, and anchor rebalance interval/grace-floor/cooldown gates on the later of entry time and last rebalance so fresh positions cannot bypass them.
- 43b2455: fix(tx-history): isolate the TX-history backfill RPC pool from the adapter via `TX_HISTORY_RPC_URL` / `TX_HISTORY_RPC_FALLBACK_URL` (defaulting to the adapter URLs when unset) and add pool-wide TX-history JSON-RPC pacing via `TX_HISTORY_RPC_MIN_INTERVAL_MS` (default 250ms), so keyless history sweeps no longer burst public endpoints or compete with live adapter wallet reads.

## 0.7.0

### Minor Changes

- f124568: Add the bid-ask operator toolkit and a ready-to-run `profiles/live-bidask.toml` profile: a flag-gated **bid-ask flip-up** lane (OOR-below token bag re-listed as an above-market bid-ask ask ladder, with fee-density, falling-knife and cooldown guards), a **bonus-stage** token-side hold when price touches daily Fib support or the 15m/1h/2h supertrend (time-boxed with an invalidation stop), a **TP re-arm** ("repo bawah") path that skips the post-TP cooldown and arms a below-market single-sided quote bid on the next ENTER, a **short-window volume** hot-window trigger (1m/5m traded volume from rolling-24h snapshot deltas), and a per-lane entry strategy shape for hot-window entries (`HOT_WINDOW_ENTRY_STRATEGY_TYPE`, default `spot`).
- 2e08624: Paper-only multi-venue research lanes and a disabled live-execution seam (no live venue execution, no Meteora DLMM behavior change):
  - feat(venues): paper-only Orca Whirlpool simulation lane (#462) — opt-in behind ORCA_PAPER_ENABLED + PAPER_TRADING, isolated orca_paper_positions ledger (schema v44), read-only `prism orca-paper` report, with Lean orca_* kernels/laws and TLA+ OrcaPaper fixed/buggy configs.
  - feat(venues): disabled Raydium CLMM live-execution seam (#461) — venue-agnostic live contract plus a Raydium CLMM adapter behind an injected SDK-shaped port; RAYDIUM_LIVE_ENABLED defaults false, the production port fails closed until the official SDK is pinned, and nothing is wired into the scan loop.
  - feat(research): paper-only SOL deep-bid research lane (#463) — isolated paper research lane and profile (profiles/paper-sol-bid.toml) that refuses to load outside paper trading.
- 45f92f2: Add the pool-kind foundation for multi-venue/multi-chain expansion: a pure `engine/pool-kind.ts` taxonomy (DLMM, DLMM Pro, Orca Whirlpool, Raydium CLMM, Uniswap v3/v4, CPMM) with exact program-id classification, unified `spacingBps`, scheduled-fee maths (`feePctAt` / closed-form `expectedAverageFeePct`), and a fail-closed ENTER-eligibility guard for tick venues (activation + circuit-breaker state must be known-open). `PoolState` and `DiscoveredPool` now carry optional `poolKind`/`spacingBps` (the live adapter tags `dlmm`; no behaviour change), and the market gate rejects known non-dlmm pools as shadow-only until a venue adapter exists. Design and phased roadmap in `docs/plan/2026-12-15-multi-venue-poolkind.md`.
- 9714ce0: Add the opt-in, paper-only **support-anchored asymmetric range** normal-lane mode (`SUPPORT_RANGE_*`, default OFF) and `profiles/paper-support-range.toml` for a $300-capital A/B run: lower bound derived from nearest credible daily Fib/Supertrend support (else default −50%, widened to −70% on TA extreme peaks or far-below support, fail-closed on unknown TA/broken support), modest upper band, bin alignment and on-chain/rebalance width caps; shared 50:50 quote/base two-sided entry allocation target across live adapter + paper execution with existing single-sided funding fallback; explicit support-invalidation/timebox paper exits; Lean kernels/laws + parity vectors; docs (`docs/support-range-lane.md`, `docs/environment.md`).

### Patch Changes

- 972dcc3: Fix live entry-overhead measurement and unpriced-close handling: prep swaps now read the confirmed tx fee via a fee-only evidence method (their native SOL delta is non-positive, so the old output reader returned null and poisoned `entry_overhead_usd`), non-SOL pools capture native SOL rent/fee at entry and include the matching rent refund in exit gross proceeds, and mutation wallet-delta snapshots read only the relevant mints across both token programs plus forced native SOL (fresh, cache-free, independently bounded, never the degraded cached holdings map). Exit accounting also falls back to the SDK position snapshot when an SPL leg's measured delta is zero against a positive snapshot (stale post-close holdings read), preventing phantom token-leg losses and ensuring withdrawn tokens are attributed for settlement. Exit metadata keeps unknown entry overhead as null and attributed exits emit the unpriced warning.
- 09a7ca6: Make the TX-history backfill sweep work with zero paid keys: it now rotates over the same deduped multi-RPC pool as the adapter (`parseRpcPoolUrls(primary, fallback)` — a 429-exhausted Helius leg parks and fails over to the keyless public legs instead of wedging the watermark), and when no Helius host/key is configured (or the enhanced fetch fails) it falls back to a keyless standard-RPC scan — DLMM candidate detection by instruction decode and wallet token deltas from `getTransaction` pre/post token balances. Helius enhanced is now optional. Watermark semantics are unchanged: it still advances only on a complete sweep.

<!-- Version headings in the generated `## X.Y.Z` format are owned by Changesets (.changeset/config.json): never hand-add a heading for an unreleased version — the generator inserts its own heading and a hand-added one becomes a duplicate. The bracketed headings below are the pre-Changesets history. See docs/versioning.md. -->

## [0.6.1] — 2026-12-15

### Added

- **Paper-only Raydium CLMM simulation lane (#456).**
- **Dynamic percentage-based entry ticket sizing (#460).**

## [0.6.0] — 2026-12-15

### Added

- **SOL-denominated daily drawdown telemetry + opt-in gate (#458).**

## [0.5.0] — 2026-12-15

### Added

- **Read-only Raydium market data observability (#455).**
- **Multi-venue expansion ADR (#452)** — Raydium AMM v4/CPMM/CLMM, Orca Whirlpool, Meteora DAMM v2.

## [Unreleased]

_Pre-Changesets accumulation from the 0.4.x line (there was never a v0.4.0 tag); kept verbatim below, not regenerated._

### Added (v0.4.0)

- **CLI/MCP harness control + System One (Clef-2).** Jev renamed to System One (Cloudflare Workers AI REST direct from the local process, `SYSTEMONE_CACHE_TTL_MS` verdict-cache cadence, shadow-only + paper stress-halve soft gate). Sync ACP/OpenClaw/Hermes transports deleted; harness writes go through the `prism propose` → human `prism approve` DB queue (`proposals` table, migration v38) and the in-tree `prism mcp` stdio server (no approve tool). `AGENT_PROPOSAL_MODE` collapsed to `autonomous | supervised`; EXIT is never held.
- **Layered config overhaul + versioned migration.** One boolean parser and warn-don't-silently-fallback validation (`validatedBoolean/Enum/Number` + warnings collector, surfaced by `prism doctor`), known-keys registry, band-inversion guards, empty-as-unset layering, DB specs for string/enum/pubkey-list knobs. Setup/postinstall no longer pin strategy defaults into `.env` (they shadowed profiles); blank watchlist defaults to market-scan; `prism dev` exits when no pool source is configured. New profiles: `paper-fallen-angel`, `paper-rotation`, `paper-autonomous-shadow` (lane classification in `docs/environment.md`).
- **BREAKING (config v0 → v1): `prism config migrate`.** Existing boxes must migrate: secrets stay in `.env`, tuning moves to `config.yaml`, default-equal pins and empty keys drop, unknown keys are quarantined, `JEV_*` renames to `SYSTEMONE_*`, `AGENT_PROPOSAL_MODE` values map (`veto`/`suggest` → `autonomous`, `full` → `supervised`), deleted `AGENT_*`/transport/credential keys are quarantined. Below v1 the migrate gate refuses to apply (exit 2, no writes) until a human passes `--acknowledge-breaking` after reviewing `--dry-run`; `--rollback` restores timestamped backups. See `docs/environment.md` → "Migrating an existing box".
- **BREAKING (config v1 → v2): tuning layer `config.yaml` → `config.toml`.** Shipped profiles are TOML (`profiles/*.toml`) and `prism config profile` refuses `.yaml` profiles with a migrate pointer; `prism config migrate` inventories a legacy `config.yaml` when no `config.toml` exists, writes `config.toml` (0600, `# prism-config-version: 2`), backs up both incumbents, then unlinks the yaml — an orphan `config.yaml` forces an apply even under a v2 `.env` marker. `--rollback` understands both backup formats and restores cross-format (safety-backing-up and removing the other format's live file). `prism config show` JSON `_meta.configYamlPath` is renamed `_meta.configTomlPath`. Below v2 requires a human `--acknowledge-breaking`. See `docs/environment.md` → "Migrating an existing box".
- **`prism config set` System One/proposal coverage + status counts.** Non-secret `SYSTEMONE_*`/`AGENT_PROPOSAL_*` knobs (incl. the mode enum) are settable via the DB sidecar; credentials stay `.env`-only. `prism doctor` warns when System One is enabled without credentials; `prism setup` templates the `.env` block; `prism status --json` reports pending/approved proposal counts. Formal coverage for supervised holds: Lean `supervisedHold` kernel + laws, TLA+ Policy autonomous/supervised invariants.

### Changed

- **Measured cost model (fee-capture audit).** Entry-prep swap costs (slippage + Jupiter `meta.fee`) are now booked into `entry_overhead_usd` (prep settled before the adapter snapshot and previously never entered PnL); `REBALANCE_GAS_COST_SOL` default 0.01 → 0.00003 and harvest floor $1 → $0.02 (measured base-fee tx costs — the old phantom gas made compounding a no-op); harvest gate fails closed on unpriceable pending; claim polling negative-cached; accumulate-conversion shortfall debited; farm rewards booked net of Token-2022 transfer fees.
- **Universe ranking/fetch.** Market ranking now uses the STABLE fee APR (min across windows) with the liquidity factor capped at 1.0; universe fetch is dual-axis (TVL + fee) by default with keep-last on truncated fetches; turnover band and launch wash cap are config knobs (`MARKET_SCAN_MIN/MAX_TURNOVER`, `LAUNCH_SCAN_MAX_TURNOVER`); launch ranking weights fee yield by √TVL.
- **Provenance-aware confidence + measured-hold knob.** Modeled (gecko/heuristic) fee/IL no longer votes through normal/launch/rebalance/HOLD confidence; `EXPECTED_PROFIT_HOLDING_MS` prices the expected-profit gate at a measured hold (0 = legacy proxy); entry-size floor respects its own caps and the configured micro floor.
- **Exit policy.** TA-exhaustion floored at dynamic economic maturity (break-even hold); trailing stop is equity-based (mark + banked fees) and exempts launch positions; rebalance grace floor (1h, bypass-scoped) caps grace-expiry churn; scheduler paces start-to-start so configured cadence is real.
- **Modeled-fee guards + replay parity.** Runner persistence ring measured-only; paper rebalance benefit measured-only; fee/IL EXIT requires known bin utilization; replay gets the live drift anchor, datapi-only fee accrual, concentration-aware fee share, ENTER range re-centering, prefilter-held exit handling, and modeled-cost-free lookahead-free win rates.
- **Post-merge rescan fixes.** Prep SOL pricing on non-SOL pools (was nulling realized PnL), momentum-boost wiring (was dead on the live lane), claim-poll cache hoisted to program scope (was recreated per call and never suppressed), TA maturity cliff guard, grace-floor bypass scoping, universe keep-last escape hatch, measured yield-regression baseline.

### Fixed

- **Paper fee accrual measured share (#324).** Paper accrual booked trailing-24h fees × the uncapped concentration model (25–50× for typical narrow ranges), overstating paper fee income ~5–15×. It now resolves through the measured chain in `engine/fee-capture.ts`: valued per-bin reserves (position per-bin liquidity vs the pool's active-bin reserves) × trailing-24h fees → stable-window fees × concentration capped at 5× → legacy path only on total outage. Every accrual CLAIM records its share/base/source inputs. Replay resolves through the same chain. Paper PnL comparability resets at this change — expect materially lower paper fee accrual on existing profiles.
- **Runner classification for non-market admission paths.** `isMarketRunnerPool` required bare `marketScanPools` (market top-K) membership, so a hot pool scanned via the watchlist, eligible autonomous candidates, or the launch radar was evaluated on the normal lane — the `[ta-gate]` extended-top damper blocked it forever and the launch dispatch never ran (field: PUNCH/SOL, measured fee APR ~8600%, 174 ENTER attempts, 0 executed, `[ta-gate]` 161×). Classification now evaluates against the admitted scan set (the ENTER unmanaged-pool guard's union: watchlist ∪ market top-K ∪ autonomous ∪ launch radar) with every safeguard unchanged — datapi-measured-only, persistence confirm cycles, drift floor, APR self-outlier suppression. The AX-R mint-authority size cap now also applies to runner pools admitted via non-market paths when its conditions hold (the renounce reject itself stays market-scan-only); the normal-lane `[ta-gate]` is untouched. Lean `runner_admitted` is plumbing-only (its membership Bool now projects the admitted union); parity vectors renamed accordingly.

### Added

- **Pool/LP explorer reads + shareable PnL card.** `prism pool <address>` (bins, per-LP ranges/fees/marks, per-bin owner shares), `prism lp <address>` (any wallet's open positions; closed positions are not reconstructed), and `prism share` (sealed sha256 own-ledger PnL card). On-demand ownerless sliced crawl + SDK position detail, capped and labeled — no indexer, no stored state. `prism portfolio history` gained a daily realized-PnL series (`--days`, UTC; unpriced closes counted as unknown, never $0). Adapter position reads now carry `owner`/`feeOwner`/`totalClaimedFee*`/`positionBinData` through `getPositionDetail`.
- **Snapshot capture columns (schema v30).** `pool_snapshots` persists leg mints, farm flags/APR, all six Data-API fee/TVL windows, per-pool base fee %, and bin-utilization/reserves scalars computed at capture — replay ticks restore them (legacy rows stay unknown). `PoolState` carries `baseFeePct` + `feeYieldWindows` from datapi enrichment.

- **Dead code is now a compile error.** `noUnusedLocals`/`noUnusedParameters` enabled in tsconfig and oxlint `no-unused-vars` set to error; the 58 findings it surfaced were fixed or deleted (incl. the dead `resolveFeeDensityBand` in config-service and the unused `legHasTransferFee` helper). The unwired `RevenueService`/`ReferralService` Effect tags were deleted — the referral impl was a dummy stub (`dummy_referrer`, count always 0) — while the revenue tier/fee pure functions moved to `engine/revenue.ts` (their only consumer, `cli/subscription.ts`, kept working).
- **Measured-ness is derived, not stored.** `PoolMetrics.volumeAuthenticityKnown`/`feeIlRatioKnown` boolean pair replaced by a single `provenance` tag (`StatsProvenance`); consumers call `hasMeasuredVolume()`/`hasMeasuredFees()`. Illegal flag/source combinations are now unrepresentable. Behavior-identical by construction (datapi = both measured, geckoterminal = volume only, heuristic/unknown = neither).
- **Import boundaries enforced mechanically.** New `scripts/check-import-boundaries.ts` (`bun run check:boundaries`, wired into `verify.sh` step 0 and the CI lint job): engine never imports cli/ops/bench, only `engine/run-engine.ts` imports `program.ts`, and production code never imports `bench/`.
- **Launch/runner helpers extracted from `program.ts`** into `engine/cycle/launch-helpers.ts` (19 pure functions, −230 lines from the scan-loop module) with direct unit tests (`bench/launch-helpers.test.ts`).
- **Dead CI job removed.** The `if: false` `cloudflare-tests` job (sunset 2026-09-18) was deleted from `ci.yml` instead of lingering as a disabled block.

### Added

- **Per-cycle runtime ledger invariant.** Every scan cycle now re-derives realized PnL for the positions that cycle closed (`DbApi.auditRecentCloses` over `readClosedPositionsSince`, fail-open) and logs an error the same cycle a writer breaks the identity or drops rent provenance — the 2026-08 rent bug previously ran three months because only a manual `prism audit-pnl` could see it. Covered at the audit/DbService layer plus the extracted alarm predicate by `bench/pnl-cycle-audit.test.ts` (the scan-loop wiring itself is exercised by the program suites).
- **End-to-end golden backtest test** (`bench/e2e-backtest.test.ts`): spawns the real CLI (seeded synthetic backtest), golden-checks the committed snapshot (`bench/__snapshots__/e2e-backtest-seed42.json`), writes a runtime artifact to `bench/tmp-e2e/`, and asserts byte-repeatability.
- **Mutation smoke gate** (`bun run test:mutation`, weekly + manual CI in `mutation.yml`): six curated semantic mutants in the pure PnL/fee-capture/cooldown kernels must each be killed by their targeted tests (Stryker crashes on the pinned TypeScript 7, hence the zero-dependency script). It immediately caught two surviving mutants — fee-APR annualization scale and cooldown interpolation interior points were unpinned — and both suites were strengthened.

## [0.2.53] — 2026-12-08

### Changed

- **Test suite pruned; invariants made executable.** Six low-value test files and three assertion-free tests were deleted (2506 → 2496 cases), and property suites were added for exit cooldowns, the SOL entry budget, range width and the exit taxonomy. Every remaining file was audited against the rule "name the bug it catches or delete it".
- **Agent-facing docs are gated.** `bun run docs:audit` (wired into `scripts/verify.sh` and CI) verifies that documented paths, package scripts and env vars exist, that `CLAUDE.md` stays a symlink to `AGENTS.md`, and that no two docs are byte-identical. `AGENTS.md` was pruned from 117 KB to 71 KB by deleting restatements of `package.json`, the repo tree, the CI workflows and the environment-variable table.

### Fixed

- **`resolveRangeHalfWidth` could undercut the price-coverage floor.** Calm-regime adaptation (0.5×) was applied after the floor, so the resolved range could be narrower than the bins needed for `MIN_RANGE_HALF_WIDTH_PCT` — re-opening the unbounded out-of-range IL the floor exists to prevent on fine-binStep pools.
- **`fitEntrySizeToSolBudget` returned `null` for a fractional floor.** When `minSizeUsd` fit but `Math.floor(desiredSizeUsd)` fell below it, the shrink search was skipped; the floor is now tested directly.

## [0.2.52] — 2026-11-28

### Changed

- **`@solana/web3.js` 1.98.4 → 1.99.0.** Still inside `@meteora-ag/dlmm`'s `^1.91.6` range, checked by `check:toolchain`, with the full suite green. web3.js **3.x** stays pinned out: it rewrote the connection/transaction API the adapter is built on, so it is a refactor with its own plan — `dependabot.yml` now ignores the major so it cannot arrive as a surprise PR.
- **`@effect/tsgo` 0.73.4 → 0.74.1, `oxlint` + `@oxlint/plugins` 1.94.0 → 1.95.0, `oxlint-tsgolint` 7.0.2008 → 7.0.2009**, with both anti-slop bundles rebuilt against the new plugin API. These ship as a matched set: tsgo publishes the Oxlint support table, and the anti-slop bundles inline `@oxlint/plugins` at build time, so a stale bundle would keep loading a mismatched shim silently.

### Fixed

- **Three `typescript/no-meaningless-void-operator` findings** the new oxlint surfaced — `cli/pnl-audit.ts` (an unused `rows` parameter is gone), `bench/snapshot-replay.test.ts` (an unused `computeMetrics` binding), and `bench/adapter-position-value.test.ts` (an unused mock parameter).

### Changed (Dependabot)

- **The root and `cloudflare/` are declared as `bun` projects.** They were declared `npm_and_yarn` while holding `bun.lock`, which made **every** Dependabot update run fail with `misconfigured_tooling` — that, not conflicting content, is why the 2026-08-31 batch (#225-#229) sat unmergeable for three months.
- **Coupled dependencies are grouped** (`effect-toolchain`, `solana-sdk`, `dev-tooling`) so a PR moves a whole cluster that can actually go green, and the three packages `@meteora-ag/dlmm` pins exactly (`@coral-xyz/anchor`, `@coral-xyz/borsh`) plus `@solana/web3.js` majors are ignored.

## [0.2.51] — 2026-11-28

### Fixed

- **`prismd-<version>-linux-x64.sha256` could not verify the shipped binary.** `release.yml` copied the checksum generated in the build job, which names `./prismd-linux-x64` — a path that does not exist beside the renamed release asset — so `sha256sum -c` failed for every consumer of v0.2.50. The checksum is now regenerated against the filename that actually ships.
- **Backup manifest listed vec0's internal shadow tables.** `vec_memory_chunks`, `vec_memory_rowids`, `vec_memory_info`, `vec_memory_auxiliary` and `vec_memory_vector_chunks00` are sqlite-vec implementation detail, not a contract; they are no longer part of the row-count baseline, so a restore check does not depend on the extension's private schema.

### Verification

Drill against the published v0.2.50 bundle: download + checksum, extract, run `prism backup` on a real schema-26 database, `prism restore --verify-only`, restore into a fresh directory, then confirm `PRAGMA integrity_check = ok`, schema version 26, and the vector row present in the restored file.

## [0.2.50] — 2026-11-28

### Added

- **`prism backup` / `prism restore` (#250).** `VACUUM INTO` per live database — a consistent copy inside one read transaction that never stops the writer and never loads a multi-GB file into RAM — plus a manifest carrying source path, profile dir, byte size, SHA-256, schema version, per-table row counts, `PRAGMA quick_check` and the SQLite version. Restore re-verifies size, hash, `integrity_check` and the row-count baseline, stages the file, re-checks it, then renames atomically; an existing database is moved aside with its `-wal`/`-shm` pair, never deleted. `--verify-only` is the pre-cutover drill and writes nothing. Profile databases are discovered from `~/.config/prism-*/.env`, but the manifest records the resolved path so it can be checked against `/proc/<pid>/fd`.
- **`prism copy-feed` (#250).** The producer for the copy-trading feed, shipped in the release after the old `prism-copy-signals` service was found running from a deleted directory. Constant-time bearer auth, refuses to start without `COPY_SIGNALS_TOKEN`, validates observations against a schema at the HTTP boundary, and reports **feed** health (`empty` / `stale` / `ok`) instead of a meaningless 200.
- **Small-host systemd units (#250).** `systemd/prism-profile@.service` caps each profile (`MemoryMax=384M`, `MemoryHigh=320M`, `CPUQuota=40%`, `LimitNOFILE=1024`, `TasksMax=256`, `OOMPolicy=stop`, crash-loop limit) and `systemd/prismd-shadow.service` caps the Rust shadow at 128M / 25%. Sized from measured RSS (107-125 MB per Bun profile, ~10 MB for the shadow).
- **`prism forensics` and `prism audit-pnl` tooling.** Per-rule / per-pool PnL attribution over the recorded decisions and the closed-position ledger, plus an empty-reap ledger repair (`scripts/reconcile-ledger.ts`). Only executed ENTERs are attributed; a partially confirmed settlement group stays unresolved rather than booking a fraction as full proceeds.
- **Entry size fits the free SOL.** `fitEntrySizeToSolBudget` shrinks an approved entry to the balance instead of skipping a qualifying pool (never below the $10 floor), in both the in-slot ENTER and the idle redeploy. The redeploy keeps its widened-size contract.
- [`docs/migration-2gb-host.md`](docs/migration-2gb-host.md) — the archive → verify → restore → cap → rollback runbook.

### Fixed

- **The TLA+ gate was broken by a republished release asset.** `scripts/tla-verify.sh` pinned the v1.8.0 `tla2tools.jar` digest, but GitHub release assets are mutable and that jar was rebuilt in place on 2026-11-28 — every checkout started failing `digest mismatch` on an unchanged URL. Pinned to v1.7.4 (stable since 2024-08-05) with the CI cache key updated.
- **`mcp-server` advertised `node >= 18`** while `better-sqlite3` requires 22; the manifest now says `>= 22`.
- **Duplicate `gateAndRankLaunchPools` call** in the launch-radar refresh recomputed the gate and discarded the result.

### Verification

- **2,455 tests pass** (171 files), including new E2E: `bench/backup-restore.test.ts` (three real profile databases, backed up with a writer attached, verified, restored onto a simulated fresh host, integrity/schema/count/vector assertions, tampered artifact rejected, WAL pair displaced correctly, repeatable artifact emitted) and `bench/copy-signal-feed.test.ts` (production routing over a socket, fed into the engine's own parser).
- `check:toolchain`, `tsc --noEmit`, `oxlint`, `oxfmt --check`, `bend PROOF.bend`, and TLC on all fixed models plus all four buggy models (which must fail).

## [0.2.49] — 2026-11-26

### Added

- **Free public-data scalability.** DefiLlama batch coin prices/symbol/decimals and DexScreener batch token prices (30 mints/request) join the existing keyless price chain. Pool stats now resolve Meteora Data API → DexScreener (300 req/min) → GeckoTerminal (30 req/min) → heuristic, while secondary fees remain explicitly modeled and excluded from measured-fee gates.
- **Bounded public-data efficiency layer.** Normalized TTL caches, single-flight request deduplication, per-provider pacing, and fail-fast provider circuit breakers prevent duplicate public API usage. Raw public responses are not persisted.
- **Provider diagnostics.** `prism doctor` probes every configured RPC fallback independently and verifies DefiLlama/DexScreener connectivity.

### Changed

- **Health-aware RPC routing.** Replaced pure round-robin with earliest-slot routing that excludes circuit-open providers, paces each endpoint independently, rotates immediately on 429/5xx/timeouts, and retries the whole pool only after all legs fail.
- **Independent free RPC defaults.** Solana Labs, PublicNode, and Pocket Network provide separate quota legs; the two Solana Labs hostnames correctly count as one provider. `RPC_MIN_INTERVAL_MS` defaults to 250ms per provider.

### Verification

- Full `bun run verify` gate passed: typecheck, lint, format, complete Vitest suite, Bend proofs, and all fixed/buggy TLA+ models.
- Engine bundle build passed.

## [0.2.48] — 2026-11-26

### Changed

- **Effect 4.1.6 and Vitest 5 (#248).** Effect moved from `4.0.0-rc.111` to `4.1.6`: `Config.string/number/boolean` became `Config.String/Number/Boolean` (102 call sites), `FEE_DESTINATION` no longer relies on `withDefault` absorbing a provider error, startup validation is a defect like its siblings, and `ConfigLive` now publishes an explicit `Layer<ConfigService, never, never>` contract so the `buildLayer` cast could be deleted. Vitest moved to 5.1.2 with the matching coverage provider. Also `bs58` 6, `dotenv` 18, `@clack/prompts` 1.9, `commander` 15.1, `chalk` 6.0.1, `semver` 7.8.6, `tsdown` 0.23.7, `oxfmt` 0.80, `oxlint` 1.94 (+ `oxlint-tsgolint` 7.0.2008), `fast-check` 4.11 and `@types/node` 26.6.11. Bun pinned at 1.4.5 across `packageManager`, `bun-types`, both Dockerfile stages and CI.
- **`bun run check:toolchain` (verify step 0, CI before lint).** Fails when a coupled pin drifts: the effect↔tsgo↔oxlint support table, the `@meteora-ag/dlmm` peer ranges for `@solana/web3.js` and `@coral-xyz/anchor`, the anti-slop Oxlint bundle versions, and every workflow `BUN_VERSION` against `packageManager`. Negative controls are proven, including a quoted value and an inline comment.
- **Held back on purpose.** `@solana/web3.js` stays 1.98.4 and `@coral-xyz/anchor` stays 0.31.0 (required by `@meteora-ag/dlmm` 1.9.14; web3.js 3.x rewrote the connection/transaction API the adapter is written against), oxlint stays 1.94.0 (tsgo 0.73.4 supports 1.91–1.94 only), and TypeScript stays 7.0.2 (7.1 is beta-only). `check:toolchain` fails if any of them drifts.

### Fixed

- **TA-exhaustion no longer calls a losing position "profit-exhaustion" (#237).** The confluence is price-only and fired on positions already net-negative. The caller now supplies the projected realized P&L — mark value + claimed fees + unclaimed LM rewards − cost basis − modeled close costs — and the reasoning claims `profit-exhaustion` only when it is ≥ 0, `losing position` otherwise. The vote itself is unchanged at the defaults, so this is a truth fix, not a behavior change.
- **The projection prices the close that will actually run (#237 reviews).** Live mode projects live accounting, paper mode projects paper accounting (`PAPER_MODE_EXIT_LIVE` hybrid included), and paper settlement's accumulated rebalance costs are debited. Pending LM rewards are read through the adapter and priced net of a Token-2022 transfer fee, matching `exitPosition`'s valuation; a transfer-fee leg, an unknown mint or a missing price makes the projection unknown (`null`), never zero.
- **Mark provenance is explicit (#237).** The per-cycle value refresh stamps `valueMarkKnown` (runtime-only): true when the mark values what a close would withdraw, false for a live fallback (HODL/deposit). P&L-gated rules treat an unknown mark as unknown instead of as a valuation.
- **A stalled pending-income read cannot hold the decision loop.** The TA pending-reward read is bounded at 2 seconds and a timeout is unknown, so the loss-side exits queued behind the TA vote are never starved by RPC.

### Added

- **TA-exhaustion policy config (#237).** `TA_EXHAUSTION_ENABLED` (default `true`, the pre-#237 always-on behavior), `TA_EXHAUSTION_RSI_THRESHOLD` (90, clamped [50, 100]), `TA_EXHAUSTION_MIN_HOLD_MS` (0), `TA_EXHAUSTION_REQUIRE_NONNEGATIVE_PNL` (`false`; when on, a measured fee/IL at or above the floor satisfies the alternative leg) and `TA_EXHAUSTION_MIN_FEE_IL_RATIO` (1.2). A disabled gate skips its price-history read entirely.

### Verification

- **TLA+ `TaExhaustion.tla`.** Models the gate's temporal contract: no unqualified loss close, the hold floor, honest-gate liveness, and a must-fail pre-#237 control. Fixed, win and toxic configs pass; the buggy config must fail.
- **TLA+ `Resilience.tla`.** The RPC retry budget and circuit breaker, matching the runtime's two classifiers (`isRpcNetworkError` strikes on rate limits, HTTP 4xx/5xx and transport failures; `isRetriableError` retries rate limits only; caller-side errors do neither). `RetryNeverOpens` and `RejectedNeverOpens` are new invariants — the breaker must not feed itself — and the buggy config trips `LocalErrorDoesNotStrike`. The gate now runs six fixed models and four buggy ones that must fail.
- **Bend.** Entry-momentum and normal-confidence kernels (thousandths, round-half-up, and one combined rounding for fee + momentum so parity with `normalEntryConfidence` holds at 0.565), taking the proof to 108 laws (`300n`).
- **Suite and CI.** 2,396 tests under Vitest 5, coverage clears the configured thresholds. CI runs lint/test/build in parallel with lockfile-keyed Bun caches, `--frozen-lockfile` and per-job timeouts; the formal gate runs as its own job with a digest-pinned TLC jar; the canary now gates on lint + test + build + Bend + TLA, and docs-only `main` pushes skip the pipeline while PR runs still cancel on push.

### Notes

- **Compiled binaries are still informational.** `bun build --compile` still hits `oven-sh/bun#42664` through `@coral-xyz/anchor`'s ESM output. The CI job no longer hides every failure: the known signature is a notice, anything else fails.

## [0.2.47] — 2026-11-26

### Added

- **`prism scan-diag` (#246).** Runs the live market gate against the live universe and prints the rejection histogram, so a config change is measurable in seconds instead of waiting for a 30-minute refresh. It reuses `resolveMarketScanConfig` and `gateAndRankMarketPools` verbatim, so it cannot drift from production selection.
- **Gate rejection histograms (#246).** The scan refresh logs the bucket counts behind `passed`, with parity to the launch radar. A `passed: 0` refresh used to be unexplainable.

### Fixed

- **The market gate admitted 2 of 3,000 pools.** Measured with `scan-diag`: the absolute floors `MARKET_SCAN_MIN_FEES_24H_USD=3000` and `MARKET_SCAN_MIN_VOLUME_24H_USD=1000000` were the wall, not the engine. At `$300` / `$250k` / 500 holders the same universe admits 45. Reconfigured on the live box; `passed` went from 0 to 20.
- **Dynamic exit maturity (#247).** The fixed `MIN_YIELD_EXIT_AGE_MS` gate is replaced by the position's own realized fee rate: `breakEvenHoldMs = roundTripCostUsd × ageMs / accruedFeesUsd`. That is `cost% × 365 / APR%` measured, so a decaying pool cannot keep a grace period it no longer earns. At 30,000% APR that is minutes; at 40% APR, about 11 days. Unknown rate falls back to the configured gate. Deliberately uncapped, because a cap re-imposes the fixed gate; `MAX_POSITION_AGE_MS` (7d) and fee starvation (72h) remain the backstops.

### Verification

- **TLA+ policy model (#247).** `Policy.tla` enumerates 10,648 observations of the EXIT/HOLD/ROTATE decision and checks five invariants: safety always wins, no economic exit on positive carry (the 2026-11 hold-bias defect), no exit before dynamic maturity, no rotation out of positive carry, and rotation needs a 3× net edge. `PolicyFixed.cfg` passes; `PolicyBuggy.cfg` must fail on `NoEconomicExitOnPositiveCarry`. The gate now runs four TLC models and every buggy one must fail.
- **EXIT precedence property test (#247).** For each of the seven risk gates it first asserts a non-EXIT action IS rejected, then flips the action to EXIT and asserts approval, plus a 72-point grid. Proven able to fail: moving `checkConfidenceGate` above the EXIT branch turns 4 tests red.
- **Project skill `.opencode/skills/verify-exit-precedence`.** Tells the next agent whether a change touches the gate chain, how to run the check in 0.2s, how to read a failure, and when the verification needs updating.
- Bend: 15 new laws for the hold arithmetic and 10 for selection and evolution. Kernel arithmetic is in whole hours, because Bend's `Nat` is unary and a seconds encoding multiplies into 4.3e8 successor nodes.

### Notes

- The cycle is still too slow for its interval: 293s for 24 pools against `SCAN_INTERVAL_MS=120000`, after switching from the public RPC to Helius and dropping `RPC_MIN_INTERVAL_MS` from 500 to 50 (it was 399s). Helius' free tier now throttles. This is the next blocker: every time-based gate reads a cadence it never actually achieves.

## [0.2.46] — 2026-11-26

### Fixed

- **Refunded rent was booked as trading profit (#243).** The exit measured the whole wallet delta (principal + swept fees + the rent refund for the position, its bin arrays and its ATAs) while the entry recorded only the planned `positionSizeUsd`. Every clean close therefore booked ~0.045 SOL of refunded rent as revenue — a dead-flat round trip read as **+16% on a $20 position**. Chain reconstruction of 2,924 transactions showed the wallet funded 2.7745 SOL, returned 0.2605 and held ≈0.645: **−1.87 SOL (−67%)** while the ledger reported **+$6.91**. The sign inversion disarmed `REALIZED_PNL_HALT`, `POOL_PNL_KILL_SWITCH`, rule attribution and the agent overlay for three months (regression window: #205 on 2026-08-09 → here). The entry now measures the same wallet delta and stores the gap in `entry_overhead_usd` (migration v26, additive); the exit subtracts it (`netWithdrawnUsd`) before realized is computed, so both sides are deposit-only and a flat round trip realizes exactly 0.
- **Unmeasured entry overhead now yields n/a, never gross (#244).** A live close whose basis was never measured still had rent inside the withdrawal; realized is recorded as NULL with `pricing: "rentUnresolved"`, the same convention as an unpriced exit.
- **Forced single-sided entries keep their overhead (#244).** `fetchEntryPrices` passes `priceY = 0` on `forceSingleSidedX`, which made the measurement bail out; a leg that spent nothing no longer needs a price, and the SOL leg prices from a resolved SOL/USD because rent is paid in SOL.
- **`prism close` applies the same rule (#244).** It passes the stored overhead and records n/a when missing, instead of booking rent as profit.

### Added

- **`prism audit-pnl` (#243, hardened in #244)** — re-derives every closed position from its stored legs and classifies it `ok` / `drift` / `unpriced` / `rent-unaccounted`, prints reported vs **trusted-only** PnL (only `ok` rows), and exits 1 on drift. It subtracts the `exit_sweep` CLAIM back out so sweeps are not counted twice, ignores paper rows, tolerates a pre-v26 database, and `--apply-rent-backfill` voids unprovenanced rows to NULL with `pricing: "rentUnaccounted"`, idempotently.
- **`bun run verify`** — the gate now covers formal verification: lint/format, the full suite, `bend PROOF.bend` (21 new PnL laws, including `rent_booked_as_profit_without_overhead == +rent` pinned as a law and `flat_round_trip == 0`), and `bun run verify:tla` (TLC on the fixed ledger model, plus the buggy model that **must fail** — the negative control). `scripts/tla-verify.sh` pins the TLC jar by SHA-256 and keeps its logs in `mktemp -d`.

### Notes

- The fix does not make the strategy profitable. At `MAX_ENTRY_SIZE_USD=20` with ~4h holds, fee income is ≈$0.0065 per trade against a ≈$0.06 exit swap (break-even needs 1.5–3.1 days at 71% APR), and the market gate admits 0 of 1,695 pools. See `docs/plan/2026-11-26-chain-verified-pnl-and-recovery.md`.
- The 155 closes written between #205 and this release cannot be repaired exactly (the rent was never recorded). `prism audit-pnl --apply-rent-backfill` voids them to NULL rather than estimating a per-row figure.

## [0.2.45] — 2026-11-10

### Added

- **30-minute fee/TVL window.** The Meteora Data API publishes `fee_tvl_ratio` and `fees` for 30m, 1h, 2h, 4h, 12h and 24h; Prism only read the last three, so the shortest window was dropped in parsing. `MeteoraPoolStats` now carries 30m/2h/4h (null when a window is absent).
- **Hot-runner preset policy (`engine/runner-preset.ts`, pure).** The "30m printing pool" strategy as testable policy: a 30m fee/TVL floor (0.6%), a coarse bin-step floor (80), a fee-turnover guard (booked fees must be explainable by traded volume) and a turnover floor; a below-market split entry (dip converted to whole bins, 50:50 spot/bid-ask); 5-bin re-anchor cadence; and an ordered exit policy (emergency TP +10% → out-of-range → TP → break-even floor +0.1%).
- **Opt-in gate wiring (`RUNNER_PRESET_ENABLED`, default false).** When enabled, market admission additionally runs the preset filter using the pool's own 30m window from the discovery payload — no extra fetch. With it off, selection is byte-identical to before.

### Notes

- Only the scanner half is wired. The execution half — two-leg below-market entry, the re-anchor loop, and the exit policy — is not wired yet; those functions remain pure. USDC settlement is additionally blocked on schema (`settlement_jobs.destination_asset` is CHECK-constrained to `'SOL'`).
- The break-even floor is a **price** floor, not a PnL guarantee: LP inventory effects and execution costs can still close a position slightly negative at entry +0.1%.

## [0.2.44] — 2026-11-09

### Fixed

- **Held positions keep current OOR and mark state when a pool's gate phase fails (#232, #233).** A pool whose stats resolution threw (adapter reserve/price reads, delisted pool) aborted the whole `evaluatePool` before OOR tracking and the value mark ran, leaving positions frozen at entry values: `out_of_range_since` `null`, `current_value_usd` at the deposit, and every gate that reads them (trailing stop, IL dominance, max-age, fee starvation) blind. The failure is now branched instead of propagated: held positions are refreshed from a minimal `getPoolState(..., { skipStats: true })` read, then the original error is re-raised so failure accounting is unchanged. **Protective exit checks do not run on this error path** — they resume once the pool reads cleanly; the refresh keeps the state those checks depend on current, rather than evaluating them against a failed read. If even that read fails the prior marks are kept — a stale mark is recoverable, a fabricated one is not.
- **Cooldown escalation survives a low-yield exit.** The low-yield branch wrote `consecutive_oor_exits = 0` through an `INSERT OR REPLACE`, wiping a pool's OOR history so one fee/IL exit between OOR exits reset `REPEAT_OOR_COOLDOWN_MS` to the base duration. The decision now lives in `nextOorExitCount` and preserves the counter.
- **Candidate lifecycle can leave `entered`.** The discovery pass only emits `scan`, which `transitionCandidate` ignores for `entered` rows, so a close through reconcile, an empty reap or a paper exit left the candidate `entered` forever while `findEligibleAutonomousCandidateId` still reported it. A new `entry_closed` event moves it to `cooling_down` with the normal re-entry cooldown. `rejected` — previously unreachable — is now written for the Data-API blacklist, the one verdict no configuration can rehabilitate (config-dependent gates stay re-evaluable).
- **Settlement bookkeeping.** A swept job whose row failed to persist was still processed, selling tokens with no durable record; only accepted rows are processed now. A job that retries past its max-pending window reaches the `settlement_overdue` signal instead of looping invisibly, and a revived terminal job stamps a fresh, persisted window rather than reporting as hours stale.
- **Safety pauses resolve.** `core_data_unavailable` had no resolver, so one all-pools-failed cycle blocked ENTER/REBALANCE until `prism resume`; it now auto-resolves on the first fully clean cycle, and a discovery-empty cycle (which returns before the cycle tail) can finally reach the breaker. `isSafetyPauseArmed` also returned the opposite of its name.
- **Agent approvals are time-bounded on both surfaces.** `/approve` and the MCP `prism_approve_proposals` tool refuse stale proposals instead of approving evidence the decision loop then skips.
- **Alert delivery state is explicit.** `alerts.delivered_at` held `NULL`, the claim token and the delivery timestamp at once (migration `0017` adds `claim_token` + `claimed_at`); a reclaimed claim no longer charges a delivery attempt, and mid-deploy legacy claims are released only once stale, which reduces the risk of duplicate sends from an in-flight legacy flush (a send that outlives the reclaim window can still be duplicated).

## [0.2.43] — 2026-09-15

### Fixed

- **Position width capped to the DLMM single-position on-chain limit.** Live incident 2026-09-14: a resolved half-width of 75 (width 151 bins, binStep 200, volatility pushing the adaptive multiplier to its 2x ceiling) failed `InitializePosition` on-chain — account realloc limited to 10240 bytes in inner instructions. The DLMM program sizes a position for its own 70-bin default at creation; wider needs same-instruction growth Solana blocks. `resolveRangeHalfWidth` now bounds to `MAX_SINGLE_POSITION_WIDTH_BINS` (70) across every path (risk cap, price-coverage floor, explicit override, adaptive scaling). Every live-opened position tops out at width 69; wider ranges need the unimplemented multi-account extended-position path.

## [0.2.42] — 2026-09-14

### Added

- **Hard max-position-age EXIT backstop** (`MAX_POSITION_AGE_MS`, default 7 days, 0 disables). Deterministic EXIT past the age regardless of measured-fee status — closes the gap where fee/IL and yield-regression exits skip on unmeasured (gecko/heuristic) data, letting slow bleeds ride 12-13 days. Cross-wallet field research flags <1d holds as the strongest band; the 7d default is a deliberately loose last resort, never cutting legitimate multi-day winners. Launch-mode positions exempt (own tighter timebox). Wired as the final deterministic check, after TVL-drop.

## [0.2.41] — 2026-09-14

### Added

- **Single-sided entry regression coverage.** The `forceSingleSidedX`/`xOnly` entry path behind launch-mode positions had zero test coverage despite 8 historical positions closing at exactly $0.00 PnL. `adapter.enterPosition` rejection on missing-leg deposits and `EntryPrepService` SOL→X swap quoting in `solFunded` mode are now covered; both behave correctly today — no production change, the class can't silently recur.

## [0.2.40] — 2026-09-11

### Fixed

- **Wallet equity blanked by Jupiter 429.** When keyless Jupiter price/v3 (and the shared tokens API) rate-limits, native SOL was negative-cached at $0 for 10 minutes and `prism status` reported Wallet $0 despite on-chain SOL — blocking ENTERs. Majors now fall through to CoinGecko `/simple/price` (and Jupiter lite-api once), with a 30s miss TTL for SOL/USDC/USDT/PYUSD. Exotics stay fail-closed; the hardcoded $165 SOL fallback is still never used on the wallet path.

## [0.2.39] — 2026-09-07

### Changed

- **RPC throughput (zero-cost).** `resolvePoolStats` checks the never-failing Data API first so `getPoolState` skips reserve + price reads via `skipStats` on hits; keyed Jupiter tier paces 1s vs 2.5s keyless; saturated `lava.build` keyless fallback replaced with `api.mainnet.solana.com` (7192 vs 7 failures/24h live). Paper cycles 150s → ~74s, retries ~110 → ~16/cycle. No gate, threshold, or ranking change. 2128/2128 green.

## [0.2.38] — 2026-09-07

### Fixed

- **Exit cooldown arms only on confirmed close.** Evaporated EXITs (no tracked position, nothing closed, no tx) no longer arm the re-entry churn throttle — live-forensiced 27 ghost rotation EXITs suppressing re-entries on an empty pool. Failed exits re-arm on the retry cycle that closes. Regression tests both directions; 2127/2127 green.

## [0.2.37] — 2026-09-07

### Added

- **Position loss-cap EXIT** (`MAX_POSITION_LOSS_PCT`, default 0.35). Deterministic EXIT when mark PnL breaches −35% of deposit — capital protection ahead of dust-cleanup in the exit chain. Exit reasons now carry machine-readable tags (`taggedExitReason`: `[position-loss-cap]`, `[il-dominance]`, …).
- **Yield-exit maturity** (`MIN_YIELD_EXIT_AGE_MS`, default 12h). Fee/IL and yield-regression EXITs wait for positions to mature; capital-protection exits stay age-free.
- **Major-pair APR floor** (`MARKET_SCAN_MAJOR_MIN_FEE_APR`, default 200). Market-scan majors below the floor never reach the ENTER tail.
- **Paper cash ledger + asymmetric CLMM marks** with valuation-anchor continuity, close-time costs, and null-safe portfolio stats. Paired ladder cohorts compare equal-capital units.

### Fixed

- **Exit-reason test expectations** updated for the tagged format (`[position-loss-cap]` owns the 0-mark, `[il-dominance]` matcher). Full suite 2125/2125 green, tsc + oxlint + oxfmt clean.

## [0.2.36] — 2026-09-04

### Added

- **Verified-scale mint-authority exemption** (`MARKET_SCAN_VERIFIED_EXEMPT_MIN_TVL_USD`, default $100k). The hot-lane renounce gate now exempts a minted leg when Data-API-verified AND pool TVL clears the floor — tokenized equities and bridged majors retain mint authority by design. `0` restores the strict verification-blind binary. Unverified/dust/small pools reject exactly as before; blacklist, transfer-fee, freeze, token-risk and all ENTER quality gates unchanged downstream. Paper-first: gate passage proven on MU/ZEC/HYPE/SKR legs (safety reject → merit HOLD); execution proof pending first merit ENTER.
- **Safety-screen refactor and dead-code removal** across program/risk/entry-prep/adapter paths (no behavior change beyond the exemption; tsc + oxlint + 2064/2064 tests green).

## [0.2.35] — 2026-08-25

### Added

- **Laddering: tight+wide split** (`LADDER_ENABLED`, `LADDER_TIGHT_MULT=0.6`, `LADDER_WIDE_MULT=1.6`). When enabled (OFF by default, paper-first), an `ENTER $20` is executed as `2× $10` positions: tight `0.6× halfWidth` (fee harvest) + wide `1.6×` (chop buffer) — reuses existing `MAX_POSITIONS_PER_POOL=2` capacity (no new table, no extra tx on live until validated). `canLadder` fail-closed on size $<20$, live-identity, or capacity. Paper validates fee vs buffer; live stays single till `PF>1` on 50 closes. Implements "Laddering/Multiple positions" and "Smart Exit" via existing `trailing 7% + holdBias + hot-window 30m`.

## [0.2.34] — 2026-08-25

### Fixed

- **RPC keyless rotation — PublicNode 403**. `https://solana-rpc.publicnode.com` now requires a personal token (2026-08-25 `403 Indexed requests require a personal token`). Replaced `PUBLICNODE_SOLANA_RPC_URL` with `https://solana.lava.build` (keyless, verified reachable). Fallback pool reordered keyless-first (`api.mainnet-beta.solana.com`, `solana.lava.build`, `api.mainnet.solana.com`) then free keys (Chainstack, Alchemy) — no paid key required until the account generates $100/day.

### Changed

- **Small-account risk tuning** (live $97 equity). `TRAILING_STOP_PCT 10% -> 7%` (avg loss was 4.4x avg win), `MAX_ENTRY_SIZE_USD 30 -> 20`, `ENTRY_RANGE_HALF_WIDTH_BINS 50 -> 40`, `MAX_DAILY_DRAWDOWN_PCT 5% -> 10%` (old halt was stopping on one bad trade), `POOL_PNL_KILL_SWITCH_THRESHOLD -5 -> -8`, `REALIZED_PNL_HALT_THRESHOLD -20 -> -35`, `RPC_MIN_INTERVAL_MS 50 -> 120`. Holds 46% winrate, PF 0.19 bleeding is Jul 20-22 hole (221 churn on SOL/USDC binStep 4); last 7d +$17/9 trades shows turn.
- **Stale execution cleanup**. `101` stale `prepared/retryable` ops >24h marked failed and `daily_drawdown` safety pause cleared; live equity $97.23, 3 positions, -$0.14 unrealized, trading resumed.

## [0.2.29] — 2026-08-19

### Changed

- **Anti-slop enforcement refresh**. Vendored the current upstream Oxlint rules,
  enabled the complete generic and Effect rule sets, and removed all owned-source
  findings without suppressions.
- Replaced module-mocked adapter tests with an injected DLMM test seam and
  preserved the existing pool-PnL kill-switch behavior.

## [0.2.28] — 2026-08-19

### Added

- **Pool-local realized-PnL kill switch** (`POOL_PNL_KILL_SWITCH_*`). When
  enabled, a pool whose latest known closes net below the configured threshold
  is placed on an ENTER cooldown while existing positions remain eligible for
  EXIT and REBALANCE. The paper-runner profile enables the proposed 10-close,
  -$15, 48-hour settings.

## [0.2.27] — 2026-08-19

### Fixed

- **Launch-drift gate** (`[launch-drift-gate]`). The launch lane
  (Launch Mode v2, drift-exempt for young pools) could enter a sustained
  decliner: a 24h-old pool already bleeding for hours at −20 bins tripped
  the daily drawdown pause via the launch ENTER branch, which was exempt
  from the generic drift gate. The 0.2.26 market-runner drift floor did
  not cover the launch branch. A shared `MARKET_SCAN_RUNNER_MIN_DRIFT_BINS`
  (default −8) now blocks the launch ENTER for sustained decliners too,
  with an audited rejection — the same floor the normal lane enforces.
- **Proposal hard-floor**. A harness in `full`/`supervised` mode could push
  an ENTER through an audited engine hard rejection (drift / fee-IL) by
  re-submitting it as a proposal. Proposal-applied ENTERs now re-run the
  same predicates the deterministic chain enforces (fee-IL gate, drift
  gate, launch-drift gate) before apply — any hit forces HOLD with an
  audited `[proposal-hard-floor]` reason. The harness can downgrade,
  resize, or echo, but never enter a pool the engine would hard-reject.
- **Veto confidence floor**. A conservative `ENTER -> HOLD` downgrade at
  e.g. 0.55 confidence was rejected with "must be between 0.65 and 1"
  instead of being honored as the veto it was — the `AGENT_PROPOSAL_MIN_CONFIDENCE`
  floor rejected the harness's safety vote, so a falling pool was not vetoed.
  Defensive downgrades (any action strictly less aggressive than the
  deterministic original) are now exempt from the floor; aggressive
  proposals (ENTER, confidence above original) still require it. This matches
  the veto overlay's documented behavior (only reduce confidence or change to HOLD).

## [0.2.26] — 2026-08-19

### Added

- **Drift-aware runner admission** (`MARKET_SCAN_RUNNER_MIN_DRIFT_BINS`,
  default `-8`). The market-runner lane is drift-gate-exempt at the generic
  ENTER gate (the dip-ladder fills ON dips by design), but it now enforces its
  own drift floor in `isMarketRunnerPool`: a runner whose net active-bin drift
  sits below the floor is a sustained decliner, not a dip — it is rejected
  with an audited `[runner-drift-gate]` decision even when its APR is
  enormous. Unknown drift (no bin history) fails open; `0` disables the floor.
  Fixes the 2026-08 field incident where the lane bought a pool already
  bleeding for hours at −20 bins and tripped the daily drawdown pause.
- **Hot-window funnel audit log**: the idle hot-window lane now emits one
  attributable `Hot-window skip` log per pool per cycle (already-holding-hot /
  daily-loss-halt / non-hot-held / open-cap / trip-budget / the specific
  `evaluateHotWindowEnter` reject reason) so a lane sitting at 0 entries is
  diagnosable instead of a silent black box.

## [0.2.25] — 2026-08-18

### Added

- **Hot-window capture lane** (opt-in, `HOT_WINDOW_ENABLED=false` by default).
  A high-frequency lane that ONLY enters a pool that is **currently printing
  fees** (measured Data-API 1h fee ratio, not historical APR) and whose depth
  falls in a band where a tiny entry captures a meaningful share, holds at most
  a short timebox, then exits — a fast, bounded, repeatable fee-capture cycle
  instead of a long hold. Bounded by a daily trip budget
  (`HOT_WINDOW_MAX_TRIPS_PER_DAY`) and a daily loss halt
  (`HOT_WINDOW_DAILY_LOSS_HALT_USD`) so a bad printing window cannot bleed the
  account. Reuses the existing per-pool safety screen (rug/mint/age/holder
  gates) and the full risk tail; fully owns any pool it holds or enters so a
  hot pool is never double-traded by the normal lane. Won't build / tune the
  structural fix on its own — it is the harness for measuring per-hold net
  capture live at bounded size before any scale-up.

## [0.2.24] — 2026-08-17

### Added

- **`[entry-net-gate]` ENTER-side feasibility for the runner/hot lane**: a
  candidate must clear its net-daily yield floor **after** churn/IL/swap cost
  **before** entering — otherwise the engine spends an entry+exit round-trip to
  discover the pool doesn't pay for its own churn (the deep-but-slow pool thrash
  that drove 1,394 futile ENTER attempts/18h). It mirrors the `[net-bleed]` EXIT
  gate, reuses the same tested model, only counts measured (datapi) fees, and
  fails open (does not block) when fees are unmeasured or the runner lane is
  off — normal/legacy entries are unaffected.

## [0.2.23] — 2026-08-17

### Added

- **Hot-lane rug-prevention gates** (market-scan/runner lane only; stables + SOL
  exempt). Closes the pre-live rug gaps so memecoin-offset runner entries are
  protected before real capital is committed:
  - **Mint-authority-renounced hard gate** (`MARKET_SCAN_REQUIRE_RENOUNCED_MINT`,
    default `true`): a non-stable leg with a live mint authority (dev can
    mint+dump) is rejected in the per-pool safety screen, from on-chain mint
    authorities.
  - **Pool-age floor** (`MARKET_SCAN_MIN_POOL_AGE_HOURS`, default `24`): the
    universe-admission gate rejects candidates younger than this — brand-new
    pools are the ruin tail.
  - **Hard holder floor** (verification-blind): a non-stable leg with fewer than
    `MARKET_SCAN_MIN_HOLDERS` holders is rejected even when Meteora marks it
    "verified" — a verified token with dust holders is still a single-cluster
    rug setup. Unknown metadata fails open (per-pool screen still gates ENTER).

### Changed

- **Cost-aware `[net-bleed]` EXIT gate** for launched runner positions: net
  daily % is recomputed each cycle after fees − harvest − churn (swap + IL);
  a runner clearing below `RUNNER_NET_FLOOR_PCT` is exited instead of being
  held while churn silently erodes the account.

### Fixed

- Same-pool re-entry churn throttle (`MIN_REENTRY_COOLDOWN_MS`) and the rolling
  realized-PnL halt (`REALIZED_PNL_HALT_*`) stop the live-forensic bleed class
  (a hot pool churned every ~10 min).

## [0.2.20] — 2026-08-14

### Fixed

- **Reaped-empty ghost re-admission (close-fail edge)** — when an empty-reap's best-effort rent reclaim (`closePositionIfEmpty`) fails, the zero-liquidity account lingers in the wallet's on-chain set and reconcile would keep re-discovering it as an "external position" on every cycle (pointless EXIT → reap churn). Now an empty-reap writes a durable 24h tombstone (`reaped_empty:<pubkey>` in the metadata table), and `reconcilePositions`' external-discovery skips any pubkey under an active tombstone. Bounded, so a later legitimate refill of the same account is re-admitted once the tombstone expires. Regression tests cover both the active-tombstone skip and the expired-tombstone re-admission.

## [0.2.19] — 2026-08-14

### Fixed

- **Empty-position reap (crash-loop / phantom-loss fix)** — a live EXIT on a DLMM position that is **empty on-chain** (`totalX == totalY == 0`) used to throw inside the Meteora SDK's `removeLiquidity` (it dereferences `activeBins[0].binId`, which is missing for a zero-liquidity account). Every ~6-min cycle re-tried the doomed exit, escalated OOR cooldowns, and the heuristic PIP mark kept reporting phantom value (e.g. "$23.91 / -$4.99" on a $0 account). Now:
  - `engine/adapter-service.ts` detects the empty state up front from data already held, best-effort reclaims rent via `closePositionIfEmpty`, and returns an `isEmptyReap` result (`withdrawnUsd: 0`) instead of throwing.
  - `engine/program.ts` and `cli/close.ts` settle an empty-reap as a **no-op ledger cleanup** — realized PnL `0` (no fabricated loss against the suspect basis, no rug-block armed), not `null`/last-mark.
  - Reclaiming the account removes it from the wallet's on-chain set, so the next reconcile's chain-delete loop is a no-op and the ghost is not re-discovered as an "external position".
  - Regression test: `bench/decision-loop-exit.test.ts` "settles the ledger with realized 0 and no rug-block instead of crash-looping".

### Added

- **`HELIUS_DAS_DISABLED` knob** — skip the keyed Helius DAS `getAsset` metadata/decimal/price fallback entirely. An exhausted free-tier Helius key returns HTTP 429 and the exponential backoff stalls scan cycles; the keyless standard RPC still resolves decimals for most SPL mints. Gates the shared `fetchHeliusAsset` choke point so the Helius price and asset paths are suppressed too.

## [0.2.17] — 2026-08-12

### Added

- **Price-coverage range floor (`MIN_RANGE_HALF_WIDTH_PCT`, default 5%)** — fixes the core profitability blocker on fine-binStep pools. The σ-adaptive range model caps widening at `base × 2`, which on a binStep-4 pool (SOL/USDC) is only ~±2% price — far too narrow to hold a 40%+ swing, so positions fall out of range and bleed unbounded impermanent loss (IL). The new floor lifts the resolved half-width to never-under `minPriceCoveragePct` percent of price coverage each side (same-live `resolveRangeHalfWidth` + a pure `halfWidthForPriceCoveragePct` mirrored into the backtest), bounded by the same `MAX_REBALANCE_RANGE_BINS` risk cap. Coarse pools are untouched; set `MIN_RANGE_HALF_WIDTH_PCT=0` to opt out.
- **Honest IL model** — `clmmPositionValue` now derives liquidity `L` at the anchor price (the prior model overstated IL ~10×), and the IL-dominance fast EXIT seam is wired into the backtest replay kernel so the honest backtest reflects the live engine's IL protection.
- **Concentration-aware fee option (`feeShareDilutionRefWidth`)** — the width-independent `size/tvl` fee model overstated fee upside ~5× on widened ranges; the opt-in dilution model bounds range-widening fee claims honestly.

### Backtest result (honest claim)

- **IL collapse is the robust win**: SOL/USDC IL ~$1157 → ~$0 on a 5% price-coverage floor.
- **Fee upside is bounded, not overstated**: +$122 net under the concentration-aware model vs +$567 width-independent (the width-independent figure ignored dilution).

## [0.2.16] — 2026-08-11

### Added

- **Keyless Data API position fallback (add-only)** — the aggregate on-chain position read (`getAllWalletPositions`) 429s under shared-Helius rate-limits, degrading the wallet reconcile path. Added `getWalletPositionsFromDatapi` (new optional `AdapterApi` method) that crawls the wallet's open DLMM positions keylessly from the Meteora Data API `/portfolio/open`:
  - **Chain read stays authoritative** and is consulted first; the Data API fallback is consulted only when the chain read fails.
  - **ADD-ONLY safety contract**: the Data API is a delayed third-party view (it can lag/omit a position), so a Data API-driven reconcile may **discover and add** new external positions but is **excluded from the delete loop and the range-sync loop** — a stale/partial crawl can never remove or mutate an existing tracked position, and thus can never cause a false capital loss.
  - **90s per-wallet crawl cache** collapses duplicate `/portfolio/open` reads within a scan cycle (success-only).
- 6 new integration tests in `bench/reconcile-positions.test.ts`: stale/partial Data API never deletes a live position, never range-syncs, discovers new positions after a chain failure, is consulted only after a chain failure, and chain-only degradation is preserved when the fallback is unavailable.

## [0.2.15] — 2026-08-11

### Added

- **Persistent token-metadata cache** (`token-metadata-cache.ts`, wired into the adapter) — token metadata (decimals, symbol, name, mint) now resolves through a 24h-TTL cache persisted to SQLite via the `metadata` table, surviving restarts. Combined with the keyless-first reorder, keyed Helius `getAsset` hits drop to ~once per token per day (the cache is seeded on startup and persisted on each resolve). Reduces the shared Helius key's rate-limit pressure to near zero on the hot path.
- **Keyless Data-API position crawl** (`datapi-position-service.ts`, leaf module) — keyless crawl of the wallet's own Meteora positions from `/portfolio/open` with success-only caching, plus a `getUserPositions` shape mapper. Committed as a reusable module; not yet wired into the decision loop because the Data-API shape (`valueUsd`/`pnlUsd`) differs from the SDK position shape the decision loop depends on.
- **`MARKET_SCAN_UNIVERSE_SORT`** — server-side universe sort for `discoverPoolsTopPages`. `fee` sorts by `fee_tvl_ratio_24h:desc` so the hot yield pools surface in the first pages, aligning the fetched universe with the market gate's fee-APR ranking and reducing the pages needed to reach the runnable set. Default `tvl` preserves existing behavior. Verified `fee_tvl_ratio_24h` is a valid Data API sort key against the live endpoint.

### Updated

- **Keyless-first pricing (Helius 429 fix)** carried forward from 0.2.14 — `Jupiter → CoinGecko → Helius` for prices, decimals via standard RPC before Helius. Re-verified live: Helius `getAsset` 429s dropped from 155+ to ~2-8 since restart.

## [0.2.14] — 2026-08-11

### Fixed

- **Keyless-first pricing (Helius 429 fix)** — the shared single Helius key 429s under load on the hot price/token-metadata path. Previously Helius DAS `getAsset` was tried FIRST for every missing mint, burning the key's rate limit and adding retry-backoff latency before the keyless crawl even ran. Reordered so the keyless providers serve the hot path and Helius is the last resort:
  - **`fetchTokenPrices`** now resolves `Jupiter → CoinGecko → Helius` (Helius only for mints neither keyless provider resolves, never when no key is configured). Jupiter/CoinGecko prices are real and were already the prior fallback, so this is behavior-preserving for price correctness.
  - **`getTokenMeta`** now prefers the standard Solana RPC `getParsedAccountInfo` for decimals (keyless, works on the public RPC) before Helius `getAsset` (last resort).
- 1 new test asserting Helius is never called when Jupiter resolves (1848 total).

## [0.2.13] — 2026-08-11

### Fixed

- **Keyless 429 resilience** — the shared single Helius key rate-limits under load, which distorted pool stats and the paper census. Added keyless public fallbacks and removed the RPC-failover gap, with **no new API keys**:
  - **DexScreener stats tier** — a third keyless source in the chain `datapi → gecko → dexscreener → heuristic`. DexScreener has no fees field, so fees are modeled as `volume × baseFeeRate` and tagged `statsSource: "geckoterminal"` (no new trust-model ripple). Wired via `Effect.serviceOption` so test layers work untouched. 18 new tests.
  - **Meteora Data API dedup** — 30s response cache, set-on-success, pruned on insert, fail-open on error.
  - **Pyth opt-in default** — `PYTH_ENABLED` now defaults to `false` (keyless Hermes ends 2026-08-18; the service is un-consumed by any decision path).
  - **RPC fallback default** — when `SOLANA_RPC_FALLBACK_URL` is empty, default it to the keyless public Solana RPC so 429s/5xx on the primary actually fail over via the adapter circuit breaker instead of erroring. Pure `resolveRpcFallbackUrl()` (skips in test mode, avoids self-fallback). 4 new tests.
- 22 new tests (1847 total).

## [0.2.12] — 2026-08-11

### Fixed

- **Filter/execution quality (forensics-driven)** — deep research (three parallel scouts) confirmed the user's thesis with a twist: paper forensics over 40h showed throughput at 0.23% admit (15,064 attempts → 35 ENTERs) and 50% winrate (profit factor 0.55), NOT because the quality gates were too strict (they fired 0 times) but because the **fee/IL < 0.5 EXIT fired at 33-minute median holds** — locking in temporary IL that reversed (two pools pumped +24-32% within 24h of the paper loss exit) and arming cooldowns that starved the ENTER lane (56% alloc-gate + 34% cooldown-gate = 90% of rejections):
  - **Economic-exit maturity gate** (`MIN_YIELD_EXIT_AGE_MS`, 4h): the fee/IL < 0.5 and yield-regression EXITs skip immature positions — capital-protection exits stay age-free.
  - **[drift-gate] momentum guard** (`MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS`): normal-lane ENTER rejected on cascading price (runner/launch exempt).
  - **Momentum score term + confidence boost** (`ENTRY_MOMENTUM_*`): positive drift raises `weightedEntryScore` and the ENTER confidence — a feeIl ~2 pool with real upward momentum crosses 0.65 without lowering the threshold for static pools.
  - **Normal-lane take-profit** (`TAKE_PROFIT_ENABLED`/`PCT`): single-rung TP ladder at ENTER, deterministic `[tp-target]` EXIT before the loss-side exits (reuses the fallen-angel ladder machinery).
  - **Would-be-confidence instrumentation**: `[fee-il-gate]`/`[weighted-score]` rejections now record the confidence the pool WOULD have had — the threshold story is measurable.
  - **Backtest replay fidelity** (`BACKTEST_TOLERATE_EMPTY_BINS`): empty-bin snapshots degrade utilization to UNKNOWN instead of rejecting every tick; the replay reports admit/reject census + winrate and avg-hold by exit reason with live-vocabulary tags.
- 27 new tests (1825 total). Delivered via four parallel slices (momentum gate, take-profit lane, backtest fidelity) + the decision-loop core.

## [0.2.11] — 2026-08-10

### Added

- **Robinhood-gap hardening (fee-truth, exit-executability, rotation discipline)**, all config-gated and paper-visible:
  - **Persistence gate (G1)**: runner admission + rotation superiority require `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` (2) consecutive above-floor APR observations via a per-pool metadata ring — single-cycle fee spikes never qualify a pool.
  - **Rotation arm (G2)**: `MARKET_SCAN_ROTATION_ARM_MS` TTL — the incumbent EXIT executes only while the arm is fresh and the runner still qualifies (`[rotation-canceled]` cancel-and-preserve).
  - **Net-fee rotation (G3)**: `engine/fee-capture.ts` — rotation compares NET fee APRs (capture share, conversion + harvest costs on both sides) instead of gross APR; `FEE_CAPTURE_CONVERSION_COST_PCT` / `FEE_CAPTURE_HARVEST_COST_USD`.
  - **Economic harvest gate (G4)**: live fee claims skip below the `HARVEST_MIN_NET_USD` floor or when `HARVEST_TX_COST_USD_EST` exceeds `HARVEST_MAX_COST_PCT` of gross — never spend $0.80 to realize $1.00; skipped claims retry next scan; paper accrual unaffected.
  - **Transfer-tax screen (G5)**: Token-2022 transfer-fee extension detection (`parsedMintHasTransferFee`) + `ALLOW_TRANSFER_FEE_TOKENS`-gated rejection in the market gate and the shared safety screen.
  - **Token-level failure breaker (G6)**: a genuine live EXIT failure blocks new ENTERs into any pool holding that token for `TOKEN_FAILURE_BLOCK_MS` (`token_block:<mint>` metadata).
  - **Yield-regression EXIT (G7)**: `YIELD_REGRESSION_EXIT_PCT` — a tracked position whose measured fee APR falls below its entry-time baseline exits deterministically (self-healing flat majors); baseline recorded at ENTER (`yieldbase:<positionId>`).
- 67 new tests (1810 total). Delivered via parallel subagent slices (fee-capture, transfer-fee, token-breaker, harvest-gate) + the decision-loop core.

## [0.2.10] — 2026-08-10

### Added

- **Market-runner lane (high-yield rotation, paper-first)**: market-scan pools whose MEASURED (datapi) fee APR clears `MARKET_SCAN_RUNNER_MIN_FEE_APR` (default 500%) enter with the LAUNCH posture (time-boxed, dip-anchored, 0.25 drawdown, scale-in) instead of the flat normal posture — the engine holds high-yield runners rather than flat majors. Classification is measured-only (modeled gecko/heuristic fees never classify). `MARKET_SCAN_ROTATION_ENABLED` exits the lowest-APR held position (confidence 1, 5× APR multiple) when the portfolio is full and a hotter runner is available, rotating existing exposure instead of adding positions. Pure gate logic extracted to `engine/market-runner.ts` with 16 new tests. Defaults: `MARKET_SCAN_MIN_TVL_USD` 250k→50k, `MARKET_SCAN_MIN_FEE_APR` 25→100 so the small-but-hot runners clear the gate. All new switches default OFF; the paper instance carries the lane.

## [0.2.9] — 2026-08-10

### Fixed

- **clawpatch audit findings** (101-finding full audit, triaged by parallel agents; 24+ already fixed by earlier workflow hardening):
  - Build: tsconfig now typechecks `scripts/**/*` (release-critical scripts were oxlint-only); `start`/`dev` dedupe via `start:engine` (dev keeps direct `--watch` on the CLI process); the bigint-buffer bundle alias is guarded with an existsSync check at config load in both tsdown configs.
  - CI/release: BUN_VERSION and R2_PUBLIC_URL are single per-workflow envs (bun canary only publishes as a rolling tag — verified — so the env is the deliberate-bump path); all canary bundle URLs are HEAD-validated before the pointer flip (fail-closed jq count guard); alert-flush gains a concurrency group, timeout-minutes, and --connect-timeout; the cloudflare-tests shard drops bunx; release manifests only advertise signatures when one will exist and gate the source-tarball/checksum existence before writing.
  - Scripts: `version_gte` compares prerelease identifiers semver-aware (canary.10 > canary.2) with build metadata stripped before parsing; install.sh splits capture from fallback; publish-skills.sh rebuilds unconditionally, verifies the built entrypoint, and dry-runs clean checkouts.
  - Coverage governance: vitest branches:60 rationale documented; the hand-maintained exclude array carries a guard comment (#212)

### Changed

- Bumped version to 0.2.9.

## [0.2.8] — 2026-08-09

### Changed

- **RPC dedup — active-bin memoization** (verified by the performance audit: getActiveBin was fetched TWICE per pool per cycle — once in getPoolState, once in getBinArray — and getBinsAroundActiveBin re-fetched the same bin array getActiveBin just loaded; ~3 of the ~7 RPC/pool/cycle were pure waste). A short-TTL (3s) memo shared by both calls makes the within-cycle pair cost ONE SDK fetch each, invalidated on every mutation and pruned of expired entries (paper mode never mutates). Hardened through six review rounds: the memo aligns binId/price/binsAround to one snapshot (the bins fetch carries its own active bin), bounds derive from the fetched snapshot (a pool moving mid-cycle cannot produce newer bins filtered by an older range), an empty stored price is a miss (no currentPrice 0), the TTL starts at pool-state assembly end and only for fresh fetches (caller cadence cannot extend it), and the memo is range-keyed. ~7 → ~4 RPC/pool/cycle, zero behavior change (#211)

### Added

- 46 test cases (1729 total): memo proofs (one fetch per pair, TTL expiry on both halves), 24 launch-gate boundaries, 7 wash-forensics + 9 runner-dip thresholds, 4 decision-loop edges (no exit-and-reenter, timebox beats scale-in, wash gate rejection, launch-cap boundary) (#211)

### Changed

- Bumped version to 0.2.8.

## [0.2.7] — 2026-08-09

### Fixed

- **Launch pools excluded from the idle-redeploy queue** (found by the architecture audit): the three idle-redeploy capture sites were not guarded for launch pools, and the redeploy pass emits a STANDARD decision that never carries `positionMode: "launch"` — a redeploy entry on a launch-gated pool would have gotten neither the launch timebox/volume-decay/drawdown protection nor the runner dip shape. All three captures are now gated on the launch-lane predicate; the launch lane's own ENTER branch owns launch entries. Regression test drives a launch pool through the full scan with the portfolio full, a mid-cycle slot-freeing exit, and the redeploy's widened size passing — proven to fail without the guard (the pass enters the pool as a standard position) and pass with it (#210)

### Changed

- Bumped version to 0.2.7.

## [0.2.6] — 2026-08-09

### Added

- **Wash forensics** — the launch lane can now distinguish real volume from wash trading before capital enters: one Helius enhanced-API call per admitted pool per radar refresh scores wallet concentration (few payers across many trades), bot bursts (>5 trades/sec from ≤2 wallets) and fee uniformity, from the feePayer of each successful METEORA transaction (DLMM swaps are not in Helius's parsed models, but the payer survives). `LAUNCH_WASH_FORENSICS_ENABLED` (default off) logs the evidence in the radar payload and hard-rejects egregious evidence with an audited `[wash-forensics]` ENTER gate — before every specialized ENTER branch (fallen-angel included), launch-lane-only, fail-open on every fetch/parse failure, bounded in width (top-30) and concurrency (5), and served from the canonical api- enhanced API host. Validated against live data: the TOAD pool's recent txs came from 4 payers — 25 from one wallet — in a 4-second window (#209)

### Changed

- Bumped version to 0.2.6.

## [0.2.5] — 2026-08-09

### Added

- **Runner scale-in (Heart Attack step 2)** — when a runner position's price falls a full step below its band anchor (`LAUNCH_RUNNER_SCALE_IN_STEP_PCT`, default 5%), the engine re-anchors the band at dip% below the NEW price and tops up the position with fresh quote capital (`LAUNCH_RUNNER_SCALE_IN_SIZE_PCT` × wallet, capped by the per-pool allocation headroom and `LAUNCH_POSITION_MAX_SIZE_USD`, up to `LAUNCH_RUNNER_SCALE_IN_MAX_STEPS` steps). The scale-in is a position-targeted REBALANCE decision routed through the normal executor — risk gates (safety pause), the agent overlay (veto/supervised/full), and the paper/live dispatch; a topUp-carrying range is exempt from the contains-active-bin check because the below-market band is the point. The top-up is booked as capital (cost basis grows in lockstep, X basis credited), its SOL cost is reserved from the batch budget (`estimateEntrySolLamports`, skip-never-force), the quote leg is acquired via the xOnly prep, and the step count + anchor are persisted (migration v24) so a restart cannot re-scale a filled position. Paper mode evaluates the trigger and advances the state so paper validates the band-tracking (#208)

### Changed

- Bumped version to 0.2.5.

## [0.2.4] — 2026-08-09

### Added

- **Runner mode (Heart Attack)** — the launch lane's optional dip-capture posture, validated on the live TOAD runner (at-market entry + 15% stop lost ~15% on the run while a -12% below-market bid ladder made +50% the same hour): `LAUNCH_RUNNER_MODE_ENABLED` anchors launch ENTERs below the active bin (`LAUNCH_RUNNER_DIP_PCT`, bin math `ln(1-dip)/ln(1+binStep/1e4)`) in a tight band (`LAUNCH_RUNNER_HALF_WIDTH_BINS`, clamped to the range cap and strictly below-market), funds them single-sided-X (full size in the quote leg — the X that converts when the dip fills; the Y half is never swapped), and uses a shakeout-tolerant stop (`LAUNCH_RUNNER_DRAWDOWN_PCT`) pinned to how each position was ENTERED (persisted `launch_runner` on the row, restart-safe). Pre-fill runner positions are excluded from the generic OOR/rebalance machinery — the launch timebox/decay/drawdown owns their exits. Paper models the same single-sided exposure. OFF by default (#207)

### Changed

- Bumped version to 0.2.4.

## [0.2.3] — 2026-08-09

### Added

- **Launch radar multi-timeframe probes**: the radar now logs rolling-window fee-yield AND volume curves (30m/1h/2h/4h/12h/24h) per admitted pool from the same Data API payload — no extra calls — so wash patterns (a burst confined to one window) and hotness cross-checks are visible (#206)
- **Rejection histogram**: when nothing admits, the radar logs the top-6 rejection categories with counts and an example reason (`age: 121 — age 5.9h > 6h`) — the 0-admitted universe becomes diagnosable instead of a black box. Rejections are bucketed by a stable category, not the value-embedded reason string (#206)

### Fixed

- Launch volume-decay degradation is now visible: when the Data API is down (gecko/heuristic stats), an open launch position's 1h-fee decay rule cannot fire — escalated to a per-position warn (timebox + drawdown remain the backstop). The datapi-up-but-window-missing case (young zero-fee pool) stays at debug (#206)

### Changed

- Bumped version to 0.2.3.

## [0.2.2] — 2026-08-09

### Fixed

- Exit withdrawal accounting now measures each leg's actual withdrawal from the on-chain wallet balance delta around the close batch instead of trusting the SDK position snapshot (which under-read a live position by ~40%: a $41.91 all-USDC position reported $24.38, so the exit settlement sold only $24.38 and `finalizeSettlementGroup` recomputed the correct +$0.78 realized into -$16.78). The delta includes swept fees/rewards (`shouldClaimAndClose`); same-mint LM rewards are excluded because the exit books them separately. Falls back to the SDK snapshot only when the delta is unmeasurable (2s deadline under degraded RPC — the close is never delayed for accounting) or negative, with an audit-trail warn distinguishing measured from snapshot-derived withdrawals (#205)
- `finalizeSettlementGroup` no longer clobbers a resolved exit realized PnL with a settlement-output-derived recomputation (which was wrong when the settlement recovered only part of the withdrawal) — it only fills the NULL (unresolved pricing) case (#205)

### Changed

- Bumped version to 0.2.2.

## [0.2.1] — 2026-08-09

### Added

- **Launch Mode v2 — execution lane**: launch-gated pools now flow into a separate time-boxed execution lane. `launchPositionExit` (pure policy: 6h time-box, 1h-fee volume decay vs in-process peak, drawdown from peak seeded at deposit, fee/IL < 0.5) and `launchEntrySizeUsd` (min size cap, 0.5% TVL, 50% wallet); launch ENTERs run the FULL existing gate chain with a separate `LAUNCH_MAX_OPEN_POSITIONS` counter; per-position lifecycle exits via the normal EXIT path; measured Data-API fees only (gecko/heuristic never fire volume-decay). Position mode survives applied agent proposals; exits stay armed if the lane is disabled mid-position; executable set bounded to top-K (#202)

### Fixed

- Exit settlement amounts are reconciled with the live wallet balance at execution time: the sell amount is clamped to `min(job amount, wallet balance)` before quoting (a concurrent entry consuming the exit proceeds previously made the swap simulation fail forever — 130 attempts in the field), a fully-consumed balance terminalizes with a clear error instead of looping, and the orphan sweep now revives a terminal job's wallet-held excess even when the mint is position-backed (position liquidity lives in the position account, not the wallet). Entry preparation reserves pending settlement claims from the spendable balance, so a new entry can no longer consume funds an exit settlement is about to sell (#203)

### Changed

- Bumped version to 0.2.1.

## [0.2.0] — 2026-08-09

### Added

- **Launch Mode v1 — hot-pool radar**: a sub-minute discovery feed for the highest fee-yield DLMM pools (the data path for high-cadence launch capture). `discoverHotPools` fetches `/pools?sort_by=fee_tvl_ratio_24h:desc` (curl-verified payload paths), a pure `launch-gate` admits only young pools (age ≤ 6h, TVL $5k–$1M, ≥$50k 1h volume, base fee ≥1%, binStep 50–200, wash-turnover cap, token-safety legs) ranked by 1h fee yield, and the per-cycle radar logs the top-K with address, fee yield, volume, and age. Off by default (`LAUNCH_SCAN_ENABLED`); screening only — the execution lane is the next milestone (#199)

### Fixed

- Jupiter API traffic gate: every api.jup.ag request (swap quote/build, price, token search — one shared keyless rate-limit bucket at 0.5 RPS sustained with a ~5-request burst cap) now routes through a process-wide gate that paces requests to 0.4 RPS and opens an escalating cooldown (1 min → 60 min) on 429, honoring the documented `x-ratelimit-reset` backoff target — a self-inflicted rate-limit ban can no longer be refreshed by retry loops and capital-lock the wallet (#198)
- Route-probe quote cache: the autonomous-candidate refresh's per-cycle fan-out (up to ~80 identical probe quotes — the dominant Jupiter traffic term) now caches successful probes for at least one scan interval (10-minute minimum), cutting steady-state probe traffic to ~zero (#198)

### Changed

- Bumped version to 0.2.0.

## [0.1.12] — 2026-08-08

### Fixed

- The `settlement_overdue` safety pause no longer latches on jobs that are progressing per policy: a settlement with a FUTURE `nextRetryAt` (e.g. a rate-limited 429 backing off) is excluded from the overdue-age computation, and the pause auto-resolves as soon as no genuinely stuck job remains (a job with NO scheduled retry, like the operator-reconciliation state, still latches). A sustained Jupiter rate limit can no longer halt the whole agent while the scheduled retry waits. `prism status` gains an `Overdue:` line listing settlements past the max-pending window that are not final, so prolonged rate-limit stalls stay operator-visible without halting trading (#196)
- Settlement retry backoff caps at 30 minutes instead of 5: a sustained rate-limit ban outlasted the old cap, so capped retries re-429ed forever and added quote pressure to the ban; the exponential ramp still retries normal blips quickly (#196)

### Changed

- Bumped version to 0.1.12.

## [0.1.11] — 2026-08-08

### Added

- **Effect type-aware linting** via `@effect/tsgo`: the Effect LSP-derived rules now run in oxlint's type-aware mode (prepare-script patched, `effecttsgo` plugin, exact-pinned toolchain) (#185)
- **Zero-warning sweep**: 1579 findings eliminated across 80 files — every Effect error channel typed (1464), stringification and floating-promise classes fixed (114) — and the five rules enforced as errors, so the type-aware lint gates every future change (#190)

### Fixed

- The `execution_failures` safety pause is no longer a permanent one-way latch: each cycle auto-resolves when the failure counter is below `MAX_CONSECUTIVE_EXECUTION_FAILURES` (a fresh process starts at 0, so a restart alone clears a stale latch), and the counter decays to 0 after every quiet cycle so a transient spike clears itself mid-run; the pause re-arms only when a cycle genuinely breaches again, and `prism resume` stays an operator override (#187)
- Unpriceable wallet tokens are dust for the orphan sweep: a token with no resolvable USD price is value-unknown ⇒ $0, so the sweep skips it and the settlement processor dust-confirms existing jobs with a distinct "settlement dust skipped (no USD price)" error instead of quoting them — the Jupiter 400 no-route retry loop is gone, and tokens re-qualify automatically once a price resolves. `prism status` reconciles the Stranded line with the dust policy: sub-dust terminal settlements are excluded (intentionally never re-queued), priceable stranded capital shows its USD value, and unpriceable terminals get a separate Unpriceable line (#188)
- `prism update` detects a running agent after a successful update (dev lockfile or process scan, including the bundled `dist/cli/index.mjs dev` systemd pattern) and prints a prominent restart-required notice with the exact restart command, exiting non-zero (code 2, distinct from update-failure's 1) so scripts can tell "updated, restart needed" apart from "update failed" — the running agent keeps executing the old build until restarted (#189)
- Stranded settlement classification: deduplicated lookups and outage-specific wording for unreachable price feeds (#192), and no fabricated fallback prices in the stranded classification (#193)
- Pinned the issue #191 settlement_overdue latch scenario with a regression test (#194)

### Changed

- Bumped version to 0.1.11.

## [0.1.10] — 2026-08-08

### Fixed

- **Broken v0.1.9 bundles (#179)**: the release bundles externalized `effect` and shipped without node_modules, so the installed CLI resolved the runtime from bun's global cache — which held effect 3.x — and crashed at startup (`Context.Service is not a function`). All runtime dependencies (effect, @solana/web3.js, @meteora-ag/dlmm, commander, chalk, dotenv, @clack/prompts, semver, bs58, @solana/spl-token, sqlite-vec) are now bundled into the engine and CLI artifacts, making release tarballs self-contained and version-consistent. Verified in a node_modules-less directory: `--version`, `--help`, and `prism status` all boot. `@xenova/transformers` stays external (optional ONNX backend; import failure falls back to hash vectors).
- **Update never leaves the agent unrecoverable (#179)**: `prism update` keeps ONE persistent backup of the previous install (`<installDir>.bak-<previousVersion>`) instead of deleting it after the smoke test — including the `--skip-smoke-test` path that previously installed a broken bundle with no way back. The backup is failure-safe (stale backups are only removed after the new one is in place), named after the version it contains, and persistence runs inside the rollback-protected path so a failure restores the previous install.

### Changed

- Bumped version to 0.1.10.

## [0.1.9] — 2026-08-07

### Added

- **Effect 4.0.0-beta.105 migration**: engine, CLI, bench suite, and the Cloudflare workers move to one unified Effect tree (`Context.Service` tags, `catch`/`catchCause`, `Result`, `callback`, `timeoutOrElse`, `forkChild`, Schema v4, per-build env snapshot in `ConfigLive` so vitest stubs and CLI-set env are honored) (#172)
- **Settlement 429 recovery (#166, #169, #175)**: transient settlement failures (HTTP 408/425/429/5xx and network errors) retry with bounded backoff and never terminalize — a rate-limited rollback resumes once the outage clears. An orphan-token sweep re-queues wallet tokens with no backing position or active settlement: terminal rows are revived in place (attempts carried so backoff escalates across generations, sells the current wallet amount) while signature-carrying terminal rows spawn fresh jobs; the `settlement_overdue` safety pause auto-resolves once nothing is in flight; `prism status` reports terminal settlements with unspent balance (order-aware — a recurring stranding stays visible)
- Batch wallet-reserve gate for SOL-funded entries: per-cycle free-SOL budget (wallet SOL minus gas reserve, refreshed after every live mutation) gates each live ENTER in autonomous canary/live mode, skipping capacity-limited entries as audited `[wallet-reserve]` decisions instead of submitting doomed swaps. The `execution_failures` safety pause can no longer be armed by batch over-commitment — funding-condition ENTER failures (insufficient token balance / SOL / USDC) are treated as capacity-limited and excluded from the pause breaker and pool-failure counts (the entry-failure backoff still arms). Pools are funded in scan order, which is fee-APR rank order in market-scan mode (#170)
- Stable dependency bump: effect 3.22.1, @meteora-ag/dlmm 1.9.14, hono 4.13.1, oxlint/oxfmt/tsdown latest (#173)

### Fixed

- **Cloudflare deploy**: alchemy requires `Schema.TaggedErrorClass`, removed from effect in beta.105 — `infra/` pinned to the effect 4.0.0-beta.102 line it needs (workers stay on beta.105); deploys green again (#176, #177)
- `SOL_PRICE_USD=0` (validated with min 0) no longer zeroes the wallet-reserve USD→lamports reservation — SOL-funded entries skip fail-closed instead of approving full-size entries (#172)
- The `settlement_overdue` safety pause excludes terminal settlement jobs from its age computation (#168)
- Transient-error classification is anchored to HTTP-status context — deterministic messages like "need 500 lamports" no longer retry forever (#175)

### Changed

- Removed 48 unused imports and dead locals across engine, CLI, and tests — `tsc --noUnusedLocals` clean repo-wide (#174)
- Bumped version to 0.1.9.

## [0.1.8] — 2026-08-07

### Added

- Agent decision context now carries the targeted position state: EXIT/REBALANCE/targeted-HOLD decisions render a `POSITION:` block (current value vs basis, range, hours held, out-of-range duration) into both the veto overlay and sync-proposal prompts, so the advisor reviews are grounded in the position being acted on — not just pool metrics (#163)
- Sync advisor proposals get a latency skip mirroring the veto path: when the rolling p95 of proposal latencies exceeds the proposal budget, the round trip is skipped fail-open WITHOUT arming backoff or the circuit breaker (a slow model is not a bad advisor), plus an outer deadline that bounds the entire proposal op including transport reconnect (#164)
- High-frequency rotation profile: `MAX_ENTRY_SIZE_USD` cap threaded through the normal ENTER path (and idle-redeploy), session-level rotation metrics, and a fast-churn config profile for sub-minute scan cadences (#165)

### Fixed

- Sync-proposal path receives the same conditional position state as the veto path (position context was only wired into the veto request) (#163)
- `hoursHeld`/OOR duration rendered in agent prompts are precomputed at context construction and clamped against clock skew — no render-time `Date.now()` divergence, no negative ages (#163)

### Changed

- Bumped version to 0.1.8.

## [0.1.7] — 2026-08-07

### Added

- Market-scan universe trading — the watchlist becomes an optional overlay: with `MARKET_SCAN_ENABLED=true` the engine continuously scans the TVL-ranked Meteora universe and trades the best pools through the full existing gate chain (safety screening, metrics, fee/IL, volume auth, risk gates). New `MARKET_SCAN_*` config block: universe pages, TVL/fee-APR/turnover/bin-step gates, top-K active set, token-safety pre-filter (#158)
- DB-tunable config allowlist extended to the market-scan and tuning knobs (`MARKET_SCAN_*`, `DUST_EXIT_USD`, `TRAILING_STOP_CONFIRM_CYCLES`, `VOLATILITY_EXIT_STDDEV`, range-width and cooldown keys, `IDLE_REDEPLOY_*`) — changeable at runtime via `prism config set` without a restart (#159)
- `prism doctor` gains a `config` check that fully loads the config (env + .env + DB sidecar, every numeric clamp) and FAILs on broken values before engine startup (#159)

### Fixed

- Real on-chain position mark replaces the bin-drift heuristic — kills the trailing-stop/OOR churn that opened 340+ positions in 2.5 weeks with ~zero P&L. Fallback chain (HODL revaluation of entry legs → cost basis) never fabricates a drawdown (#157)
- Dust entries below the $10 `ENTRY_SIZE_FLOOR_USD` are rejected; new `DUST_EXIT_USD` (default 5) deterministically exits residual dust positions and reclaims their per-pool slot; portfolio equity no longer counts idle wallet balance as unrealized gain (#157)
- `prism setup` now MERGES into an existing `.env` instead of replacing it — re-running no longer wipes user keys, custom comments, or unknown vars (backup-only before) (#159)
- Market-gate token pre-filter fails open on absent token metadata (unknown holder count passes; known counts keep their threshold checks), and per-page universe fetch failures are isolated (#158)

### Changed

- Bumped version to 0.1.7.

## [0.1.6] — 2026-08-05

### Fixed

- Trailing-stop EXITs now require the drawdown breach to persist across consecutive cycles (`TRAILING_STOP_CONFIRM_CYCLES`, default 2) — kills the phantom EXIT churn caused by unstable tracked-peak references (#153, #156)
- GeckoTerminal OHLCV fetches are resilient: last-good series cached per pool (6h TTL, 24h retention), failing pools back off exponentially (5 min → 1 h), and stale data is reused on transient outages so fallen-angel discovery is no longer starved of drawdown/vol signals (#154, #155)

### Changed

- Bumped version to 0.1.6.

## [0.1.5] — 2026-08-05

### Added

- Fallen-angel mode — mean-reversion strategy with DB-backed config, Gecko OHLCV + RugCheck fetchers, any-TVL discovery, and TP-ladder + invalidation-stop lifecycle (#152)
- Sharded worker and engine test suites across parallel CI runners

### Fixed

- `prism portfolio` / `prism status` now surface true wallet equity (#151)
- Mode-aware auto-resolve for the latched daily-drawdown safety pause (#150)
- Remediated deepsec & clawpatch security review findings (#147)

### Changed

- Bumped version to 0.1.5.

## [0.1.4] — 2026-08-04

### Added

- Autonomous multi-token agent mode (#143)
- Telemetry default-on: D1 summary migration, report deduplication, archive bucket, `prism telemetry` preference commands, credential-bounded error reporting

### Fixed

- Telegram `/status` now returns real engine data via KV-backed status reporting (#141)
- Audit findings from the 0.1.3 release run (P0/P1/P2) (#142)
- deepsec & clawpatch security review findings (#147)

## [0.1.3] — 2026-07-28

### Added

- Fee-density-driven exit cooldowns (#128)
- Idle capital auto-redeploy gate (opt-in) (#129)
- Pyth Hermes price poller service with optional API key (#139)
- Alerts delivered via D1 poll + bot flush endpoint (error 1042 workaround) (#140)

### Fixed

- Real secondary stats source (GeckoTerminal), 60s veto timeout, adaptive ranges on by default, silent bigint fallback (#124)
- Veto timeout budget, elapsed telemetry, transport error unwrapping (#125)
- Redeploy follow-ups — portfolio base, candidate iteration, known-signal confidence, overlay bookkeeping (#133, #135)
- Cloudflare infra: Alchemy IaC migration, transient-error retries, wrangler-created worker adoption, esbuild prebuild with un-bundled upload (#127, #132, #134, #136)
- Atomic Telegram link + API errors surfaced in bot replies (#137)
- Bot→API calls routed over Cloudflare service bindings (error 1042) (#138)

### Changed

- Coverage gate enforced in CI; property, memory, and API-route test suites added (#126)

## [0.1.2] — 2026-07-22

### Fixed

- Stablecoin allowlist + token-risk smart screening, IL protection, sqlite-vec memory repair, veto robustness (#122)
- Realized PnL fee leg at EXIT + wallet chain reconciliation (#123)

## [0.1.1] — 2026-07-20

### Added

- Canary release channel — `prism update --canary` (#120)

### Fixed

- Gateway probe settles before close to fix Bun false-negative (#116)
- Helius RPC URL normalization + live connectivity probes in `prism doctor` (#119)
- Agent runtime transports (OpenClaw gateway, ACP, Hermes HTTP) + CLI/install/wallet bugs (#118)

### Changed

- Updated all dependencies to latest (#121)

## [0.1.0] — 2026-07-20

### Added

- Per-position PnL accounting (Wave 4) (#99)
- Atomic rebalance via SDK `rebalancePosition` (Wave 6) (#100)
- DLMM strategy shapes + single-sided entry (Wave 7) (#101)
- DLMM farm reward awareness (Wave 8) (#102)
- Volatility-adaptive range width (Wave 9) (#103)
- Multiple positions per pool (Wave 10) (#104)
- Backtest fidelity (Wave 11) (#105)
- Automatic fee accumulation (Wave 13) (#107)
- Stablecoin depeg and liquidity-drain alerts (W15) (#108)
- Opt-in copy-trading signals (W16) (#109)
- W14 limit-order fail-closed seam — blocked/deferred, not a working feature (#110)

### Fixed

- 20 unresolved PR review findings from #95–#110 (#111)

## [0.0.31] — 2026-07-13

### Fixed

- Live DLMM entries now reject insufficient token balances before building a transaction.
- SOL entries now account for wallet-funded position, bin-array, ATA and wrapped SOL instructions before submission.
- `prism update` migrates legacy versioned install directories to stable paths and rewrites generated wrappers.

## [0.0.30] — 2026-07-13

### Changed

- Bumped version to 0.0.30.

## [0.0.3] — 2026-06-06

### Fixed

- Release workflow — tarball now written outside source tree to prevent "file changed as we read it" tar error (#42)
- `prism backtest` — CLI arguments (`--days`, `--pools`, `--source`, `--db`) now correctly passed through to backtest engine
- `prism wallet import` — added `--file <path>` and `--stdin` secure import paths; positional arg now emits a security warning

### Changed

- Bumped version to 0.0.3

## [0.0.2] — 2026-06-04

### Added

- Position persistence to SQLite — restart no longer loses OOR counters, trailing-stop state, or position history
- Snapshot capture & replay backtest — full pool state + bin array dumped to `pool_snapshots` every cycle, replayable offline via `bun run backtest --source replay`
- R2-based update mechanism (`prism update`) — self-updates from Cloudflare R2 tarballs with SHA-256 verification, graceful fallback to GitHub Releases
- AGENTS.md — authoritative doc reconciling stale README with reality (no MCP, sqlite-vec, Effect-TS wiring, live deployment details)
- Embeddings fallback — hash-based embeddings by default (skips ~80MB ONNX download); `EMBEDDINGS_BACKEND=onnx` to opt in
- Agent feedback system — GitHub Issues filing via `prism feedback` with SHA-256 dedup, Jaccard similarity merge, and per-agent rate limiting (5/hr, 10/day)
- Install telemetry — 4 anonymous events (install, setup, dev_start, register) via D1, no PII, opt-out via `PRISM_FEEDBACK_OPT_OUT`
- CLI expanded from 4 commands to 14 — `register`, `login`, `setup`, `whoami`, `wallet`, `link-telegram`, `subscription`, `issue`, `support`, `dev`, `backtest`, `update`, `version`, `feedback`

### Changed

- Memory backend migrated from Chroma to sqlite-vec — removes external vector DB dependency, uses `bun:sqlite` native virtual tables
- Engine fully migrated to Effect-TS (Context.Tag + Layer pattern) — all side effects through service layers, explicit `provide` chain in `buildLayer()`
- Embeddings default changed from ONNX (`@xenova/transformers`) to deterministic hash-based fallback — cuts cold-start time from ~80MB download to under 1 second
- Engine dir flattened — all service files live in `engine/` (no `probes/`, `adapters/`, `risk/`, `memory/` subdirectories)

### Removed

- Claude Agent SDK / MCP integration — no more 7-tool MCP surface, no `@anthropic-ai/sdk` calls in the hot path (`@anthropic-ai/sdk` removed from `package.json` entirely)
- Chroma vector DB — `docker-compose.yml` deleted, `CHROMA_URL` config loaded but never consumed
- Old CLI commands (`analyze`, `reason`, `decide`) — consolidated into 14-command `prism` CLI

## Memory TTL Policy

- `pattern` — 90 days
- `warning` — 60 days
- `outcome` — 180 days
