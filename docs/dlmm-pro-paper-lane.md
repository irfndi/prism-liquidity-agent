# Meteora DLMM Pro paper-only lane (prototype)

Opt-in simulation lane that paper-trades Meteora DLMM Pro pools using the
read-only DLMM Pro market provider (`engine/dlmm-pro-market-service.ts` over
`engine/venues/dlmm-pro-readonly.ts`). It is a prototype to observe whether
DLMM Pro pools would have been worth entering — it is **not** a live trading
venue and cannot sign or submit transactions. `engine/venue.ts`
declares `meteora-dlmm-pro` `paper-only` by construction.

The pure mark/fee/exit/book math lives in the shared CLMM paper kernel
(`engine/venues/clmm-paper-kernel.ts`, also used by the Raydium CLMM and Orca
Whirlpool lanes); `engine/dlmm-pro-paper-service.ts` keeps only DLMM-Pro
admission (fail-closed access gate + scheduled-fee admission/accrual) and row
mapping.

## Safety boundary

- **Paper only.** The lane runs only when BOTH `DLMM_PRO_PAPER_ENABLED=true`
  AND `PAPER_TRADING=true`. Enabling the lane outside paper trading is refused
  at config load (the unified venue paper-lane guard shared with the Raydium
  and Orca paper lanes); the lifecycle fork and the runtime schedule check
  remain defense-in-depth.
- **Isolated ledger.** Simulated positions live in `dlmm_pro_paper_positions`
  (schema v49, a partial unique index enforcing at most one open position per
  pool), with their own virtual portfolio ledger. A `prism dlmm-pro-paper
  reset` deletes the rows and bumps a persisted reset-generation metadata key.
  Nothing writes `positions`, `position_events`, `trackedPositions`, Meteora
  paper cash, the Meteora `audit` table, or the Raydium/Orca books. Wallet
  keys and live adapter methods are never touched.
- **Read-only data.** Observations come from the read-only DLMM Pro provider
  (paced/cached/circuit-broken/fail-open). The paper lane never makes a wallet
  RPC write or a swap quote.

## Simulation model

Deliberately small; documented assumptions are the honest limitations of a
data-only prototype (no on-chain DLMM Pro position read). The 2026-12
paper-vs-live audit (`FRONTIER-SOL` 15:08Z earned $0 live while paper booked
+$2.11; `TAPP-SOL` live lost ~16%; a $25 ticket pays ~0.005 SOL entry
overhead live and $0 paper) drove the honest live-mirror changes below.

- **Fail-closed access gate.** ENTER requires all of: venue
  `meteora-dlmm-pro`, positive native price and tick spacing, a safe-integer
  current tick, known token decimals, a non-null fee schedule,
  `isActive === true`, `actionsDisabled === false`,
  `circuitBreakerTripped === false`, a known activation timestamp at or before
  now, and `poolEnterEligibility.eligible === true`. The provider's
  `poolEnterEligibility` already folds the live action switches
  (`add_liquidity_enabled`, `remove_liquidity_enabled`, `swap_enabled`) and
  `is_activated`/blacklist state; anything absent or unknown blocks entry — a
  pool that cannot be proven open never opens a paper position.
- **Token-safety parity.** An explicitly blacklisted pool is refused, and a
  non-SOL / non-stablecoin leg reported with a live freeze authority
  (`freezeDisabled === false`) that the provider did not verify is refused.
  SOL and the configured `STABLECOIN_MINTS` allowlist are exempt. Unknown
  safety metadata fails open, exactly like the live cycle's screen.
- **Scheduled-fee admission.** The fee APR floor is evaluated on the
  time-weighted expected average fee percentage over the configured hold
  horizon (`DLMM_PRO_PAPER_HOLD_HORIZON_HOURS`, default 12h): expected fees =
  average fee% × measured 24h volume, expected fee APR = expected fees × 365 /
  TVL. A transient cliff-fee print never qualifies a pool on its own — live
  admission uses the same scheduled metric.
- **Candidate ordering.** Candidates are ordered by the measured stable
  windowed fee APR when the API publishes fee windows
  (`min(fees1h × 24, fees4h × 6, fees12h × 2, fees24h)`), exactly mirroring the
  live `candidateOrder`; the scheduled expected APR is only the fallback when
  no measured print is usable. A decayed 24h burst therefore cannot outrank a
  genuinely hot pool.
