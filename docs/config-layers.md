# Config layers: operator toml, derived policy, research flags

Status: **partially implemented** (audited 2026-12-28) — issue #888 phases
1–3 landed the Tier 0 schema + strict `prism.toml` loader, presets + setup,
`config show` provenance, v2→v3 migration, and profile config↔data dir
pairing (PRs #907, #926, #965, #1033). Tier 1 surface is partial: T1-1 sizing
and T1-3/T1-5 hold/rebalance identities already shipped through AX-CAP /
AX-DERIVE / `hold-policy.ts`, T1-4 and T1-10 are in code, and T1-7 landed in
this follow-up. With no `prism.toml` and no env override the effective
`AppConfig` stays byte-identical. T1-2's 0.001 derived percentage floor
landed (Tier 0 `prism.toml` presence activates `MIN_ENTRY_SIZE_PCT = 0.001`
when unset, explicit overrides win, `config show` reports T1-2 provenance),
the §10.3 exit-vs-rebalance ordering invariant test landed, the
`LAUNCH_SCAN_TOP_K` loader range now matches the declared `1..30` cap (§10.2),
and the §10.1 ladder fallback is unified through the shared T1-7 helper (with
a load-time warning when an explicit one-slot cap makes the ladder inert).
Still open: T1-6 thresholds, T1-8 lane TVL inheritance, T1-9 scan topology,
PR 5 (Tier 2 research registry, deferred to the next slice) and PR 7 (pack
schema 2) — see §11.
Audience: whoever implements the next config PRs, and whoever reviews them.
Parent facts: the merged config audit (`docs/config-audit.md`, PR #818)
classified all 520 keys (DEAD 4, DEGENERATE 5, DERIVABLE 1, KEEP 510) and
found the usability problem is the **shape** of the live knobs, not junk.
Marketplace direction: github issue #500 "Creator & Copy-LP Marketplace" is
the parent of the interchange format in §9 and is **held** — nothing in this
spec implements it.

The goal is a surface a person can read in one screen: about twenty
operator decisions in a small profile toml, the rest computed from those
decisions plus measured data, and every remaining experiment hidden behind a
research registry with an owner and an expiry date. Every effective value
must be able to say where it came from (default, derived, toml, pack, env,
config.toml, db), so a person can answer "what changed what" without tracing
code.

## 1. The three tiers

```mermaid
flowchart TD
  T0["Tier 0 — Operator prism.toml (~20 keys)<br/>risk envelope, mode, lanes, kill switches, data toggles"]
  T1["Tier 1 — Derived policy<br/>no toml key; formulas from Tier 0 + measured data"]
  T2["Tier 2 — Research flags<br/>hidden, paper-only by default, owned + expiring"]
  L["Legacy escape hatch:<br/>env > .env > config.toml > db"]
  T0 --> T1
  L --> T1
  T1 --> E["Effective AppConfig<br/>with provenance on every value"]
  T0 --> E
  L --> E
  T2 -.-> E
```

| Tier | Who writes it | Count | Default posture | Change process |
| --- | --- | --- | --- | --- |
| **Tier 0 — Operator** | the person running Prism | ~20 keys (toml) | written by `prism setup` from a named preset; sane defaults if omitted | user-facing; long deprecation windows |
| **Tier 1 — Derived policy** | the engine, from Tier 0 + measurements | 52 existing knobs become formulas (below) | always on, static fallback when a measurement is unknown | behaviour measured on paper first; formula is reviewed as code |
| **Tier 2 — Research flags** | lane owners, on paper | everything else (440 KEEP keys, plus the 5 audit-flagged ones) | off in the operator toml; documented only in a separate research doc | owner + expiry date; renew or delete |

The layered model does **not** delete capability: every Tier 1 and Tier 2
key still exists in `config.toml` (the existing tuning file) as an explicit
override. What changes is the **default surface**: a new user starts from
Tier 0 + formulas and only sees the rest when they ask for the research doc.

## 2. Tier 0 — the operator prism.toml

The file is `prism.toml` at the profile config dir (`getPrismConfigDir()`,
default `~/.config/prism`, per-wallet profiles `~/.config/prism-<name>`).
It is non-secret, schema-validated, and small enough to read in one screen.
Every key below has a **human reason**: it encodes a fact only the operator
knows (their capital, their risk tolerance, whether real money is allowed to
move). Nothing in Tier 0 is derivable from measurements.

### 2.1 Key table

| toml key | maps to env key(s) | why a human must decide it | default in `prism.toml` | if omitted |
| --- | --- | --- | --- | --- |
| `preset` | none (meta) | picks the starting bundle; a user should not need to read 500 keys to get a sane profile | `"balanced"` | `"balanced"` expansion applies |
| `risk.max_position_size_pct` | `MAX_ENTRY_SIZE_PCT` | largest share of equity one trade may commit; risk tolerance is personal, not derivable | `0.05` | default `0.05` (5% of equity) |
| `risk.max_open_positions` | `MAX_OPEN_POSITIONS` | how many simultaneous positions the operator is comfortable understanding | `3` | default `3` |
| `risk.max_pool_exposure_pct` | `MAX_PER_POOL_ALLOCATION_PCT` | concentration cap per pool; the operator's diversification choice | `0.4` | default `0.4` (40% of equity per pool) |
| `risk.max_daily_drawdown_pct` | `MAX_DAILY_DRAWDOWN_PCT` | daily loss the operator will accept before the engine halts (percent points, `5` = 5%) | `5` | default `5` |
| `risk.stop_loss_pct` | `STOP_LOSS_PCT` | per-position loss at which the operator wants out; capital protection cannot be guessed | `0.15` | default `0.15` |
| `risk.min_pool_tvl_usd` | `MIN_POOL_TVL_USD` | smallest pool the operator is willing to trust with liquidity; a safety floor | `50000` | default `50000` |
| `risk.capital_policy_enabled` | `CAPITAL_POLICY_ENABLED` | promote derived dynamic sizing (equity × measured overhead) instead of stale static sizing | `true` (Tier 0 preset value) | `true`; legacy env default stays `false` |
| `risk.capital_per_position_pct` | `CAPITAL_PER_POSITION_PCT` | fraction of equity per position used by the derived capital policy (paired with `max_position_size_pct` in each preset) | follows the preset's `max_position_size_pct` | preset value; legacy env default `0` |
| `risk.capital_deployed_pct` | `CAPITAL_DEPLOYED_PCT` | fraction of equity the derived policy may keep deployed at once | follows the preset's `max_pool_exposure_pct` | preset value; legacy env default `0` |
| `risk.rebalance_direction` | `REBALANCE_DIRECTION` | `both`, `up` (never chase a falling price into a new range), or `down` | `"up"` (Tier 0 preset value) | `"up"` in presets; legacy env default `"both"` |
| `risk.position_risk_poll_ms` | `POSITION_RISK_POLL_MS` | fast held-position risk watchdog cadence in ms (`0` disables) | `30000` | `30000` |
| `trading.paper` | `PAPER_TRADING` | whether real money may move; the one irreversible mode choice | `true` | `true` (paper; live needs an explicit `false`) |
| `trading.min_ticket_usd` | `MIN_ENTRY_SIZE_USD` | smallest ticket worth the fixed round-trip cost (below $10 field evidence shows PF 0.58) | `10` | Tier 1 derives the floor: max($10, equity × 0.001) |
| `lanes.market_scan` | `MARKET_SCAN_ENABLED` | whether the engine may trade the Meteora universe or only a watchlist | `true` in balanced; `false` in conservative | `false` (only a watchlist is traded) |
| `lanes.ladder` | `LADDER_ENABLED` + derived `MAX_POSITIONS_PER_POOL = 2` | whether a pool may hold two ladder legs (tight + wide); visible risk shape | `false` | `false`; per-pool slots derived as 1 |
| `lanes.runner` | `MARKET_SCAN_RUNNER_ENABLED` | opting into the high-yield runner posture (time-boxed, dip-anchored); research lane, needs explicit consent | `false` | `false` |
| `lanes.launch` | `LAUNCH_EXECUTION_ENABLED` and `LAUNCH_SCAN_ENABLED` | whether brand-new pools may be traded; young-pool risk is an operator call | `false` | `false` |
| `lanes.hot_window` | `HOT_WINDOW_ENABLED` | whether short-window volume bursts may trigger entries | `false` | `false` |
| `lanes.fallen_angel` | `FALLEN_ANGEL_ENABLED` | whether drawdown-recovery entries are allowed (also requires discovery) | `false` | `false` |
| `kill_switches.pool_loss_breaker` | `POOL_PNL_KILL_SWITCH_ENABLED` | whether per-pool repeated losses arm a persisted cooldown; a safety posture | `true` (Tier 0 preset value) | `true`; to disable, write `false` explicitly (legacy env default stays `false`) |
| `kill_switches.max_consecutive_failures` | `MAX_CONSECUTIVE_EXECUTION_FAILURES` | how many execution failures in a row stop trading; depends on operator's tolerance for flaky RPC | `3` | default `3` |
| `data.dexscreener` | `DEXSCREENER_ENABLED` | whether the keyless DexScreener volume/TVL overlay may be used | `true` | `true` |
| `data.geckoterminal` | `GECKO_TERMINAL_ENABLED` | whether the keyless GeckoTerminal overlay may be used | `true` | `true` |
| `rpc.provider` | selector over `SOLANA_RPC_URL`, `HELIUS_API_KEY` (both stay env-only) | which RPC relationship the operator has; the key itself is a secret and lives in `.env` | `"keyless"` | `"keyless"` (public RPC; fine for paper, rate-limited) |

Semantics of `rpc.provider`:

- `"keyless"` — use the built-in public RPC pool; `HELIUS_API_KEY` and
  `SOLANA_RPC_URL` are ignored only if absent (present env still wins for
  secrets; the key is not stored in `prism.toml`).
- `"helius"` — requires `HELIUS_API_KEY` in `.env` (or process env); the
  engine derives the Helius URL.
- `"custom"` — requires `SOLANA_RPC_URL` in `.env` (or process env).
- A credential-bearing URL can never appear in `prism.toml`: the same
  secret-refusal rules as `config.toml` apply (URL with userinfo or a
  secret-looking query parameter is rejected with a warning).

#### Venue paper-book tables (`[venues.<id>]`)

The three venue paper-book lanes share one validated knob surface (D7),
expressed in `prism.toml` as `[venues.raydium]`, `[venues.orca]`, and
`[venues.dlmm_pro]` tables that map 1:1 onto the canonical env keys:

| toml leaf | env key suffix | notes |
| --- | --- | --- |
| `paper_enabled` | `<PREFIX>_PAPER_ENABLED` | boolean, default `false` |
| `paper_portfolio_usd`, `paper_entry_size_usd`, `paper_max_open_positions`, `paper_top_k`, `paper_refresh_interval_ms`, `paper_min_tvl_usd`, `paper_min_fee_apr_pct`, `paper_min_pool_age_hours`, `paper_range_half_width_pct`, `paper_take_profit_pct`, `paper_stop_loss_pct`, `paper_max_hold_hours` | `<PREFIX>_PAPER_*` | numeric, same bounds as the flat env keys |
| `paper_hold_horizon_hours` | `DLMM_PRO_PAPER_HOLD_HORIZON_HOURS` | DLMM Pro only |
| `paper_pools` | `ORCA_PAPER_POOLS` / `DLMM_PRO_PAPER_POOLS` | comma-separated string or TOML string array |
| `radar_enabled`, `radar_refresh_interval_ms`, `radar_top_k` | `RAYDIUM_RADAR_*` | Raydium read-only radar |

`<PREFIX>` is `RAYDIUM`, `ORCA`, or `DLMM_PRO`. The shared registry lives in
`engine/config/sections/venue-paper-shared.ts` and drives both the loader and
the strict schema. **Precedence for venue keys is env-first**:
`process env / .env > prism.toml > default`. Existing flat
`RAYDIUM_PAPER_*` / `ORCA_PAPER_*` / `DLMM_PRO_PAPER_*` pins therefore keep
winning over a structured `[venues.*]` table, and `prism config show`
attributes shadowed venue keys to `env`/`.env` rather than `toml`.

### 2.2 Units and validation

- Fractions (`max_position_size_pct`, `max_pool_exposure_pct`,
  `stop_loss_pct`) are `0..1` with the same clamps as the loader.
- `max_daily_drawdown_pct` is **percent points** (`5` = 5%), matching the
  existing loader, not a fraction.
- Ranges come from one shared limit registry derived from the loader's own
  `validatedNumber` calls plus the audit fixes: `MAX_SWAP_SLIPPAGE_BPS` is
  `0..50`, `MAX_SWAP_PRICE_IMPACT_BPS` is `0..100`, `LAUNCH_SCAN_TOP_K` is
  `1..30` (see §10). A value outside its range is a `prism.toml` validation
  error, never a silent clamp.
- Unknown keys, wrong types, wrong nesting, an unknown `preset`, or a
  secret-shaped value make the **whole** `prism.toml` rejected for that load
  (startup logs a warning and falls back to the layers below; a SIGHUP
  reload rejects and keeps the last-known-good snapshot). This is stricter
  than legacy `config.toml` per-key fail-open on purpose: getting the
  operator's risk envelope silently wrong is worse than refusing to apply
  the file.

#### Unit normalization (Issue #888 Phase 2)

Two scale-broken unit classes are normalized in Tier 1/2 config (no Tier 0
key changes):

- **Volatility threshold** — `VOLATILITY_EXIT_PRICE_BPS` (price basis points,
  default `500` = 5%, clamped `0..10000`) replaces the raw-bin comparison.
  The normalized measurement is `stddev_bins × binStep` (DLMM `binStep` is
  bps/bin), so binStep=1 with 100-bin stddev and binStep=100 with 1-bin
  stddev both read 100 bps; `isHighVolatilityPriceBps` fires at `>=` and
  fails closed (false) on unknown/invalid inputs. It is implemented as the
  integer kernel `volatility_price_bps_milli` / `is_high_volatility_price_bps`
  in Lean + Blood with fixture parity. Explicit `VOLATILITY_EXIT_STDDEV`
  remains a legacy raw-bin override that keeps the old `stddev >= threshold`
  comparison verbatim and wins when set.
- **Wall-clock cycle windows** — `OOR_GRACE_PERIOD_MS`,
  `OOR_RECOVERY_LOOKBACK_MS`, `TRAILING_STOP_CONFIRM_MS`, and
  `MARKET_SCAN_RUNNER_CONFIRM_MS` replace cycle counts coupled to
  `SCAN_INTERVAL_MS`. Effective cycles derive from the effective cadence:
  `effectiveCycles = durationMs == 0 ? 0 : max(2, ceil(durationMs / effectiveCycleMs))`
  (`effectiveCycleMs = SCAN_INTERVAL_MS`, start-to-start). Defaults are the
  legacy defaults × 10m (3 / 10 / 2 / 2 cycles at the default cadence), so
  existing profiles keep their behavior at `SCAN_INTERVAL_MS=600000` and
  keep their real-time window when cadence changes. Explicit legacy
  `*_CYCLES` keys are preserved verbatim as raw-cycle overrides; an explicit
  canonical `*_MS` key wins when both are set. `prism config show` reports
  derived cycle rows with `derived` provenance (rule `cycle-window`, formula,
  duration/cadence inputs, `fallback: true` when the default duration
  supplied the value; explicit layer values outrank derivation).

### 2.3 A canonical Tier 0 file

```toml
# prism.toml — the operator file. Keep secrets in .env.
schema_version = 1
preset = "balanced"

[risk]
max_position_size_pct = 0.05
max_open_positions = 3
max_pool_exposure_pct = 0.4
max_daily_drawdown_pct = 5
stop_loss_pct = 0.15
min_pool_tvl_usd = 50000
capital_policy_enabled = true
capital_per_position_pct = 0.05
capital_deployed_pct = 0.25
rebalance_direction = "up"
position_risk_poll_ms = 30000

[trading]
paper = true
min_ticket_usd = 10

[lanes]
market_scan = true
ladder = false
runner = false
launch = false
hot_window = false
fallen_angel = false

[kill_switches]
pool_loss_breaker = true
max_consecutive_failures = 3

[data]
dexscreener = true
geckoterminal = true

[rpc]
provider = "keyless"
```

## 3. Tier 1 — derived policy (no toml key)

Tier 1 is where "the rest can be smart/dynamic on top of it" lives. Every
rule below is a pure function of **(a) Tier 0** and **(b) measured data
already present in the engine**. Each rule has a **static fallback**: when a
measurement is unknown, the engine uses the existing documented constant and
marks the value as `derived` with the fallback reason in provenance (never
fabricates a known measurement). A Tier 1 rule only supplies a value when the
corresponding key was not explicitly set in env, `.env`, `prism.toml`, or
`config.toml` — explicit overrides always win, and come first in the
precedence order.

The 52 keys governed by these rules are listed in §5.2.

### T1-1 — Position size ∝ equity

- **Governs**: `MAX_ENTRY_SIZE_PCT`, `CAPITAL_PER_POSITION_PCT`,
  `CAPITAL_DEPLOYED_PCT`, `ENTRY_SIZE_TVL_FRACTION`, `ENTRY_SIZE_WALLET_FRACTION`
- **Formula**:

  ```
  equity_usd        = walletBalanceUsd + Σ openPositions.currentValueUsd
  ticket_usd        = min(
                        equity_usd × risk.max_position_size_pct,
                        equity_usd × capitalPerPositionPct,      # when CAPITAL_POLICY_ENABLED
                        MAX_ENTRY_SIZE_USD                        # permanent pathological clamp, $10,000
                      )
  deployed_cap_usd  = equity_usd × capitalDeployedPct          # when CAPITAL_POLICY_ENABLED
  ```

- **Reads**: portfolio equity from the risk-service portfolio valuation
  (`walletBalanceUsd + Σ openPositions.currentValueUsd`); Tier 0
  `max_position_size_pct`; pool TVL and wallet balance for the fraction
  bounds.
- **Fallback**: unknown equity → the existing static `MAX_ENTRY_SIZE_USD`
  clamp and the loader defaults for the fraction keys (`0.5` wallet,
  `0.005` TVL). Never zero, never unlimited.

### T1-2 — Minimum ticket ∝ equity, with a hard floor

- **Governs**: `MIN_ENTRY_SIZE_USD`, `MIN_ENTRY_SIZE_PCT`, `ENTRY_SIZE_FLOOR_USD`
- **Formula**:

  ```
  effective_min_ticket_usd = max(
                               ENTRY_SIZE_FLOOR_USD,          # 10
                               MIN_ENTRY_SIZE_USD,            # Tier 0 trading.min_ticket_usd, 10
                               equity_usd × MIN_ENTRY_SIZE_PCT # derived: 0.001 of equity
                             )
  ```

- **Reads**: portfolio equity; Tier 0 `trading.min_ticket_usd`.
- **Fallback**: unknown equity → `min_ticket_usd` from Tier 0 (or $10).
  A ticket below the effective minimum is skipped with the existing
  `[min-ticket]` audit row; this rule never raises a ticket to meet the floor.
- **Implemented** (`engine/config/derived-policy.ts`,
  `deriveMinEntrySizePct`): with an active `prism.toml` and no explicit
  `MIN_ENTRY_SIZE_PCT` layer, `applyTier1DerivedDefaults` derives `0.001`;
  explicit env/config.toml/DB values win and legacy profiles with no Tier 0
  keep the loader's `0` (off), so their AppConfig is byte-identical.
  `prism config show` reports the derived row with rule `T1-2`. The effective
  min-ticket formula itself stays the single `entry-sizing.ts` implementation
  (no duplicated constant).

### T1-3 — Exit maturity = measured break-even hold

- **Governs**: `MIN_YIELD_EXIT_AGE_MS`, `TA_EXHAUSTION_MATURITY_FLOOR`,
  `TA_EXHAUSTION_MIN_HOLD_MS`, `FEE_DECAY_EXIT_MIN_AGE_MS`
- **Formula** (already implemented in `engine/hold-policy.ts`, promoted from
  optional to the Tier 1 default):

  ```
  breakEvenHoldMs = roundTripCostUsd × ageMs / accruedFeesUsd
  exitMaturityMs  = breakEvenHoldMs                     # when measurable
                    max(exitMaturityMs, staticMinHold)  # TA floor, never below static hold
  ```

  `roundTripCostUsd` is entry+exit swap, gas, and harvest cost
  (`closeCostKnobsFromConfig` / `liveCloseCostsUsd`), `accruedFeesUsd` is
  claimed + pending mark fees, `ageMs` is position age.
- **Reads**: position's own accrued fees and age, current close-cost
  estimates (measured).
- **Fallback**: unknown (zero fees, zero age, or no cost) →
  `MIN_YIELD_EXIT_AGE_MS` static value (12h), never zero.

### T1-4 — Cooldowns ∝ fee density and hold horizon

- **Governs**: `OOR_COOLDOWN_MS`, `REPEAT_OOR_COOLDOWN_MS`,
  `FEE_DENSITY_COOLDOWNS`, `FEE_DENSITY_COOLDOWN_MIN_MS`,
  `FEE_DENSITY_HIGH_PCT`, `FEE_DENSITY_LOW_PCT`, `MIN_REENTRY_COOLDOWN_MS`,
  `HOT_WINDOW_REENTRY_BLOCK_MS`, `BIDASK_FLIP_COOLDOWN_MS`,
  `REDISTRIBUTION_MIN_INTERVAL_MS`, `POOL_PNL_KILL_SWITCH_COOLDOWN_MS`,
  `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS`, `LOSS_CAP_COOLDOWN_MS`,
  `RUG_TOKEN_BLOCK_MS`, `TOKEN_FAILURE_BLOCK_MS`
- **Formula** (generalising the existing fee-density interpolation in §6 step
  6 of `AGENTS.md`):

  ```
  feeDensityPerDay = fees24hUsd / tvlUsd              # Data API measured only
  cooldownMs       = lerp(OOR_COOLDOWN_MS,
                          FEE_DENSITY_COOLDOWN_MIN_MS,
                          clamp((feeDensityPerDay - FEE_DENSITY_LOW_PCT) /
                                (FEE_DENSITY_HIGH_PCT - FEE_DENSITY_LOW_PCT), 0, 1))
  ```

  Loss-driven cooldowns use the same shape keyed on the pool's realized loss
  rate per day instead of fee density; high-yield pools re-enter sooner,
  thin pools stay cooled down longer.
- **Reads**: Data-API-measured `fees24hUsd` and `tvlUsd`; pool's recent
  closed-position ledger rows for loss cooldowns. Modeled
  (DexScreener/Gecko) and fabricated (heuristic) fees are excluded, exactly
  as today.
- **Fallback**: measured fees unavailable →
  `OOR_COOLDOWN_MS` / the existing static cooldown.

### T1-5 — Rebalance dwell = measured break-even hold

- **Governs**: `MIN_REBALANCE_INTERVAL_MS`, `REBALANCE_GRACE_FLOOR_MS`
- **Formula** (same break-even identity as T1-3; the existing
  `rebalanceIntervalMsForPosition` already uses it):

  ```
  rebalanceDwellMs = max(breakEvenHoldMs(position), MIN_REBALANCE_INTERVAL_MS_floor)
  ```

- **Reads**: position realized fee rate, round-trip cost, configured
  static floor (24h default).
- **Fallback**: unknown → `MIN_REBALANCE_INTERVAL_MS` (24h) and
  `REBALANCE_GRACE_FLOOR_MS` (1h).

### T1-6 — Fee and profit thresholds ∝ round-trip cost

- **Governs**: `MIN_FEE_IL_RATIO`, `MARKET_SCAN_MIN_FEE_APR`,
  `MARKET_SCAN_MAJOR_MIN_FEE_APR`, `MARKET_SCAN_RUNNER_MIN_FEE_APR`,
  `DISCOVERY_MIN_FEE_RATIO`, `FEE_DECAY_EXIT_PCT`,
  `YIELD_REGRESSION_EXIT_PCT`, `FEE_DEATH_RATIO_FLOOR`,
  `MIN_REBALANCE_NET_BENEFIT_PCT`, `EXPECTED_PROFIT_MIN_NET_USD`,
  `HARVEST_MIN_NET_USD`, `MIN_COMPOUND_FEES_USD`,
  `GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD`
- **Formula**:

  ```
  roundTripCostPct = roundTripCostUsd / positionSizeUsd
  horizonDays      = derived from pool volatility / active-bin churn (existing)
  minFeeAprPct     = max(roundTripCostPct × 365 / horizonDays × overhead_multiple,
                         existing static floor)          # 100 APR today
  minNetBenefitUsd = max(roundTripCostUsd × overhead_multiple,
                         fixed dust floor)               # overhead_multiple default 2-3
  minFeeIlRatio    = 1 + roundTripCostPct / expectedHoldFeePct
  ```

  `MIN_FEE_IL_RATIO` keeps its ratio form (fee return must exceed IL by a
  margin); the derived floor adds the round-trip cost the position must
  clear before the ratio gate can admit it. `MIN_REBALANCE_NET_BENEFIT_PCT`
  and `MIN_REBALANCE_NET_BENEFIT_USD` use the same round-trip cost as their
  floor so a rebalance cannot be cheaper than the cost it is meant to recover.
- **Reads**: measured fees (Data API only), modeled IL and range stats,
  position size, close-cost estimates, gas cost in SOL.
- **Fallback**: any missing measurement → the existing static constants
  (`MIN_FEE_IL_RATIO` 1.2, `MARKET_SCAN_MIN_FEE_APR` 100, etc.). No modeled
  fee value ever enters a threshold.

### T1-7 — Two-venue sizing and ladder topology

- **Governs**: `MAX_POSITIONS_PER_POOL`
- **Formula**:

  ```
  maxPositionsPerPool = max(operator_value, lanes.ladder ? 2 : 1)
  ```

- **Reads**: Tier 0 `lanes.ladder`.
- **Fallback**: `1` (loader default). This is the surface fix for the
  `LADDER_ENABLED` contradiction (§10); the gate capacity checks still need
  their own small PR.
- **Implemented** (`engine/config/derived-policy.ts`, applied by
  `applyTier1DerivedDefaults` before DB overrides): explicit
  `MAX_POSITIONS_PER_POOL` in any layer wins, `lanes.ladder = true` derives 2
  when unset, and `prism config show` reports the `derived` row with rule
  `T1-7`. The gate capacity checks share `effectiveMaxPositionsPerPool` (no
  hardcoded `?? 2`), and an explicit one-slot cap with the ladder on warns at
  config load (§10.1).

### T1-8 — Per-lane safety floors inherit the Tier 0 floor

- **Governs**: `MARKET_SCAN_MIN_TVL_USD`, `LAUNCH_SCAN_MIN_TVL_USD`,
  `FALLEN_ANGEL_MIN_TVL_USD`, `HOT_WINDOW_MIN_POOL_TVL_USD`,
  `DISCOVERY_MIN_TVL_USD`
- **Formula**:

  ```
  laneMinTvlUsd = max(risk.min_pool_tvl_usd, laneSpecificAbsoluteMinimum)
  ```

- **Reads**: Tier 0 `risk.min_pool_tvl_usd`.
- **Fallback**: existing per-lane defaults when the operator key is absent.
- **Note**: matches the audit's "lane TVL floors are safety floors" stance:
  the lane key can still be set higher in `config.toml`, but lowering the
  operator floor cannot make a lane trade thin pools below it.

### T1-9 — Scan topology derived from the cap and the measurement width

- **Governs**: `MARKET_SCAN_TOP_K`, `MARKET_SCAN_UNIVERSE_PAGE_SIZE`,
  `SCAN_CYCLE_BUDGET_MS`
- **Formula**:

  ```
  marketScanTopK       = clamp(risk.max_open_positions × 6, 10, 30)
  universePageSize     = clamp(marketScanTopK × 3, 150, 1000) / expectedRequests
  scanCycleBudgetMs    = risk-based: 0 (off) unless cycle overruns observed;
                         when set, ≤ 0.8 × SCAN_INTERVAL_MS
  ```

  `expectedRequests = pages × axes + (createdAxis ? 1 : 0)` (the existing
  `MARKET_SCAN_UNIVERSE_PAGE_SIZE=0` derivation).
- **Reads**: Tier 0 `max_open_positions`; universe refresh settings;
  measured cycle duration.
- **Fallback**: existing `MARKET_SCAN_TOP_K=30`, derived page size, budget 0
  (off).

### T1-10 — RPC pacing and endpoint budget

- **Governs**: `RPC_MIN_INTERVAL_MS`, `RPC_REQUESTS_PER_DAY`
- **Formula** (existing): when `RPC_REQUESTS_PER_DAY` is set,

  ```
  RPC_MIN_INTERVAL_MS = ceil(86_400_000 / RPC_REQUESTS_PER_DAY)
  ```

  Tier 0 `rpc.provider` selects the default budget (keyless public RPC uses
  the conservative pacing; a keyed provider raises it only via its own
  `RPC_REQUESTS_PER_DAY` override).
- **Reads**: `RPC_REQUESTS_PER_DAY`, provider selector.
- **Fallback**: the loader's current pacing default.

## 4. Tier 2 — research flags (hidden, paper-only by default)

Tier 2 is every knob that expresses an **experiment** rather than an
operator decision: gate thresholds, per-lane shapes, provider caches, scoring
weights, backtest switches. They are not listed in the operator toml or the
main config reference. They live in a separate research document shipped by
the research PR (§11, PR 6) and in a machine-readable registry entry.

### 4.1 Registry entry contract

Every Tier 2 flag must have a registry entry with these fields before it can
appear in any shipped profile or profile-like pack:

| field | meaning |
| --- | --- |
| `key` | the env key (existing `KNOWN_CONFIG_KEYS` name) |
| `owner` | the maintainer/issue that answers for the flag (a GitHub handle or issue code; default `@irfandi` until a lane owner is assigned) |
| `paper_only` | whether the gate refuses `PAPER_TRADING=false` (true for every research lane that has not passed live calibration) |
| `expires_on` | review date, at most 180 days from the day the entry lands; a flag past its date is removed or explicitly re-signed in a PR before the next minor release |
| `review_cadence` | `quarterly` (default) |
| `doc` | the research doc section anchor |

The registry is data (same shape as the existing config field registry) so a
future `docs:audit` rule can fail a PR that adds a research flag without
metadata. No registry entries are created in this design-only PR.

### 4.2 Current research lanes that move to Tier 2

These already exist in `docs/environment.md` as "profile-selected" or
"research" and must not appear in a Tier 0 preset except `research`:

| lane | driver keys (example) | owner | review date |
| --- | --- | --- | --- |
| SOL deep-bid research | `SOL_BID_RESEARCH_ENABLED`, `SOL_BID_RESEARCH_DEPTH_PCT`, `SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT` | @irfandi | 2027-03-31 |
| Support-anchored range | `SUPPORT_RANGE_ENABLED` and its five shape keys | @irfandi | 2027-03-31 |
| Bid-ask flip toolkit | `BIDASK_FLIP_ENABLED`, `BIDASK_FLIP_*` | @irfandi | 2027-03-31 |
| Bonus-stage hold | `BONUS_STAGE_ENABLED`, `BONUS_STAGE_*` | @irfandi | 2027-03-31 |
| Hedge shadow | `HEDGE_SHADOW_ENABLED`, `HEDGE_SHADOW_*` | @irfandi | 2027-03-31 |
| TA exhaustion / momentum gates | `TA_*`, `ENTRY_MOMENTUM_*`, `WEIGHTED_ENTRY_SCORE_THRESHOLD` | @irfandi | 2027-06-30 |
| Market runner rotation | `MARKET_SCAN_ROTATION_ENABLED`, `NORMAL_LANE_ROTATION_ENABLED`, `RUNNER_*` | @irfandi | 2027-03-31 |
| Holder-cluster / bin-crowding screens | `HOLDER_CLUSTER_*`, `BIN_CROWDING_*` | @irfandi | 2027-06-30 |
| Per-venue paper lanes | `RAYDIUM_PAPER_*`, `ORCA_PAPER_*`, `DLMM_PRO_PAPER_*` | @irfandi | 2027-03-31 |
| System One stress/shadow switches | `SYSTEMONE_*` | @irfandi | 2027-06-30 |

The rest of the 440 Tier 2 KEEP keys are advanced tuning, covered by the
same registry rule: hidden from the default doc, still settable in
`config.toml`, never required for a new user. The complete name list is in
the Appendix.

## 5. Mapping: where the 510 KEEP keys go

Counts: Tier 0 **23 env keys** (plus the non-env `preset` and `rpc.provider`
meta keys and the structured `[venues.<id>]` tables), Tier 1 **49**, Tier 2
**438**; 23 + 49 + 438 = 510. The five audit-flagged keys (4 DEGENERATE + 1
DERIVABLE) are listed separately in §10 because they are not in the 510 KEEP.

### 5.1 Tier 0 keys (23)

`MAX_ENTRY_SIZE_PCT`, `MAX_OPEN_POSITIONS`, `MAX_PER_POOL_ALLOCATION_PCT`,
`MAX_DAILY_DRAWDOWN_PCT`, `STOP_LOSS_PCT`, `MIN_POOL_TVL_USD`,
`CAPITAL_POLICY_ENABLED`, `CAPITAL_PER_POSITION_PCT`, `CAPITAL_DEPLOYED_PCT`,
`REBALANCE_DIRECTION`, `POSITION_RISK_POLL_MS`,
`PAPER_TRADING`, `MIN_ENTRY_SIZE_USD`, `MARKET_SCAN_ENABLED`,
`MARKET_SCAN_RUNNER_ENABLED`, `LAUNCH_EXECUTION_ENABLED`,
`LAUNCH_SCAN_ENABLED`, `HOT_WINDOW_ENABLED`, `FALLEN_ANGEL_ENABLED`,
`POOL_PNL_KILL_SWITCH_ENABLED`, `MAX_CONSECUTIVE_EXECUTION_FAILURES`,
`DEXSCREENER_ENABLED`, `GECKO_TERMINAL_ENABLED`.

### 5.2 Tier 1 keys governed by the formulas (49)

- **Sizing (9)**: `MAX_ENTRY_SIZE_USD`, `MIN_ENTRY_SIZE_PCT`,
  `ENTRY_SIZE_FLOOR_USD`, `CAPITAL_OVERHEAD_MULTIPLE`,
  `CAPITAL_PREP_SLIPPAGE_PCT`, `ENTRY_SIZE_WALLET_FRACTION`,
  `ENTRY_SIZE_TVL_FRACTION`, `ENTRY_SIZING_MODE`, `CAPITAL_TIER`.
- **Timing, maturity and cooldowns (18)**: `MIN_YIELD_EXIT_AGE_MS`,
  `MIN_REBALANCE_INTERVAL_MS`, `REBALANCE_GRACE_FLOOR_MS`, `OOR_COOLDOWN_MS`,
  `REPEAT_OOR_COOLDOWN_MS`, `FEE_DENSITY_COOLDOWNS`,
  `FEE_DENSITY_COOLDOWN_MIN_MS`, `FEE_DENSITY_HIGH_PCT`,
  `FEE_DENSITY_LOW_PCT`, `MIN_REENTRY_COOLDOWN_MS`,
  `HOT_WINDOW_REENTRY_BLOCK_MS`, `BIDASK_FLIP_COOLDOWN_MS`,
  `REDISTRIBUTION_MIN_INTERVAL_MS`, `POOL_PNL_KILL_SWITCH_COOLDOWN_MS`,
  `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS`, `LOSS_CAP_COOLDOWN_MS`,
  `RUG_TOKEN_BLOCK_MS`, `TOKEN_FAILURE_BLOCK_MS`.
- **Fee and profit thresholds (13)**: `MIN_FEE_IL_RATIO`,
  `MARKET_SCAN_MIN_FEE_APR`, `MARKET_SCAN_MAJOR_MIN_FEE_APR`,
  `MARKET_SCAN_RUNNER_MIN_FEE_APR`, `DISCOVERY_MIN_FEE_RATIO`,
  `FEE_DECAY_EXIT_PCT`, `YIELD_REGRESSION_EXIT_PCT`,
  `FEE_DEATH_RATIO_FLOOR`, `MIN_REBALANCE_NET_BENEFIT_PCT`,
  `EXPECTED_PROFIT_MIN_NET_USD`, `HARVEST_MIN_NET_USD`,
  `MIN_COMPOUND_FEES_USD`, `GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD`.
- **Topology and pacing (9)**: `MARKET_SCAN_TOP_K`,
  `MARKET_SCAN_UNIVERSE_PAGE_SIZE`, `MARKET_SCAN_MIN_TVL_USD`,
  `LAUNCH_SCAN_MIN_TVL_USD`, `FALLEN_ANGEL_MIN_TVL_USD`,
  `HOT_WINDOW_MIN_POOL_TVL_USD`, `DISCOVERY_MIN_TVL_USD`,
  `RPC_MIN_INTERVAL_MS`, `SCAN_CYCLE_BUDGET_MS`.

Each of these remains overridable from `config.toml` or env; a value that is
not explicitly set is computed by the matching T1 rule.

### 5.3 Tier 2 keys (438)

Grouped by subsystem in the Appendix.

## 6. prism.toml: file, precedence, loader and migration

### 6.1 File name and location

- `prism.toml` lives beside the existing files in the profile config dir:
  `~/.config/prism/prism.toml` (or `~/.config/prism-<profile>/prism.toml`
  when `PRISM_CONFIG_DIR` is set). It is **not** inside the git checkout
  when the compiled binary is used; the source install shares the same
  resolution as `.env` and `config.toml`.
- `config.toml` stays where it is and keeps its job: the **advanced
  escape hatch** for explicit Tier 1/Tier 2 overrides (and the target of
  `prism config profile`). Two files, one job each:
  - `prism.toml` — small, schema-checked, operator intent (**Tier 0**).
  - `config.toml` — ENV-style keys, existing tooling, **Tier 1/2 overrides**.

This is additive: a user with no `prism.toml` sees the engine exactly as it
behaves today.

### 6.2 Precedence

For any key, highest wins:

```
prism.toml  >  process env  >  .env  >  config.toml  >  DB sidecar  >  Tier 1 derived  >  code default
```

- **Why `toml` above `env`**: `prism.toml` is the operator's single declared
  intent and is schema-validated; env remains the place for **secrets**
  (`HELIUS_API_KEY`, `SOLANA_RPC_URL`, `WALLET_PRIVATE_KEY`) and for
  systemd-level overrides when no `prism.toml` exists. Only the keys
  `prism.toml` actually maps are promoted; every other key keeps the
  existing precedence `env > .env > config.toml > DB > default`.
- **Venue tables are env-first**: `[venues.raydium]`, `[venues.orca]`, and
  `[venues.dlmm_pro]` map to the canonical `*_PAPER_*` / `RAYDIUM_RADAR_*`
  keys with precedence `process env / .env > prism.toml > default`, so
  existing flat env pins keep winning over the structured tables.
- **Secrets never appear in `prism.toml`** — the existing env-only rule
  (`isEnvOnlyConfigKey`) and secret-value refusal are reused unchanged. So
  `prism.toml` wins on **policy** keys, `env`/`.env` remains the only place
  for **credentials**. When both set the same non-secret key, the env value
  is recorded as shadowed and reported by `prism config show` and `prism
  doctor`, matching today's `shadowed` diagnostic.
- **Tier 1 derived** is below every explicit layer: no derived formula may
  override an operator value (toml, env, `.env`, `config.toml`, or DB).
- **Existing v2 users** (no `prism.toml`): the precedence chain above
  reduces to the current `env > .env > config.toml > DB > defaults`, so
  nothing they have changes until they create a `prism.toml`.

### 6.3 How it maps onto the existing loader

The implementation follows the same shape as `config.toml` (a flatten-and-
inject layer) plus one schema step:

1. **Parse and validate `prism.toml`** with Bun's built-in TOML. Validate
   `schema_version` (1), `preset` (one of the three names), all keys against
   the Tier 0 schema and the shared limit registry, and refuse secret-shaped
   values or env-only keys. On any error: log one warning naming the key and
   reason, apply none of the file.
2. **Expand the preset** to a complete Tier 0 map (the same table the
   presets in §8 write). Explicit keys in the file override the preset map.
3. **Map to env keys** using the table in §2.1. `lanes.launch` expands to
   both `LAUNCH_EXECUTION_ENABLED` and `LAUNCH_SCAN_ENABLED`;
   `lanes.ladder` also feeds Tier 1's `MAX_POSITIONS_PER_POOL`; `rpc.provider`
   is resolved by the loader as a selector, not injected as an env key.
4. **Inject in `engine/load-env.ts` before `.env`**: the current order is
   `.env` first, then `config.toml` unset-only. Add the `prism.toml` layer
   **before** `loadEnvFileQuiet`, writing its mapped keys with overwrite
   (after preserving the prior env value for provenance). Then the existing
   `.env` loader (unset-only) and `applyConfigTomlLayer` (unset-only) fill
   everything `prism.toml` did not set. This one ordering change is what
   yields `prism.toml > env > .env > config.toml`.
5. **Everything downstream is unchanged**: `validatedNumber` / `Config.*`
   read the injected env strings, so all existing validation, clamping,
   warnings, `CAPITAL_TIER` behavior (still available in `config.toml` for
   existing users, now expressed as `preset` for new ones), and reload
   strictness apply identically.
6. **Hot reload**: extend `resolveHotReloadEnv` to rebuild the env record
   from all layers including `prism.toml`, preserving the existing rule that
   a parse/validation error rejects the reload and keeps the last-known-good
   snapshot. A changed Tier 0 key can only trigger the existing hot-reloadable
   set; restart-only keys report the existing restart-pending diagnostic.
7. **Tests**: extend the config-core tests (the registry-order test in
   `bench/config-core.test.ts` and loader tests) with: preset expansion,
   precedence, refusal of secrets/unknown/out-of-range, and "no prism.toml
   produces byte-identical AppConfig".

### 6.4 What `prism setup` writes

`prism setup` currently writes `.env` (secrets, RPC, `SQLITE_DB_PATH`, pool
source) and merges with backups. After PR 2 it also:

- Writes `prism.toml` with `schema_version = 1`, the chosen `preset`, the
  `trading.paper` answer, `rpc.provider`, and the pool-source mapping
  (`market-scan` → `lanes.market_scan = true`; `watchlist` leaves it false
  and keeps the watchlist in `.env`; `discovery` leaves legacy discovery in
  `.env`).
- **Never** writes secrets or env-only keys to `prism.toml`.
- On a re-run merges into an existing `prism.toml` (unknown user keys
  preserved; a timestamped 0600 backup like the existing `.env` backup).
- The interactive wizard asks: trading mode, risk preset, pool source, RPC
  provider — not 500 keys. Non-interactive gets defaults from the chosen
  preset (`--preset conservative|balanced|research`).

### 6.5 Migration from a v2 layout

Existing boxes have `.env` (secrets + some tuning) and `config.toml` (ENV
keys). Migration is **optional and non-breaking** until the user runs it:

- Add config version v3 (marker `# prism-config-version: 3` written by
  setup/migrate in `.env`; detection reads the existing marker).
- `prism config migrate` adds a v2→v3 step that, **only for keys owned by
  Tier 0**, moves their explicit values from `config.toml`/`.env` into
  `prism.toml` under the friendly key names, and writes the chosen preset.
  Keys that are Tier 1/Tier 2 stay in `config.toml` untouched. Default-equal
  pins are dropped to comments (existing rule). A conflict where an env key
  and a toml key disagree is reported in the dry-run plan and resolved in
  favour of the explicit env value at migration time (moved to `prism.toml`
  only with the value recorded), so migrating never changes behaviour.
- A v2 box that never migrates keeps working: no `prism.toml` means the
  current precedence and the existing `config.toml`/`.env` values.
- `prism config migrate --rollback` restores backups including `prism.toml`
  (same backup group mechanism as today).

### 6.6 Failure behavior

| situation | startup | SIGHUP reload |
| --- | --- | --- |
| `prism.toml` absent | no-op, current behaviour | no-op |
| parse error / schema error / out-of-range | one warning naming key/reason; ignore the whole file; lower layers apply | reject reload, keep last-known-good |
| unknown key | warning with nearest known key; reject file (strict schema) | reject reload |
| secret-shaped or env-only key | warning; reject that key's file (same refusal as `config.toml`) | reject reload |
| preset unknown | warning; reject file | reject reload |

### 6.7 Profiles must pair config and data dirs

A profile is a wallet, a config dir, **and** its own ledger. Today only
`PRISM_CONFIG_DIR` drives the config side: `getPrismDataDir()` in
`engine/paths.ts` reads only `PRISM_DATA_DIR` (or falls back to the
source-checkout root), so `PRISM_CONFIG_DIR=~/.config/prism-<name>` keeps
the flat `~/.local/share/prism/prism.db` and two profiles silently share a
ledger (the engine lock prevents concurrent opens, not accidental sharing).
The layer work fixes the pairing by deriving data from the same profile
identity:

1. **Resolution order** (both dirs):
   - `SQLITE_DB_PATH` (explicit absolute ledger path) wins for the DB only.
   - An explicit `PRISM_CONFIG_DIR` / `PRISM_DATA_DIR` wins for its side.
   - Otherwise a **profile config dir** is derived from its basename:
     `~/.config/prism-<name>` → `~/.local/share/prism-<name>`,
     `~/.config/prism` → `~/.local/share/prism`; a non-standard basename
     maps to `~/.local/share/prism-<basename>`. The current data-dir root
     resolution stays unchanged.
   - When `PRISM_CONFIG_DIR` is unset, the current default behaviour is
     unchanged (`~/.config/prism` ↔ `~/.local/share/prism`).
2. **No silent data move for existing boxes**: the derived pairing applies
   when the data dir does not already exist; if a profile config dir has no
   paired data dir, `prism doctor` warns with the one-line fix (set
   `PRISM_DATA_DIR`, or run the migration below) instead of pointing it at
   an empty DB. Existing boxes keep opening whichever DB their current env
   resolves to until they opt in.
3. **Setup/migrate write the pair explicitly**: `prism setup` writes the
   `PRISM_DATA_DIR` and `SQLITE_DB_PATH` lines into `.env` for the profile;
   `prism config migrate` v2→v3 adds them to already-migrated boxes when the
   config dir is a `prism-<name>` profile and they are absent. A `prism.toml`
   cannot set or override these paths (path keys are forbidden in it, §9).
4. **Doctor invariant**: `prism doctor` checks that the resolved DB path is
   under the profile's data dir and that no two distinct config dirs resolve
   to the same DB path in the common parent; a mismatch is a warning, not a
   data move. `prism setup` and profile creation refuse to start a new
   `prism-<name>` profile whose DB would collide with the default profile.

## 7. `prism config show`: effective value and provenance

`prism config show` already prints the effective value with its source layer
and shadows (`--sources`, `--json`, `--key`). The layered model extends the
provenance vocabulary so "what changed what" is literal.

### 7.1 Provenance vocabulary

Every row carries exactly one **effective source** and the full per-layer
inventory:

| source | meaning | shown when |
| --- | --- | --- |
| `toml` | `prism.toml` Tier 0 key | operator wrote the key or its preset sets it |
| `pack` | an installed config pack (§9) | a pack is active and sets the key |
| `env` | process env / systemd | env value won |
| `.env` | profile `.env` | `.env` value won (sub-label of env in JSON) |
| `config.toml` | advanced override file | legacy/advanced value won |
| `db` | DB sidecar (`prism config set`) | sidecar value won |
| `preset` | preset expansion, not an explicit toml line | `prism.toml` only names a preset |
| `derived` | Tier 1 formula | no explicit layer set the key |
| `default` | code default | nothing else supplies the key |

The JSON output gains a `provenance` object per key with all layers, the
winning source, the preset name, and for `derived` rows a `derivation`
object: `{ "rule": "T1-4", "formula": "...", "inputs": { ... }, "fallback":
false }`. `derived` inputs are numeric/boolean values only, never secrets.
Existing JSON consumers keep the existing fields (additive change).

### 7.2 Human output example

```
Config dir:  /home/me/.config/prism
prism.toml:  /home/me/.config/prism/prism.toml   (preset: balanced)
.env:        /home/me/.config/prism/.env
config.toml: /home/me/.config/prism/config.toml
Precedence:  prism.toml > env > .env > config.toml > db > derived > default

MAX_ENTRY_SIZE_PCT = 0.05        (from toml)     [prism.toml: risk.max_position_size_pct]  (default: 0.05)
MAX_OPEN_POSITIONS = 5           (from env)      [shadows: toml]  (default: 3)
MIN_POOL_TVL_USD = 50000         (from preset)   [preset: balanced]  (default: 50000)
MIN_FEE_IL_RATIO = 1.2           (from default)  (default: 1.2)
OOR_COOLDOWN_MS = 1800000        (from derived)  [T1-4 fee-density cooldown; inputs: fees24hUsd=..., tvlUsd=..., holdMs=...]  (default: 3600000)
LANES.MARKET_SCAN = true         (from toml)     [prism.toml: lanes.market_scan]
```

The header prints the `prism.toml` path and the active preset. `--key` accepts
either the env key (`MAX_ENTRY_SIZE_PCT`) or the toml alias
(`risk.max_position_size_pct`) and prints the same row. A key that a Tier 1
formula governs shows `(from derived)` when no explicit layer set it, and
shows the derivation inputs so the operator can see which measurement moved
it. If a measurement is unknown and the static fallback applied, the row
says `[T1-4 fallback: fees unavailable]` instead of pretending a measured
value exists.

## 8. Presets

A new user picks one line (`preset = "balanced"`) or runs `prism setup` and
answers a few questions. Presets are pure Tier 0 bundles — no Tier 1
formulas, no Tier 2 flags — and are shipped as tiny toml snippets, not code.
Explicit keys in the same `prism.toml` override the preset values.

### 8.1 `conservative`

```toml
schema_version = 1
preset = "conservative"

[risk]
max_position_size_pct = 0.025
max_open_positions = 3
max_pool_exposure_pct = 0.25
max_daily_drawdown_pct = 5
stop_loss_pct = 0.15
min_pool_tvl_usd = 100000
capital_policy_enabled = true
capital_per_position_pct = 0.025
capital_deployed_pct = 0.25
rebalance_direction = "up"
position_risk_poll_ms = 30000

[trading]
paper = true
min_ticket_usd = 10

[lanes]
market_scan = true
ladder = false
runner = false
launch = false
hot_window = false
fallen_angel = false

[kill_switches]
pool_loss_breaker = true
max_consecutive_failures = 3

[data]
dexscreener = true
geckoterminal = true

[rpc]
provider = "keyless"
```

### 8.2 `balanced`

```toml
schema_version = 1
preset = "balanced"

[risk]
max_position_size_pct = 0.05
max_open_positions = 5
max_pool_exposure_pct = 0.25
max_daily_drawdown_pct = 8
stop_loss_pct = 0.15
min_pool_tvl_usd = 50000
capital_policy_enabled = true
capital_per_position_pct = 0.05
capital_deployed_pct = 0.25
rebalance_direction = "up"
position_risk_poll_ms = 30000

[trading]
paper = true
min_ticket_usd = 10

[lanes]
market_scan = true
ladder = false
runner = false
launch = false
hot_window = false
fallen_angel = false

[kill_switches]
pool_loss_breaker = true
max_consecutive_failures = 3

[data]
dexscreener = true
geckoterminal = true

[rpc]
provider = "keyless"
```

### 8.3 `research`

**Paper only.** The schema refuses `trading.paper = false` for this preset
(and any pack built on it) until a lane passes live calibration.

```toml
schema_version = 1
preset = "research"

[risk]
max_position_size_pct = 0.01
max_open_positions = 5
max_pool_exposure_pct = 0.2
max_daily_drawdown_pct = 5
stop_loss_pct = 0.15
min_pool_tvl_usd = 50000
capital_policy_enabled = true
capital_per_position_pct = 0.01
capital_deployed_pct = 0.2
rebalance_direction = "up"
position_risk_poll_ms = 30000

[trading]
paper = true
min_ticket_usd = 10

[lanes]
market_scan = true
ladder = true
runner = true
launch = true
hot_window = true
fallen_angel = true

[kill_switches]
pool_loss_breaker = true
max_consecutive_failures = 3

[data]
dexscreener = true
geckoterminal = true

[rpc]
provider = "keyless"
```

## 9. Config-pack interchange format (marketplace foundation)

Parent: github issue #500 "Creator & Copy-LP Marketplace" (held — roadmap
only). This section defines how the layered config extends the **existing**
pack foundation so a future marketplace does not need a re-cut. There is
**no network call, no upload, no marketplace code** in scope.

The existing implementation already ships in `engine/config-pack.ts` (signed
strategy config packs, schema `ConfigPackV1`; CLI path in
`cli/copy-feed.ts`):

- Envelope fields: `packId`, `version`, `title`, `description`,
  `creatorHandle`, `creatorPubkeyPem`, `minEngineVersion`, `createdAt`,
  `changelog`, `profileToml`, `sha256`, `signature`.
- Ed25519 signature over `prism-config-pack-v1:` + the SHA-256 of the
  canonical (key-sorted) unsigned content; `buildConfigPack`,
  `verifyConfigPack`, `preparePackInstallToml`, `diffConfigPack`.
- Strict allowlist/safety already enforced: `FORBIDDEN_PROFILE_KEY_RULES`
  rejects `WALLET_*`, `HELIUS_*`, `AGENT_*`, `PRISM_*`, RPC/API/credential
  keys, `SQLITE_DB_PATH`, `*_URL`/`*_PATH`/`*_FILE` infrastructure, update
  authority and live-trading switches; `sanitizeProfileToml` also rejects
  secret-shaped values and local paths; `PAPER_TRADING = true` is forced and
  `AUTONOMOUS_TOKEN_MODE` may only be `off`/`shadow` (paper-only).

The layered model **builds on that module**; it does not replace it:

1. **Tier 0 body** — the pack's `profileToml` accepts the same nested Tier 0
   schema as `prism.toml` (§2), which the shared Tier 0 parser expands to
   ENV-style keys before it reaches the existing `sanitizeProfileToml`.
2. **Explicit Tier 1 overrides** — optional `[overrides]` whose keys are the
   Tier 1 allowlist (§5.2); everything else still goes through the existing
   allowlist/secret/paper checks.
3. **Manifest extension** — the existing envelope gains a campaign window
   and a compatibility range (kept as a schema-version bump; v1 sits in
   place): `measured_from`/`measured_to` (ISO dates the creator evaluated
   over) and `prism_compat` (semver range; v1's single `minEngineVersion`
   remains valid and is treated as `>=minEngineVersion`).

### 9.1 What a pack is

A **pack** is a single self-describing, diffable file: the existing signed
`ConfigPackV1` envelope (JSON or TOML serialisation of the same fields),
with the pack schema advanced to version 2 so `profileToml` may carry the
nested Tier 0 body plus `[overrides]`. A canonical JSON form with sorted
keys and fixed number formatting is used for hashing and comparison, as in
the existing `sha256`/signature contract.

```toml
# Layered extension of the existing ConfigPackV1 envelope (schema 2).
[pack]
schema_version = 2                 # 1 = existing flat profileToml; 2 = layered body
pack_id = "steady-usdc-sol-paper"
version = "1.2.0"                  # semver
title = "Steady USDC/SOL paper"
creator_handle = "@some-top-user"  # v1 creatorHandle; pubkey + signature unchanged
min_engine_version = "0.21.0"      # existing field stays valid
prism_compat = ">=0.21 <0.30"      # added range check for the marketplace
created_at = "2026-12-01"
measured_from = "2026-11-01"       # the campaign window the creator evaluated it over
measured_to = "2026-12-01"
description = "Moderate sizing, market scan, pooled TVL floor."
changelog = "Tightened TVL floor."

[config]                           # identical schema to prism.toml Tier 0
preset = "balanced"
[config.risk]
max_position_size_pct = 0.04
max_open_positions = 4
max_pool_exposure_pct = 0.25
max_daily_drawdown_pct = 5
stop_loss_pct = 0.15
min_pool_tvl_usd = 75000
[config.trading]
paper = true
min_ticket_usd = 10
[config.lanes]
market_scan = true
ladder = false
runner = false
launch = false
hot_window = false
fallen_angel = false
[config.kill_switches]
pool_loss_breaker = true
max_consecutive_failures = 3
[config.data]
dexscreener = true
geckoterminal = true
[config.rpc]
provider = "keyless"

[overrides]                        # optional, allowlisted Tier 1 keys only
MIN_FEE_IL_RATIO = 1.35
OOR_COOLDOWN_MS = 900000
```

### 9.2 Validation on import (strict)

An importer accepts a pack only if **all** rules pass; any failure rejects
the whole pack with a named reason (no partial apply):

1. `pack.schema_version` is a known integer and matches the running
   importer; `name`, `author`, `version`, `description`, `prism_compat`,
   `measured_from`, `measured_to` are present with the right types;
   `version` is valid semver; `measured_from <= measured_to`.
2. `prism_compat` intersects the running Prism version (semver range check).
   A pack from a future schema is rejected, not coerced.
3. `[config]` uses the **exact** Tier 0 schema from §2: unknown keys, wrong
   types, wrong nesting, out-of-range numbers, unknown presets, and
   secret-shaped values are rejected. Expansion maps the nested body to ENV
   keys, then the existing `sanitizeProfileToml` in `engine/config-pack.ts`
   re-checks it (fail-closed, never silently stripped).
4. `[overrides]` keys are drawn only from the **Tier 1 allowlist** (the 52
   names in §5.2). Tier 2 research flags, env-only keys, `*_URL` endpoints,
   any `*_KEY`/`*_SECRET`/`*_PRIVATE_KEY`, and unknown names are rejected —
   the existing `FORBIDDEN_PROFILE_KEY_RULES`, `isSecretConfigKey`,
   `isUrlConfigKey`, `configValueContainsSecret`, and
   `looksLikePathOrEnvReference` checks are the implementation of this rule,
   extended only with the Tier 1 allowlist filter. `PAPER_TRADING` stays
   forced true and `AUTONOMOUS_TOKEN_MODE` stays `off`/`shadow`
   (`paper_only_violation`), unchanged from today.
   Every override value is range-checked against the same shared limit
   registry the loader uses — including the audit's fixed ranges (slippage
   ≤50 bps, price impact ≤100 bps, launch scan top-k ≤30), so a range lie
   cannot reappear through this path.
