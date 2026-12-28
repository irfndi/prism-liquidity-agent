# Raydium paper-only CLMM lane (prototype)

Opt-in simulation lane that paper-trades Raydium CLMM pools using the read-only
market data provider (`engine/raydium-market-service.ts`). It is a prototype
to observe whether Raydium opportunities would have been worth entering — it
is **not** a live trading venue and cannot sign or submit transactions.

The pure mark/fee/exit/book math lives in the shared CLMM paper kernel
(`engine/venues/clmm-paper-kernel.ts`, also used by the Orca Whirlpool lane);
`engine/raydium-paper-service.ts` keeps only Raydium-specific admission and
row mapping. `engine/venue.ts` declares `raydium-clmm` `paper-only`
by construction.

## Safety boundary

- **Paper only.** The lane runs only when BOTH `RAYDIUM_PAPER_ENABLED=true`
  AND `PAPER_TRADING=true`. Enabling it outside paper trading is refused at
  config load (the unified venue paper-lane guard shared with the Orca and
  DLMM Pro paper lanes); the lifecycle fork and runtime schedule check remain
  defense-in-depth and never open/exit anything in live mode.
- **Isolated ledger.** Simulated positions live in
  `raydium_paper_positions` (schema v43), with their own virtual portfolio
  ledger. Nothing writes `positions`, `position_events`, `trackedPositions`,
  Meteora paper cash, or the Meteora `audit` table. Live adapter methods
  (`enterPosition`/`exitPosition`) and wallet keys are never touched.
- **Read-only data.** Observations come from the existing keyless Raydium API
  v3 provider (paced/cached/fail-open); the paper lane never makes a wallet
  RPC write or a swap quote.
- **Separate from Meteora paper trading.** The Meteora paper portfolio and
  paper cash are unchanged; Raydium paper entries use
  `RAYDIUM_PAPER_PORTFOLIO_USD` (default $1000) and
  `RAYDIUM_PAPER_ENTRY_SIZE_USD` (default $100). The lane runs after Meteora
  scan finalization (or on the empty-scan path) so it cannot delay or alter
  Meteora decisions.

## Simulation model

The model is deliberately small and conservative; documented assumptions are
the honest limitations of a data-only prototype (no on-chain tick/NFT read):

- **Range:** entry constructs a percentage price band around the observed
  native price: `[entry × (1 − halfWidth), entry × (1 + halfWidth)]`, default
  ±15% (`RAYDIUM_PAPER_RANGE_HALF_WIDTH_PCT`). Venue must be `raydium-clmm`
  with a positive tick spacing/fee rate; tick spacing is an admission check,
  not an on-chain range calculation.
- **Mark value:** constant-liquidity concentrated-LP value formula for
  `[lower, upper]` normalized so the entry price values the position exactly
  at `depositedUsd` (standard IL/token-exposure shape; fees tracked
  separately). The position stores the entry quote-token (tokenB) USD price;
  when both entry and current quote-token USD prices are finite positive, the
  mark is scaled by `currentQuoteUsd / entryQuoteUsd` so quote-token USD moves
  are reflected. If either quote-USD price is null/invalid (including legacy
  rows), the scale is 1 and the native-price mark stands. Invalid native
  prices fall back to the deposited basis, never NaN.
- **Fee accrual:** while `currentPrice` is inside the range, accrue
  `fees24hUsd × share × elapsed / 24h`, where
  `share = clamp((deposited / tvl) × concentration, 0, 1)`,
  `concentration = clamp(2 / rangeSpanFraction, 1, 5)`, and elapsed is capped
  at `2 × refreshIntervalMs` (same anti-lump guard as Meteora paper accrual).
  Out-of-range, zero-fee, zero-TVL, and invalid windows accrue exactly 0 —
  never fabricated. This is an estimated share (no on-chain liquidity
  distribution), so treat fee numbers as a prototype estimate, not measured
  capture.
- **Admission filters (defaults):** venue `raydium-clmm`, TVL ≥ $20,000, 24h
  fee APR ≥ 50%, pool age ≥ 24h, positive volume, fee rate, tick spacing, and
  native price; ranked by fee APR desc (TVL desc, pool address asc tiebreak);
  one open position per pool; max 3 open positions; entries stop when virtual
  cash is exhausted. Admission is evaluated Blood primary by the `clmm-paper`
  family's `raydium_candidate_admitted` kernel through the shared
  `engine/blood-clmm-paper-kernels.ts` dispatch (integer cents/hundredths
  projection); if the Blood worker is unavailable, admission fails CLOSED (no
  new entry; open positions still mark and exit).
