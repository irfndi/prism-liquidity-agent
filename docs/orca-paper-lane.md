# Orca paper-only Whirlpool lane (prototype)

Opt-in simulation lane that paper-trades Orca Whirlpool pools using the
read-only Orca API v2 provider (`engine/orca-market-service.ts` over
`engine/venues/orca-readonly.ts`). It is a prototype to observe whether Orca
opportunities would have been worth entering — it is **not** a live trading
venue and cannot sign or submit transactions. Whirlpool is the closest
ranged/NFT semantic match to DLMM, which is why it follows the Raydium paper
lane's shape.

The shared mark/fee/exit/book math lives in the CLMM paper kernel
(`engine/venues/clmm-paper-kernel.ts`, also used by the Raydium CLMM lane);
`engine/orca-paper-service.ts` keeps only Orca-specific admission, tick-bound
shaping, and row mapping. `engine/venue.ts` declares
`orca-whirlpool` `paper-only` by construction.

## Safety boundary

- **Paper only.** The lane runs only when BOTH `ORCA_PAPER_ENABLED=true` AND
  `PAPER_TRADING=true`. Enabling it outside paper trading is refused at config
  load (the unified venue paper-lane guard shared with the Raydium and DLMM
  Pro paper lanes); the lifecycle fork and runtime schedule check remain
  defense-in-depth and never open/exit anything in live mode.
- **Isolated ledger.** Simulated positions live in `orca_paper_positions`
  (schema v44), with their own virtual portfolio ledger. Nothing writes
  `positions`, `position_events`, `trackedPositions`, Meteora paper cash, the
  Meteora `audit` table, or the Raydium paper book. Live adapter methods and
  wallet keys are never touched.
- **Read-only data.** Observations come from the keyless Orca API v2 provider
  (paced/cached/circuit-broken/fail-open) plus best-effort DexScreener pair
  metadata for pool age and token USD prices. The paper lane never makes a
  wallet RPC write or a swap quote.
- **Separate from Meteora and Raydium paper trading.** Orca paper entries use
  `ORCA_PAPER_PORTFOLIO_USD` (default $1000) and
  `ORCA_PAPER_ENTRY_SIZE_USD` (default $100). A lifecycle-owned background
  loop refreshes at the Orca cadence independently of the scan interval; the
  post-cycle schedule call is deduped by the same interval + single-in-flight
  guard, and refreshes run fire-and-forget so they cannot delay or alter
  Meteora (or Raydium/DLMM Pro paper) decisions.

## Simulation model

Deliberately small and conservative; documented assumptions are the honest
limitations of a data-only prototype (no on-chain Whirlpool position/NFT read):

- **Native price:** derived from the Whirlpool tick, never from token USD
  prices, so the scale is identical at entry and at every later mark:
  `priceNative = 1.0001^tick × 10^(decimalsX − decimalsY)` (tokenY per
  tokenX, human units). Unknown decimals → null price → fail-closed
  admission (guessing decimals would silently rescale stored ranges).
- **Range:** entry constructs a percentage price band around the observed
  native price: `[entry × (1 − halfWidth), entry × (1 + halfWidth)]`, default
  ±15% (`ORCA_PAPER_RANGE_HALF_WIDTH_PCT`). Spacing-aligned tick bounds are
  recorded on the row for transparency; they do not drive the mark.
- **Mark value:** constant-liquidity concentrated-LP value formula for
  `[lower, upper]` normalized so the entry price values the position exactly
  at `depositedUsd` (standard IL/token-exposure shape; fees tracked
  separately). The position stores the entry quote-token (tokenY) USD price;
  when both entry and current quote-token USD prices are finite positive, the
  mark is scaled by `currentQuoteUsd / entryQuoteUsd`. If either is
  null/invalid (including legacy rows), the scale is 1. Invalid native
  prices fall back to the deposited basis, never NaN.
- **Fee accrual:** while `currentPrice` is inside the range, accrue
  `fees24hUsd × share × elapsed / 24h`, where
  `share = clamp((deposited / tvl) × concentration, 0, 1)`,
  `concentration = clamp(2 / rangeSpanFraction, 1, 5)`, and elapsed is capped
  at `2 × refreshIntervalMs` (same anti-lump guard as Meteora paper
  accrual). Out-of-range, zero-fee, zero-TVL, and invalid windows accrue
  exactly 0. Orca fees are claimable (`feeOwedA/B`), never embedded in an LP
  token, so accrued paper fees are genuinely additive PnL here (unlike
  fungible-LP venues). The share is an estimate (no on-chain liquidity
  distribution), so treat fee numbers as a prototype estimate.