- **Entry geometry mirrors live execution.** A SOL-quoted pool (tokenY = the
  SOL mint) opens the SAME below-market single-sided SOL bid the live cycle
  opens: the band's upper tick is the last full spacing step below the active
  tick and keeps the straddling entry's full tick width, so the position starts
  OUT OF RANGE ABOVE — 100% SOL, `$0` fee income — and only fills as price
  dips. Non-SOL-quoted pools keep live's two-sided straddle
  `[entry × (1 − halfWidth), entry × (1 + halfWidth)]` (default ±15%,
  `DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT`); tick-aligned bounds are recorded on
  the row in both shapes.
- **Mark value.** A live-mirror below-market bid is valued with the exact
  single-sided-Y CLMM curve: at/above the band it is worth exactly the deposit
  (zero IL, zero fees); inside the band it converts SOL → token X as price
  falls; below the band it is 100% token X and takes the full downside. Two-sided
  rows keep the shared constant-liquidity mark normalized so the entry price
  values the position exactly at `depositedUsd`. When both entry and current
  quote-token USD prices are finite positive, either mark is scaled by
  `currentQuoteUsd / entryQuoteUsd`. Invalid prices fall back to the deposited
  basis, never NaN.
- **Fee accrual: flat measured share, no concentration multiplier.** While the
  active price is inside the band (tick-grid semantics: lower inclusive, upper
  exclusive) the lane accrues `dailyFeesUsd × (depositedUsd / TVL) × elapsed /
  24h`. There is deliberately NO range-concentration multiplier — the old
  silent 5× inflated `$228.86` of modeled fees against `-$132.30` of price/IL
  on the audited book. A live-mirror position uses the conservative measured
  stable windowed daily fee when the API publishes windows; a legacy two-sided
  row keeps the scheduled expected base. Elapsed is capped at
  `2 × refreshIntervalMs`; out-of-range, zero fee/TVL, and invalid windows
  accrue exactly 0.
- **Output-token fee collection.** DLMM Pro pools take each swap's fee in the
  token the trader **receives** (`pool_config.collect_fee_mode`: `0`
  OutputToken, `1` OnlyY). A dump sells X for Y, so a live-mirror SOL bid's
  fills pay their fee in Y/SOL and the credit is booked as quote cash — it
  cushions the X mark instead of depreciating with the crashing token, unlike
  an input-token fee model. A two-sided OutputToken row's pump-side fee is
  attributed to X, and a pump fee whose X leg is unpriced credits nothing
  (fail closed); `OnlyY` always credits Y. The accrued USD amount is the
  measured pool fee flow at the observation price (the API's fee windows are
  already USD); the paper ledger does not revalue a previously accrued fee
  balance on later token-price moves — it is a per-accrual cash basis.
- **Entry overhead is real.** Every funded live DLMM Pro entry pays a measured
  `~0.005 SOL` (rent/fees). Paper closes debit `0.005 SOL ×` the entry SOL
  price (from `entryQuotePriceUsd` on a SOL-quoted row) or a finite `$0.30`
  fallback when the SOL price is unavailable, in addition to the shared paper
  close costs. A `$25` ticket therefore faces a real ~1–3% round-trip hurdle
  instead of a free entry.
- **Admission filters (defaults):** the access/safety gates above, TVL ≥
  $20,000, scheduled expected fee APR ≥ 50%, pool age ≥ 24h (unknown age fails
  closed); ordered by measured stable APR (scheduled APR fallback, TVL desc,
  pool address asc tiebreak); one open position per pool; max 3 open positions;
  entries stop when virtual cash is exhausted.
- **Exit rules:** evaluated on equity (`currentValueUsd + cumulativeFeesUsd`)
  in priority order: stop-loss (`equity ≤ deposited × (1 − 15%)`),
  take-profit (`equity ≥ deposited × (1 + 10%)`), timebox (`age ≥ 12h`).
  Thresholds are inclusive with precision-aware comparisons. On exit,
  `realizedPnlUsd = currentValue + fees − deposited − paperCloseCostsUsd −
  entryOverheadUsd` (round-trip swaps 0.5% each leg, daily harvest $0.01, 5%
  fee conversion haircut, $0.001/tx — the existing paper close-cost model —
  plus the live entry overhead above). A missing pool observation still
  evaluates exits at the stored mark/fees, so a timebox exit fires on age alone
  and a dead pool cannot lock a slot/cash forever.