5. **Safety floors are hard**: a pack can only make the risk envelope
   **tighter**, never looser than the local operator envelope or the
   built-in floors:

   | Tier 0 key | pack may tighten | pack may not cross |
   | --- | --- | --- |
   | `max_position_size_pct` | down | never above the local `prism.toml` value or the 0.05 absolute default cap |
   | `max_open_positions` | down | never above the local value |
   | `max_pool_exposure_pct` | down | never above the local value or 0.4 |
   | `max_daily_drawdown_pct` | down | never above the local value |
   | `min_ticket_usd` | up | never below $10 (`ENTRY_SIZE_FLOOR_USD`) |
   | `stop_loss_pct` | down (tighter stop) | never above the local value |
   | `min_pool_tvl_usd` | up | never below the local value |
   | `trading.paper` | stays `true` | a pack can never flip paper to live |
   | `kill_switches.*` | can enable | a pack can never disable a locally enabled kill switch |
   | lanes | can disable | enabling a lane requires an explicit operator confirmation at import |

   The floors are data (a small table beside the schema), so they are
   visible and testable, and a future import UI can show exactly what a pack
   would tighten before installing.
6. Tier 1 overrides must also respect their static safety minimums (e.g. a
   pack cannot set `MIN_FEE_IL_RATIO` below 1.0 or `MAX_POSITIONS_PER_POOL`
   above 2), defined in the same registry.