- **Admission filters (defaults):** venue `orca-whirlpool`, positive
  tick-derived price, tick spacing > 0, known current tick, usable fee tier
  (known, ≥ 0 ppm), both token decimals known, active in-range liquidity > 0,
  no Orca safety flag (`hasWarning=true` or a blocked warning rejects),
  TVL ≥ $20,000, 24h fee APR ≥ 50%, pool age ≥ 24h, positive volume; ranked
  by fee APR desc (TVL desc, pool address asc tiebreak); one open position
  per pool; max 3 open positions; entries stop when virtual cash is
  exhausted. Admission is evaluated Blood primary by the `clmm-paper` family's
  `orca_candidate_admitted` kernel through the shared
  `engine/blood-clmm-paper-kernels.ts` dispatch (integer cents/hundredths
  projection); if the Blood worker is unavailable, admission fails CLOSED (no
  new entry; open positions still mark and exit). Pool age is
  DexScreener-enriched (Orca publishes none); unknown
  age fails closed against the floor.
- **Exit rules:** evaluated on equity (`currentValueUsd + cumulativeFeesUsd`)
  in priority order: stop-loss (`equity ≤ deposited × (1 − 15%)`),
  take-profit (`equity ≥ deposited × (1 + 10%)`), timebox (`age ≥ 12h`).
  Thresholds are inclusive with precision-aware comparisons. On exit,
  `realizedPnlUsd = currentValue + fees − deposited − paperCloseCostsUsd`
  (round-trip swaps 0.5% each leg, daily harvest $0.01, 5% fee conversion
  haircut, $0.001/tx — the existing paper close-cost model). A missing or
  unpriced pool observation still evaluates exits at the stored mark/fees,
  so a timebox exit fires on age alone and a dead pool cannot lock a
  slot/cash forever.
- **Persistence/restart:** the engine loads all rows from
  `orca_paper_positions` each refresh; open rows are marked/accrued/exited,
  then candidates are opened within remaining slots and virtual cash
  (`portfolioUsd + realizedPnl − openDeposited`, signed losses included, and
  non-finite config values fail closed). A lifecycle-owned background loop
  refreshes at the configured Orca cadence (default 60s,
  `ORCA_PAPER_REFRESH_INTERVAL_MS`, min 10s) independently of the Meteora
  scan interval, preserving both gates, the single-flight guard, the 2×
  anti-lump accrual cap, and shutdown interruption. A SQLite partial unique index
  enforces at most one open position per pool. Closes are persisted before
  entries, and a failed close write skips entries admitted on that released
  capacity. A paper-book read failure skips the refresh (never resets
  cash/cap to an empty book), duplicate observations are deduped before
  opening, and row-write failures are logged and excluded from the
  `Orca paper` log/summary without blocking the Meteora scan cycle.
- **Observed pools:** when `ORCA_PAPER_POOLS` is set (comma-separated pool
  addresses), those pools are fetched by address via the verified
  single-pool endpoint; otherwise the top-`ORCA_PAPER_TOP_K` list endpoint
  is used (best-effort: an unparseable list response yields no candidates,
  fail-open — exits still evaluate at stored marks).

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `ORCA_PAPER_ENABLED` | `false` | Opt-in paper-only Orca Whirlpool lane (also requires `PAPER_TRADING=true`). |
| `ORCA_API_URL` | (built-in) | Base-URL override for the Orca API v2 client (keyless read-only). |
| `ORCA_PAPER_POOLS` | (empty) | Optional comma-separated Whirlpool pool addresses to observe; empty = top-pools list. |
| `ORCA_PAPER_PORTFOLIO_USD` | `1000` | Virtual starting portfolio (USD). |
| `ORCA_PAPER_ENTRY_SIZE_USD` | `100` | Simulated entry size (USD). |
| `ORCA_PAPER_MAX_OPEN_POSITIONS` | `3` | Max simultaneous open paper positions (1–20). |
| `ORCA_PAPER_TOP_K` | `20` | Top Orca pools fetched/considered per refresh (1–100). |
| `ORCA_PAPER_REFRESH_INTERVAL_MS` | `60000` | Refresh interval (min 10000 ms). |
| `ORCA_PAPER_MIN_TVL_USD` | `20000` | Admission TVL floor (USD). |
| `ORCA_PAPER_MIN_FEE_APR_PCT` | `50` | Admission 24h fee APR floor (%). |
| `ORCA_PAPER_MIN_POOL_AGE_HOURS` | `24` | Admission pool-age floor (hours). |
| `ORCA_PAPER_RANGE_HALF_WIDTH_PCT` | `0.15` | Simulated range half-width fraction (0.01–0.99). |
| `ORCA_PAPER_TAKE_PROFIT_PCT` | `0.1` | Equity take-profit threshold fraction. |
| `ORCA_PAPER_STOP_LOSS_PCT` | `0.15` | Equity stop-loss threshold fraction (0.01–1). |
| `ORCA_PAPER_MAX_HOLD_HOURS` | `12` | Timebox exit (hours, 1–720). |