- **Legacy rows.** Rows written before the live-mirror change (two-sided
  straddles at market) are detected by their recorded entry/upper ticks and
  keep the shared two-sided mark and scheduled accrual base, so an existing
  book stays readable. `prism dlmm-pro-paper reset` clears them; the
  pre-change `+$` figures come from the inflated straddle model and are not
  comparable to the honest book.
- **Persistence/restart:** the engine loads all rows from
  `dlmm_pro_paper_positions` each refresh; open rows are marked/accrued/exited,
  then candidates are opened within remaining slots and virtual cash
  (`portfolioUsd + realizedPnl − openDeposited`, signed losses included, and
  non-finite config values fail closed). Refresh cadence defaults to 60s
  (`DLMM_PRO_PAPER_REFRESH_INTERVAL_MS`, min 10s): a lifecycle-owned background
  loop (the shared `engine/orca-paper-refresh-loop.ts`) ticks at that cadence
  independently of the Meteora scan interval, and the post-cycle schedule call
  is deduped by the same interval + single-in-flight guard in
  `scheduleDlmmProPaperRefresh` — one entry point decides whether a refresh
  actually launches. Closes are persisted before entries, and a failed close
  write skips entries admitted on that released capacity. A refresh captures
  the reset generation before awaiting observations and persists through the
  conditional generation-checked write, so a concurrent
  `prism dlmm-pro-paper reset` can never be undone by stale refresh writes
  resurrecting deleted rows. A paper-book read failure skips the refresh
  (never resets cash/cap to an empty book).

## Configuration

| Variable                                      | Default    | Meaning                                                                                                                                    |
| --------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `DLMM_PRO_PAPER_ENABLED`                      | `false`    | Opt-in paper-only DLMM Pro lane (also requires `PAPER_TRADING=true`; config load refuses it outside paper trading).                        |
| `DLMM_PRO_PAPER_PORTFOLIO_USD`                | `1000`     | Virtual starting portfolio (USD).                                                                                                          |
| `DLMM_PRO_PAPER_ENTRY_SIZE_USD`               | `100`      | Simulated entry size (USD).                                                                                                                |
| `DLMM_PRO_PAPER_MAX_OPEN_POSITIONS`           | `3`        | Max simultaneous open paper positions (1–20).                                                                                              |
| `DLMM_PRO_PAPER_TOP_K`                        | `20`       | Top DLMM Pro pools fetched/considered per refresh (1–100); ignored when `DLMM_PRO_PAPER_POOLS` is set.                                     |
| `DLMM_PRO_PAPER_REFRESH_INTERVAL_MS`          | `60000`    | Refresh interval (min 10000 ms).                                                                                                           |
| `DLMM_PRO_PAPER_MIN_TVL_USD`                  | `20000`    | Admission TVL floor (USD).                                                                                                                 |
| `DLMM_PRO_PAPER_MIN_FEE_APR_PCT`              | `50`       | Admission scheduled expected fee APR floor (%).                                                                                            |
| `DLMM_PRO_PAPER_MIN_POOL_AGE_HOURS`           | `24`       | Admission pool-age floor (hours; unknown age fails closed).                                                                                |
| `DLMM_PRO_PAPER_MAX_POOL_AGE_HOURS`           | `0`        | Admission pool-age ceiling (hours; `0` = off). Unknown ages and older pools are rejected when armed.                                       |
| `DLMM_PRO_PAPER_SOL_QUOTE_ONLY`               | `false`    | Admit only SOL-quoted pools (tokenY = SOL); rejects `/USDC` two-sided pairs.                                                               |
| `DLMM_PRO_PAPER_MIN_VOLUME_30M_USD`           | `0`        | Floor on API `volume["30m"]` USD (`0` = off; unknown fails closed). No 1m/5m window exists in the API.                                     |
| `DLMM_PRO_PAPER_MIN_FEE_TVL_30M_PCT`          | `0`        | Floor on measured `fee_tvl_ratio["30m"]` percent (`0` = off).                                                                              |
| `DLMM_PRO_PAPER_MIN_FEE_TVL_1H_PCT`           | `0`        | Floor on measured `fee_tvl_ratio["1h"]` percent (`0` = off).                                                                               |
| `DLMM_PRO_PAPER_MIN_BASE_FEE_PCT`             | `0`        | Floor on measured `pool_config.base_fee_pct` (`0` = off).                                                                                  |
| `DLMM_PRO_PAPER_REQUIRE_LAUNCHPAD`            | `false`    | Require non-empty `launchpad` provenance (post-graduation pools).                                                                          |
| `DLMM_PRO_PAPER_REQUIRE_FEE_SCHEDULER`        | `false`    | Require `pool_config.has_fee_scheduler === true`.                                                                                          |
| `DLMM_PRO_PAPER_SCHEDULER_MEASURED_FEE_BASIS` | `false`    | Admit fee-scheduler-flagged pools lacking an API schedule curve on measured short-window `fee_tvl_ratio` annualized.                       |
| `DLMM_PRO_PAPER_HOLD_HORIZON_HOURS`           | `12`       | Hold horizon (hours, 1–720) over which the scheduled fee curve is averaged for admission and accrual.                                      |
| `DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT`         | `0.15`     | Simulated range half-width fraction (0.01–0.99).                                                                                           |
| `DLMM_PRO_PAPER_TAKE_PROFIT_PCT`              | `0.1`      | Equity take-profit threshold fraction.                                                                                                     |
| `DLMM_PRO_PAPER_STOP_LOSS_PCT`                | `0.15`     | Equity stop-loss threshold fraction (0.01–1).                                                                                              |
| `DLMM_PRO_PAPER_MAX_HOLD_HOURS`               | `12`       | Timebox exit (hours, 0.05–720 for DLMM Pro Paper; sub-hour values such as `0.5` enable quick launch trades).                               |
| `DLMM_PRO_PAPER_POOLS`                        | (empty)    | Optional comma-separated DLMM Pro pool addresses to observe (pubkey-validated, fail-closed); empty = top-pools list from the DLMM Pro API. |
| `DLMM_PRO_API_URL`                            | (built-in) | Base-URL override for the DLMM Pro read-only client.                                                                                       |