Import is a local file operation with a **dry-run diff first** (what would
change, from which source), then an explicit install that writes the pack
under a hash-named file in the profile dir and records its manifest. Removal
reverts to the previous layers.

### 9.3 Provenance, show, and revocation

- A `pack` is a first-class provenance source in §7. Every effective value
  keeps: `{ source: "pack", pack: { name, author, version, sha256 } }` or the
  underlying layer (`toml`, `env`, `derived`, `default`).
- `prism config show` prints the active pack (name, author, version, sha256)
  in the header and marks each row it supplies as `(from pack)`. `--json`
  includes the pack identity and the pack file hash.
- Revocation is local deletion of the pack file; the next start (or reload)
  falls back to the layers below. No network revoke exists in this scope.

### 9.4 Performance claims are not configuration

A pack is **configuration, not evidence**. The manifest carries no PnL,
APR, return, or drawdown numbers. Where a future marketplace verifies
performance, it attaches a separate, externally verified **measurement
record** keyed by `(pack name, version, sha256)` plus the ledger window and
the creator's attestation; the pack file only names an optional
`source_ref`. That separation is the hook: a marketplace UI can show
"measured over 2026-11-01..2026-12-01 on this pack hash" without letting a
creator self-report returns inside config. No marketplace code is built now.

### 9.5 Export path (secrets never leave)