## Observability

- Engine log line `Orca paper` reports opened positions, closed positions
  (reason + realized PnL), and a book summary.
- `prism orca-paper` prints a read-only text report; `--json` emits
  `{ ok, summary, positions }`. It reads `orca_paper_positions` directly
  from the SQLite file in readonly mode (no migrations, WAL switch, chmod,
  or DB creation); a missing DB/table yields an empty book.
  `prism orca-paper reset [--json]` explicitly deletes only this book's
  rows and bumps its reset generation so an in-flight engine refresh aborts
  stale writes (same pattern as `prism dlmm-pro-paper reset`). Closed rows
  older than `PAPER_BOOK_RETENTION_DAYS` (default 30) are pruned daily and
  by `prism db compact`; open rows are never pruned.
- Table rows carry entry price/tick/range, deposited/current value,
  cumulative fees, entry fee APR/TVL/fee tier (ppm)/age, timestamps, close
  reason, and realized PnL for offline analysis.

## Explicit non-goals / live-adapter prerequisites (approval required)

**No Orca execution exists in this lane, and removing the `PAPER_TRADING`
guard must never be how live trading ships.** Live Whirlpool execution is a
separate, operator-approved milestone. Prerequisites and known risks:

1. **SDK/stack decision.** The legacy `@orca-so/whirlpools-sdk` (web3.js v1)
   fits this repo; the new `@orca-so/whirlpools` requires `@solana/kit`
   (v2 primitives). Pin one SDK, keep its imports inside the venue adapter,
   and verify program-ID allowlisting (`whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc`).
2. **Position NFT identity.** Whirlpool positions are NFT-keyed PDAs
   (`fetchPositionsForOwner` scans both token programs). Reconcile must match
   by NFT mint/position PDA per venue rules, never by DLMM `positionPubKey`
   semantics; two positions on one pool stay distinct rows.
3. **Tick math.** Exact tick/sqrt-price/liquidity ↔ token-amount math (tick
   spacing multiples, decimal adjustment, rounding that never overstates
   withdrawable principal) must come from the pinned SDK or exact bigint
   math with property tests — the float helpers in `engine/venue-math.ts`
   are read-only approximations and must not size live deposits.
4. **Collect fees/rewards.** Fees (`feeOwedA/B`) and up to 3 rewards collect
   via `harvestPosition`/`harvestAllPositionFees`; pending atomics must be
   read before collecting and credited like DLMM's exit sweep (never folded
   into principal marks). Adaptive-fee and Splash (tick spacing 32896) pools
   need their actual fee state read, not a constant tier.
5. **Exit blocking / partial failure.** `closePosition` collects, removes
   liquidity, and burns the NFT atomically in SDK terms, but a broadcast or
   confirmation failure leaves a live position: the row must stay open as
   pending exposure until chain resolution (phantom-row guard), realized
   stays NULL until both legs price, and rent refund is part of the measured
   exit delta exactly like DLMM's both-legs-or-NULL rule.
6. **Settlement.** Withdrawn non-SOL/non-stable legs become settlement jobs;
   native SOL delta vs wSOL holdings must be composed without double-count
   (direct-leg composition), and settlement actualization must revise spot
   pricing at the $0.05 audit epsilon as on DLMM.
7. **Reconcile + stale reads.** Per-venue reconcile (chain-authoritative
   removal, add-only fallbacks) and the stale-position-read guard must key
   off the Whirlpool position reference; a failed/unpriced read returns null
   (never 0/last mark) and suppresses mark-dependent exits/adds.