### Fast-window / launch filters (default off)

All filter knobs default to the pre-filter behavior; when armed each one fails
closed on an unknown API field. What the live DLMM Pro Data API actually
exposes (probed 2026-12-28, `GET /pools`): `volume`/`fees`/`fee_tvl_ratio`
windows `30m, 1h, 2h, 4h, 12h, 24h` (no 1m/5m), `created_at`,
`pool_config.has_fee_scheduler`/`is_fee_scheduler_active`/`base_fee_pct`, and
`launchpad` (e.g. `pump.fun`, `raydium-launchlab`, `stonkfun`, `met-dbc`). The
API does **not** publish the fee-schedule decay curve (`fee_schedule` is
absent); `DLMM_PRO_PAPER_SCHEDULER_MEASURED_FEE_BASIS=true` opts into using
the measured short-window `fee_tvl_ratio` annualized for those pools instead.
A quick-trade launch profile example:

```bash
DLMM_PRO_PAPER_MIN_POOL_AGE_HOURS=0
DLMM_PRO_PAPER_MAX_POOL_AGE_HOURS=3
DLMM_PRO_PAPER_SOL_QUOTE_ONLY=true
DLMM_PRO_PAPER_MIN_VOLUME_30M_USD=25000
DLMM_PRO_PAPER_MIN_FEE_TVL_30M_PCT=2
DLMM_PRO_PAPER_REQUIRE_LAUNCHPAD=true
DLMM_PRO_PAPER_REQUIRE_FEE_SCHEDULER=true
DLMM_PRO_PAPER_SCHEDULER_MEASURED_FEE_BASIS=true
DLMM_PRO_PAPER_MAX_HOLD_HOURS=0.5
```

## Observability

- Engine log line `DLMM Pro paper` reports opened positions, closed positions
  (reason + realized PnL), and a book summary.
- `prism dlmm-pro-paper status|list|history` are read-only reports (`--json`
  supported); they read `dlmm_pro_paper_positions` directly without writing,
  migrating, or creating the DB (a missing DB/table reports an empty book).
  `prism dlmm-pro-paper reset` is the one explicit write: it deletes the rows
  and bumps the reset generation (see Persistence above).