Any running config can be exported as a pack (future command; no network).
The export **must use the same validator as the existing pack engine** —
the allowlist and secret-value checks in `engine/config-pack.ts`, not a
second list:

- Build the export through `buildConfigPack` (or pass the candidate TOML
  through `sanitizeProfileToml`/`verifyConfigPack`) so the installed
  `FORBIDDEN_PROFILE_KEY_RULES` decide what is allowed: `WALLET_*`,
  `HELIUS_*`, `AGENT_*`, `PRISM_*`, RPC/API/credential keys,
  `SQLITE_DB_PATH`, path/URL/host/port infrastructure, update authority and
  live-trading switches are rejected fail-closed. `configValueContainsSecret`
  and `looksLikePathOrEnvReference` reject secret-shaped values and local
  paths/`~`/`$` references. A rejected key aborts the export with the
  `ConfigPackError` code — the exporter never silently strips.
- Collect the **effective Tier 0** values (including preset-derived ones,
  materialised so the pack is self-contained), plus any **explicit Tier 1
  overrides** the operator set in `prism.toml`/`config.toml` (not derived
  values — derived values are regenerated by the importer). The
  `PAPER_TRADING = true` / `AUTONOMOUS_TOKEN_MODE` paper-only contract is
  re-applied at export (`preparePackInstallToml` already forces paper at
  install).