8. **Loss cap / risk calibration.** Whirlpool paper cohorts must accumulate
   before any live sizing: loss cap, min-ticket, exit-impact probe, and
   drawdown gates inherit DLMM thresholds only after measured paper evidence;
   Orca `hasWarning`/blocked flags are pre-filters, not substitutes for the
   per-pool safety screen (blacklist/freeze/token-risk on-chain).
9. **Entry overhead.** NFT mint + token account + position rent and prep
   swaps must be measured from the wallet delta (NULL when unmeasured, never
   fabricated 0) so realized PnL is like-measured on both sides.

**Live-enable checklist (all approval-required, none done by this lane):**
pinned SDK + adapter behind venue router with program-ID allowlist;
simulation/preflight for every tx; measured entry overhead + both-legs-or-NULL
exit pricing with settlement composition; per-venue reconcile and stale-read
wiring; risk-gate calibration on a mature Orca paper cohort; formal
extensions (positive + negative controls) for any new invariant; tiny-size
live smoke behind explicit operator config; `prism audit-pnl` clean on
Whirlpool fixtures including loss closes.

## Formal verification

The lane's bookkeeping/gate invariants mirror the Raydium paper lane and are
modeled the same way:

- **TLA+**: `native/tla/OrcaPaper.tla` with `scripts/tla-verify.sh` entries:
  `OrcaPaperFixed` / `OrcaPaperGateOff` / `OrcaPaperDisabled` (must pass) and
  `OrcaPaperBuggy` (`AvailableCashMatchesSignedBook`),
  `OrcaPaperOmitCostsBuggy` (`RealizedMatchesIdentity`),
  `OrcaPaperGateBuggy` (`PaperOnlyGate`) (must fail exactly one invariant).
  The model bounds the universe to 2 pools with `MaxOpenPositions=1`, 2
  cycles, and abstracts mark/fee math to finite choices; observation
  fetching, admission floors, fee-share math, and persistence are covered by
  the TS tests. `OneOpenPerPool` is structural in the model; the DB partial
  unique index is covered by the DB tests.
- **Lean**: `orca_paper_runs`, `orca_candidate_admitted` (with Whirlpool
  decimals/liquidity/safety projections), `orca_exit_reason`/`orca_exit_c`,
  `orca_close_costs_c`, `orca_realized_gain_c`/`orca_realized_loss_c` and 54
  `orca_*` laws in `native/lean/PrismFormal/{Kernels,Laws}.lean`, dispatched
  in `native/lean/Main.lean`; `bench/lean-parity.test.ts` (Orca blocks)
  checks TS↔Lean parity over the real TS functions. Float mark/accrual math
  and provider paths are covered by TS property/E2E tests, not kernelized.
- Project check skill: `.opencode/skills/verify-orca-paper/SKILL.md`. Run:
  `bun run verify:tla && bun run verify:lean && bun run test -- bench/orca-paper-service.test.ts bench/orca-paper-e2e.test.ts bench/orca-paper-cli.test.ts bench/lean-parity.test.ts`.

## Tests

- `bench/orca-paper-service.test.ts` — pure math/decision tests: tick→price
  derivation, snapshot conversion + Dex enrichment, LP mark invariants,
  quote-USD scaling, fee share cap, accrual guards, active-liquidity
  parsing, admission fail-closed matrix (unknown decimals/tick/fee/age,
  warning/blocked), inclusive exit boundaries/costs, lane ranking, virtual
  cash, duplicate dedupe, non-finite-config fail-closed, stale-observation
  timebox, and deterministic `fast-check` fuzzing.
- `bench/orca-paper-e2e.test.ts` — DB round-trip/read-only CLI helper,
  real program-cycle E2E proving paper entries persist in the isolated
  table while live adapter/wallet/Meteora positions/audit remain untouched,
  configured-pools fetching, both gate negative controls
  (`ORCA_PAPER_ENABLED=false`, `PAPER_TRADING=false`), timebox close with
  missing observations, close-persistence-failed entries skipped,
  paper-book read-failure skip, and fail-open on empty provider.
- `bench/orca-paper-cli.test.ts` — spawned `prism orca-paper` subprocess
  report E2E (seeded book, tiny-price formatting, closed-order sorting,
  missing DB, legacy DB untouched), artifact in `bench/tmp-e2e/`.
- `bench/orca-paper-refresh-loop.test.ts` — lifecycle-owned Orca cadence loop
  (both paper gates, interval floor, shutdown interrupt).
- Formal: `native/tla/OrcaPaper.tla` + 6 configs, Lean `orca_*` laws,
  `bench/lean-parity.test.ts` (Orca parity blocks).