- **Exit rules:** evaluated on equity (`currentValueUsd + cumulativeFeesUsd`)
  in priority order: stop-loss (`equity ≤ deposited × (1 − 15%)`), take-profit
  (`equity ≥ deposited × (1 + 10%)`), timebox (`age ≥ 12h`). Thresholds are
  inclusive with precision-aware comparisons so exact boundary equities (e.g.
  $110 on a $100 deposit at 10% TP) fire reliably. On exit,
  `realizedPnlUsd = currentValue + fees − deposited − paperCloseCostsUsd`
  (round-trip swaps 0.5% each leg, daily harvest $0.01, 5% fee conversion
  haircut, $0.001/tx — the existing paper close-cost model). A missing or
  unpriced pool observation still evaluates exits at the stored mark/fees, so
  a timebox exit fires on age alone and a dead pool cannot lock a slot/cash
  forever.
- **Persistence/restart:** the engine loads all rows from
  `raydium_paper_positions` each refresh; open rows are marked/accrued/exited,
  then candidates are opened within remaining slots and virtual cash
  (`portfolioUsd + realizedPnl − openDeposited`, signed losses included, and
  non-finite config values fail closed). Refresh cadence defaults to 60s
  (`RAYDIUM_PAPER_REFRESH_INTERVAL_MS`, min 10s): a lifecycle-owned background
  loop (the shared `engine/orca-paper-refresh-loop.ts`, also used by the Orca
  and DLMM Pro lanes) ticks at that cadence independently of the Meteora scan
  interval, and the post-cycle schedule call is deduped by the same interval +
  single-in-flight guard in `scheduleRaydiumPaperRefresh` — one entry point
  decides whether a refresh actually launches, and a slow Raydium request
  (forked fire-and-forget) never delays the Meteora cycle. A SQLite partial
  unique index enforces at most one open position per pool, and each row
  stores the entry quote-token USD price used for quote-movement mark scaling.
  Closes are persisted before entries and a failed close write skips entries
  admitted on that released capacity. A paper-book read failure skips the
  refresh (never resets cash/cap to an empty book), duplicate observations are
  deduped before opening, and row-write failures are logged and excluded from
  the `Raydium paper` log/summary without blocking the Meteora scan cycle.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `RAYDIUM_PAPER_ENABLED` | `false` | Opt-in paper-only Raydium CLMM lane (also requires `PAPER_TRADING=true`). |
| `RAYDIUM_PAPER_PORTFOLIO_USD` | `1000` | Virtual starting portfolio (USD). |
| `RAYDIUM_PAPER_ENTRY_SIZE_USD` | `100` | Simulated entry size (USD). |
| `RAYDIUM_PAPER_MAX_OPEN_POSITIONS` | `3` | Max simultaneous open paper positions (1–20). |
| `RAYDIUM_PAPER_TOP_K` | `20` | Top Raydium pools fetched/considered per refresh (1–100). |
| `RAYDIUM_PAPER_REFRESH_INTERVAL_MS` | `60000` | Refresh interval (min 10000 ms). |
| `RAYDIUM_PAPER_MIN_TVL_USD` | `20000` | Admission TVL floor (USD). |
| `RAYDIUM_PAPER_MIN_FEE_APR_PCT` | `50` | Admission 24h fee APR floor (%). |
| `RAYDIUM_PAPER_MIN_POOL_AGE_HOURS` | `24` | Admission pool-age floor (hours). |
| `RAYDIUM_PAPER_RANGE_HALF_WIDTH_PCT` | `0.15` | Simulated range half-width fraction (0.01–0.99). |
| `RAYDIUM_PAPER_TAKE_PROFIT_PCT` | `0.1` | Equity take-profit threshold fraction. |
| `RAYDIUM_PAPER_STOP_LOSS_PCT` | `0.15` | Equity stop-loss threshold fraction (0.01–1). |
| `RAYDIUM_PAPER_MAX_HOLD_HOURS` | `12` | Timebox exit (hours, 1–720). |

## Observability

- Engine log line `Raydium paper` reports opened positions, closed positions
  (reason + realized PnL), and a book summary.
- `prism raydium-paper` prints a read-only text report; `--json` emits
  `{ ok, summary, positions }`. It reads `raydium_paper_positions` directly
  from the SQLite file in readonly mode (no migrations, WAL switch, chmod, or
  DB creation); a missing DB/table yields an empty book.
  `prism raydium-paper reset [--json]` explicitly deletes only this book's
  rows and bumps its reset generation so an in-flight engine refresh aborts
  stale writes (same pattern as `prism dlmm-pro-paper reset`). Closed rows
  older than `PAPER_BOOK_RETENTION_DAYS` (default 30) are pruned daily and
  by `prism db compact`; open rows are never pruned.
- Table rows carry entry price/range, deposited/current value, cumulative
  fees, entry fee APR/TVL/fee rate/age, timestamps, close reason, and realized
  PnL for offline analysis.

## Explicit non-goals / live follow-up

