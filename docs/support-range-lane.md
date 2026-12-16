# Support-anchored asymmetric range lane (paper-first A/B)

Status: **opt-in, paper-only by code, default OFF**. No live profile or deploy
is enabled by this lane. Implementation: `engine/support-range.ts`; wiring:
`engine/program.ts`, `engine/config-service.ts`, `engine/entry-sizing.ts`,
`engine/adapter-service.ts`; profile: `profiles/paper-support-range.toml`.
Normative env reference: `docs/environment.md` (defaults live in
`engine/config-service.ts`).

## Hypothesis

Operator playbook under test: normal-lane Meteora DLMM ranges usually sit
about **−50% below the active bin** on the lower side with a **50:50 quote/base
USD split**; when price is at an extreme peak after a significant rally and
support is far below, widen the lower side toward **−70%** so the correction
bounce keeps earning fees instead of leaving the position out of range at the
lower bound. The upper side stays a modest band around the active bin.

The A/B question against the existing symmetric volatility-adaptive range:
does a support-anchored, wider-downside asymmetric band improve net PnL and
reduce lower-bound OOR / IL dominance enough to justify the wider capital
footprint and lower fee density?

## Scope and safety boundary

- **Normal-lane ENTER only** (`positionMode` unset). Launch/runner, hot-window,
  fallen-angel, idle-redeploy, and generic Phase-2 rebalances keep their
  existing behavior; a support-range position still goes through every existing
  EXIT gate (IL dominance, fee/IL, trailing stop, loss cap, OOR cooldown, TVL
  drop, age/starvation, TA exhaustion, token breaker).
- **Opt-in + paper-only**: `SUPPORT_RANGE_ENABLED` defaults `false`; config
  load **dies** if it is `true` outside `PAPER_TRADING=true` (same discipline as
  `SOL_BID_RESEARCH_ENABLED`), so a live `.env` cannot accidentally run it.
  Use isolated `PRISM_CONFIG_DIR` + `PRISM_DATA_DIR` (DB + logs; set
  `SQLITE_DB_PATH` if you want the DB file explicit) for the A/B book — the
  config dir alone does NOT isolate the DB/logs.
- **No weakened gates**: risk sizing/allocation, blacklist/freeze/token-risk,
  volume authenticity, fee/IL floor, TA ENTER damper (including
  extended-top/broken-support), exit-impact probe, single-sided-meme guard,
  entry-range guard, stale-read guard, and SOL wallet-reserve gate stay on.
  The support-range mode only chooses bin bounds, records the allocation
  target, and adds two deterministic lifecycle exits (below).

## Range math

Let `P` be the pool active price, `binStep` the DLMM bin step, and
`s = 1 + binStep / 10000` (each bin multiplies price by `s`). A bin `k` below
the active bin has price `P * s^-k`; a bin `k` above has `P * s^k`.

1. **Target lower drop** `D` (fraction below `P`):
   - `defaultLowerPct` (default **0.50**) when no credible support and no
     extreme-peak signal is known.
   - If TA/history is **unknown** (cold Gecko history, junk, disabled/no bars):
     `D = defaultLowerPct`; an unknown signal **never** widens and **never**
     fabricates a support level.
   - **Credible support** = nearest level strictly below current price from:
     daily Fib retracement support (`assessTaSignal.supportPrice`, skipped when
     `brokenSupport`), or an **up-direction** Supertrend line from the intraday
     timeframe context (same 15m/1h/2h aggregation as bonus-stage). Nearest
     (highest) level below price wins. If daily support is broken, the whole
     support selection fails closed to unknown/default.
   - If credible support is found: `D = supportDrop` when support is at/beyond
     the default band (`support-far-below`); if support is farther than
     `extendedLowerPct`, cap at `extendedLowerPct` (`support-far-capped`).
     A nearer credible support follows its location (`support`).
   - **Extreme peak / extreme rally**: a known TA signal with `extendedTop`,
     Bollinger `%B >= 1`, or `athProximity >= SUPPORT_RANGE_ATH_EXTREME_PROXIMITY`
     (default 0.95) sets `D = extendedLowerPct` (default **0.70**), even if
     support is nearer. This is still subject to the existing TA ENTER gate; a
     profile that keeps `TA_GATE_ENABLED=true` will still reject a classic
     exhaustion top. Unknown TA never triggers this.
   - `extendedLowerPct` is validated ≥ `defaultLowerPct` (inverted band warns
     and clamps to the default); both are bounded `0.05–0.95`.
2. **Upper band** `U = SUPPORT_RANGE_UPPER_PCT` (default **0.05**, bounded
   `0–0.5`, price rise above `P`).