- `prism venue inspect <pool> --venue meteora-dlmm-pro` shows the read-only
  pool/triage view (including the `feePctNow` vs expected-average cliff
  warning).
- Table rows carry entry price/tick/range, deposited/current value,
  cumulative fees, entry scheduled fee APR/TVL/fee rate/age, timestamps, close
  reason, and realized PnL for offline analysis.

## Explicit non-goals / live follow-up

- **No DLMM Pro execution.** No on-chain positions, swaps, fee claims,
  settlement, or signing. Live execution is a separate, operator-approved
  design (venue selection/risk calibration, a DLMM Pro execution adapter,
  on-chain position accounting/settlement, its own safety gates and formal
  invariants); removing the `PAPER_TRADING` guard must never be how it ships.
- **No panic-exit/MEV modeling**, no multi-position per pool (today one open
  per pool), and no compounding/scale-in. A live-mirror SOL bid re-anchors only
  by exiting and re-entering (the paper book has no rebalance path); its mark
  is the exact curve, but fill timing still comes from the observed price, not
  an on-chain swap simulation. Non-SOL pools keep the two-sided straddle and
  its scheduled fee model — those rows are less faithful than the SOL-quoted
  live-mirror shape and should be read as a prototype estimate.
- **Not comparable to Meteora PnL** until the paper lane accumulates its own
  cohort; it is a shadow book, not part of the primary portfolio or status
  totals.

## Formal verification

The lane's gate/bookkeeping invariants are modeled in
`native/tla/DlmmProPaper.tla` with `scripts/tla-verify.sh` entries:

- **Fixed pass**: `DlmmProPaperFixed` (fail-closed access gate, failed-close
  entries skipped, reset-generation no-resurrection).
- **Negative controls (must fail exactly one invariant)**:
  `DlmmProPaperAccessBuggy` (`NoUnsafeEntry`),
  `DlmmProPaperCloseFailBuggy` (`FailedCloseBlocksEntry`),
  `DlmmProPaperResetRaceBuggy` (`NoStaleResurrection`).
- The TLA model abstracts the shared CLMM paper mark/accrual/exit math
  (covered by the Raydium/Orca paper configs) and models one paper pool/row
  and one reset race; observation fetching, admission floors, scheduled-fee
  math, and persistence are covered by the TS tests.
- **Lean kernels/laws**: `dlmm_pro_paper_runs`, `dlmm_pro_activation_ready`,
  `dlmm_pro_breaker_clear`, `dlmm_pro_access_open`,
  `dlmm_pro_candidate_admitted`, `dlmm_pro_period_fee`, `dlmm_pro_sum_fee`,
  `dlmm_pro_avg_fee` in `native/lean/PrismFormal/Kernels.lean` with
  `dlmm_pro_*` laws in `Laws.lean`; `bench/lean-parity.test.ts` checks parity
  against the real TS functions. Lean quantizes fees to hundredths of a
  percent and models the linear schedule average; exponential schedules are
  covered by JS regression tests.
- Project check skill and coverage record:
  `.opencode/skills/verify-dlmm-pro-paper/SKILL.md`. Run:
  `bun run verify:tla && bun run verify:lean && bun run test -- bench/pool-kind.test.ts bench/dlmm-pro-readonly.test.ts bench/dlmm-pro-paper-service.test.ts bench/dlmm-pro-paper-honesty.test.ts bench/clmm-paper-kernel.test.ts bench/dlmm-pro-paper-e2e.test.ts bench/venue-inspect.test.ts bench/migration-chain.test.ts bench/orca-paper-refresh-loop.test.ts bench/lean-parity.test.ts`.

## Tests

- `bench/dlmm-pro-paper-honesty.test.ts` — the paper-vs-live incident suite:
  SOL-quoted below-market geometry (out-of-range above, $0 fees on a flat/rally
  `FRONTIER-SOL` case), exact single-sided-Y marks for a halfway dip, a full
  fill at the lower edge (~16% loss with costs, the `TAPP-SOL` reproduction),
  below-band full downside, stable-window fee accrual with no 5× inflation,
  measured-APR ordering, blacklist/freeze parity, entry-overhead deduction
  (including the $0.30 fallback), and legacy-row / shared-kernel invariants.
