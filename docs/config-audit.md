# Config surface audit

Every env key the engine's config loader reads, classified into exactly one of
**DEAD**, **DEGENERATE**, **DERIVABLE**, or **KEEP**, with the evidence that put
it in that bucket. Scope is the 520 names in `engine/config/fields.ts`
(`KNOWN_CONFIG_KEYS`) plus the four names already retired from the surface
(`RETIRED_CONFIG_KEYS`).

The point of the audit is operator surface, not capability: a key that cannot
change behaviour, or whose documented range is wider than what the code can
honour, is a trap. This document is the trail for the deletions, collapses and
derivations that follow, and the register of the ones deliberately left alone.

## Method

Evidence for each key is a **read site → `AppConfig` field → consumers** trace:

1. **Read site** — every call to `validatedNumber` / `validatedBoolean` /
   `validatedEnum` / `validatedNonNegativeOrFallback` / `loadLayeredString` /
   `Config.String` in `engine/config-service.ts` and
   `engine/config/sections/*.ts`, mapped to its local variable and returned
   property (the `AppConfig` field).
2. **Consumers** — every file outside `engine/config/` and
   `engine/config-service.ts` that references that field. `bench/` is excluded
   from consumer counts (a test naming a field does not make it live).
3. **Bucket** — a key is DEAD with zero consumers, DEGENERATE when a provable
   code fact makes one of its positions inert, DERIVABLE when its value is a
   function of another value in the same domain, and KEEP otherwise.

Reproduce the consumer graph with:

```bash
# read site -> field -> consumers (see the audit PR for the exact script)
rg -n '"KEY_NAME"' engine/config-service.ts engine/config/sections
rg -n '\bfieldName\b' engine cli ops cloudflare native scripts packages \
  --glob '!engine/config/**' --glob '!engine/config-service.ts'
```

A field counts as live only when a non-config file reads it. Config-layer
plumbing (`db-config.ts`, `config-layers.ts`, `doctor-config.ts`) is excluded:
a key that only appears in `config show` is a knob that documents itself and
does nothing.

## Tier 2 research-lane audit (2026-12-31, Wave 5 PR 5)

Classification of every Tier 2 research lane against the server paper/live
evidence:

| Lane | Driver keys | Classification | Evidence | Action |
| --- | --- | --- | --- | --- |
| Bid-ask flip | `BIDASK_FLIP_*` | **RETIRE-CANDIDATE** | Paper-flip cohort returned -80% | **Removed in this PR**; keys moved to `RETIRED_CONFIG_KEYS`, lane module/live/replay wiring/tests deleted |
| Support-anchored range | `SUPPORT_RANGE_*` | **RETIRE-CANDIDATE** | Support-range cohort kept -94.6% of gross fees after costs | **Removed in this PR**; keys retired, live/paper wiring deleted, Lean parity oracle kept under `scripts/blood/oracle-support-range.ts` |
| Launch lane | `LAUNCH_*` | **RETIRE-CANDIDATE** | Live launch cohort 27.8% win rate | Deferred: still a Tier 0 + live lane, so removal needs an operator-approved live change (not this PR) |
| Symmetric two-sided baseline | no dedicated flag | **RETIRE-CANDIDATE** | Symmetric baseline cohort -112.1% fee retention | No flag or module to delete; evidence recorded for the operator's default-strategy decision |
| SOL deep-bid research | `SOL_BID_RESEARCH_*` | **ACTIVE-TRIAL** | Paper-only launch lane; canary paper soaked 276 sol-bid kernel calls with 0 mismatches/0 fallbacks (PRIS-156); no PnL cohort yet | Keep |
| Bonus-stage hold | `BONUS_STAGE_*` | **ACTIVE-TRIAL** | Paper-only token-side hold gated on external intraday supertrend/support; default off | Keep |
| Hedge shadow | `HEDGE_SHADOW_*` | **ACTIVE-TRIAL** | Paper-only money-neutral attribution overlay, no live path | Keep |
| TA exhaustion and momentum gates | `TA_*`, `ENTRY_MOMENTUM_*`, `WEIGHTED_ENTRY_SCORE_THRESHOLD` | **PROVEN** | Default-on production gates (`TA_GATE_ENABLED=true`, `TA_EXHAUSTION_ENABLED=true`), 0 Blood mismatches on live/canary v0.31.2 | Keep |
| Market runner rotation | `MARKET_SCAN_ROTATION_*`, `NORMAL_LANE_ROTATION_*`, `RUNNER_*` | **ACTIVE-TRIAL** | Opt-in runner lane; canary paper 138 runner-guards calls / 0 mismatches (PRIS-156); rotation unmodeled in replay | Keep |
| Holder-cluster / bin-crowding screens | `HOLDER_CLUSTER_*`, `BIN_CROWDING_*` | **ACTIVE-TRIAL** | Opt-in gates, default off; no edge cohort yet | Keep |
| Per-venue paper lanes | `RAYDIUM_PAPER_*`, `ORCA_PAPER_*`, `DLMM_PRO_PAPER_*` | **ACTIVE-TRIAL** | Paper-only books; canary dlmmProPaper 25 closed/8 wins, classic 47 closed/25 wins at 2026-12-30 20:50Z (PRIS-WATCH) | Keep |
| System One stress/shadow switches | `SYSTEMONE_*` | **ACTIVE-TRIAL** | Opt-in advisory host, default off, no PnL evidence | Keep |

The machine-readable classification lives in
`RESEARCH_LANE_AUDITS` (`engine/config/research-registry.ts`); `docs:audit`
fails if a paper-only Tier 2 flag has no active lane classification. The two
removed lanes add their 13 keys to `RETIRED_CONFIG_KEYS`, so an old profile
carrying them gets the retired-key diagnostic and still loads.

## Counts

| Bucket | Keys | Share |
| --- | ---: | ---: |
| DEAD | 4 (+4 already retired) | 1.5% |
| DEGENERATE | 5 | 1.0% |
| DERIVABLE | 1 | 0.2% |
| KEEP | 510 | 97.3% |
| **Total known** | **520** | |

The headline is uncomfortable and worth stating plainly: the surface is not
mostly dead. 510 of 520 keys reach code that reads them. The usability problem
is therefore not accumulated junk — it is the **shape** of the live knobs
(per-lane duplicates, per-provider copies, ranges that lie), which is a
different and slower project than deletion. What follows is the part that is
provable today.

## DEAD — delete

| Key | Default | Evidence |
| --- | --- | --- |
| `PYTH_ENABLED` | `false` | Read at `engine/config/sections/integrations.ts:139`, returns `pythEnabled`. Zero non-config consumers: `rg -n '\bpythEnabled\b' engine cli ops` matches only `engine/config/sections/integrations.ts` and the type declaration in `engine/config/types-runtime.ts`. No poller starts on it and no gate reads it. |
| `PYTH_MAX_STALENESS_MS` | `60000` | Read at `integrations.ts:141`; `pythMaxStalenessMs` has zero non-config consumers. The only staleness knob the fetch path honours is the module constant `DEFAULT_MAX_STALENESS_MS` in `engine/pyth-price-service.ts:31`, supplied per call by the caller's own options — the env value never reaches it. |
| `PYTH_BASE_URL` | `https://hermes.pyth.network` | Read at `integrations.ts:142`; `pythBaseUrl` has zero non-config consumers. The two live callers read the variable straight from the environment instead: `cli/forensics.ts:587` and `cli/ledger-repair.ts:250` (`process.env.PYTH_BASE_URL`). |
| `PYTH_API_KEY` | `""` | Read at `integrations.ts:140`; `pythApiKey` has zero non-config consumers. Live callers read `process.env.PYTH_API_KEY` directly (`cli/forensics.ts:586`, `cli/ledger-repair.ts:249`). |

The repo's own reference already said as much:
`docs/environment.md` described `PYTH_ENABLED` as a switch over a service
"not yet consumed by any decision" and `AGENTS.md`'s Pyth note says the same.
Documentation and code agreed; the surface did not.

**Action taken (PR `config: retire the dead Pyth config surface`):** the four
env reads and `AppConfig` fields are deleted and the four names move to
`RETIRED_CONFIG_KEYS`, so an old `.env` or profile carrying them now gets the
retired-key diagnostic instead of silence. `PYTH_API_KEY` / `PYTH_BASE_URL`
keep working for the CLI price-repair path, which reads the environment
directly; the docs say so explicitly.

Already retired, no action needed — `RETIRED_CONFIG_KEYS` in
`engine/config/fields.ts` reports these as ignored:

| Key | Why |
| --- | --- |
| `IDLE_REDEPLOY_ENABLED` | idle-redeploy lane removed |
| `IDLE_REDEPLOY_THRESHOLD_USD` | idle-redeploy lane removed |
| `IDLE_REDEPLOY_MAX_SIZE_USD` | idle-redeploy lane removed |
| `IDLE_REDEPLOY_MAX_SIZE_PCT` | idle-redeploy lane removed |

## DEGENERATE — the knob cannot do what it says

| Key | Declared | Effective | Evidence |
| --- | --- | --- | --- |
| `MAX_SWAP_SLIPPAGE_BPS` | `0 – 10000` | `0 – 50` | The loader itself clamps: `Math.min(configuredMaxSwapSlippageBps, 50)` at `engine/config/sections/core-rpc.ts:238`. Every value in `(50, 10000]` collapses to 50 **without a warning**, because the clamp sits after `validatedNumber`. Consumers clamp again to `HARD_MAX_SWAP_SLIPPAGE_BPS = 50` (`engine/adapter/types-and-constants.ts:258`). |
| `MAX_SWAP_PRICE_IMPACT_BPS` | `0 – 10000` | `0 – 100` | Every consumer applies `Math.min(config.maxSwapPriceImpactBps ?? HARD_MAX_SWAP_PRICE_IMPACT_BPS, HARD_MAX_SWAP_PRICE_IMPACT_BPS)` with `HARD_MAX_SWAP_PRICE_IMPACT_BPS = 100` (`engine/adapter/types-and-constants.ts:259`; clamps at `engine/adapter/live/swaps-and-quotes.ts:367`, `:616`). Config-side there is no clamp and no warning. |
| `LADDER_ENABLED` | off | inert at partner default | Enabling it alone cannot place a ladder: both capacity checks need two pool slots (`poolPositions.length + 2 <= (rt.config.maxPositionsPerPool ?? 2)` at `engine/cycle/live-decision-risk.ts:1122`, `poolCount + 2 <= (deps.maxPositionsPerPool ?? 2)` at `engine/paper-ledger.ts:529`), while `MAX_POSITIONS_PER_POOL` defaults to 1 (`engine/config/sections/strategy.ts:222`). The loader's own comment — "Raise to 2 for the ladder tight+wide legs" — is the missing step, and nothing enforces or warns about it. |
| `MAX_POSITIONS_PER_POOL` | `1` | `1` | Same pair from the other side: both ladder consumers fall back to **2** when the field is absent, contradicting the loader's 1. The fallback is unreachable in production (the loader always sets the field), so the divergence only shows up in hand-built fixtures and in the misleading ladder behaviour above. |
| `LAUNCH_SCAN_TOP_K` | `30` (`1–200`) | wash-evidence width capped at `30` | The declared range allows 200, but the only consumer of the knob for wash evidence truncates to 30 (`Math.min(config.launchScanTopK ?? 30, 30)`, `engine/cycle/pool-state-hydration.ts:297`). Raising it buys no extra evidence; the top-K scan set still honours the higher value, so the knob is half-live, which is worse than either extreme. |

**Action taken (PR `config: make the swap caps state the ceiling they enforce`):**
`MAX_SWAP_SLIPPAGE_BPS` and `MAX_SWAP_PRICE_IMPACT_BPS` declare their hard caps
(50 / 100) as their validated maximum, so a value above them now produces the
standard out-of-range config warning naming the applied value instead of
silently becoming the cap. The effective value for every possible input is
unchanged: the loader and the adapters already clamped to those numbers.