3. **Bin alignment and active margin**:
   - `lowerBins = ceil( -ln(1 - D) / ln(s) )`
   - `upperBins = ceil( ln(1 + U) / ln(s) )` (0 when `U = 0`), then both sides
     are floored at **2 bins**. The Meteora two-sided `entry-range-guard`
     requires an active-bin slippage margin ≥ 1 bin (active bin strictly
     inside), so 1-bin edges would be rejected or risk a zero-fill.
   - Bounds are integer bins: `lowerBinId = activeBinId - lowerBins`,
     `upperBinId = activeBinId + upperBins`. The lower bin price is ≤ the
     support/target price (range covers down to support).
4. **Width caps** (fail-closed):
   - Inclusive width `lowerBins + upperBins + 1` is capped at
     `min(MAX_SINGLE_POSITION_WIDTH_BINS = 70, MAX_REBALANCE_RANGE_BINS + 1)`.
   - If over cap, reduce the upper side toward its 2-bin minimum first (keeps
     downside/support coverage) and only then reduce the lower side; record
     `widthClamped: true` and the actual aligned drop/rise in the ENTER audit
     payload.
   - Invalid bin/price/config inputs return `null` and the caller falls back to
     the standard risk-capped symmetric range — no guessed bounds are broadcast.
   - Feasibility note: at `binStep = 100`, a −50% lower band needs ~70 bins
     before any upside; with the 70-bin inclusive cap the actual band clamps
     slightly. The paper profile sets `MARKET_SCAN_MIN_BIN_STEP = 100` (the
     market-gate validated ceiling) so the coarse end of admitted pools can
     approach −50%; −70% fits on coarse pools (~`binStep ≥ 185`). Width
     clamping is explicit in metadata/audit, never silent.

## 50:50 quote/base allocation target

- Shared target constant `TWO_SIDED_ENTRY_LEG_SPLIT_PCT = 0.5` in
  `engine/entry-sizing.ts`; both the live adapter (`requestedEntryLegAmounts`
  / `resolveEntryDeposit`) and the paper executor (`paperEntryLegSplit`) use
  `splitTwoSidedEntryLegsUsd`, so a two-sided ENTER requests half the USD
  position in base token X and half in quote token Y, and both paths record the
  same split.
- **Wallet-leg constraints / fallback**: the 50:50 target is honored only when
  both wallet legs can fund their half. If one leg is short but the held leg
  covers the full position size, the adapter's existing native single-sided
  fallback funds the full size in the held leg (non-major held legs remain
  subject to the `[single-sided-meme]` fail-closed guard); if neither leg can
  fund the entry, the adapter fails closed (or `AUTO_SWAP_ENTRY` may fund a
  deficit, unchanged). Balances are read from chain; nothing is fabricated.
- For support-range entries the TA limit-proxy / TP-re-arm forced-single-sided
  shifts are not applied (bounds stay two-sided around the active bin); the
  profile also sets `TA_LIMIT_PROXY_ENABLED=false`. Funding-driven single-sided
  fallback remains available at the adapter.
- All entry-impact/safety gates (`EXIT_IMPACT_*`, IL, token-risk, risk caps)
  still run after sizing; the allocation target never bypasses them.

## Support invalidation and timebox (paper A/B safety)

On ENTER the plan is persisted in metadata `support_range:<positionId>`
(entry price, target/actual bands, anchored support level/source, allocation
target). On each cycle, for enabled paper lane positions with parseable
metadata:

- **`[support-range-invalidation]`** EXIT (confidence 1) when current price
  falls below `anchoredSupport × (1 - SUPPORT_RANGE_INVALIDATION_STOP_PCT)`
  (default 8%; `0` disables). Only the support level anchored at entry is used
  — current TA is not re-guessed. Unknown/absent support level → this leg does
  not fire; other gates still apply.
- **`[support-range-timebox]`** EXIT (confidence 1) when position age reaches
  `SUPPORT_RANGE_MAX_HOLD_MS` (default `0` = off; profile sets 72h) to bound
  the A/B comparison window.
- **Invalid mark policy**: support invalidation is mark-dependent and is
  skipped when `currentPrice` is zero, negative, or non-finite; the age-based
  timebox still fires. A paper close then settles at the existing cost-basis
  fallback (`depositedUsd`, so no guessed market move is booked) and records
  `price: null` plus `markInvalid: true` / `settlementMarkSource: "cost-basis"`
  in the EXIT event metadata — never a `0`/`NaN` price. Invalid marks are not
  persisted into snapshots.
- Persisted metadata malformed/missing → fail-closed no support-range exit
  (other risk/OOR/trailing exits still run).

These lifecycle exits sit in the deterministic lifecycle EXIT tier alongside
FA/launch/TP lifecycle exits. Existing safety exits are not suppressed or
reordered for other lanes.

## Tradeoffs and assumptions