- Write deterministic TOML (sorted keys, canonical numbers), stamp
  `pack.version`, `prism_compat`, `measured_from`/`measured_to`, and sign
  with the existing `prism-config-pack-v1:` Ed25519 flow (content hash +
  signature).
- The export is refused for Tier 2 research flags unless the exporter
  explicitly includes them as `[overrides]` — and they are rejected on
  import unless the importer is the same Prism version and the registry
  allows the key (default: no Tier 2 keys in packs).

### 9.6 Foundation pieces to build now (in the staged PRs)

Only the following are needed to make packs possible later; none is
marketplace code, and none rewrites `engine/config-pack.ts`:

- **PR 1 (schema)**: the Tier 0 schema and shared limit registry as a
  single data module shared by `prism.toml` and (later) packs; include the
  range fixes from §10.
- **PR 1/3 (provenance)**: provenance labels include `pack` from the start
  so the show contract does not change shape later.
- **PR 2 (presets)**: preset expansion returns a plain map, which a pack
  `[config]` section can reuse verbatim.
- **PR 3 (serialise)**: a deterministic canonical serializer for the Tier 0
  map (used by the export path and by pack hashing).
- **PR 6 (registry)**: the Tier 2 registry's owner/expiry/paper-only fields,
  which the pack importer reads to reject research flags.
- **PR 7 (pack extension)**: extend the existing `ConfigPackV1` code path
  (not a new engine) with schema 2's nested Tier 0 body, Tier 1 override
  allowlist, `measured_from`/`measured_to`, `prism_compat`, and the
  export-through-`buildConfigPack` path.
- **Later (held, #500)**: marketplace UI, search, install/upload, verified
  measurement records. Not this spec.

## 10. The audit's contradictions: layered verdict

The audit reported five flagged keys; three behave as contradictions in
practice. Each verdict below says whether the layered model fixes it or a
separate gate-semantics PR is still required.

### 10.1 `LADDER_ENABLED` inert at `MAX_POSITIONS_PER_POOL=1`

- **Layer fix (surface)**: yes. `lanes.ladder = true` makes Tier 1 T1-7
  derive `MAX_POSITIONS_PER_POOL = 2`; the contradictory pair is no longer
  a pair a user can get wrong. `lane` off → slots 1.
- **Still needs a gate-semantics PR**: the two capacity checks
  (`engine/cycle/live-decision-risk.ts` and `engine/paper-ledger.ts`) fall
  back to 2 when the field is absent while the loader defaults to 1. That
  divergence must be removed (one source of truth), and an explicit operator
  `MAX_POSITIONS_PER_POOL = 1` with `lanes.ladder = true` must warn at
  config load (or be rejected) instead of silently making the ladder inert.
  This PR is small, owned by the lane owner, and is required even after the
  layered surface exists.
- **Status (2026-12-28)**: resolved. Both gate owners now read
  `effectiveMaxPositionsPerPool(configured, ladderEnabled)` from
  `engine/config/derived-policy.ts` — an explicit value wins, otherwise the
  T1-7 fallback applies (2 with the ladder on, the loader's 1-slot default
  with it off), so the literal `?? 2` divergence is gone. An explicit
  `MAX_POSITIONS_PER_POOL = 1` with `LADDER_ENABLED=true` stays at 1 and logs
  a config warning naming the inert ladder instead of silently dropping the
  tight+wide split. Profiles with no `prism.toml` and no env override remain
  byte-identical.

### 10.2 `LAUNCH_SCAN_TOP_K` allows 200 but wash evidence caps at 30

- **Layer fix**: no. Layering hides the knob in Tier 2 and sets the
  declared range to `1..30` in the shared limit registry (the same registry
  the pack importer uses), but the code-level truncation
  `Math.min(config.launchScanTopK ?? 30, 30)` lives in
  `engine/cycle/pool-state-hydration.ts` and is a gate-behaviour question.
- **Separate gate-semantics PR**: either widen the wash-evidence window so
  the knob's higher values mean something (with measured evidence that
  wider is better) or commit to the cap and remove the upper range entirely.
  Recommendation: clamp the declared range to 30 now; revisit only with a
  measured A/B.