`LADDER_ENABLED` / `MAX_POSITIONS_PER_POOL` / `LAUNCH_SCAN_TOP_K` are reported
here and **not** changed: they are gate semantics, owned elsewhere. The
recommendation is one of (a) default the ladder's pool-slot requirement from
`MAX_POSITIONS_PER_POOL` and warn at config load when ladder is on and the cap
is below 2, or (b) make the ladder legs share one slot. Both move trading
behaviour and need a lane owner's call.

## DERIVABLE — a value that is a function of another

| Key | Would derive from | Decision |
| --- | --- | --- |
| `GOPLUS_TOKEN_RISK_CACHE_TTL_MIN` | `JUPITER_TOKEN_RISK_CACHE_TTL_MIN` (both `30`) | **Shipped (#822).** Same overlay, same freshness requirement, two providers — so the GoPlus TTL now follows the Jupiter one, and the old variable survives one release as an explicit override that reports itself in the config warnings. |

The rest of the numerically-equal clusters are deliberate per-lane or
per-provider decisions, not derivations:

- **Lane TVL floors** (`MIN_POOL_TVL_USD`, `MARKET_SCAN_MIN_TVL_USD`,
  `FALLEN_ANGEL_MIN_TVL_USD`, `LAUNCH_SCAN_MIN_TVL_USD`) are each a safety
  floor for a different lane. Deriving three of them from one would make a
  single edit silently widen the risk envelope of another lane.
- **Per-venue paper lanes** (`RAYDIUM_PAPER_*`, `ORCA_PAPER_*`,
  `DLMM_PRO_PAPER_*`) share eight identical defaults by coincidence of
  research setup, not by rule; they exist to let one venue's paper profile
  diverge.
- **Token-risk cache TTLs** covered above; **provider URLs** are endpoints
  (KEEP by definition).
- Sizing values are already derived where derivation is safe: `CAPITAL_TIER`
  presets fill `MAX_ENTRY_SIZE_USD`, `ENTRY_SIZE_FLOOR_USD`,
  `MIN_ENTRY_SIZE_USD`, `MAX_OPEN_POSITIONS`, `MAX_POSITIONS_PER_POOL`,
  `MAX_PER_POOL_ALLOCATION_PCT` only when the env key is unset
  (`applyCapitalTierDefaults`), and `RPC_MIN_INTERVAL_MS` is already a
  function of `RPC_REQUESTS_PER_DAY` (`engine/config/sections/core-rpc.ts:120`).
  That is the pattern to extend, not a place to add knobs.

## Defaults that disagree with what the code would use if the key were absent

The loader is the authority, so these only bite hand-built configs, replays and
fixtures — but each one is a place where reading one file does not tell you
what the engine does:

| Key | Loader default | Consumer fallback | Consequence |
| --- | --- | --- | --- |
| `MAX_POSITIONS_PER_POOL` | `1` | `2` (`engine/cycle/live-decision-risk.ts:1122`, `engine/paper-ledger.ts:529`) | A fixture/replay without the field gets ladder headroom the engine never gets; the ladder is inert in production (see DEGENERATE). |
| `MAX_SWAP_SLIPPAGE_BPS` | `50`, hard-capped at `50` | `50` | Declared max 10000 says otherwise (see DEGENERATE). |
| `MAX_SWAP_PRICE_IMPACT_BPS` | `100`, hard-capped at `100` | `100` | Declared max 10000 says otherwise (see DEGENERATE). |
| `PYTH_MAX_STALENESS_MS` | `60000` | module constant `60000` | Values agreed by luck; the env value never reached the fetcher (see DEAD). |
| `MAX_ENTRY_SIZE_USD` | `10_000` | tier preset overrides it when the key is unset | Documented; noted because `prism config show` reports the tier value, not the file value. |

## KEEP — genuine operator decisions

510 keys, each with a live consumer. They stay because they express something
only the operator knows: a safety floor, a kill switch, a lane switch, a
credential, an endpoint, or a tuning value with no derivation basis.

The curated safety set (never derive these, never default them permissively):
`MIN_POOL_TVL_USD`, `MAX_ENTRY_SIZE_USD`/`_PCT`, `ENTRY_SIZE_FLOOR_USD`,
`MIN_ENTRY_SIZE_USD`/`_PCT`, `MAX_OPEN_POSITIONS`, `MAX_POSITIONS_PER_POOL`,
`MAX_PER_POOL_ALLOCATION_PCT`, `MAX_DAILY_DRAWDOWN_PCT`, `MAX_POSITION_LOSS_PCT`,
`STOP_LOSS_PCT`, `TRAILING_STOP_PCT`, `ALLOW_TRANSFER_FEE_TOKENS`,
`STABLECOIN_MINTS`, `FREEZE_SMART_SCREENING`, `DEPLOYER_BLACKLIST_PATH`,
`TOKEN_BLACKLIST_PATH`, `MAX_CONSECUTIVE_EXECUTION_FAILURES`,
`POOL_PNL_KILL_SWITCH_*`, `HOT_WINDOW_DAILY_LOSS_HALT_USD`,
`REALIZED_PNL_HALT_ENABLED`, `SOL_DAILY_DRAWDOWN_ENABLED`,
`MAX_SWAP_SLIPPAGE_BPS`, `MAX_SWAP_PRICE_IMPACT_BPS`, `EXIT_IMPACT_MAX_PCT`,
`SETTLEMENT_MAX_IMPACT_PCT`, `VOLUME_AUTH_THRESHOLD`, `MIN_BIN_UTILIZATION`,
`MIN_FEE_IL_RATIO`, `CONFIDENCE_THRESHOLD`, `SOL_GAS_RESERVE_LAMPORTS`,
`RPC_REQUESTS_PER_DAY`.

## Full inventory

Consumers = number of non-config source files referencing the field (first two
named). `—` means zero; a zero-consumer row is DEAD by definition.

| Key | Default | Kind | Consumers | Bucket |
| --- | --- | --- | --- | --- |
| `AGENT_HTTP_PORT` | `0` | number | 3 (engine/harness-contracts.ts, engine/http-status-server.ts) | operator decision |
| `AGENT_INSTANCE_ID` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.agentInstanceId` | string | 31 (engine/adapter/live/wallet-and-positions.ts, engine/autonomous/daily-baseline.ts) | operator decision |
| `AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT` | `0.4` | number | 4 (engine/db-config.ts, engine/risk-service.ts) | operator decision |
| `AGENT_PROPOSAL_MAX_QUEUE_SIZE` | `50` | number | 3 (engine/db-config.ts, cli/mcp.ts) | operator decision |
| `AGENT_PROPOSAL_MIN_CONFIDENCE` | `0.65` | number | 4 (engine/db-config.ts, engine/risk-service.ts) | operator decision |
| `AGENT_PROPOSAL_MODE` | `?` | ? | 10 (engine/cycle/live-decision-execution.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `AGENT_PROPOSAL_STALE_MS` | `1_800_000` | number | 9 (engine/cycle/live-decision-risk.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `ALERT_COOLDOWN_MINUTES` | `120` | number | 2 (engine/alert-service.ts, engine/db-config.ts) | operator decision |
| `ALERT_FEE_MILESTONE_USD` | `10` | number | 2 (engine/alert-service.ts, engine/db-config.ts) | operator decision |
| `ALERTS_ENABLED` | `true` | boolean | 3 (engine/alert-service.ts, engine/db-config.ts) | operator decision |
| `ALLOW_TRANSFER_FEE_TOKENS` | `false` | boolean | 9 (engine/adapter/live/market-and-pool.ts, engine/cycle/live-pool-screening.ts) | safety floor/kill switch |
| `ATA_RENT_RECLAIM_ENABLED` | `true` | boolean | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `AUDIT_RETENTION_DAYS` | `30` | number | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `AUTO_COMPOUND_FEES` | `false` | boolean | 2 (engine/cycle/live-claim-fees.ts, engine/cycle/live-pool-valuation.ts) | operator decision |
| `AUTO_SWAP_ENTRY` | `false` | boolean | 3 (engine/db-config.ts, engine/entry-prep-service.ts) | operator decision |
| `AUTO_UPDATE` | `true` | boolean | 1 (engine/update-check.ts) | operator decision |
| `AUTONOMOUS_TOKEN_MODE` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.autonomousTokenMode` | string | 15 (engine/cycle/live-decision-execution.ts, engine/cycle/pool-state-hydration.ts) | operator decision |
| `BACKTEST_TOLERATE_EMPTY_BINS` | `true` | boolean | 3 (ops/backtest/reporting.ts, ops/backtest/simulator.ts) | operator decision |
| `BIDASK_FLIP_COOLDOWN_MS` | `1_800_000` | number | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `BIDASK_FLIP_ENABLED` | `false` | boolean | 2 (engine/cycle/live-rebalance-evaluation.ts, ops/backtest/replay-lanes.ts) | operator decision |
| `BIDASK_FLIP_GAP_BINS` | `1` | number | 2 (engine/cycle/live-rebalance-evaluation.ts, ops/backtest/replay-lanes.ts) | operator decision |
| `BIDASK_FLIP_HALF_WIDTH_BINS` | `0` | number | 2 (engine/cycle/live-rebalance-evaluation.ts, ops/backtest/replay-lanes.ts) | operator decision |
| `BIDASK_FLIP_MAX_DRAWDOWN_24H_PCT` | `0.25` | number | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `BIDASK_FLIP_MIN_FEE_DENSITY` | `0` | number | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `BIN_CROWDING_ENABLED` | `false` | boolean | 3 (engine/cycle/bin-crowding-gate.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `BIN_CROWDING_HORIZON_BINS` | `10` | number | 2 (engine/cycle/bin-crowding-gate.ts, engine/db-config.ts) | operator decision |
| `BIN_CROWDING_MAX_CONTESTED_BINS` | `4` | number | 2 (engine/cycle/bin-crowding-gate.ts, engine/db-config.ts) | operator decision |
| `BIN_CROWDING_MIN_WEIGHTED_SHARE` | `0.35` | number | 2 (engine/cycle/bin-crowding-gate.ts, engine/db-config.ts) | operator decision |
| `BIN_CROWDING_MIN_WORST_BIN_SHARE` | `0.65` | number | 2 (engine/cycle/bin-crowding-gate.ts, engine/db-config.ts) | operator decision |
| `BLIZZ_API_KEY` | `""` | string | 3 (engine/blizz-wallet-service.ts, engine/copy-trading-signals.ts) | operator decision |
| `BLIZZ_API_URL` | `""` | string | 3 (engine/blizz-wallet-service.ts, engine/copy-trading-signals.ts) | operator decision |
| `BLIZZ_WALLET_ASSESS_ENABLED` | `false` | boolean | 3 (engine/blizz-wallet-service.ts, engine/copy-trading-signals.ts) | operator decision |
| `BLIZZ_WALLET_ASSESS_PERIOD_DAYS` | `?` | ? | 3 (engine/blizz-wallet-service.ts, engine/copy-trading-signals.ts) | operator decision |
| `BONUS_STAGE_ENABLED` | `false` | boolean | 2 (engine/cycle/live-pool-signals.ts, ops/backtest/replay-lanes.ts) | operator decision |
| `BONUS_STAGE_INVALIDATION_STOP_PCT` | `0.08` | number | 1 (engine/cycle/live-pool-signals.ts) | operator decision |
| `BONUS_STAGE_MAX_HOLD_MS` | `4 * 60 * 60 * 1000` | number | 1 (engine/cycle/live-pool-signals.ts) | operator decision |
| `BONUS_STAGE_SUPPORT_TOLERANCE_PCT` | `0.02` | number | 1 (engine/cycle/live-pool-signals.ts) | operator decision |
| `CANDIDATE_MIN_HEALTHY_SCANS` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.candidateMinHealthyScans` | number | 15 (engine/cycle/live-decision-execution.ts, engine/cycle/pool-state-hydration.ts) | operator decision |
| `CANDIDATE_MIN_OBSERVATION_MS` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.candidateMinObservationMs` | number | 2 (engine/cycle/live-decision-execution.ts, engine/cycle/scan-universe.ts) | operator decision |
| `CANDIDATE_MIN_POOL_AGE_MS` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.candidateMinPoolAgeMs` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `CANDIDATE_SCAN_LIMIT` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.candidateScanLimit` | number | 2 (engine/cycle/live-decision-execution.ts, engine/cycle/scan-universe.ts) | operator decision |
| `CAPITAL_DEPLOYED_PCT` | `0` | number | 2 (engine/cycle/startup-and-hydration.ts, engine/db-config.ts) | operator decision |
| `CAPITAL_OVERHEAD_MULTIPLE` | `2` | number | 2 (engine/cycle/startup-and-hydration.ts, engine/db-config.ts) | operator decision |
| `CAPITAL_PER_POSITION_PCT` | `0` | number | 2 (engine/cycle/startup-and-hydration.ts, engine/db-config.ts) | operator decision |
| `CAPITAL_POLICY_ENABLED` | `false` | boolean | 2 (engine/cycle/startup-and-hydration.ts, engine/db-config.ts) | operator decision |
| `CAPITAL_PREP_SLIPPAGE_PCT` | `0.005` | number | 2 (engine/cycle/startup-and-hydration.ts, engine/db-config.ts) | safety floor/kill switch |
| `CAPITAL_TIER` | `?` | ? | — | operator decision |
| `CHURN_MAX_ENTRIES_PER_POOL_PER_DAY` | `4` | number | 1 (engine/cycle/live-entry-gates.ts) | operator decision |
| `CLOUDFLARE_ACCOUNT_ID` | `""` | string | 2 (engine/systemone-service.ts, cli/lib/doctor-systemone.ts) | operator decision |
| `CLOUDFLARE_API_TOKEN` | `""` | string | 3 (engine/harness-contracts.ts, engine/systemone-service.ts) | operator decision |
| `COINGECKO_API_KEY` | `(layered)` | string | 1 (engine/adapter/live/prices-and-metadata.ts) | operator decision |
| `COMPOUND_GAS_BUFFER_USD` | `0.05` | number | 4 (engine/cycle/live-claim-fees.ts, engine/cycle/live-pool-valuation.ts) | operator decision |
| `CONFIDENCE_THRESHOLD` | `0.65` | number | 10 (engine/cycle/live-decision-risk.ts, engine/cycle/proposal-dispatch.ts) | safety floor/kill switch |
| `CONFIG_HOT_RELOAD_ENABLED` | `false` | boolean | 1 (engine/run-engine.ts) | operator decision |
| `COPY_SIGNAL_WALLETS` | `""` | string | 1 (engine/copy-trading-signals.ts) | operator decision |
| `COPY_SIGNALS_ENABLED` | `false` | boolean | 1 (engine/copy-trading-signals.ts) | operator decision |
| `COPY_SIGNALS_ENDPOINT` | `""` | string | 1 (engine/copy-trading-signals.ts) | operator decision |
| `COPY_SIGNALS_MAX_BOOST` | `0.05` | number | 2 (engine/copy-trading-signals.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `COPY_SIGNALS_STALE_MS` | `900_000` | number | 1 (engine/copy-trading-signals.ts) | operator decision |
| `COPY_SIGNALS_TOKEN` | `""` | string | 1 (engine/copy-trading-signals.ts) | operator decision |
| `COPY_SIGNALS_V2_FEED_ID` | `""` | string | 1 (engine/copy-trading-signals.ts) | operator decision |
| `COPY_SIGNALS_V2_PUBKEYS` | `""` | string | 1 (engine/copy-trading-signals.ts) | operator decision |
| `DEFILLAMA_COINS_API_URL` | `(layered)` | string | 1 (engine/adapter/live/prices-and-metadata.ts) | operator decision |
| `DEFILLAMA_ENABLED` | `true` | boolean | 1 (engine/adapter/live/prices-and-metadata.ts) | operator decision |
| `DEPEG_ABSOLUTE_USD` | `0.02` | number | 1 (engine/depeg-liquidity-detector.ts) | operator decision |
| `DEPEG_RELATIVE_PCT` | `0.02` | number | 1 (engine/depeg-liquidity-detector.ts) | operator decision |
| `DEPLOYER_BLACKLIST_PATH` | `"./engine/data/deployer-blacklist.json"` | string | 3 (engine/blacklist-service.ts, engine/program.ts) | safety floor/kill switch |
| `DEXSCREENER_API_URL` | `(layered)` | string | 4 (engine/dexscreener-service.ts, engine/gecko-terminal-service.ts) | operator decision |
| `DEXSCREENER_ENABLED` | `true` | boolean | 2 (engine/adapter/live/prices-and-metadata.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `DEXSCREENER_TOKEN_API_URL` | `(layered)` | string | 1 (engine/adapter/live/prices-and-metadata.ts) | operator decision |
| `DISCOVERY_MIN_FEE_RATIO` | `1.5` | number | 1 (engine/screener-service.ts) | operator decision |
| `DISCOVERY_MIN_TVL_USD` | `1_000_000` | number | 2 (engine/adapter/live/market-and-pool.ts, engine/screener-service.ts) | operator decision |
| `DLMM_CACHE_TTL_MS` | `1_800_000` | number | 1 (engine/adapter/live/context.ts) | operator decision |
| `DLMM_PRO_API_URL` | `""` | string | 3 (engine/dlmm-pro-market-service.ts, engine/venue-inspect.ts) | operator decision |
| `DLMM_PRO_PAPER_ENABLED` | `false` | boolean | 2 (engine/cycle/program-lifecycle.ts, engine/cycle/scan-universe.ts) | operator decision |
| `DLMM_PRO_PAPER_ENTRY_SIZE_USD` | `100` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_HOLD_HORIZON_HOURS` | `12` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_MAX_HOLD_HOURS` | `12` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_MAX_OPEN_POSITIONS` | `3` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_MIN_FEE_APR_PCT` | `50` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_MIN_POOL_AGE_HOURS` | `24` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_MIN_TVL_USD` | `20_000` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_POOLS` | `""` | string | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `DLMM_PRO_PAPER_PORTFOLIO_USD` | `1000` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT` | `0.15` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_REFRESH_INTERVAL_MS` | `60_000` | number | 2 (engine/cycle/program-lifecycle.ts, engine/cycle/scan-universe.ts) | operator decision |
| `DLMM_PRO_PAPER_STOP_LOSS_PCT` | `0.15` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_TAKE_PROFIT_PCT` | `0.1` | number | 1 (engine/dlmm-pro-paper-service.ts) | operator decision |
| `DLMM_PRO_PAPER_TOP_K` | `20` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `DUST_EXIT_USD` | `5` | number | 5 (engine/cycle/live-exit-evaluation.ts, engine/cycle/program-policy.ts) | operator decision |
| `DYNAMIC_FEE_REGIME_ENABLED` | `false` | boolean | 3 (engine/cycle/dynamic-fee-regime.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `DYNAMIC_PRIORITY_FEE_ENABLED` | `false` | boolean | 2 (engine/adapter/live/context.ts, engine/tx-priority.ts) | operator decision |
| `ENABLE_POOL_DISCOVERY` | `false` | boolean | 6 (engine/cycle/pool-state-hydration.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `ENABLE_SNAPSHOT_CAPTURE` | `false` | boolean | 1 (engine/cycle/live-pool-screening.ts) | operator decision |
| `ENTRY_MOMENTUM_CONF_BOOST` | `0.05` | number | 4 (engine/cycle/live-entry-gates.ts, engine/cycle/live-entry-lanes.ts) | operator decision |
| `ENTRY_MOMENTUM_REFERENCE_BINS` | `20` | number | 3 (engine/cycle/live-entry-gates.ts, engine/cycle/live-entry-lanes.ts) | operator decision |
| `ENTRY_MOMENTUM_SCORE_WEIGHT` | `0.15` | number | 2 (engine/cycle/live-entry-gates.ts, engine/strategy-service.ts) | operator decision |
| `ENTRY_RANGE_HALF_WIDTH_BINS` | `0` | number | 4 (engine/cycle/live-decision-risk.ts, engine/cycle/live-evaluate-pool.ts) | operator decision |
| `ENTRY_SIZE_FLOOR_USD` | `ENTRY_SIZE_FLOOR_USD` | number | 19 (engine/capital-deployment.ts, engine/config-conflicts.ts) | safety floor/kill switch |
| `ENTRY_SIZE_TVL_FRACTION` | `0.005` | number | 6 (engine/capital-deployment.ts, engine/cycle/live-entry-gates.ts) | operator decision |
| `ENTRY_SIZE_WALLET_FRACTION` | `0.5` | number | 6 (engine/capital-deployment.ts, engine/cycle/live-entry-gates.ts) | operator decision |
| `ENTRY_SIZING_MODE` | `?` | ? | 5 (engine/capital-deployment.ts, engine/cycle/live-entry-lanes.ts) | operator decision |
| `ENTRY_STRATEGY_TYPE` | `?` | ? | 11 (engine/adapter/live/position-entry.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `ENTRY_VOLUME_AUTH_MIN` | `DEFAULT_ENTRY_VOLUME_AUTH_MIN` | number | 5 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-entry-gates.ts) | operator decision |
| `EVOLUTION_INTERVAL` | `5` | number | 3 (engine/cycle/startup-and-hydration.ts, engine/strategy-service.ts) | operator decision |
| `EVOLUTION_MAX_CHANGE_PCT` | `0.2` | number | 1 (engine/cycle/startup-and-hydration.ts) | operator decision |
| `EXIT_IMPACT_ENABLED` | `true` | boolean | 2 (engine/cycle/live-decision-execution.ts, engine/db-config.ts) | operator decision |
| `EXIT_IMPACT_MAX_PCT` | `0.05` | number | 2 (engine/cycle/live-decision-execution.ts, engine/db-config.ts) | safety floor/kill switch |
| `EXIT_IMPACT_NORMAL_LANE_ENABLED` | `false` | boolean | 2 (engine/cycle/live-decision-execution.ts, engine/exit-impact.ts) | operator decision |
| `EXIT_PRIORITY_FEE_MICRO_LAMPORTS` | `0` | number | 2 (engine/adapter/live/context.ts, engine/tx-priority.ts) | operator decision |
| `EXPECTED_PROFIT_COLD_START_IN_RANGE_PCT` | `0.65` | number | 3 (engine/cycle/startup-and-hydration.ts, ops/backtest/replay-inputs.ts) | operator decision |
| `EXPECTED_PROFIT_HOLDING_MS` | `0` | number | 6 (engine/cycle/live-entry-lanes.ts, engine/cycle/paper-economics.ts) | operator decision |
| `EXPECTED_PROFIT_MIN_NET_USD` | `0` | number | 8 (engine/cycle/derived-money-audit.ts, engine/cycle/startup-and-hydration.ts) | operator decision |
| `FALLEN_ANGEL_ENABLED` | `false` | boolean | 8 (engine/cycle/live-entry-gates.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `FALLEN_ANGEL_INVALIDATION_STOP_PCT` | `0.25` | number | 2 (engine/cycle/live-entry-gates.ts, engine/db-config.ts) | operator decision |
| `FALLEN_ANGEL_MAX_DRAWDOWN_PCT` | `0.95` | number | 2 (engine/cycle/scan-universe.ts, engine/db-config.ts) | operator decision |
| `FALLEN_ANGEL_MAX_POSITIONS` | `2` | number | 2 (engine/cycle/live-entry-gates.ts, engine/db-config.ts) | operator decision |
| `FALLEN_ANGEL_MAX_RUGCHECK_SCORE` | `60` | number | 2 (engine/cycle/scan-universe.ts, engine/db-config.ts) | operator decision |
| `FALLEN_ANGEL_MAX_TOP10_HOLDER_PCT` | `0.5` | number | 2 (engine/cycle/scan-universe.ts, engine/db-config.ts) | operator decision |
| `FALLEN_ANGEL_MIN_DRAWDOWN_PCT` | `0.6` | number | 2 (engine/cycle/scan-universe.ts, engine/db-config.ts) | operator decision |
| `FALLEN_ANGEL_MIN_HOLDERS` | `300` | number | 2 (engine/cycle/scan-universe.ts, engine/db-config.ts) | operator decision |
| `FALLEN_ANGEL_MIN_TVL_USD` | `50_000` | number | 3 (engine/cycle/live-pool-screening.ts, engine/cycle/scan-universe.ts) | operator decision |
| `FALLEN_ANGEL_TP_FRACTIONS` | `"0.4,0.3,0.3"` | string | 3 (engine/cycle/live-entry-gates.ts, engine/cycle/scan-universe.ts) | operator decision |
| `FALLEN_ANGEL_TP_RUNGS` | `"0.15,0.30,0.50"` | string | 3 (engine/cycle/live-entry-gates.ts, engine/cycle/scan-universe.ts) | operator decision |
| `FALLEN_ANGEL_VOL_BASELINE_MAX` | `0.35` | number | 2 (engine/cycle/scan-universe.ts, engine/db-config.ts) | operator decision |
| `FALLEN_ANGEL_VOL_BASELINE_MIN` | `0.02` | number | 2 (engine/cycle/scan-universe.ts, engine/db-config.ts) | operator decision |
| `FARM_REWARDS_ENABLED` | `true` | boolean | 2 (engine/cycle/live-claim-fees.ts, engine/cycle/live-pool-valuation.ts) | operator decision |
| `FEE_BURST_MIN_HISTORY` | `8` | number | 2 (engine/cycle/dynamic-fee-regime.ts, engine/db-config.ts) | operator decision |
| `FEE_BURST_PERCENTILE` | `95` | number | 2 (engine/cycle/dynamic-fee-regime.ts, engine/db-config.ts) | operator decision |
| `FEE_CAPTURE_CONVERSION_COST_PCT` | `0.05` | number | 10 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `FEE_CAPTURE_HARVEST_COST_USD` | `0.01` | number | 15 (engine/close-costs.ts, engine/cycle/execution-context.ts) | operator decision |
| `FEE_CLAIM_INTERVAL_MS` | `24 * 60 * 60 * 1000` | number | 6 (engine/cycle/derived-money-audit.ts, engine/cycle/live-rebalance-dispatch.ts) | operator decision |
| `FEE_DEATH_CONFIRM_TICKS` | `3` | number | 2 (engine/cycle/dynamic-fee-regime.ts, engine/db-config.ts) | operator decision |
| `FEE_DEATH_RATIO_FLOOR` | `0.05` | number | 2 (engine/cycle/dynamic-fee-regime.ts, engine/db-config.ts) | operator decision |
| `FEE_DECAY_EXIT_ENABLED` | `false` | boolean | 6 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `FEE_DECAY_EXIT_MIN_AGE_MS` | `900_000` | number | 6 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `FEE_DECAY_EXIT_PCT` | `0.25` | number | 6 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `FEE_DENSITY_COOLDOWN_MIN_MS` | `DEFAULT_FEE_DENSITY_COOLDOWN_MIN_MS` | number | 1 (engine/cooldown.ts) | operator decision |
| `FEE_DENSITY_COOLDOWNS` | `true` | boolean | 1 (engine/cooldown.ts) | operator decision |
| `FEE_DENSITY_HIGH_PCT` | `DEFAULT_FEE_DENSITY_HIGH_PCT` | number | 1 (engine/cooldown.ts) | operator decision |
| `FEE_DENSITY_LOW_PCT` | `DEFAULT_FEE_DENSITY_LOW_PCT` | number | 1 (engine/cooldown.ts) | operator decision |
| `FEE_DESTINATION` | `?` | ? | 11 (engine/cycle/live-claim-fees.ts, engine/cycle/live-pool-valuation.ts) | operator decision |
| `FEE_STARVATION_AGE_MS` | `259_200_000` | number | 2 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | operator decision |
| `FEE_STARVATION_MIN_FEES_USD` | `1` | number | 2 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | operator decision |
| `FLASH_BASELINE_WINDOW` | `8` | number | 2 (engine/cycle/launch-helpers.ts, engine/cycle/live-pool-support.ts) | operator decision |
| `FLASH_MIN_SPIKE_RATIO` | `1.2` | number | 2 (engine/cycle/launch-helpers.ts, engine/cycle/live-pool-support.ts) | operator decision |
| `FLASH_MIN_VOLUME_USD` | `10_000` | number | 2 (engine/cycle/launch-helpers.ts, engine/cycle/live-pool-support.ts) | operator decision |
| `FLASH_VOLUME_TRIGGER_ENABLED` | `false` | boolean | 2 (engine/cycle/launch-helpers.ts, engine/cycle/live-pool-support.ts) | operator decision |
| `FORCE_UPDATE_AFTER_DAYS` | `14` | number | 1 (engine/update-check.ts) | operator decision |
| `FORCE_UPDATE_ENABLED` | `false` | boolean | 2 (engine/update-check.ts, engine/version-policy.ts) | operator decision |
| `FREEZE_SMART_SCREENING` | `false` | boolean | 1 (engine/cycle/live-pool-screening.ts) | safety floor/kill switch |
| `GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD` | `3` | number | 2 (engine/cycle/live-decision-risk.ts, engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `GECKO_TERMINAL_API_URL` | `(layered)` | string | 3 (engine/cycle/live-pool-signals.ts, engine/cycle/scan-universe.ts) | operator decision |
| `GECKO_TERMINAL_ENABLED` | `true` | boolean | 1 (engine/cycle/live-pool-screening.ts) | operator decision |
| `GEMINI_API_KEY` | `""` | string | 2 (engine/systemone-service.ts, cli/lib/doctor-systemone.ts) | operator decision |
| `GITHUB_TOKEN` | `""` | string | 3 (engine/github-feedback.ts, engine/harness-contracts.ts, engine/update-check.ts) | operator decision |
| `GOPLUS_API_KEY` | `""` | string | 3 (engine/cycle/program-policy.ts, engine/goplus-token-security.ts) | operator decision |
| `GOPLUS_API_SECRET` | `""` | string | 3 (engine/cycle/program-policy.ts, engine/goplus-token-security.ts) | operator decision |
| `GOPLUS_TOKEN_RISK_CACHE_TTL_MIN` | `30` | number | 2 (engine/goplus-token-security.ts, engine/token-risk-service.ts) | DERIVABLE |
| `GOPLUS_TOKEN_RISK_ENABLED` | `true` | boolean | 3 (engine/cycle/program-policy.ts, engine/goplus-token-security.ts) | operator decision |
| `HARVEST_MAX_COST_PCT` | `0.15` | number | 9 (engine/cycle/derived-money-audit.ts, engine/cycle/live-program-types.ts) | operator decision |
| `HARVEST_MIN_NET_USD` | `0.02` | number | 9 (engine/cycle/derived-money-audit.ts, engine/cycle/live-program-types.ts) | operator decision |
| `HARVEST_TX_COST_USD_EST` | `0.001` | number | 21 (engine/close-costs.ts, engine/cycle/derived-money-audit.ts) | operator decision |
| `HEDGE_SHADOW_ALLOWLIST_MINTS` | `""` | string | 1 (engine/paper-ledger.ts) | operator decision |
| `HEDGE_SHADOW_ENABLED` | `false` | boolean | 2 (engine/github-feedback.ts, engine/paper-ledger.ts) | operator decision |
| `HEDGE_SHADOW_FEE_BPS` | `4` | number | 1 (engine/paper-ledger.ts) | operator decision |
| `HEDGE_SHADOW_FUNDING_APR_PCT` | `-10` | number | 1 (engine/paper-ledger.ts) | operator decision |
| `HEDGE_SHADOW_MIN_NOTIONAL_USD` | `5` | number | 1 (engine/paper-ledger.ts) | operator decision |
| `HEDGE_SHADOW_RATIO` | `1.0` | number | 1 (engine/paper-ledger.ts) | operator decision |
| `HEDGE_SHADOW_REBALANCE_BAND_PCT` | `0.1` | number | 1 (engine/paper-ledger.ts) | operator decision |
| `HEDGE_SHADOW_SLIPPAGE_BPS` | `5` | number | 1 (engine/paper-ledger.ts) | operator decision |
| `HELIUS_API_KEY` | `(isTest ? "test-helius-key" : ""` | string | 467 (engine/adapter-retry.ts, engine/adapter/discovery.ts) | operator decision |
| `HELIUS_DAS_DISABLED` | `false` | boolean | 1 (engine/adapter/live/prices-and-metadata.ts) | operator decision |
| `HOLD_BIAS_ENABLED` | `false` | boolean | 5 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `HOLDER_CLUSTER_MAX_INSIDER_PCT` | `20` | number | 2 (engine/cycle/holder-cluster-gate.ts, engine/db-config.ts) | operator decision |
| `HOLDER_CLUSTER_MAX_SINGLE_OWNER_PCT` | `15` | number | 2 (engine/cycle/holder-cluster-gate.ts, engine/db-config.ts) | operator decision |
| `HOLDER_CLUSTER_MAX_TOP10_PCT` | `60` | number | 2 (engine/cycle/holder-cluster-gate.ts, engine/db-config.ts) | operator decision |
| `HOLDER_CLUSTER_MIN_LP_PROVIDERS` | `8` | number | 2 (engine/cycle/holder-cluster-gate.ts, engine/db-config.ts) | operator decision |
| `HOLDER_CLUSTER_SCREENING_ENABLED` | `false` | boolean | 3 (engine/cycle/holder-cluster-gate.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `HOLDER_CLUSTER_STRICT_LANES` | `""` | string | 2 (engine/cycle/holder-cluster-gate.ts, engine/db-config.ts) | operator decision |
| `HOLDER_CLUSTER_TICKET_TVL_PCT` | `0.02` | number | 2 (engine/cycle/holder-cluster-gate.ts, engine/db-config.ts) | operator decision |
| `HOT_WINDOW_DAILY_LOSS_HALT_USD` | `3` | number | 3 (engine/cycle/live-pool-support.ts, ops/backtest/replay-config.ts) | safety floor/kill switch |
| `HOT_WINDOW_ENABLED` | `false` | boolean | 17 (engine/config-conflicts.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `HOT_WINDOW_ENTRY_SIZE_USD` | `30` | number | 10 (engine/config-conflicts.ts, engine/cycle/live-pool-support.ts) | operator decision |
| `HOT_WINDOW_ENTRY_STRATEGY_TYPE` | `?` | ? | 1 (engine/cycle/live-pool-support.ts) | operator decision |
| `HOT_WINDOW_HOLD_MAX_MS` | `1_800_000` | number | 3 (engine/cycle/live-pool-support.ts, ops/backtest/replay-config.ts) | operator decision |
| `HOT_WINDOW_MAX_OPEN` | `2` | number | 3 (engine/cycle/live-pool-support.ts, ops/backtest/replay-config.ts) | operator decision |
| `HOT_WINDOW_MAX_POOL_TVL_USD` | `25_000` | number | 10 (engine/config-conflicts.ts, engine/cycle/live-pool-support.ts) | safety floor/kill switch |
| `HOT_WINDOW_MAX_SHARE_PCT` | `0.05` | number | 10 (engine/config-conflicts.ts, engine/cycle/live-pool-support.ts) | operator decision |
| `HOT_WINDOW_MAX_TRIPS_PER_DAY` | `30` | number | 3 (engine/cycle/live-pool-support.ts, ops/backtest/replay-config.ts) | operator decision |
| `HOT_WINDOW_MIN_POOL_TVL_USD` | `500` | number | 11 (engine/config-conflicts.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `HOT_WINDOW_MIN_SHARE_PCT` | `0.005` | number | 10 (engine/config-conflicts.ts, engine/cycle/live-pool-support.ts) | operator decision |
| `HOT_WINDOW_MIN_VOLUME_1M_USD` | `0` | number | 1 (engine/cycle/live-pool-support.ts) | operator decision |
| `HOT_WINDOW_MIN_VOLUME_5M_USD` | `0` | number | 1 (engine/cycle/live-pool-support.ts) | operator decision |
| `HOT_WINDOW_PRINTING_RATIO_1H` | `1` | number | 3 (engine/cycle/live-pool-support.ts, ops/backtest/replay-config.ts) | operator decision |
| `HOT_WINDOW_REENTRY_BLOCK_MS` | `3_600_000` | number | 2 (engine/cycle/live-pool-support.ts, engine/db-config.ts) | operator decision |
| `IL_DOMINANCE_EXIT_FACTOR` | `2` | number | 5 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `IL_DOMINANCE_MIN_USD` | `5` | number | 5 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `IL_PROTECTION_ENABLED` | `true` | boolean | 8 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `JITO_DONTFRONT_ENABLED` | `false` | boolean | 4 (engine/adapter/live/context.ts, engine/adapter/live/swaps-and-quotes.ts) | operator decision |
| `JUPITER_API_KEY` | `(layered)` | string | 2 (engine/adapter/live/prices-and-metadata.ts, cli/setup.ts) | operator decision |
| `JUPITER_SWAP_V2_BASE_URL` | `""` | string | 1 (engine/adapter/live/swaps-and-quotes.ts) | operator decision |
| `JUPITER_SWAP_V2_MAX_PRIORITY_FEE_LAMPORTS` | `500_000` | number | 1 (engine/adapter/live/swaps-and-quotes.ts) | operator decision |
| `JUPITER_SWAP_V2_MODE` | `?` | ? | 1 (engine/adapter/live/swaps-and-quotes.ts) | operator decision |
| `JUPITER_TOKEN_RISK_CACHE_TTL_MIN` | `30` | number | 1 (engine/token-risk-service.ts) | operator decision |
| `JUPITER_TOKEN_RISK_ENABLED` | `true` | boolean | 3 (engine/cycle/post-cycle-maintenance.ts, engine/cycle/program-policy.ts) | operator decision |
| `LADDER_ENABLED` | `false` | boolean | 4 (engine/cycle/live-decision-execution.ts, engine/cycle/live-decision-risk.ts) | DEGENERATE |
| `LADDER_TIGHT_MULT` | `0.6` | number | 4 (engine/cycle/live-decision-execution.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `LADDER_WIDE_MULT` | `1.6` | number | 4 (engine/cycle/live-decision-execution.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `LAUNCH_ENTRY_STRATEGY_TYPE` | `""` | string | 1 (engine/cycle/live-entry-lanes.ts) | operator decision |
| `LAUNCH_EXECUTION_ENABLED` | `false` | boolean | 13 (engine/config-conflicts.ts, engine/cycle/live-entry-gates.ts) | operator decision |
| `LAUNCH_EXIT_DRAWDOWN_PCT` | `0.25` | number | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LAUNCH_MAX_OPEN_POSITIONS` | `3` | number | 2 (engine/contracts/strategy-and-risk.ts, engine/cycle/live-entry-lanes.ts) | operator decision |
| `LAUNCH_POSITION_MAX_SIZE_PCT` | `0` | number | 2 (engine/cycle/startup-and-hydration.ts, engine/db-config.ts) | operator decision |
| `LAUNCH_POSITION_MAX_SIZE_USD` | `100` | number | 9 (engine/config-conflicts.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `LAUNCH_RUNNER_DIP_PCT` | `0.12` | number | 2 (engine/cycle/entry-geometry.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LAUNCH_RUNNER_DRAWDOWN_PCT` | `0.25` | number | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LAUNCH_RUNNER_HALF_WIDTH_BINS` | `5` | number | 2 (engine/cycle/entry-geometry.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LAUNCH_RUNNER_MODE_ENABLED` | `false` | boolean | 4 (engine/cycle/entry-geometry.ts, engine/cycle/live-decision-execution.ts) | operator decision |
| `LAUNCH_RUNNER_SCALE_IN_ENABLED` | `true` | boolean | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LAUNCH_RUNNER_SCALE_IN_MAX_STEPS` | `3` | number | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LAUNCH_RUNNER_SCALE_IN_SIZE_PCT` | `0.25` | number | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LAUNCH_RUNNER_SCALE_IN_STEP_PCT` | `0.05` | number | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LAUNCH_SCAN_ENABLED` | `false` | boolean | 19 (engine/config-conflicts.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `LAUNCH_SCAN_MAX_AGE_HOURS` | `24` | number | 1 (engine/cycle/pool-state-hydration.ts) | operator decision |
| `LAUNCH_SCAN_MAX_BIN_STEP` | `200` | number | 1 (engine/cycle/pool-state-hydration.ts) | operator decision |
| `LAUNCH_SCAN_MAX_TURNOVER` | `50` | number | 1 (engine/cycle/pool-state-hydration.ts) | operator decision |
| `LAUNCH_SCAN_MAX_TVL_USD` | `1_000_000` | number | 1 (engine/cycle/pool-state-hydration.ts) | operator decision |
| `LAUNCH_SCAN_MIN_BASE_FEE_PCT` | `1` | number | 1 (engine/cycle/pool-state-hydration.ts) | operator decision |
| `LAUNCH_SCAN_MIN_BIN_STEP` | `50` | number | 1 (engine/cycle/pool-state-hydration.ts) | operator decision |
| `LAUNCH_SCAN_MIN_TVL_USD` | `5_000` | number | 3 (engine/adapter/discovery.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `LAUNCH_SCAN_MIN_VOLUME_1H_USD` | `5_000` | number | 2 (engine/adapter/discovery.ts, engine/cycle/pool-state-hydration.ts) | operator decision |
| `LAUNCH_SCAN_REFRESH_INTERVAL_MS` | `120_000` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `LAUNCH_SCAN_TOP_K` | `30` | number | 2 (engine/cycle/pool-state-hydration.ts, engine/cycle/scan-universe.ts) | DEGENERATE |
| `LAUNCH_SCAN_UNIVERSE_SIZE` | `100` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `LAUNCH_STALE_EXIT_MINUTES` | `20` | number | 2 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | operator decision |
| `LAUNCH_TAKE_PROFIT_DENOMINATION` | `?` | ? | 2 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | operator decision |
| `LAUNCH_TAKE_PROFIT_PCT` | `0` | number | 2 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | operator decision |
| `LAUNCH_TIMEBOX_HOURS` | `6` | number | 2 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | operator decision |
| `LAUNCH_VOLUME_DECAY_EXIT_PCT` | `0.1` | number | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LAUNCH_WASH_FORENSICS_ENABLED` | `false` | boolean | 4 (engine/adapter/live/market-and-pool.ts, engine/contracts/adapter.ts) | operator decision |
| `LAUNCH_WINNER_SCALE_IN_ENABLED` | `false` | boolean | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `LIQUIDITY_DRAIN_LOOKBACK_SNAPSHOTS` | `12` | number | 2 (engine/cycle/live-pool-screening.ts, engine/depeg-liquidity-detector.ts) | operator decision |
| `LIQUIDITY_DRAIN_PCT` | `0.9` | number | 1 (engine/depeg-liquidity-detector.ts) | operator decision |
| `LOSS_CAP_COOLDOWN_MS` | `DEFAULT_LOSS_CAP_COOLDOWN_MS` | number | 2 (engine/cooldown.ts, engine/cycle/live-pool-signals.ts) | safety floor/kill switch |
| `MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER` | `false` | boolean | 7 (engine/cycle/live-pool-screening.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `MARKET_SCAN_ENABLED` | `false` | boolean | 11 (engine/capital-deployment.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `MARKET_SCAN_EXCLUDE_STABLE_PAIRS` | `false` | boolean | 1 (engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MAJOR_MIN_FEE_APR` | `200` | number | 2 (engine/db-config.ts, engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MAX_BIN_STEP` | `200` | number | 2 (engine/db-config.ts, engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS` | `-8` | number | 5 (engine/cycle/live-decision-risk.ts, engine/cycle/live-entry-gates.ts) | operator decision |
| `MARKET_SCAN_MAX_POOLS` | `60` | number | 2 (engine/cycle/program-policy.ts, engine/db-config.ts) | operator decision |
| `MARKET_SCAN_MAX_POOLS_PER_PAIR` | `2` | number | 2 (engine/db-config.ts, engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MAX_TURNOVER` | `50` | number | 2 (engine/db-config.ts, engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MAX_TVL_USD` | `0` | number | 2 (engine/db-config.ts, engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MIN_BIN_STEP` | `2` | number | 2 (engine/db-config.ts, engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MIN_FEE_APR` | `100` | number | 2 (engine/db-config.ts, engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MIN_FEES_24H_USD` | `0` | number | 1 (engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MIN_HOLDERS` | `1000` | number | 3 (engine/cycle/live-pool-screening.ts, engine/db-config.ts) | operator decision |
| `MARKET_SCAN_MIN_POOL_AGE_HOURS` | `24` | number | 1 (engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD` | `0` | number | 1 (engine/market-gate.ts) | safety floor/kill switch |
| `MARKET_SCAN_MIN_TURNOVER` | `0.02` | number | 2 (engine/db-config.ts, engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MIN_TVL_USD` | `50_000` | number | 7 (engine/adapter/live/market-and-pool.ts, engine/capital-deployment.ts) | operator decision |
| `MARKET_SCAN_MIN_VOLUME_24H_USD` | `0` | number | 1 (engine/market-gate.ts) | operator decision |
| `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_PCT` | `0` | number | 2 (engine/cycle/startup-and-hydration.ts, engine/db-config.ts) | operator decision |
| `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD` | `25` | number | 8 (engine/cycle/live-pool-screening.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `MARKET_SCAN_REFRESH_INTERVAL_MS` | `30 * 60_000` | number | 3 (engine/cycle/live-pool-screening.ts, engine/cycle/scan-universe.ts) | operator decision |
| `MARKET_SCAN_REQUIRE_RENOUNCED_MINT` | `true` | boolean | 1 (engine/cycle/live-pool-screening.ts) | operator decision |
| `MARKET_SCAN_ROTATION_APR_MULT` | `5` | number | 1 (engine/cycle/live-entry-lanes.ts) | operator decision |
| `MARKET_SCAN_ROTATION_ARM_MS` | `1_800_000` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `MARKET_SCAN_ROTATION_ENABLED` | `false` | boolean | 4 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` | `2` | number | 4 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `MARKET_SCAN_RUNNER_ENABLED` | `false` | boolean | 6 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `MARKET_SCAN_RUNNER_MIN_DRIFT_BINS` | `-8` | number | 5 (engine/cycle/live-decision-risk.ts, engine/cycle/live-entry-gates.ts) | operator decision |
| `MARKET_SCAN_RUNNER_MIN_FEE_APR` | `500` | number | 5 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `MARKET_SCAN_TOP_K` | `30` | number | 2 (engine/cycle/program-policy.ts, engine/db-config.ts) | operator decision |
| `MARKET_SCAN_UNIVERSE_CREATED_AXIS` | `true` | boolean | 2 (engine/adapter/live/market-and-pool.ts, engine/cycle/program-policy.ts) | operator decision |
| `MARKET_SCAN_UNIVERSE_PAGE_SIZE` | `0` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `MARKET_SCAN_UNIVERSE_PAGES` | `3` | number | 3 (engine/cycle/program-policy.ts, engine/cycle/scan-universe.ts) | operator decision |
| `MARKET_SCAN_UNIVERSE_SORT` | `?` | ? | 2 (engine/adapter/live/market-and-pool.ts, engine/cycle/program-policy.ts) | operator decision |
| `MARKET_SCAN_VERIFIED_EXEMPT_MIN_TVL_USD` | `100_000` | number | 1 (engine/cycle/live-pool-screening.ts) | operator decision |
| `MAX_CONSECUTIVE_EXECUTION_FAILURES` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxConsecutiveExecutionFailures` | number | 5 (engine/autonomous/safety-pauses.ts, engine/cycle/live-evaluate-pool.ts) | safety floor/kill switch |
| `MAX_DAILY_DRAWDOWN_PCT` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxDailyDrawdownPct` | number | 4 (engine/autonomous/safety-pauses.ts, engine/cycle/live-evaluate-pool.ts) | safety floor/kill switch |
| `MAX_ENTRY_SIZE_PCT` | `0.05` | number | 18 (engine/capital-deployment.ts, engine/config-conflicts.ts) | safety floor/kill switch |
| `MAX_ENTRY_SIZE_USD` | `MAX_TICKET_ABSOLUTE_USD` | number | 21 (engine/capital-deployment.ts, engine/config-conflicts.ts) | safety floor/kill switch |
| `MAX_MARKET_DATA_AGE_MS` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxMarketDataAgeMs` | number | 3 (engine/candidate-discovery.ts, engine/candidate-policy.ts) | operator decision |
| `MAX_OOR_COOLDOWN_EXITS` | `3` | number | 2 (engine/cooldown.ts, scripts/mutation-smoke.ts) | operator decision |
| `MAX_OPEN_POSITIONS` | `3` | number | 31 (engine/config-conflicts.ts, engine/contracts/strategy-and-risk.ts) | safety floor/kill switch |
| `MAX_PER_POOL_ALLOCATION_PCT` | `0.4` | number | 25 (engine/capital-deployment.ts, engine/config-conflicts.ts) | safety floor/kill switch |
| `MAX_POSITION_AGE_MS` | `604_800_000` | number | 1 (engine/cycle/live-exit-evaluation.ts) | safety floor/kill switch |
| `MAX_POSITION_LOSS_PCT` | `0.35` | number | 2 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | safety floor/kill switch |
| `MAX_POSITIONS_PER_POOL` | `1` | number | 13 (engine/cycle/live-decision-execution.ts, engine/cycle/live-decision-risk.ts) | DEGENERATE |
| `MAX_PRIORITY_FEE_LAMPORTS` | `100_000` | number | 8 (engine/adapter/live/context.ts, engine/adapter/live/swaps-and-quotes.ts) | safety floor/kill switch |
| `MAX_REBALANCE_RANGE_BINS` | `200` | number | 18 (engine/cycle/entry-geometry.ts, engine/cycle/live-decision-execution.ts) | operator decision |
| `MAX_SOL_DAILY_DRAWDOWN_PCT` | `0` | number | 5 (engine/autonomous/safety-pauses.ts, engine/cycle/live-evaluate-pool.ts) | operator decision |
| `MAX_SWAP_PRICE_IMPACT_BPS` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxSwapPriceImpactBps` | number | 1 (engine/adapter/live/swaps-and-quotes.ts) | DEGENERATE |
| `MAX_SWAP_SLIPPAGE_BPS` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.maxSwapSlippageBps` | number | 10 (engine/adapter/live/swaps-and-quotes.ts, engine/autonomous/settlement-execution.ts) | DEGENERATE |
| `METEORA_DATA_API_URL` | `"https://dlmm.datapi.meteora.ag"` | string | 2 (engine/adapter/live/wallet-and-positions.ts, engine/meteora-datapi-service.ts) | operator decision |
| `METEORA_POOLS_URL` | `""` | string | 1 (engine/adapter/live/market-and-pool.ts) | operator decision |
| `MIN_BIN_UTILIZATION` | `0.3` | number | 15 (engine/contracts/strategy-and-risk.ts, engine/cycle/live-pool-screening.ts) | safety floor/kill switch |
| `MIN_COMPOUND_FEES_USD` | `0.5` | number | 4 (engine/cycle/live-claim-fees.ts, engine/cycle/live-pool-valuation.ts) | operator decision |
| `MIN_ENTRY_SIZE_PCT` | `0` | number | 18 (engine/capital-deployment.ts, engine/config-conflicts.ts) | safety floor/kill switch |
| `MIN_ENTRY_SIZE_USD` | `0` | number | 19 (engine/capital-deployment.ts, engine/config-conflicts.ts) | safety floor/kill switch |
| `MIN_FEE_IL_RATIO` | `1.2` | number | 18 (engine/contracts/strategy-and-risk.ts, ops/backtest/replay/evaluate-pool.ts) | safety floor/kill switch |
| `MIN_POOL_TVL_USD` | `50_000` | number | 19 (engine/capital-deployment.ts, engine/config-conflicts.ts) | safety floor/kill switch |
| `MIN_RANGE_HALF_WIDTH_PCT` | `5` | number | 5 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-evaluate-pool.ts) | operator decision |
| `MIN_REBALANCE_INTERVAL_MS` | `24 * 60 * 60 * 1000` | number | 13 (engine/cycle/derived-money-audit.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `MIN_REBALANCE_NET_BENEFIT_PCT` | `0` | number | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `MIN_REBALANCE_NET_BENEFIT_USD` | `10` | number | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `MIN_REENTRY_COOLDOWN_MS` | `2 * 60 * 60 * 1000` | number | 3 (engine/cooldown.ts, engine/cycle/live-pool-signals.ts) | operator decision |
| `MIN_YIELD_EXIT_AGE_MS` | `43_200_000` | number | 13 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/launch-helpers.ts) | operator decision |
| `NORMAL_LANE_FALLING_KNIFE_BLOCK_ENABLED` | `true` | boolean | 1 (engine/cycle/live-entry-gates.ts) | operator decision |
| `NORMAL_LANE_FALLING_KNIFE_DROP_PCT` | `0.25` | number | 1 (engine/cycle/live-entry-gates.ts) | operator decision |
| `FALLING_KNIFE_COOLDOWN_MS` | `1800000` | number | 1 (engine/cycle/live-entry-gates.ts) | operator decision |
| `FALLING_KNIFE_HYSTERESIS_PCT` | `0.05` | number | 1 (engine/cycle/live-entry-gates.ts) | operator decision |
| `NORMAL_LANE_MAX_OPEN_POSITIONS` | `0` | number | 1 (engine/cycle/live-entry-lanes.ts) | operator decision |
| `NORMAL_LANE_ROTATION_APR_MULT` | `3` | number | 2 (engine/cycle/live-entry-lanes.ts, engine/db-config.ts) | operator decision |
| `NORMAL_LANE_ROTATION_ENABLED` | `false` | boolean | 3 (engine/cycle/live-entry-lanes.ts, engine/db-config.ts) | operator decision |
| `OOR_COOLDOWN_MS` | `4 * 60 * 60 * 1000` | number | 3 (engine/cooldown.ts, engine/cycle/live-decision-execution.ts) | operator decision |
| `OOR_GRACE_PERIOD_CYCLES` | `3` | number | 5 (engine/cycle/live-decision-risk.ts, engine/cycle/live-pool-signals.ts) | operator decision |
| `OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD` | `0.2` | number | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `OOR_RECOVERY_HOLD_THRESHOLD` | `0.6` | number | 3 (engine/cycle/live-decision-risk.ts, engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `OOR_RECOVERY_LOOKBACK_CYCLES` | `10` | number | 2 (engine/cycle/live-evaluate-pool.ts, engine/cycle/startup-and-hydration.ts) | operator decision |
| `OPENCODE_API_KEY` | `""` | string | 2 (engine/systemone-service.ts, cli/lib/doctor-systemone.ts) | operator decision |
| `OPENCODE_ORG_ID` | `""` | string | 2 (engine/systemone-service.ts, cli/lib/doctor-systemone.ts) | operator decision |
| `ORCA_API_URL` | `(layered)` | string | 1 (engine/orca-market-service.ts) | operator decision |
| `ORCA_PAPER_ENABLED` | `false` | boolean | 3 (engine/cycle/program-lifecycle.ts, engine/cycle/scan-universe.ts) | operator decision |
| `ORCA_PAPER_ENTRY_SIZE_USD` | `100` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_MAX_HOLD_HOURS` | `12` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_MAX_OPEN_POSITIONS` | `3` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_MIN_FEE_APR_PCT` | `50` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_MIN_POOL_AGE_HOURS` | `24` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_MIN_TVL_USD` | `20_000` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_POOLS` | `""` | string | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `ORCA_PAPER_PORTFOLIO_USD` | `1000` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_RANGE_HALF_WIDTH_PCT` | `0.15` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_REFRESH_INTERVAL_MS` | `60_000` | number | 2 (engine/cycle/program-lifecycle.ts, engine/cycle/scan-universe.ts) | operator decision |
| `ORCA_PAPER_STOP_LOSS_PCT` | `0.15` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_TAKE_PROFIT_PCT` | `0.1` | number | 1 (engine/orca-paper-service.ts) | operator decision |
| `ORCA_PAPER_TOP_K` | `20` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `PAPER_BOOK_RETENTION_DAYS` | `30` | number | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `PAPER_EXIT_SHORTFALL_BPS` | `50` | number | 8 (engine/cycle/live-program-types.ts, engine/execution-reality.ts) | operator decision |
| `PAPER_MODE_EXIT_LIVE` | `false` | boolean | 4 (engine/cycle/live-decision-execution.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `PAPER_PORTFOLIO_USD` | `10_000` | number | 13 (engine/cycle/live-entry-gates.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `PAPER_PRIORITY_FEE_USD` | `0.001` | number | 8 (engine/cycle/live-program-types.ts, engine/execution-reality.ts) | operator decision |
| `PAPER_RENT_LOCK_LAMPORTS` | `45_000_000` | number | 8 (engine/cycle/live-program-types.ts, engine/cycle/startup-and-hydration.ts) | operator decision |
| `PAPER_TRADING` | `true` | boolean | 80 (engine/adapter/live/wallet-and-positions.ts, engine/audit-service.ts) | operator decision |
| `PAPER_USE_LIVE_SOL_PRICE` | `true` | boolean | 6 (engine/cycle/scan-universe.ts, engine/execution-reality.ts) | operator decision |
| `PAPER_VALIDATION_ENFORCE` | `false` | boolean | 1 (engine/cycle/live-decision-risk.ts) | operator decision |
| `PAPER_VALIDATION_MIN_DAYS` | `7` | number | 1 (engine/cycle/live-decision-risk.ts) | operator decision |
| `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS` | `poolPnlKillSwitchCooldownMs` | number | 2 (engine/cycle/post-cycle-maintenance.ts, engine/db-config.ts) | operator decision |
| `POOL_PNL_KILL_SWITCH_COOLDOWN_MS` | `48 * 60 * 60 * 1000` | number | 2 (engine/cycle/post-cycle-maintenance.ts, engine/db-config.ts) | operator decision |
| `POOL_PNL_KILL_SWITCH_ENABLED` | `false` | boolean | 2 (engine/cycle/post-cycle-maintenance.ts, engine/db-config.ts) | safety floor/kill switch |
| `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES` | `2` | number | 2 (engine/cycle/post-cycle-maintenance.ts, engine/db-config.ts) | safety floor/kill switch |
| `POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS` | `10` | number | 2 (engine/cycle/post-cycle-maintenance.ts, engine/db-config.ts) | operator decision |
| `POOL_PNL_KILL_SWITCH_THRESHOLD_USD` | `-15` | number | 2 (engine/cycle/post-cycle-maintenance.ts, engine/db-config.ts) | operator decision |
| `POSITION_STALE_EXIT_MS` | `1_800_000` | number | 2 (engine/cycle/startup-and-hydration.ts, engine/db-config.ts) | operator decision |
| `POSITION_STALE_READ_MS` | `300_000` | number | 2 (engine/cycle/startup-and-hydration.ts, engine/db-config.ts) | operator decision |
| `PRIORITY_FEE_MICRO_LAMPORTS` | `0` | number | 2 (engine/adapter/live/context.ts, engine/tx-priority.ts) | operator decision |
| `PRISM_API_URL` | `(layered)` | string | 5 (engine/alert-service.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `PRISM_CREDENTIALS_FILE` | `(layered)` | string | 5 (engine/alert-service.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `PRISM_FEEDBACK_OPT_OUT` | `false` | boolean | 2 (engine/adapter/live/claims-and-rewards.ts, engine/feedback-service.ts) | operator decision |
| `PRISM_VEC0_PATH` | `(layered)` | string | — | operator decision |
| `PRISM_WIRE_METER` | `true` | boolean | 1 (engine/run-engine.ts) | operator decision |
| `PYTH_API_KEY` | `""` | string | — | DEAD |
| `PYTH_BASE_URL` | `"https://hermes.pyth.network"` | string | — | DEAD |
| `PYTH_ENABLED` | `false` | boolean | — | DEAD |
| `PYTH_MAX_STALENESS_MS` | `60_000` | number | — | DEAD |
| `RAYDIUM_API_URL` | `(layered)` | string | 1 (engine/raydium-market-service.ts) | operator decision |
| `RAYDIUM_LIVE_ENABLED` | `false` | boolean | 2 (engine/cycle/scan-universe.ts, engine/raydium-clmm-live.ts) | operator decision |
| `RAYDIUM_PAPER_ENABLED` | `false` | boolean | 3 (engine/cycle/program-lifecycle.ts, engine/cycle/scan-universe.ts) | operator decision |
| `RAYDIUM_PAPER_ENTRY_SIZE_USD` | `100` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_MAX_HOLD_HOURS` | `12` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_MAX_OPEN_POSITIONS` | `3` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_MIN_FEE_APR_PCT` | `50` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_MIN_POOL_AGE_HOURS` | `24` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_MIN_TVL_USD` | `20_000` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_PORTFOLIO_USD` | `1000` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_RANGE_HALF_WIDTH_PCT` | `0.15` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_REFRESH_INTERVAL_MS` | `60_000` | number | 2 (engine/cycle/program-lifecycle.ts, engine/cycle/scan-universe.ts) | operator decision |
| `RAYDIUM_PAPER_STOP_LOSS_PCT` | `0.15` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_TAKE_PROFIT_PCT` | `0.1` | number | 1 (engine/raydium-paper-service.ts) | operator decision |
| `RAYDIUM_PAPER_TOP_K` | `20` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `RAYDIUM_RADAR_ENABLED` | `false` | boolean | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `RAYDIUM_RADAR_REFRESH_INTERVAL_MS` | `300_000` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `RAYDIUM_RADAR_TOP_K` | `20` | number | 1 (engine/cycle/scan-universe.ts) | operator decision |
| `REALIZED_PNL_HALT_ENABLED` | `false` | boolean | 1 (engine/cycle/post-cycle-maintenance.ts) | safety floor/kill switch |
| `REALIZED_PNL_HALT_SOL_THRESHOLD` | `0` | number | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `REALIZED_PNL_HALT_THRESHOLD_USD` | `-20` | number | 2 (engine/cycle/post-cycle-maintenance.ts, cli/resume.ts) | operator decision |
| `REALIZED_PNL_HALT_WINDOW` | `100` | number | 2 (engine/cycle/post-cycle-maintenance.ts, cli/resume.ts) | operator decision |
| `REBALANCE_CRYSTALLIZATION_FACTOR` | `1` | number | 2 (engine/cycle/live-rebalance-evaluation.ts, engine/db-config.ts) | operator decision |
| `REBALANCE_DIRECTION` | `?` | ? | 2 (engine/cycle/live-rebalance-evaluation.ts, engine/db-config.ts) | operator decision |
| `REBALANCE_GAS_COST_SOL` | `0.00003` | number | 6 (engine/cycle/live-claim-fees.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `REBALANCE_GRACE_FLOOR_MS` | `3_600_000` | number | 3 (engine/cycle/live-decision-risk.ts, engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `RECONCILE_ADOPT_EXTERNAL_POSITIONS` | `true` | boolean | 2 (engine/cycle/program-lifecycle.ts, engine/cycle/startup-and-hydration.ts) | operator decision |
| `REDISTRIBUTION_FLIP_BUFFER_BINS` | `0` | number | 3 (engine/cycle/live-rebalance-evaluation.ts, engine/db-config.ts) | operator decision |
| `REDISTRIBUTION_MIN_INTERVAL_MS` | `3_600_000` | number | 3 (engine/cycle/live-rebalance-evaluation.ts, engine/db-config.ts) | operator decision |
| `REDISTRIBUTION_TRIGGER_BINS` | `0` | number | 3 (engine/cycle/live-rebalance-evaluation.ts, engine/db-config.ts) | operator decision |
| `REGIME_HERDING_CORR_THRESHOLD` | `0.6` | number | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `REGIME_HERDING_EDGE_THRESHOLD` | `0.8` | number | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `REGIME_HERDING_GATE_ENABLED` | `false` | boolean | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `REPEAT_OOR_COOLDOWN_MS` | `12 * 60 * 60 * 1000` | number | 1 (engine/cooldown.ts) | operator decision |
| `RPC_ENDPOINT_BUDGETS` | `""` | string | 1 (engine/adapter/live/context.ts) | operator decision |
| `RPC_MIN_INTERVAL_MS` | `250` | number | 4 (engine/adapter/live/context.ts, engine/cycle/program-lifecycle.ts) | operator decision |
| `RPC_POOL_STRATEGY` | `?` | ? | 1 (engine/adapter/live/context.ts) | operator decision |
| `RPC_REQUESTS_PER_DAY` | `0` | number | 2 (engine/adapter/live/context.ts, engine/rpc-budget.ts) | safety floor/kill switch |
| `RUG_EXIT_LOSS_PCT` | `0.5` | number | 9 (engine/cycle/execution-context.ts, engine/cycle/live-exit-settlement.ts) | operator decision |
| `RUG_TOKEN_BLOCK_MS` | `604_800_000` | number | 10 (engine/cycle/execution-context.ts, engine/cycle/live-exit-settlement.ts) | operator decision |
| `RUGCHECK_API_URL` | `(layered)` | string | 1 (engine/cycle/live-pool-screening.ts) | operator decision |
| `RUNNER_APR_OUTLIER_ENABLED` | `false` | boolean | 1 (engine/cycle/live-pool-screening.ts) | operator decision |
| `RUNNER_APR_OUTLIER_PERCENTILE` | `0.98` | number | 1 (engine/cycle/live-pool-screening.ts) | operator decision |
| `RUNNER_CHASE_UP_ENABLED` | `false` | boolean | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `RUNNER_CHASE_UP_EVERY_BINS` | `5` | number | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `RUNNER_NET_FLOOR_PCT` | `1` | number | 1 (engine/cycle/live-entry-lanes.ts) | operator decision |
| `RUNNER_PRESET_ENABLED` | `false` | boolean | 1 (engine/market-gate.ts) | operator decision |
| `RUNNER_RELIST_ABOVE_ENABLED` | `false` | boolean | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `RUNNER_SELL_LADDER_ENABLED` | `false` | boolean | 2 (engine/cycle/entry-geometry.ts, engine/db-config.ts) | operator decision |
| `RUNNER_SELL_LADDER_GAP_BINS` | `1` | number | 2 (engine/cycle/entry-geometry.ts, engine/db-config.ts) | operator decision |
| `RUNNER_SELL_LADDER_HALF_WIDTH_BINS` | `5` | number | 2 (engine/cycle/entry-geometry.ts, engine/db-config.ts) | operator decision |
| `RUNNER_SWAP_COST_PCT` | `0.005` | number | 14 (engine/close-costs.ts, engine/cycle/execution-context.ts) | operator decision |
| `RWA_MARKET_HOURS_GUARD_ENABLED` | `false` | boolean | 123 (engine/autonomous/safety-pauses.ts, engine/bidask-flip.ts) | operator decision |
| `RWA_MINTS` | `""` | string | 2 (engine/cycle/rwa-market-hours-gate.ts, engine/market-hours.ts) | operator decision |
| `RWA_PRE_CLOSE_BUFFER_MINUTES` | `15` | number | 1 (engine/cycle/rwa-market-hours-gate.ts) | operator decision |
| `SCAN_CYCLE_BUDGET_MS` | `0` | number | 2 (engine/cycle/post-cycle-maintenance.ts, engine/db-config.ts) | operator decision |
| `SCAN_INTERVAL_MS` | `600_000` | number | 22 (engine/adapter/live/bin-slices.ts, engine/adapter/live/wallet-and-positions.ts) | operator decision |
| `SETTLEMENT_DUST_USD` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.settlementDustUsd` | number | 6 (engine/autonomous/orphan-settlement.ts, engine/autonomous/settlement-retry.ts) | operator decision |
| `SETTLEMENT_MAX_IMPACT_PCT` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.settlementMaxImpactPct` | number | 7 (engine/autonomous/settlement-execution.ts, engine/autonomous/settlement-retry.ts) | safety floor/kill switch |
| `SETTLEMENT_MAX_PENDING_MS` | `AUTONOMOUS_TOKEN_CONFIG_DEFAULTS.settlementMaxPendingMs` | number | 7 (engine/autonomous/orphan-settlement.ts, engine/autonomous/safety-pauses.ts) | operator decision |
| `SIBLING_POOL_GUARD_ENABLED` | `false` | boolean | 3 (engine/cycle/live-pool-valuation.ts, engine/cycle/sibling-guard.ts) | operator decision |
| `SIGNAL_SNAPSHOT_RETENTION_DAYS` | `30` | number | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `SIGNAL_WEIGHT_BOOST_FACTOR` | `1.05` | number | 1 (engine/cycle/startup-and-hydration.ts) | operator decision |
| `SIGNAL_WEIGHT_CEILING` | `2.5` | number | 1 (engine/cycle/startup-and-hydration.ts) | operator decision |
| `SIGNAL_WEIGHT_DECAY_FACTOR` | `0.95` | number | 1 (engine/cycle/startup-and-hydration.ts) | operator decision |
| `SIGNAL_WEIGHT_FLOOR` | `0.3` | number | 1 (engine/cycle/startup-and-hydration.ts) | operator decision |
| `SIGNAL_WEIGHT_MIN_OUTCOMES` | `10` | number | 1 (engine/cycle/startup-and-hydration.ts) | operator decision |
| `SIGNAL_WEIGHT_WINDOW_DAYS` | `60` | number | 1 (engine/cycle/startup-and-hydration.ts) | operator decision |
| `SNAPSHOT_RETENTION_DAYS` | `14` | number | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `SOL_BID_RESEARCH_DEPTH_PCT` | `0.71` | number | 2 (engine/cycle/entry-geometry.ts, engine/cycle/live-entry-lanes.ts) | operator decision |
| `SOL_BID_RESEARCH_ENABLED` | `false` | boolean | 10 (engine/cycle/entry-geometry.ts, engine/cycle/live-decision-execution.ts) | operator decision |
| `SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT` | `0.03` | number | 3 (engine/cycle/live-program-types.ts, engine/paper-execution.ts) | operator decision |
| `SOL_DAILY_DRAWDOWN_ENABLED` | `false` | boolean | 5 (engine/autonomous/safety-pauses.ts, engine/cycle/live-evaluate-pool.ts) | safety floor/kill switch |
| `SOL_DAILY_DRAWDOWN_TELEMETRY_ENABLED` | `true` | boolean | 1 (engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `SOL_GAS_RESERVE_LAMPORTS` | `20_000_000` | number | 9 (engine/cycle/derived-money-audit.ts, engine/cycle/live-decision-execution.ts) | operator decision |
| `SOL_MIN_ENTRY_LAMPORTS` | `180_000_000` | number | 7 (engine/cycle/derived-money-audit.ts, engine/cycle/live-decision-risk.ts) | operator decision |
| `SOL_PRICE_USD` | `150` | number | 62 (engine/adapter/live/position-entry.ts, engine/adapter/live/position-exit.ts) | operator decision |
| `SOL_WRAP_BUFFER_LAMPORTS` | `50_000_000` | number | 4 (engine/cycle/live-decision-risk.ts, engine/cycle/live-program-types.ts) | operator decision |
| `SOLANA_RPC_FALLBACK_URL` | `""` | string | 4 (engine/adapter/live/context.ts, engine/cycle/program-lifecycle.ts) | operator decision |
| `SOLANA_RPC_URL` | `isTest ? "https://example.com" : "https://api.mainnet-beta.solana.com",` | string | 5 (engine/adapter/live/context.ts, engine/adapter/live/market-and-pool.ts) | operator decision |
| `SOLANA_SEND_TX_RPC_URL` | `""` | string | 1 (engine/adapter/live/context.ts) | operator decision |
| `SQLITE_DB_PATH` | `getPrismDbPath(` | string | 2 (engine/http-status-server.ts, engine/program.ts) | operator decision |
| `STABLECOIN_MINTS` | `"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v,Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB,2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",` | string | 36 (engine/adapter/entry-planning.ts, engine/adapter/live/position-entry.ts) | safety floor/kill switch |
| `STOP_LOSS_PCT` | `0.15` | number | 13 (engine/db-config.ts, engine/dlmm-pro-paper-service.ts) | safety floor/kill switch |
| `SUPPORT_RANGE_ATH_EXTREME_PROXIMITY` | `0.95` | number | 1 (engine/cycle/live-pool-signals.ts) | operator decision |
| `SUPPORT_RANGE_DEFAULT_LOWER_PCT` | `0.5` | number | 1 (engine/cycle/live-pool-signals.ts) | operator decision |
| `SUPPORT_RANGE_ENABLED` | `false` | boolean | 4 (engine/cycle/live-decision-execution.ts, engine/cycle/live-pool-screening.ts) | operator decision |
| `SUPPORT_RANGE_EXTENDED_LOWER_PCT` | `0.7` | number | 1 (engine/cycle/live-pool-signals.ts) | operator decision |
| `SUPPORT_RANGE_INVALIDATION_STOP_PCT` | `0.08` | number | 1 (engine/cycle/live-pool-signals.ts) | operator decision |
| `SUPPORT_RANGE_MAX_HOLD_MS` | `0` | number | 1 (engine/cycle/live-pool-signals.ts) | operator decision |
| `SUPPORT_RANGE_UPPER_PCT` | `0.05` | number | 1 (engine/cycle/live-pool-signals.ts) | operator decision |
| `SYSTEMONE_API_KEY` | `""` | string | 2 (engine/systemone-service.ts, cli/lib/doctor-systemone.ts) | operator decision |
| `SYSTEMONE_BASE_URL` | `""` | string | 2 (engine/systemone-service.ts, cli/lib/doctor-systemone.ts) | operator decision |
| `SYSTEMONE_CACHE_TTL_MS` | `45 * 60_000` | number | 6 (engine/cycle/live-pool-signals.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `SYSTEMONE_DAILY_BUDGET_USD` | `SYSTEMONE_DEFAULT_DAILY_BUDGET_USD,` | number | 2 (engine/db-config.ts, engine/systemone-service.ts) | operator decision |
| `SYSTEMONE_ENABLED` | `false` | boolean | 7 (engine/cycle/post-cycle-maintenance.ts, engine/cycle/systemone-runtime.ts) | operator decision |
| `SYSTEMONE_MAX_CALLS_PER_HOUR` | `120` | number | 2 (engine/db-config.ts, engine/systemone-service.ts) | operator decision |
| `SYSTEMONE_MAX_CONTEXT_TOKENS` | `0` | number | 2 (engine/db-config.ts, engine/systemone-service.ts) | operator decision |
| `SYSTEMONE_MAX_QUESTIONS_PER_CALL` | `0` | number | 2 (engine/db-config.ts, engine/systemone-service.ts) | operator decision |
| `SYSTEMONE_MODEL` | `""` | string | 144 (engine/adapter-retry.ts, engine/adapter/live/context.ts) | operator decision |
| `SYSTEMONE_MODELS_DEV_ENABLED` | `true` | boolean | 2 (engine/db-config.ts, engine/systemone-service.ts) | operator decision |
| `SYSTEMONE_PROVIDER` | `"cloudflare-workers-ai"` | string | 64 (engine/adapter-retry.ts, engine/adapter/live/bin-slices.ts) | operator decision |
| `SYSTEMONE_SHARED_CACHE_PATH` | `""` | string | 4 (engine/cycle/live-pool-signals.ts, engine/cycle/post-cycle-maintenance.ts) | operator decision |
| `SYSTEMONE_STRESS_HALVE_ENABLED` | `false` | boolean | 4 (engine/cycle/live-entry-lanes.ts, engine/cycle/systemone-runtime.ts) | operator decision |
| `SYSTEMONE_STRESS_HALVE_THRESHOLD` | `0.35` | number | 3 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-pool-signals.ts) | operator decision |
| `SYSTEMONE_TIMEOUT_MS` | `10_000` | number | 2 (engine/db-config.ts, engine/systemone-service.ts) | operator decision |
| `TA_ATH_BIDASK_THRESHOLD` | `0.95` | number | 1 (engine/cycle/live-entry-lanes.ts) | operator decision |
| `TA_EXHAUSTION_ENABLED` | `true` | boolean | 5 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | operator decision |
| `TA_EXHAUSTION_MATURITY_FLOOR` | `true` | boolean | 3 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | operator decision |
| `TA_EXHAUSTION_MIN_HOLD_MS` | `0` | number | 2 (engine/cycle/live-exit-evaluation.ts, ops/backtest/replay-config.ts) | operator decision |
| `TA_EXHAUSTION_MIN_NET_USD` | `0` | number | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `TA_EXHAUSTION_MIN_NET_PCT` | `0.01` | number | 1 (engine/cycle/live-exit-evaluation.ts) | operator decision |
| `TA_EXHAUSTION_RSI_THRESHOLD` | `90` | number | 2 (engine/cycle/live-exit-evaluation.ts, ops/backtest/replay-config.ts) | operator decision |
| `TA_GATE_ENABLED` | `true` | boolean | 4 (engine/cycle/live-entry-gates.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `TA_LIMIT_DIP_PCT` | `0.03` | number | 1 (engine/cycle/live-entry-gates.ts) | operator decision |
| `TA_LIMIT_PROXY_ENABLED` | `true` | boolean | 2 (engine/cycle/live-entry-gates.ts, engine/db-config.ts) | operator decision |
| `TA_LIMIT_PROXY_MAX_TURNOVER` | `0.1` | number | 1 (engine/cycle/live-entry-gates.ts) | operator decision |
| `TAKE_PROFIT_ENABLED` | `false` | boolean | 3 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `TAKE_PROFIT_PCT` | `0.15` | number | 8 (engine/cycle/live-entry-lanes.ts, engine/cycle/program-policy.ts) | operator decision |
| `TOKEN_BLACKLIST_PATH` | `"./engine/data/token-blacklist.json"` | string | 3 (engine/blacklist-service.ts, engine/program.ts) | safety floor/kill switch |
| `TOKEN_FAILURE_BLOCK_MS` | `3_600_000` | number | 2 (engine/cycle/live-decision-execution.ts, engine/cycle/startup-and-hydration.ts) | operator decision |
| `TOXIC_GAP_ENABLED` | `false` | boolean | 2 (engine/cycle/live-pool-valuation.ts, engine/db-config.ts) | operator decision |
| `TOXIC_GAP_EXCESS_THRESHOLD_BPS` | `0` | number | 2 (engine/cycle/live-pool-valuation.ts, engine/db-config.ts) | operator decision |
| `TOXIC_GAP_MAX_REFERENCE_AGE_MS` | `5_000` | number | 2 (engine/cycle/live-pool-valuation.ts, engine/db-config.ts) | operator decision |
| `TP_REARM_DIP_PCT` | `0.03` | number | 1 (engine/cycle/live-entry-lanes.ts) | operator decision |
| `TP_REARM_ENABLED` | `false` | boolean | 3 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-pool-signals.ts) | operator decision |
| `TP_REARM_WINDOW_MS` | `3_600_000` | number | 2 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-pool-signals.ts) | operator decision |
| `TRAILING_STOP_CONFIRM_CYCLES` | `2` | number | 9 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-exit-evaluation.ts) | operator decision |
| `TRAILING_STOP_PCT` | `0.1` | number | 13 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-entry-lanes.ts) | safety floor/kill switch |
| `TVL_DROP_EXIT_PCT` | `0.3` | number | 4 (engine/cycle/live-exit-evaluation.ts, engine/db-config.ts) | operator decision |
| `TX_HISTORY_INTERVAL_MS` | `3_600_000` | number | 1 (engine/cycle/program-lifecycle.ts) | operator decision |
| `TX_HISTORY_LOOKBACK_DAYS` | `30` | number | 1 (engine/cycle/program-lifecycle.ts) | operator decision |
| `TX_HISTORY_MAX_SIGS_PER_SWEEP` | `5000` | number | 1 (engine/cycle/program-lifecycle.ts) | operator decision |
| `TX_HISTORY_RECONCILE_ENABLED` | `false` | boolean | 3 (engine/cycle/program-lifecycle.ts, engine/github-feedback.ts) | operator decision |
| `TX_HISTORY_RPC_FALLBACK_URL` | `""` | string | 3 (engine/cycle/program-lifecycle.ts, engine/tx-history/http-chain.ts) | operator decision |
| `TX_HISTORY_RPC_MIN_INTERVAL_MS` | `250` | number | 1 (engine/cycle/program-lifecycle.ts) | operator decision |
| `TX_HISTORY_RPC_URL` | `""` | string | 3 (engine/cycle/program-lifecycle.ts, engine/tx-history/http-chain.ts) | operator decision |
| `TX_LANDING_REBROADCAST_ENABLED` | `false` | boolean | 1 (engine/adapter/live/context.ts) | operator decision |
| `UPDATE_CHANNEL` | `?` | ? | 2 (engine/db-config.ts, engine/update-check.ts) | operator decision |
| `UPDATE_CHECK_INTERVAL_MS` | `21_600_000` | number | 1 (engine/update-check.ts) | operator decision |
| `UPDATE_GITHUB_REPO` | `"irfndi/prism-liquidity-agent"` | string | 2 (engine/update-check.ts, engine/version-policy.ts) | operator decision |
| `VERSION_POLICY_CACHE_MAX_AGE_MS` | `259_200_000` | number | 2 (engine/update-check.ts, engine/version-policy.ts) | operator decision |
| `VERSION_POLICY_ENABLED` | `true` | boolean | 3 (engine/update-check.ts, engine/version-policy.ts) | operator decision |
| `VERSION_POLICY_OVERRIDE` | `false` | boolean | 3 (engine/update-check.ts, engine/version-policy.ts) | operator decision |
| `VERSION_POLICY_REQUIRE_SIGNATURE` | `true` | boolean | 2 (engine/update-check.ts, engine/version-policy.ts) | operator decision |
| `VERSION_POLICY_URL` | `""` | string | 2 (engine/update-check.ts, engine/version-policy.ts) | operator decision |
| `VOLATILITY_ADAPTIVE_RANGES` | `true` | boolean | 3 (engine/cycle/live-decision-risk.ts, engine/cycle/live-evaluate-pool.ts) | operator decision |
| `VOLATILITY_EXIT_STDDEV` | `5` | number | 6 (engine/cycle/live-entry-lanes.ts, engine/cycle/live-evaluate-pool.ts) | operator decision |
| `VOLATILITY_LOOKBACK_SNAPSHOTS` | `12` | number | 4 (engine/cycle/live-evaluate-pool.ts, engine/cycle/live-pool-support.ts) | operator decision |
| `VOLATILITY_WIDE_HALF_WIDTH_BINS` | `50` | number | 1 (engine/cycle/live-rebalance-evaluation.ts) | operator decision |
| `VOLUME_AUTH_THRESHOLD` | `DEFAULT_VOLUME_AUTH_THRESHOLD` | number | 19 (engine/contracts/strategy-and-risk.ts, ops/backtest/replay/evaluate-pool.ts) | safety floor/kill switch |
| `WALLET_PRIVATE_KEY` | `loadKeystoreSecretKeyBase58(` | string | 5 (engine/adapter/live/context.ts, engine/harness-contracts.ts) | operator decision |
| `WATCHLIST_POOLS` | `""` | string | 8 (engine/cycle/post-cycle-maintenance.ts, engine/cycle/scan-universe.ts) | operator decision |
| `WEIGHTED_ENTRY_SCORE_THRESHOLD` | `1.8` | number | 5 (ops/backtest/replay/evaluate-pool.ts, engine/cycle/live-entry-gates.ts) | operator decision |
| `YIELD_REGRESSION_EXIT_PCT` | `0.5` | number | 2 (engine/cycle/live-exit-evaluation.ts, ops/backtest/replay-config.ts) | operator decision |

## Out of scope

- Gate semantics or any change that moves default trading behaviour
  (`LADDER_ENABLED` / `MAX_POSITIONS_PER_POOL` / `LAUNCH_SCAN_TOP_K` above).
- Server, deploys, Cloudflare Workers configuration.
- Keys owned by other threads: scan-set gates and pool score/report knobs.