- **Fee density vs OOR/IL**: concentrating liquidity near/below market raises
  active-bin fee share, but a −50% to −70% band spreads liquidity over many
  bins; per-bin fee density is lower than a tight symmetric range and the
  position is long the base token through a drawdown. Support anchoring aims to
  put the lower edge where a bounce is more likely, reducing lower-bound OOR
  and realized IL, but a support break carries drawdown risk (hence
  invalidation/timebox + loss cap).
- **Asymmetric exposure**: the band spans far more bins below than above, so
  with 50:50 USD funding the position's liquidity distribution is inherently
  asymmetric; a sustained rally above the modest upper band realizes upside OOR
  (fee earning stops) while a correction bounce back into the band earns fees.
- **Assumptions**: Gecko daily/intraday OHLCV is available and fresh enough for
  TA support selection; `activeBinId`/`binStep`/`currentPrice` are valid pool
  facts; paper fill/accrual assumptions match existing paper accounting (no
  changes to fee/IL accounting or close cost models). Bin-math uses the pool's
  geometric bin step; stablecoin/USD valuation follows existing PnL rules.
- **Width cap constraint**: a true −70% band only fits within 70 bins on coarse
  bin steps; on finer pools the band clamps to the on-chain cap and the
  realized drop is recorded. Widening beyond 70 bins would require the
  unimplemented multi-account SDK position path and is out of scope.

## Evidence required before live promotion

Do **not** enable this lane live from this PR. Promotion needs operator
approval + a separate PR/config change after:

1. **≥30 paper closes over >7 days** on an isolated profile (and the usual
   ≥100 halt-green closes for the live book if the rolling realized-PnL halt
   is the promotion gate). Use the same $300 paper capital / $100 tickets /
   3 slots as `profiles/paper-support-range.toml`.
2. **PF / net PnL / IL / OOR comparison** against the symmetric-range paper
   baseline (`profiles/paper-aggressive.toml` or current live config in paper
   mode) over the same window and pool cohort:
   - realized win rate & profit factor (net of modeled close costs);
   - median/mean realized IL vs HODL and time-in-range;
   - lower-bound OOR exit count/rate and cooldown re-entry counts;
   - fee-semantics check (datapi-measured fees only; no modeled-fee reliance);
   - settlement/exit-impact/slippage review on any live-probed quote.
3. **Operator sign-off** on live bin-step bounds, ticket sizes, support
   invalidation/timebox values and risk caps, plus a reviewed live-enablement
   change (not this profile).

## Post-merge evaluation steps

1. Create an isolated paper dir and install the profile. **Set BOTH
   `PRISM_CONFIG_DIR` and `PRISM_DATA_DIR`** (and `SQLITE_DB_PATH`/`PRISM_LOGS_DIR`
   if you want them explicit) on every invocation — config/profile, `prism dev`,
   `prism status`, and `prism portfolio history`; `PRISM_CONFIG_DIR` alone does
   NOT isolate the paper DB/logs:
   ```bash
   export PRISM_CONFIG_DIR="$HOME/.config/prism-paper-support-range"
   export PRISM_DATA_DIR="$HOME/.local/share/prism-paper-support-range"
   export SQLITE_DB_PATH="$PRISM_DATA_DIR/prism.db"
   prism config profile profiles/paper-support-range.toml
   prism dev
   ```
   (Keep secrets in that config dir's `.env`; never copy the profile into a
   live dir. Use the same exports in every shell/command for this run:)
   ```bash
   prism status
   prism portfolio history
   ```
2. Run the symmetric-range baseline in a second fully isolated paper data dir
   over the same window/cohort (fresh config/data dirs, same exports):
   ```bash
   export PRISM_CONFIG_DIR="$HOME/.config/prism-paper-symmetric-baseline"
   export PRISM_DATA_DIR="$HOME/.local/share/prism-paper-symmetric-baseline"
   export SQLITE_DB_PATH="$PRISM_DATA_DIR/prism.db"
   prism config profile profiles/paper-aggressive.toml
   prism dev
   ```
   Invoke `prism status` and `prism portfolio history` for the baseline with that
   same baseline `PRISM_CONFIG_DIR`/`PRISM_DATA_DIR`/`SQLITE_DB_PATH` exported.
3. Verify each executed ENTER carries the `[support-range:...]` reasoning tag
   and `supportRange` metadata (lower/upper bins, reason, clamped flag), and
   that `support_range:<positionId>` metadata is present.
4. Compare cohorts with `prism portfolio history` / `prism status` and the
   paper SQLite rows (from each run's isolated `SQLITE_DB_PATH`): closes, PF,
   net PnL, IL vs HODL, OOR counts, support invalidation/timebox exits, and
   close costs. Require the promotion evidence above before opening any
   live-change PR.
