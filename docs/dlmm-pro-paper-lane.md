# Meteora DLMM Pro paper-only lane (prototype)

Opt-in simulation lane that paper-trades Meteora DLMM Pro pools using the
read-only DLMM Pro market provider (`engine/dlmm-pro-market-service.ts` over
`engine/venues/dlmm-pro-readonly.ts`). It is a prototype to observe whether
DLMM Pro pools would have been worth entering — it is **not** a live trading
venue and cannot sign or submit transactions. `engine/venues/registry.ts`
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
data-only prototype (no on-chain DLMM Pro position read):

- **Fail-closed access gate.** ENTER requires all of: venue
  `meteora-dlmm-pro`, positive native price and tick spacing, a safe-integer
  current tick, known token decimals, a non-null fee schedule,
  `pool_config.is_activated === true`, the live action switches
  (`add_liquidity_enabled`, `remove_liquidity_enabled`, `swap_enabled`) all
  `true`, `actionsDisabled === false`, `circuitBreakerTripped === false`, a
  known activation timestamp at or before now, and
  `poolEnterEligibility.eligible === true`. The live payload has no activation
  timestamp, so an activated pool is anchored at its `created_at`; the breaker
  is cleared only by an explicit `is_activated` + `add_liquidity_enabled` +
  `swap_enabled` all `true`, and anything absent or unknown stays unknown. A
  blacklisted pool (`is_blacklisted: true`) is never eligible. Any unknown or
  disabled state blocks entry — a pool that cannot be proven open never opens
  a paper position.
- **Scheduled-fee admission and accrual.** The fee APR floor is evaluated on
  the time-weighted expected average fee percentage over the configured hold
  horizon (`DLMM_PRO_PAPER_HOLD_HORIZON_HOURS`, default 12h): expected fees =
  average fee% × measured 24h volume, expected fee APR = expected fees × 365 /
  TVL. A transient cliff-fee print never qualifies a pool on its own. Paper
  fees accrue from that same scheduled average, so a decaying pool's paper
  income follows its schedule instead of a spike.
- **Range:** entry constructs a percentage price band around the observed
  native price: `[entry × (1 − halfWidth), entry × (1 + halfWidth)]`, default
  ±15% (`DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT`). Tick-aligned bounds for the
  band are recorded on the row when alignment succeeds; they do not drive the
  mark.
- **Mark value:** the shared constant-liquidity concentrated-LP mark for
  `[lower, upper]`, normalized so the entry price values the position exactly
  at `depositedUsd`; when both entry and current quote-token (tokenY) USD
  prices are finite positive, the mark is scaled by
  `currentQuoteUsd / entryQuoteUsd`, otherwise the native-price mark stands.
  Invalid prices fall back to the deposited basis, never NaN.
- **Fee accrual:** while `currentPrice` is inside the range, accrue
  `scheduledFees24hUsd × share × elapsed / 24h`, where
  `share = clamp((deposited / tvl) × concentration, 0, 1)`,
  `concentration = clamp(2 / rangeSpanFraction, 1, 5)`, and elapsed is capped
  at `2 × refreshIntervalMs` (same anti-lump guard as the other paper lanes).
  Out-of-range, zero-fee, zero-TVL, and invalid windows accrue exactly 0. The
  share is an estimate (no on-chain liquidity distribution), so treat fee
  numbers as a prototype estimate, not measured capture.
- **Admission filters (defaults):** the access gate above, TVL ≥ $20,000,
  scheduled expected fee APR ≥ 50%, pool age ≥ 24h (unknown age fails closed);
  ranked by scheduled fee APR desc (TVL desc, pool address asc tiebreak); one
  open position per pool; max 3 open positions; entries stop when virtual cash
  is exhausted.
- **Exit rules:** evaluated on equity (`currentValueUsd + cumulativeFeesUsd`)
  in priority order: stop-loss (`equity ≤ deposited × (1 − 15%)`),
  take-profit (`equity ≥ deposited × (1 + 10%)`), timebox (`age ≥ 12h`).
  Thresholds are inclusive with precision-aware comparisons. On exit,
  `realizedPnlUsd = currentValue + fees − deposited − paperCloseCostsUsd`
  (round-trip swaps 0.5% each leg, daily harvest $0.01, 5% fee conversion
  haircut, $0.001/tx — the existing paper close-cost model). A missing pool
  observation still evaluates exits at the stored mark/fees, so a timebox exit
  fires on age alone and a dead pool cannot lock a slot/cash forever.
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

| Variable | Default | Meaning |
| --- | --- | --- |
| `DLMM_PRO_PAPER_ENABLED` | `false` | Opt-in paper-only DLMM Pro lane (also requires `PAPER_TRADING=true`; config load refuses it outside paper trading). |
| `DLMM_PRO_PAPER_PORTFOLIO_USD` | `1000` | Virtual starting portfolio (USD). |
| `DLMM_PRO_PAPER_ENTRY_SIZE_USD` | `100` | Simulated entry size (USD). |
| `DLMM_PRO_PAPER_MAX_OPEN_POSITIONS` | `3` | Max simultaneous open paper positions (1–20). |
| `DLMM_PRO_PAPER_TOP_K` | `20` | Top DLMM Pro pools fetched/considered per refresh (1–100); ignored when `DLMM_PRO_PAPER_POOLS` is set. |
| `DLMM_PRO_PAPER_REFRESH_INTERVAL_MS` | `60000` | Refresh interval (min 10000 ms). |
| `DLMM_PRO_PAPER_MIN_TVL_USD` | `20000` | Admission TVL floor (USD). |
| `DLMM_PRO_PAPER_MIN_FEE_APR_PCT` | `50` | Admission scheduled expected fee APR floor (%). |
| `DLMM_PRO_PAPER_MIN_POOL_AGE_HOURS` | `24` | Admission pool-age floor (hours; unknown age fails closed). |
| `DLMM_PRO_PAPER_HOLD_HORIZON_HOURS` | `12` | Hold horizon (hours, 1–720) over which the scheduled fee curve is averaged for admission and accrual. |
| `DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT` | `0.15` | Simulated range half-width fraction (0.01–0.99). |
| `DLMM_PRO_PAPER_TAKE_PROFIT_PCT` | `0.1` | Equity take-profit threshold fraction. |
| `DLMM_PRO_PAPER_STOP_LOSS_PCT` | `0.15` | Equity stop-loss threshold fraction (0.01–1). |
| `DLMM_PRO_PAPER_MAX_HOLD_HOURS` | `12` | Timebox exit (hours, 1–720). |
| `DLMM_PRO_PAPER_POOLS` | (empty) | Optional comma-separated DLMM Pro pool addresses to observe (pubkey-validated, fail-closed); empty = top-pools list from the DLMM Pro API. |
| `DLMM_PRO_API_URL` | (built-in) | Base-URL override for the DLMM Pro read-only client. |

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
  per pool), and no compounding/scale-in. Scheduled-fee and range models are
  approximations, not on-chain liquidity simulation.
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
  `bun run verify:tla && bun run verify:lean && bun run test -- bench/pool-kind.test.ts bench/dlmm-pro-readonly.test.ts bench/dlmm-pro-paper-service.test.ts bench/dlmm-pro-paper-e2e.test.ts bench/venue-inspect.test.ts bench/migration-chain.test.ts bench/orca-paper-refresh-loop.test.ts bench/lean-parity.test.ts`.

## Tests

- `bench/dlmm-pro-paper-service.test.ts` — pure admission/mark/accrual/exit
  tests over the shared kernel, including the fail-closed access matrix and
  scheduled-fee horizon averaging/decay bounds.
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