- **No Raydium execution.** No position NFTs, on-chain ticks, swaps, fee
  claims, settlement, or signing. Live execution is a separate design that
  must add venue selection/risk calibration, a Raydium CLMM execution adapter,
  on-chain position accounting/settlement, and its own safety/risk gates and
  formal invariants. Nothing here should be flipped live by removing the
  `PAPER_TRADING` guard. (A disabled-by-default live seam now exists —
  `docs/raydium-live-clmm.md` — but it is not wired into the scan loop and
  the SDK port is not pinned; see its approval-required enable checklist.)
- **No panic-exit/MEV/OHLCV modeling**, no multi-position per pool (today one
  open per pool), and no compounding/scale-in. Fee-share and range models are
  approximations, not on-chain liquidity simulation.
- **Not comparable to Meteora PnL** until the paper lane accumulates its own
  cohort; it is a shadow book, not part of the primary portfolio or status
  totals.

## Formal verification

The lane's bookkeeping/gate invariants are modeled in `native/tla/RaydiumPaper.tla`
with `scripts/tla-verify.sh` entries:

- **Fixed pass**: `RaydiumPaperFixed` (paper-only gate, one-open-per-pool,
  slot cap, no same-cycle re-entry, signed-realized virtual cash book, realized
  close-cost identity, exit precedence, entry cash guard), plus
  `RaydiumPaperGateOff` and `RaydiumPaperDisabled` proving disabled/live modes
  run no lane transitions.
- **Negative controls (must fail exactly one invariant)**:
  `RaydiumPaperBuggy` (`AvailableCashMatchesSignedBook` — clamping losses to 0),
  `RaydiumPaperOmitCostsBuggy` (`RealizedMatchesIdentity` — omitting close costs),
  `RaydiumPaperGateBuggy` (`PaperOnlyGate` — bypassing the paper-only gate).
- The model bounds the universe to 2 pools with `MaxOpenPositions=1`, 2 cycles,
  and abstracts the CLMM mark/fee math to finite choices; observation fetching,
  stale-observation timebox, admission floors, fee-share math, and persistence
  are not part of the TLA model (covered by the tests below). Each modeled
  pool is one Boolean slot, so `OneOpenPerPool` is checked as `OpenCount <= 2`
  and is structural only; duplicate/unique-index/upsert enforcement is covered
  by the DB tests below.
- **Lean kernels/laws**: `native/lean/PrismFormal/Kernels.lean` +
  `Laws.lean` define `raydium_paper_runs`, `raydium_candidate_admitted`,
  `raydium_exit_reason`/`raydium_exit_c`, `raydium_close_costs_c`,
  `raydium_realized_gain_c`/`raydium_realized_loss_c` and 52 paper-lane
  `raydium_*` laws; `bench/lean-parity.test.ts` checks the parity blocks
  against the real TS functions (including the inclusive take-profit/stop-loss
  boundaries). LP mark (including quote-USD scaling)/fee-share/accrual float
  math and stale-observation/read-failure paths are covered by TS
  property/E2E tests, not kernelized.
- Project check skill and coverage record:
  `.opencode/skills/verify-raydium-paper/SKILL.md`. Run:
  `bun run verify:tla && bun run verify:lean && bun run test -- bench/raydium-paper-service.test.ts bench/raydium-paper-e2e.test.ts bench/raydium-paper-cli.test.ts bench/lean-parity.test.ts`.

## Tests

- `bench/raydium-paper-service.test.ts` — pure math/decision tests: LP mark
  invariants (entry = deposit, in/out-of-range, quote-USD scaling/ratio-1
  fallback), fee share cap, accrual guards, inclusive exit boundaries/costs,
  candidate ranking/filtering, virtual cash ledger, duplicate-observation
  dedupe, non-finite-config fail-closed, stale-observation timebox exit, and
  deterministic `fast-check` fuzzing.
- `bench/raydium-paper-e2e.test.ts` — DB round-trip/read-only CLI helper,
  real program-cycle E2E proving paper entries persist in the isolated table
  while live adapter/wallet/Meteora positions/audit remain untouched, the
  `PAPER_TRADING` guard, exit processing from a pre-seeded position, timebox
  close with missing observations, close-persistence-failed entries skipped,
  paper-book read-failure skip, and fail-open behavior on provider/write errors.
- `bench/raydium-paper-cli.test.ts` — spawned `prism raydium-paper`
  subprocess report E2E (seeded book, tiny-price formatting, closed-order
  sorting, missing DB, legacy DB untouched).
- `bench/raydium-paper-refresh-loop.test.ts` — lifecycle-owned venue paper
  refresh loops: only the enabled lane forks from the program fiber, never in
  live mode, and shutdown interrupts all three loops.
- Formal: `native/tla/RaydiumPaper.tla` + 6 configs, `native/lean/PrismFormal/Kernels.lean`
  / `Laws.lean` (`raydium_*`), `bench/lean-parity.test.ts` (Raydium paper/live
  parity blocks).