- `bench/clmm-paper-kernel.test.ts` — pure kernel coverage for the below-market
  tick geometry, the single-sided-Y curve, the flat accrual (upper-exclusive
  in-range), the additive stable/rank view fields, and the pinned shared
  two-sided mark / 5× concentration reference used by Raydium and Orca.
- `bench/dlmm-pro-paper-service.test.ts` — pure admission/mark/accrual/exit
  tests over the shared kernel, including the fail-closed access matrix and
  scheduled-fee horizon averaging/decay bounds, plus the honest flat DLMM Pro
  accrual and entry overhead.
- `bench/dlmm-pro-readonly.test.ts` / `bench/dlmm-pro-market-service.test.ts`
  — scheduled-fee curve math, activation/circuit-breaker access gate, and the
  read-only provider.
- `bench/dlmm-pro-paper-e2e.test.ts` — real program-cycle E2E proving paper
  entries persist in the isolated table while live adapter/wallet/Meteora
  positions/audit remain untouched, configured-pools fetching, both gate
  negative controls, close-persistence-failed entries skipped, reset race,
  and fail-open behavior on provider errors.
- `bench/orca-paper-refresh-loop.test.ts` /
  `bench/raydium-paper-refresh-loop.test.ts` — the shared lifecycle-owned
  cadence loop (both paper gates, interval floor, shutdown interrupt) forked
  per venue paper lane.
- Formal: `native/tla/DlmmProPaper.tla` + 4 configs, Lean `dlmm_pro_*`
  kernels/laws, `bench/lean-parity.test.ts` (DLMM Pro parity blocks).

## Blood kernel twin (Paper admission + max hold)

The #1193 DLMM Pro Paper admission filters now also live in the Blood
`clmm-paper` family (`native/blood/clmm_paper_kernels.blood`) as
`dlmm_pro_candidate_admitted`, venue-parameterized by
`clmm_paper_kernels::VENUE_DLMM_PRO` alongside the Raydium/Orca selectors, plus
`clmm_timebox_hit` / `dlmm_pro_timebox_hit` for the max-hold timebox. Only
integer-exact inputs enter the kernel: age in seconds, TVL/volume in USD
cents, fee APR in hundredths of a percent, fee/TVL ratios and base fee in ppm,
flags, and activation/now timestamps in milliseconds. Float-dependent values
(view normalization, scheduled or measured fee APR annualization, USD/TVL/
short-window floats, safety/stablecoin projection) stay in TypeScript as the
projection (`projectDlmmProCandidateKernel`).

- **Primary wiring:** `evaluateDlmmProPaperLane` (async, called by the scan
  refresh in `engine/cycle/scan-universe.ts` through
  `evaluateDlmmProPaperLaneWithKernelsEffect`) evaluates every observed pool
  through the shared `engine/blood-clmm-paper-kernels.ts` primary path —
  the Blood `dlmm_pro_candidate_admitted` kernel for admission and
  `clmm_timebox_hit` for every open position's max-hold — with one batched
  request per row group on the persistent worker (regardless of
  `PRISM_BLOOD_KERNEL_WORKER`). There is no TypeScript admission twin: the
  retired `isDlmmProPaperCandidate` predicate and its exactness fallback are
  deleted.
- **Failure policy:** every armed filter fails closed on a missing/unknown API
  field (projection sets `*_known=false`, so an armed floor rejects). When the
  Blood worker is unavailable, crashes, times out, or returns malformed output,
  admission fails CLOSED (no new candidate admitted; open positions still
  mark and exit). The max-hold gate keeps its documented worker-absent fallback:
  the exact host `now − openedAt ≥ maxHoldMs` comparison.
- **Oracle:** fixtures in `native/blood/fixtures/clmm-paper-cases.json`
  generated by `scripts/blood/gen-clmm-paper-fixtures.ts` from the shared
  vectors in `scripts/blood/clmm-paper-dlmm-pro-vectors.ts` (frozen admission
  expectations + live projection field checks in
  `scripts/blood/parity-clmm-paper.ts`). Lean twin
  `clmm_dlmm_pro_candidate_admitted` + `clmm_timebox_hit` in
  `native/lean/PrismFormal/Kernels.lean` (laws in `Laws.lean`, parity in
  `bench/lean-parity.test.ts`).
- **What stays TS:** mark/IL geometry, fee accrual, scheduled/measured APR
  math, entry overhead, close costs, token-safety projection, and lane
  bookkeeping/persistence.