- **Status (2026-12-28)**: resolved — the loader now declares and clamps
  `LAUNCH_SCAN_TOP_K` at the shared `LAUNCH_SCAN_TOP_K_MAX` (30) in
  `engine/config/sections/market-scan.ts`, matching `engine/config/limits.ts`,
  the wash-evidence cap in `pool-state-hydration.ts`, and the shared limit
  registry. Values above 30 clamp to 30 at load instead of passing 200 through.

### 10.3 `MIN_YIELD_EXIT_AGE_MS` shadowed by `MIN_REBALANCE_INTERVAL_MS`

- **Layer fix (partly)**: both keys move under Tier 1 and share one
  break-even-hold identity (T1-3 and T1-5). The operator no longer sees two
  static time gates with different defaults (12h vs 24h) that can shadow
  each other; both derive from the position's realized fee rate with their
  own static fallback floors. Default profiles no longer pin either key.
- **Still needs a gate-semantics PR**: which gate owns which interval and
  what ordering applies when a position is both mature enough to exit
  economically and younger than the rebalance dwell. The exit is capital
  protection and must never be blocked by a rebalance interval; the current
  code paths must be pinned with an invariant test before the derived values
  are enabled by default (PR 4c in §11).
- **Status (2026-12-28)**: the ordering invariant test landed
  (`bench/yield-exit-maturity.test.ts`: a mature fee/IL EXIT fires with
  `MIN_REBALANCE_INTERVAL_MS` unmet, plus the shared break-even identity pin
  in `bench/hold-policy.test.ts`). Exit gates run before the phase-2
  rebalance gates; the rebalance dwell never gates an exit.

### Other audit flags, for completeness

| key | audit bucket | placement |
| --- | --- | --- |
| `MAX_SWAP_SLIPPAGE_BPS` | DEGENERATE | Tier 2; declared range fixed to 0–50 in the shared registry (audit PR already clamps; registry mirrors it) |
| `MAX_SWAP_PRICE_IMPACT_BPS` | DEGENERATE | Tier 2; declared range fixed to 0–100 |
| `MAX_POSITIONS_PER_POOL` | DEGENERATE | Tier 1 (T1-7); see §10.1 |
| `LADDER_ENABLED` | DEGENERATE | Tier 0 `lanes.ladder`; see §10.1 |
| `LAUNCH_SCAN_TOP_K` | DEGENERATE | Tier 1 (T1-9) + gate PR; see §10.2 |
| `GOPLUS_TOKEN_RISK_CACHE_TTL_MIN` | DERIVABLE | Tier 2; already follows `JUPITER_TOKEN_RISK_CACHE_TTL_MIN` (shipped #822), no operator key |

## 11. Staged delivery plan

Each PR is independently revertable. No PR changes gate semantics except
the explicitly labelled gate-semantics PRs, which are owned by the lane
owners.

Status as verified against `origin/main` on 2026-12-28: phases 1–3 shipped
earlier than this table assumed, and several Tier 1 formulas already exist
under the AX-CAP/AX-DERIVE/hold-policy work. Remaining ladder items are the
table's "Still open" entries.

| PR | Scope | Status (2026-12-28) | Files / surfaces | Risk | What could break an existing user |
| --- | --- | --- | --- | --- | --- |
| **1. Schema + loader** | Tier 0 schema module, shared limit registry (with §10 range fixes), `prism.toml` parse/validate/expand (no preset content beyond balanced defaults), inject layer before `.env`, warnings, hot-reload layer, provenance label `toml`; profile config+data dir pairing rule in `engine/paths.ts` (§6.7) with no silent data move | **Shipped** (#907, #926) | new schema module; `engine/load-env.ts`; `engine/config/hot-reload.ts`; `engine/config-toml.ts` peer helpers; `engine/paths.ts`; tests | **Low** — no `prism.toml` means byte-identical AppConfig; tests assert that; data-dir pairing only activates for new/unpaired profile dirs and never moves an existing ledger | none for existing users; a hand-written invalid `prism.toml` gets rejected (expected); a legacy unpaired profile only gets a `prism doctor` warning |
| **2. Presets + setup** | three presets (conservative/balanced/research), preset expansion, `prism setup` writes `prism.toml`, `--preset` flag, merge/backup | **Shipped** (#907, #965, #1033) | `cli/setup.ts`; preset data; profile tests | **Medium** — setup writes a new file that outranks env for mapped keys | re-running setup creates `prism.toml` that wins over an existing env pin for a Tier 0 key; mitigated by merge-only, dry-run on non-interactive, and the `shadowed` warning in `prism config show`/`prism doctor` |
| **3. Show + doctor + migrate** | `prism config show` provenance (`toml`, `preset`, `derived`, `pack`), derivation inputs, header with preset and `prism.toml` path; `prism config migrate` v2→v3 (non-breaking, dry-run first); canonical Tier 0 serializer | **Shipped** (#907, #1033) | `cli/lib/config-show.ts`, `cli/lib/config-layers.ts`, `cli/lib/config-migrate.ts`, `engine/config/version-status.ts` | **Medium** — show output text changes; JSON is additive | scripts parsing human `config show` text need the new columns; the header keeps the old lines and adds one. Migration untouched unless run |
| **4a. Derive T1-1/T1-2 (sizing, min ticket)** | compute ticket/min-ticket from equity + Tier 0 when unset; audit row on clamp; keep static fallback | **Shipped** — T1-1 sizing lands via AX-CAP `capital-policy.ts` / `dynamicMaxEntrySizeUsd` and the min-ticket formula via `belowEffectiveMinTicket`; T1-2's derived `MIN_ENTRY_SIZE_PCT = 0.001` default now lands in `engine/config/derived-policy.ts` (`deriveMinEntrySizePct`) and activates only when Tier 0 `prism.toml` presence is active, explicit overrides win and the legacy loader default stays 0; `config show` reports T1-2 provenance | risk/sizing path, pure helper + tests | **High (behaviour)** — changes ticket sizes on profiles that relied on constants | any user who did not pin sizing in `config.toml`/env gets the derived value only when `prism.toml` exists (Tier 0 active); gated behind Tier 0 presence and measured on paper first |
| **4b. Derive T1-3/T1-5 (maturity, rebalance dwell)** | promote break-even hold to the default maturity/dwell path; shared identity; invariant tests for exit-vs-rebalance ordering (part of §10.3 gate check) | **Shipped** via `engine/hold-policy.ts` + AX-DERIVE `derived-money-audit.ts`; the §10.3 ordering invariant test remains open under PR 6 | `engine/hold-policy.ts`, rebalance/exit paths, tests | **High (behaviour)** — exit timing changes | live boxes with a static `MIN_YIELD_EXIT_AGE_MS` pin keep it (explicit override wins); only unpinned configs derive |
| **4c. Derive T1-4/T1-6 (cooldowns, thresholds)** | fee-density cooldown and round-trip-cost thresholds as default formulas; modeled fees still excluded; fallback constants unchanged | **Partial** — T1-4 fee-density cooldowns shipped (`engine/cooldown.ts`); **still open:** T1-6 round-trip-cost thresholds | cooldown + fee gates, tests | **High (behaviour)** — re-entry and threshold behaviour changes | explicit `config.toml` pins win; paper calibration before default-on |
| **4d. Derive T1-7/T1-8/T1-9/T1-10 (topology, TVL floors, pacing)** | per-lane TVL floor inheritance, top-K/page-size, RPC pacing; plus the ladder capacity warning from §10.1 | **Partial** — T1-7 landed (`engine/config/derived-policy.ts` + `applyTier1DerivedDefaults`, `config show` derived provenance); the §10.1 ladder capacity warning landed (explicit one-slot cap with `LADDER_ENABLED` logs a config warning); T1-10 pacing already derives from `RPC_REQUESTS_PER_DAY` (`RPC_MIN_INTERVAL_MS` in `engine/config/sections/core-rpc.ts`); **still open:** T1-8 per-lane TVL floor inheritance, T1-9 top-K/page-size/cycle-budget derivation | scan-set/market gate/RPC config helpers | **Medium** — scan depth and floor changes | explicit lane keys in `config.toml` win; derived only when unset |
| **5. Hide Tier 2 + research registry** | separate research doc for Tier 2 flags; registry metadata (owner, expiry, paper-only); docs-audit rule; remove Tier 2 from the main reference table (keep a pointer) | **Still open — deferred to the next slice**: the §10.1 fallback PR left PR 5 out so the gate-semantics fix stays a small revertable commit; no Tier 2 research doc or owner/expiry/paper-only registry in `docs/research/` yet (`docs/research` only has money-path triage/resweep notes) | docs only + a docs-audit check | **Low** | users reading docs find the research table one link away; no runtime change |
| **6. Gate-semantics fixes** | ladder slot requirement/fallback unification (§10.1); launch top-k range/cap decision (§10.2); exit-vs-rebalance ordering test (§10.3); swap range declarations already shipped | **Shipped** — §10.1: both gate owners share `effectiveMaxPositionsPerPool` (no literal `?? 2`) and an explicit one-slot cap with `LADDER_ENABLED` warns at config load. §10.2: `LAUNCH_SCAN_TOP_K` loader clamps to the shared `LAUNCH_SCAN_TOP_K_MAX = 30` (same constant the wash-evidence cap and limit registry use). §10.3: ordering invariant test landed (`bench/yield-exit-maturity.test.ts` + `bench/hold-policy.test.ts`). | engine gate files + tests, lane-owner approved | **Medium/High** | each is a tiny behaviour change; ship one commit per contradiction, each reverting cleanly |
| **7. Pack format (foundation only, after PR 1/3/5)** | extend existing `engine/config-pack.ts` (`ConfigPackV1`, Ed25519, allowlist/paper-only) with schema 2's nested Tier 0 body + Tier 1 override allowlist + measured window/compat range; local import/export using the same validator; `pack` provenance, no network | **Still open** — `engine/config-pack.ts` is still `CONFIG_PACK_SCHEMA_VERSION = 1` with a flat `profileToml` and no `[overrides]` / `measured_from` / `prism_compat` | `engine/config-pack.ts` extension, CLI config pack path, tests | **Low** (unused without a pack file) | none until a user imports a pack; held parent #500, marketplace itself not built |

Notes on sequencing: PR 1 is the only prerequisite for packs; PR 4a-4d
must each be measured on paper and kept behind "no explicit override" so a
revert is one commit. PR 6 is intentionally separate from the layering work
— layering removes the confusing surface, but it does not change what the
gates do.

**Phase 2 unit fixes (landed separately):** the §2.2 unit normalization
above (`VOLATILITY_EXIT_PRICE_BPS` price-bps kernel + wall-clock `*_MS`
cycle windows with derived cycles/provenance) supersedes the raw-bin
`VOLATILITY_EXIT_STDDEV` default and the cadence-coupled `*_CYCLES` default
semantics while keeping every explicit legacy override intact.

**Phase 3 venue consolidation + preset promotion (landed separately):** the
42 duplicated venue paper-book keys are parsed through one shared registry
(`engine/config/sections/venue-paper-shared.ts`) and can be set through
structured `[venues.raydium]`, `[venues.orca]`, `[venues.dlmm_pro]` tables
with env-first precedence; the three built-in presets promote
`capital_policy_enabled = true`, `capital_per_position_pct` /
`capital_deployed_pct` matched to the risk envelope, `rebalance_direction =
"up"`, and `position_risk_poll_ms = 30000` (raw env defaults unchanged), and
the default `STABLECOIN_MINTS` allowlist adds Circle `EURC`.

## 12. Out of scope / open decisions

- No loader, gate, or marketplace code in this PR.
- The `research` preset's Tier 2 lanes stay off unless a user explicitly
  enables them; the preset only turns on the lane switches listed in §8.3.
- `prism.toml` schema versioning starts at 1; the next change to the
  Tier 0 shape bumps it and gets a migration step in the existing config
  version chain.
- Owners and expiry dates quoted in §4.2 are defaults for the registry
  landing PR; the lane owners confirm them when they sign the research doc.

## Appendix — complete Tier 2 key list (440)

Generated from `docs/config-audit.md` (KEEP keys minus the Tier 0 and
Tier 1 lists in §5). Grouping is for navigation only.

### Harness, alerts and ops (10)

`AGENT_HTTP_PORT`, `AGENT_INSTANCE_ID`, `AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT`,
`AGENT_PROPOSAL_MAX_QUEUE_SIZE`, `AGENT_PROPOSAL_MIN_CONFIDENCE`, `AGENT_PROPOSAL_MODE`,
`AGENT_PROPOSAL_STALE_MS`, `ALERTS_ENABLED`, `ALERT_COOLDOWN_MINUTES`, `ALERT_FEE_MILESTONE_USD`

### Execution, risk and safety (64)

`ALLOW_TRANSFER_FEE_TOKENS`, `AUTO_SWAP_ENTRY`, `CONFIDENCE_THRESHOLD`, `CONFIG_HOT_RELOAD_ENABLED`,
`DEPLOYER_BLACKLIST_PATH`, `DYNAMIC_PRIORITY_FEE_ENABLED`, `ENTRY_MOMENTUM_CONF_BOOST`,
`ENTRY_MOMENTUM_REFERENCE_BINS`, `ENTRY_MOMENTUM_SCORE_WEIGHT`, `ENTRY_RANGE_HALF_WIDTH_BINS`,
`ENTRY_STRATEGY_TYPE`, `ENTRY_VOLUME_AUTH_MIN`, `EXIT_IMPACT_ENABLED`, `EXIT_IMPACT_MAX_PCT`,
`EXIT_IMPACT_NORMAL_LANE_ENABLED`, `EXIT_PRIORITY_FEE_MICRO_LAMPORTS`, `FREEZE_SMART_SCREENING`,
`IL_DOMINANCE_EXIT_FACTOR`, `IL_DOMINANCE_MIN_USD`, `IL_PROTECTION_ENABLED`, `JITO_DONTFRONT_ENABLED`,
`MAX_POSITION_AGE_MS`, `MAX_POSITION_LOSS_PCT`, `MAX_PRIORITY_FEE_LAMPORTS`, `MAX_REBALANCE_RANGE_BINS`,
`MIN_BIN_UTILIZATION`, `MIN_REBALANCE_NET_BENEFIT_USD`, `OOR_GRACE_PERIOD_CYCLES`,
`OOR_GRACE_PERIOD_MS`, `OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD`,
`OOR_RECOVERY_HOLD_THRESHOLD`, `OOR_RECOVERY_LOOKBACK_CYCLES`, `OOR_RECOVERY_LOOKBACK_MS`,
`POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES`, `POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS`,
`POOL_PNL_KILL_SWITCH_THRESHOLD_USD`, `POSITION_STALE_EXIT_MS`, `POSITION_STALE_READ_MS`,
`PRIORITY_FEE_MICRO_LAMPORTS`, `REALIZED_PNL_HALT_ENABLED`, `REALIZED_PNL_HALT_SOL_THRESHOLD`,
`REALIZED_PNL_HALT_THRESHOLD_USD`, `REALIZED_PNL_HALT_WINDOW`, `RPC_ENDPOINT_BUDGETS`, `RPC_POOL_STRATEGY`,
`RPC_REQUESTS_PER_DAY`, `RUG_EXIT_LOSS_PCT`, `SCAN_INTERVAL_MS`, `SOL_DAILY_DRAWDOWN_ENABLED`,
`SOL_DAILY_DRAWDOWN_TELEMETRY_ENABLED`, `SOL_GAS_RESERVE_LAMPORTS`, `SOL_MIN_ENTRY_LAMPORTS`, `SOL_PRICE_USD`,
`SOL_WRAP_BUFFER_LAMPORTS`, `STABLECOIN_MINTS`, `TOKEN_BLACKLIST_PATH`, `TVL_DROP_EXIT_PCT`,
`TX_HISTORY_INTERVAL_MS`, `TX_HISTORY_LOOKBACK_DAYS`, `TX_HISTORY_MAX_SIGS_PER_SWEEP`,
`TX_HISTORY_RECONCILE_ENABLED`, `TX_HISTORY_RPC_FALLBACK_URL`, `TX_HISTORY_RPC_MIN_INTERVAL_MS`,
`TX_HISTORY_RPC_URL`, `TX_LANDING_REBROADCAST_ENABLED`, `VOLUME_AUTH_THRESHOLD`

### Integrations, data providers and storage (102)

`ATA_RENT_RECLAIM_ENABLED`, `AUDIT_RETENTION_DAYS`, `BLIZZ_API_KEY`, `BLIZZ_API_URL`,
`BLIZZ_WALLET_ASSESS_ENABLED`, `BLIZZ_WALLET_ASSESS_PERIOD_DAYS`, `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_API_TOKEN`, `COINGECKO_API_KEY`, `DEFILLAMA_COINS_API_URL`, `DEFILLAMA_ENABLED`,
`DEXSCREENER_API_URL`, `DEXSCREENER_TOKEN_API_URL`, `DLMM_PRO_API_URL`, `DLMM_PRO_PAPER_ENABLED`,
`DLMM_PRO_PAPER_ENTRY_SIZE_USD`, `DLMM_PRO_PAPER_HOLD_HORIZON_HOURS`, `DLMM_PRO_PAPER_MAX_HOLD_HOURS`,
`DLMM_PRO_PAPER_MAX_OPEN_POSITIONS`, `DLMM_PRO_PAPER_MIN_FEE_APR_PCT`, `DLMM_PRO_PAPER_MIN_POOL_AGE_HOURS`,
`DLMM_PRO_PAPER_MIN_TVL_USD`, `DLMM_PRO_PAPER_POOLS`, `DLMM_PRO_PAPER_PORTFOLIO_USD`,
`DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT`, `DLMM_PRO_PAPER_REFRESH_INTERVAL_MS`, `DLMM_PRO_PAPER_STOP_LOSS_PCT`,
`DLMM_PRO_PAPER_TAKE_PROFIT_PCT`, `DLMM_PRO_PAPER_TOP_K`, `GECKO_TERMINAL_API_URL`, `GEMINI_API_KEY`,
`HELIUS_API_KEY`, `HELIUS_DAS_DISABLED`, `JUPITER_API_KEY`, `JUPITER_SWAP_V2_BASE_URL`,
`JUPITER_SWAP_V2_MAX_PRIORITY_FEE_LAMPORTS`, `JUPITER_SWAP_V2_MODE`, `JUPITER_TOKEN_RISK_CACHE_TTL_MIN`,
`JUPITER_TOKEN_RISK_ENABLED`, `METEORA_DATA_API_URL`, `METEORA_POOLS_URL`, `OPENCODE_API_KEY`,
`OPENCODE_ORG_ID`, `ORCA_API_URL`, `ORCA_PAPER_ENABLED`, `ORCA_PAPER_ENTRY_SIZE_USD`,
`ORCA_PAPER_MAX_HOLD_HOURS`, `ORCA_PAPER_MAX_OPEN_POSITIONS`, `ORCA_PAPER_MIN_FEE_APR_PCT`,
`ORCA_PAPER_MIN_POOL_AGE_HOURS`, `ORCA_PAPER_MIN_TVL_USD`, `ORCA_PAPER_POOLS`, `ORCA_PAPER_PORTFOLIO_USD`,
`ORCA_PAPER_RANGE_HALF_WIDTH_PCT`, `ORCA_PAPER_REFRESH_INTERVAL_MS`, `ORCA_PAPER_STOP_LOSS_PCT`,
`ORCA_PAPER_TAKE_PROFIT_PCT`, `ORCA_PAPER_TOP_K`, `PRISM_API_URL`, `PRISM_CREDENTIALS_FILE`,
`PRISM_FEEDBACK_OPT_OUT`, `PRISM_VEC0_PATH`, `PRISM_WIRE_METER`, `RAYDIUM_API_URL`, `RAYDIUM_LIVE_ENABLED`,
`RAYDIUM_PAPER_ENABLED`, `RAYDIUM_PAPER_ENTRY_SIZE_USD`, `RAYDIUM_PAPER_MAX_HOLD_HOURS`,
`RAYDIUM_PAPER_MAX_OPEN_POSITIONS`, `RAYDIUM_PAPER_MIN_FEE_APR_PCT`, `RAYDIUM_PAPER_MIN_POOL_AGE_HOURS`,
`RAYDIUM_PAPER_MIN_TVL_USD`, `RAYDIUM_PAPER_PORTFOLIO_USD`, `RAYDIUM_PAPER_RANGE_HALF_WIDTH_PCT`,
`RAYDIUM_PAPER_REFRESH_INTERVAL_MS`, `RAYDIUM_PAPER_STOP_LOSS_PCT`, `RAYDIUM_PAPER_TAKE_PROFIT_PCT`,
`RAYDIUM_PAPER_TOP_K`, `RAYDIUM_RADAR_ENABLED`, `RAYDIUM_RADAR_REFRESH_INTERVAL_MS`, `RAYDIUM_RADAR_TOP_K`,
`SNAPSHOT_RETENTION_DAYS`, `SOLANA_RPC_FALLBACK_URL`, `SOLANA_RPC_URL`, `SOLANA_SEND_TX_RPC_URL`,
`SQLITE_DB_PATH`, `SYSTEMONE_API_KEY`, `SYSTEMONE_BASE_URL`, `SYSTEMONE_CACHE_TTL_MS`,
`SYSTEMONE_DAILY_BUDGET_USD`, `SYSTEMONE_ENABLED`, `SYSTEMONE_MAX_CALLS_PER_HOUR`,
`SYSTEMONE_MAX_CONTEXT_TOKENS`, `SYSTEMONE_MAX_QUESTIONS_PER_CALL`, `SYSTEMONE_MODEL`,
`SYSTEMONE_MODELS_DEV_ENABLED`, `SYSTEMONE_PROVIDER`, `SYSTEMONE_SHARED_CACHE_PATH`,
`SYSTEMONE_STRESS_HALVE_ENABLED`, `SYSTEMONE_STRESS_HALVE_THRESHOLD`, `SYSTEMONE_TIMEOUT_MS`,
`WALLET_PRIVATE_KEY`

### Discovery, market scan and lanes (79)

`AUTONOMOUS_TOKEN_MODE`, `CANDIDATE_MIN_HEALTHY_SCANS`, `CANDIDATE_MIN_OBSERVATION_MS`,
`CANDIDATE_MIN_POOL_AGE_MS`, `CANDIDATE_SCAN_LIMIT`, `ENABLE_POOL_DISCOVERY`,
`FALLEN_ANGEL_INVALIDATION_STOP_PCT`, `FALLEN_ANGEL_MAX_DRAWDOWN_PCT`, `FALLEN_ANGEL_MAX_POSITIONS`,
`FALLEN_ANGEL_MAX_RUGCHECK_SCORE`, `FALLEN_ANGEL_MAX_TOP10_HOLDER_PCT`, `FALLEN_ANGEL_MIN_DRAWDOWN_PCT`,
`FALLEN_ANGEL_MIN_HOLDERS`, `FALLEN_ANGEL_TP_FRACTIONS`, `FALLEN_ANGEL_TP_RUNGS`,
`FALLEN_ANGEL_VOL_BASELINE_MAX`, `FALLEN_ANGEL_VOL_BASELINE_MIN`, `HOT_WINDOW_DAILY_LOSS_HALT_USD`,
`HOT_WINDOW_ENTRY_SIZE_USD`, `HOT_WINDOW_ENTRY_STRATEGY_TYPE`, `HOT_WINDOW_HOLD_MAX_MS`,
`HOT_WINDOW_MAX_OPEN`, `HOT_WINDOW_MAX_POOL_TVL_USD`, `HOT_WINDOW_MAX_SHARE_PCT`,
`HOT_WINDOW_MAX_TRIPS_PER_DAY`, `HOT_WINDOW_MIN_SHARE_PCT`, `HOT_WINDOW_MIN_VOLUME_1M_USD`,
`HOT_WINDOW_MIN_VOLUME_5M_USD`, `HOT_WINDOW_PRINTING_RATIO_1H`, `LAUNCH_ENTRY_STRATEGY_TYPE`,
`LAUNCH_EXIT_DRAWDOWN_PCT`, `LAUNCH_MAX_OPEN_POSITIONS`, `LAUNCH_POSITION_MAX_SIZE_PCT`,
`LAUNCH_POSITION_MAX_SIZE_USD`, `LAUNCH_RUNNER_DIP_PCT`, `LAUNCH_RUNNER_DRAWDOWN_PCT`,
`LAUNCH_RUNNER_HALF_WIDTH_BINS`, `LAUNCH_RUNNER_MODE_ENABLED`, `LAUNCH_RUNNER_SCALE_IN_ENABLED`,
`LAUNCH_RUNNER_SCALE_IN_MAX_STEPS`, `LAUNCH_RUNNER_SCALE_IN_SIZE_PCT`, `LAUNCH_RUNNER_SCALE_IN_STEP_PCT`,
`LAUNCH_SCAN_MAX_AGE_HOURS`, `LAUNCH_SCAN_MAX_BIN_STEP`, `LAUNCH_SCAN_MAX_TURNOVER`,
`LAUNCH_SCAN_MAX_TVL_USD`, `LAUNCH_SCAN_MIN_BASE_FEE_PCT`, `LAUNCH_SCAN_MIN_BIN_STEP`,
`LAUNCH_SCAN_MIN_VOLUME_1H_USD`, `LAUNCH_SCAN_REFRESH_INTERVAL_MS`, `LAUNCH_SCAN_UNIVERSE_SIZE`,
`LAUNCH_STALE_EXIT_MINUTES`, `LAUNCH_TAKE_PROFIT_DENOMINATION`, `LAUNCH_TAKE_PROFIT_PCT`,
`LAUNCH_TIMEBOX_HOURS`, `LAUNCH_VOLUME_DECAY_EXIT_PCT`, `LAUNCH_WASH_FORENSICS_ENABLED`,
`LAUNCH_WINNER_SCALE_IN_ENABLED`, `MARKET_SCAN_EXCLUDE_STABLE_PAIRS`, `MARKET_SCAN_MAX_BIN_STEP`,
`MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS`, `MARKET_SCAN_MAX_POOLS`, `MARKET_SCAN_MAX_POOLS_PER_PAIR`,
`MARKET_SCAN_MAX_TURNOVER`, `MARKET_SCAN_MAX_TVL_USD`, `MARKET_SCAN_MIN_BIN_STEP`,
`MARKET_SCAN_MIN_FEES_24H_USD`, `MARKET_SCAN_MIN_HOLDERS`, `MARKET_SCAN_MIN_POOL_AGE_HOURS`,
`MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD`, `MARKET_SCAN_MIN_TURNOVER`, `MARKET_SCAN_MIN_VOLUME_24H_USD`,
`MARKET_SCAN_REFRESH_INTERVAL_MS`, `MARKET_SCAN_REQUIRE_RENOUNCED_MINT`, `MARKET_SCAN_UNIVERSE_CREATED_AXIS`,
`MARKET_SCAN_UNIVERSE_PAGES`, `MARKET_SCAN_UNIVERSE_SORT`, `MARKET_SCAN_VERIFIED_EXEMPT_MIN_TVL_USD`,
`WATCHLIST_POOLS`

### Fees, paper ledger and settlement (27)

`AUTO_COMPOUND_FEES`, `COMPOUND_GAS_BUFFER_USD`, `DEPEG_ABSOLUTE_USD`, `DEPEG_RELATIVE_PCT`, `DUST_EXIT_USD`,
`EXPECTED_PROFIT_COLD_START_IN_RANGE_PCT`, `EXPECTED_PROFIT_HOLDING_MS`, `FARM_REWARDS_ENABLED`,
`FEE_CAPTURE_CONVERSION_COST_PCT`, `FEE_CAPTURE_HARVEST_COST_USD`, `FEE_CLAIM_INTERVAL_MS`,
`FEE_DEATH_CONFIRM_TICKS`, `FEE_DESTINATION`, `HARVEST_MAX_COST_PCT`, `HARVEST_TX_COST_USD_EST`,
`PAPER_BOOK_RETENTION_DAYS`, `PAPER_EXIT_SHORTFALL_BPS`, `PAPER_MODE_EXIT_LIVE`, `PAPER_PORTFOLIO_USD`,
`PAPER_PRIORITY_FEE_USD`, `PAPER_RENT_LOCK_LAMPORTS`, `PAPER_USE_LIVE_SOL_PRICE`, `PAPER_VALIDATION_ENFORCE`,
`PAPER_VALIDATION_MIN_DAYS`, `SETTLEMENT_DUST_USD`, `SETTLEMENT_MAX_IMPACT_PCT`, `SETTLEMENT_MAX_PENDING_MS`

### Other advanced knobs (41)

`AUTO_UPDATE`, `BACKTEST_TOLERATE_EMPTY_BINS`, `CHURN_MAX_ENTRIES_PER_POOL_PER_DAY`, `COPY_SIGNALS_ENABLED`,
`COPY_SIGNALS_ENDPOINT`, `COPY_SIGNALS_MAX_BOOST`, `COPY_SIGNALS_STALE_MS`, `COPY_SIGNALS_TOKEN`,
`COPY_SIGNALS_V2_FEED_ID`, `COPY_SIGNALS_V2_PUBKEYS`, `DLMM_CACHE_TTL_MS`, `ENABLE_SNAPSHOT_CAPTURE`,
`FORCE_UPDATE_AFTER_DAYS`, `FORCE_UPDATE_ENABLED`, `GITHUB_TOKEN`, `GOPLUS_API_KEY`, `GOPLUS_API_SECRET`,
`GOPLUS_TOKEN_RISK_ENABLED`, `HOLD_BIAS_ENABLED`, `LIQUIDITY_DRAIN_LOOKBACK_SNAPSHOTS`, `LIQUIDITY_DRAIN_PCT`,
`MAX_MARKET_DATA_AGE_MS`, `MAX_OOR_COOLDOWN_EXITS`, `MAX_SOL_DAILY_DRAWDOWN_PCT`, `MIN_RANGE_HALF_WIDTH_PCT`,
`NORMAL_LANE_MAX_OPEN_POSITIONS`, `RECONCILE_ADOPT_EXTERNAL_POSITIONS`, `REGIME_HERDING_CORR_THRESHOLD`,
`REGIME_HERDING_EDGE_THRESHOLD`, `REGIME_HERDING_GATE_ENABLED`, `RUGCHECK_API_URL`, `TAKE_PROFIT_ENABLED`,
`TAKE_PROFIT_PCT`, `UPDATE_CHANNEL`, `UPDATE_CHECK_INTERVAL_MS`, `UPDATE_GITHUB_REPO`,
`VERSION_POLICY_CACHE_MAX_AGE_MS`, `VERSION_POLICY_ENABLED`, `VERSION_POLICY_OVERRIDE`,
`VERSION_POLICY_REQUIRE_SIGNATURE`, `VERSION_POLICY_URL`

### Strategy, exits and research lanes (117)

`BIDASK_FLIP_ENABLED`, `BIDASK_FLIP_GAP_BINS`, `BIDASK_FLIP_HALF_WIDTH_BINS`,
`BIDASK_FLIP_MAX_DRAWDOWN_24H_PCT`, `BIDASK_FLIP_MIN_FEE_DENSITY`, `BIN_CROWDING_ENABLED`,
`BIN_CROWDING_HORIZON_BINS`, `BIN_CROWDING_MAX_CONTESTED_BINS`, `BIN_CROWDING_MIN_WEIGHTED_SHARE`,
`BIN_CROWDING_MIN_WORST_BIN_SHARE`, `BONUS_STAGE_ENABLED`, `BONUS_STAGE_INVALIDATION_STOP_PCT`,
`BONUS_STAGE_MAX_HOLD_MS`, `BONUS_STAGE_SUPPORT_TOLERANCE_PCT`, `COPY_SIGNAL_WALLETS`,
`DYNAMIC_FEE_REGIME_ENABLED`, `EVOLUTION_INTERVAL`, `EVOLUTION_MAX_CHANGE_PCT`, `FEE_BURST_MIN_HISTORY`,
`FEE_BURST_PERCENTILE`, `FEE_DECAY_EXIT_ENABLED`, `FEE_DECAY_EXIT_MIN_AGE_MS`, `FEE_STARVATION_AGE_MS`,
`FEE_STARVATION_MIN_FEES_USD`, `FLASH_BASELINE_WINDOW`, `FLASH_MIN_SPIKE_RATIO`, `FLASH_MIN_VOLUME_USD`,
`FLASH_VOLUME_TRIGGER_ENABLED`, `HEDGE_SHADOW_ALLOWLIST_MINTS`, `HEDGE_SHADOW_ENABLED`,
`HEDGE_SHADOW_FEE_BPS`, `HEDGE_SHADOW_FUNDING_APR_PCT`, `HEDGE_SHADOW_MIN_NOTIONAL_USD`, `HEDGE_SHADOW_RATIO`,
`HEDGE_SHADOW_REBALANCE_BAND_PCT`, `HEDGE_SHADOW_SLIPPAGE_BPS`, `HOLDER_CLUSTER_MAX_INSIDER_PCT`,
`HOLDER_CLUSTER_MAX_SINGLE_OWNER_PCT`, `HOLDER_CLUSTER_MAX_TOP10_PCT`, `HOLDER_CLUSTER_MIN_LP_PROVIDERS`,
`HOLDER_CLUSTER_SCREENING_ENABLED`, `HOLDER_CLUSTER_STRICT_LANES`, `HOLDER_CLUSTER_TICKET_TVL_PCT`,
`LADDER_TIGHT_MULT`, `LADDER_WIDE_MULT`, `MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER`,
`MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_PCT`, `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD`,
`MARKET_SCAN_ROTATION_APR_MULT`, `MARKET_SCAN_ROTATION_ARM_MS`, `MARKET_SCAN_ROTATION_ENABLED`,
`MARKET_SCAN_RUNNER_CONFIRM_CYCLES`, `MARKET_SCAN_RUNNER_CONFIRM_MS`,
`MARKET_SCAN_RUNNER_MIN_DRIFT_BINS`,
`FALLING_KNIFE_COOLDOWN_MS`, `FALLING_KNIFE_HYSTERESIS_PCT`,
`NORMAL_LANE_FALLING_KNIFE_BLOCK_ENABLED`, `NORMAL_LANE_FALLING_KNIFE_DROP_PCT`,
`NORMAL_LANE_ROTATION_APR_MULT`, `NORMAL_LANE_ROTATION_ENABLED`, `REBALANCE_CRYSTALLIZATION_FACTOR`,
`REBALANCE_GAS_COST_SOL`, `REDISTRIBUTION_FLIP_BUFFER_BINS`,
`REDISTRIBUTION_TRIGGER_BINS`, `RUNNER_APR_OUTLIER_ENABLED`, `RUNNER_APR_OUTLIER_PERCENTILE`,
`RUNNER_CHASE_UP_ENABLED`, `RUNNER_CHASE_UP_EVERY_BINS`, `RUNNER_NET_FLOOR_PCT`, `RUNNER_PRESET_ENABLED`,
`RUNNER_RELIST_ABOVE_ENABLED`, `RUNNER_SELL_LADDER_ENABLED`, `RUNNER_SELL_LADDER_GAP_BINS`,
`RUNNER_SELL_LADDER_HALF_WIDTH_BINS`, `RUNNER_SWAP_COST_PCT`, `RWA_MARKET_HOURS_GUARD_ENABLED`, `RWA_MINTS`,
`RWA_PRE_CLOSE_BUFFER_MINUTES`, `SIBLING_POOL_GUARD_ENABLED`, `SIGNAL_SNAPSHOT_RETENTION_DAYS`,
`SIGNAL_WEIGHT_BOOST_FACTOR`, `SIGNAL_WEIGHT_CEILING`, `SIGNAL_WEIGHT_DECAY_FACTOR`, `SIGNAL_WEIGHT_FLOOR`,
`SIGNAL_WEIGHT_MIN_OUTCOMES`, `SIGNAL_WEIGHT_WINDOW_DAYS`, `SOL_BID_RESEARCH_DEPTH_PCT`,
`SOL_BID_RESEARCH_ENABLED`, `SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT`, `SUPPORT_RANGE_ATH_EXTREME_PROXIMITY`,
`SUPPORT_RANGE_DEFAULT_LOWER_PCT`, `SUPPORT_RANGE_ENABLED`, `SUPPORT_RANGE_EXTENDED_LOWER_PCT`,
`SUPPORT_RANGE_INVALIDATION_STOP_PCT`, `SUPPORT_RANGE_MAX_HOLD_MS`, `SUPPORT_RANGE_UPPER_PCT`,
`TA_ATH_BIDASK_THRESHOLD`, `TA_EXHAUSTION_ENABLED`, `TA_EXHAUSTION_MATURITY_FLOOR`,
`TA_EXHAUSTION_MIN_HOLD_MS`, `TA_EXHAUSTION_MIN_NET_PCT`, `TA_EXHAUSTION_MIN_NET_USD`, `TA_EXHAUSTION_RSI_THRESHOLD`, `TA_GATE_ENABLED`,
`TA_LIMIT_DIP_PCT`, `TA_LIMIT_PROXY_ENABLED`, `TA_LIMIT_PROXY_MAX_TURNOVER`, `TOXIC_GAP_ENABLED`,
`TOXIC_GAP_EXCESS_THRESHOLD_BPS`, `TOXIC_GAP_MAX_REFERENCE_AGE_MS`, `TP_REARM_DIP_PCT`, `TP_REARM_ENABLED`,
`TP_REARM_WINDOW_MS`, `TRAILING_STOP_CONFIRM_CYCLES`, `TRAILING_STOP_CONFIRM_MS`,
`TRAILING_STOP_PCT`, `VOLATILITY_ADAPTIVE_RANGES`, `VOLATILITY_EXIT_PRICE_BPS`,
`VOLATILITY_EXIT_STDDEV`, `VOLATILITY_LOOKBACK_SNAPSHOTS`, `VOLATILITY_WIDE_HALF_WIDTH_BINS`,
`WEIGHTED_ENTRY_SCORE_THRESHOLD`
