# SOL-denominated drawdown and PnL (2026-12-15)

Operator objective: **grow the amount of SOL held**, not merely the USD value.
This plan audits every USD/SOL accounting surface, designs a SOL-denominated
equity/drawdown twin that sits beside the existing USD gates, and records what
this slice implements versus what still needs explicit operator approval.

Status: design + telemetry slice implemented in this change. **No live
threshold, sizing, halt, or strategy default changes.** The SOL daily-drawdown
gate ships disabled; telemetry seeding ships enabled because it can only
observe (persist a baseline, log, display) — it never blocks, sizes, or exits.

## Audit: where USD vs SOL is used today

| Surface | Denomination today | Notes |
| --- | --- | --- |
| Per-position realized PnL | **Dual** (USD primary, SOL twin) | `entry_sol_price_usd` + `realized_pnl_sol` (migration v33), `computeRealizedPnlSol` in `engine/pnl.ts`. SOL is `proceeds/exitPrice − basis/entryPrice`, so SOL beta between entry and exit is stripped. NULL exactly when USD is NULL or a SOL price is missing. |
| Rolling realized-PnL halt | USD default, SOL opt-in | `REALIZED_PNL_HALT_SOL_THRESHOLD` (< 0 enables) sums `realized_pnl_sol`; nulls filtered, never zeroed (`engine/pnl-halt.ts`). |
| Daily drawdown pause | **USD only** | `MAX_DAILY_DRAWDOWN_PCT` (default 5) vs a persisted USD day baseline (`dailyBaseline:<wallet>:<instance>:equityUsd` metadata, seeded at rollover as `portfolioValueUsd − realizedTodayUsd`, empty-reap corrected via persisted seed contributions). Arming/resolution live in `engine/autonomous-runtime.ts` (`shouldTriggerSafetyPause`, `shouldAutoResolveDailyDrawdownPause`) and `evaluateDailyDrawdown` in `engine/program.ts`; reason `daily_drawdown`. |
| Risk gate 4 (drawdown) | USD only | `\|recentPnlUsd\| / portfolioValueUsd > 10%` blocks ENTER (`engine/risk-service.ts`). |
| Trailing stop / launch drawdown / position loss cap | USD only | Equity stock is `trailingEquityUsd` (mark + banked fees/rewards − recompounded) vs the USD peak `highestValueUsd` (`engine/cycle/launch-helpers.ts`); launch drawdown reads the same USD peak. |
| Sizing / allocation / min-ticket | USD only | `MAX_ENTRY_SIZE_USD`, per-pool allocation, lane caps, `MIN_ENTRY_SIZE_USD` are all USD tickets. The SOL-funded batch gate converts the USD ticket to lamports at the live SOL price (`engine/entry-sol-budget.ts`) — affordability in SOL, intent in USD. A fixed USD ticket buys fewer SOL after a SOL rally. |
| Wallet valuation | USD, fail-closed | One batched `fetchTokenPrices(useFallback: false)`; unpriced mints excluded (never a hardcoded SOL price); a last-observed live price bridges a transient miss for up to 1h **inside the wallet snapshot only**. `walletBalanceUsd` is read once per cycle (`reconcileCycleWallet`). |
| Portfolio equity / CLI display | USD equity; realized-SOL totals shown | `computePortfolioEquity` is USD; `prism portfolio` shows total realized SOL, `prism portfolio history` per-row SOL, explorer daily calendar is dual. `prism status` human output was USD-only. |
| `prism audit-pnl` | USD identity | Re-derives USD realized; SOL realized derives from the same identity components, so no separate SOL identity exists to audit. |
| Replay / backtest | USD only | `pool_snapshots` carries no SOL-price column, so historical SOL equity cannot be reconstructed from stored ticks. |
| Launch take-profit | USD default, SOL opt-in | `LAUNCH_TAKE_PROFIT_DENOMINATION=sol` strips SOL beta; unknown SOL prices disable the trigger (precedent for this design). |
| Fee yield | USD amounts; fee-APR % is a ratio | Fees/basis in one currency cancels; converting fees at claim-time vs basis at entry-time prices is the same approximation `computeRealizedPnlSol` already documents. |

Gaps for a SOL-growth objective:

1. There is **no SOL-denominated equity series or day baseline anywhere**.
   A day on which SOL rallies 20% while the strategy bleeds 5% of SOL value
   reads as USD *growth*; a day on which the strategy accumulates SOL while
   SOL crashes reads as a USD drawdown and can arm the pause.
2. The daily USD pause therefore both **masks** SOL losses (SOL rally) and
   **manufactures** pauses from SOL beta alone (SOL crash, flat SOL holdings).
3. Ticket sizing in USD means risk-per-position in SOL drifts inversely with
   the SOL price; nothing expresses "risk 0.5 SOL per entry".
4. Trailing-stop peaks are USD, so a SOL rally can keep a position's USD mark
   above its trailing threshold while its SOL value steadily bleeds.

## Model

### SOL-denominated equity

```
equitySol(t) = measuredEquityUsd(t) / solPriceUsd(t)
```

where `measuredEquityUsd` is the exact stock the USD gates use (liquid wallet
+ open-position marks) and `solPriceUsd(t)` is a **live** SOL price, resolved
per cycle through the same adapter price chain (`getTokenPrices` with
`useFallback: false`, price-cache ≤ 60s):

- Unknown, zero, negative, non-finite, or subnormal-overflowing prices make
  SOL equity **unknown (`null`)** — never the `SOL_PRICE_USD` config fallback.
  Dividing by the static config price would make SOL drawdown identically
  equal to USD drawdown (a constant denominator cancels), i.e. a duplicate
  gate wearing a SOL label.
- The wallet snapshot's 1h last-known grace is **not** reused for the SOL
  conversion price: the conversion must pair with the equity it denominates.
  A stale conversion price fabricates SOL drawdown. (The USD equity itself
  keeps its existing grace semantics unchanged.)
- Unpriced holdings are excluded from both denominations identically, so the
  pair is always like-measured. Native SOL needs no special case: it is part
  of `measuredEquityUsd`, and dividing by the SOL price returns its lamport
  amount (plus any last-known-grace approximation already inside the USD
  figure on a provider-miss cycle — such a cycle has no live conversion
  price in this design, so SOL equity is simply unknown that cycle).

Pure helpers live in `engine/sol-equity.ts` (`usdToSol`, `drawdownPct`,
`dualDailyDrawdown`, `solDailyDrawdownBreached`, unrealized/fee SOL twins).
They are deterministic, take the price as an injectable argument, and are
the parity surface for replay.

### Dual daily baselines

Seeded at the first cycle of each UTC day, persisted as additive metadata
keys beside the USD baseline (no schema migration: the baseline already
lives in generic metadata, and a second table would create a dual source of
truth):

- `dailyBaseline:<scope>:equitySol` — the SOL baseline.
- `dailyBaseline:<scope>:solPriceUsd` — the seed-time live SOL price (used
  for the empty-reap correction conversion, mirroring USD).

`baselineSol = equitySol(now) − Σ realized_pnl_sol(closed today)`, the exact
SOL mirror of the USD baseline (`portfolioValueUsd − realizedTodayUsd`), via
the new `getDailyRealizedPnlSumSol` read. If the live price or the SOL
realized sum is unavailable at seed time, the SOL baseline is unknown that
day (`null` persisted as an explicit empty sentinel so a previous day's
value can never resurrect against a new USD baseline) and the SOL gate is
quiet — fail-closed for the gate, fail-open for trading (USD unchanged).

Drawdowns are then computed per denomination:
`dd = max(0, (baseline − current) / baseline × 100)`, `null` when either
side is unknown.

### Gate semantics (recommendation)

**Additive dual gate, keep USD unchanged.** When `SOL_DAILY_DRAWDOWN_ENABLED`
is on, a SOL breach arms the same `daily_drawdown` safety pause (EXIT/HOLD
stay free; auto-resolution requires *both* denominations below their
thresholds, or a day rollover in canary). Enabling it can only pause more
often (union of the two breaches), never loosen the USD protection.

Trade-offs considered:

- **Replace USD with SOL** — the theoretically pure read of "grow SOL", but
  it drops fiat capital protection: a SOL crash with flat SOL holdings would
  never pause, even as USD equity (what pays for gas, subscriptions, and
  operator withdrawals) falls. Also makes the pause hostage to conversion
  price availability. Rejected for now; revisit only with telemetry evidence
  that USD breaches are pure beta noise on this book.
- **Additive (recommended)** — USD keeps doing fiat protection; SOL adds the
  strategy-alpha signal USD cannot see. Cost: strictly more pauses when
  enabled, so the SOL threshold must be calibrated wider than the USD one
  and validated in paper telemetry first.
- **Telemetry only, forever** — zero behavior risk, but then SOL drawdown
  never protects anything; the helpers and the switch exist precisely so
  the operator can promote it with data.

Why not drop USD gates: USD is the denomination of every external obligation
and of the operator's own accounting; SOL-price crashes are real fiat losses
even when SOL-unit holdings are flat. The two gates answer different
questions ("are we losing dollars?" vs "are we losing SOL?") and both
answers are actionable.

### Sizing, trailing stop, PnL display

- **Sizing (follow-up, approval-required):** a SOL ticket
  (`MAX_ENTRY_SIZE_SOL`) would express risk in the objective's own unit.
  Not implemented here — it changes every lane's sizing surface.
- **Trailing stop (follow-up, approval-required):** needs a persisted
  per-position SOL equity peak (new column) and interacts with the launch
  lifecycle; the pure drawdown helper here is denomination-generic so the
  follow-up is mechanical once approved.
- **Fee yield in SOL:** fees claimed are USD-priced at claim; converting at
  the current SOL price is an approximation (claim-time SOL amounts are not
  retained — same documented approximation as `computeRealizedPnlSol`).
  `feesClaimedSol` in `engine/sol-equity.ts` provides the conversion;
  fee-APR percentages are unit-free and unchanged.
- **Display:** `prism status` shows SOL equity and, when a SOL baseline is
  seeded and the live SOL price is known, today's SOL daily drawdown beside
  USD; `prism portfolio` shows SOL equity and realized SOL totals (it does not
  load the daily baseline or emit daily SOL drawdown). Status JSON always
  includes the `solEquity` object, with `equitySol: null` and
  `dailyDrawdownPctSol: null` when SOL equity/drawdown are unknown; human
  output omits unavailable lines.

### Replay parity

Replay ticks carry no SOL price (no snapshot column), so SOL equity in
replay is unknown by construction — the same fail-closed rule as live.
`engine/sol-equity.ts` is shared pure code; when snapshot capture gains a
SOL-price column (separate approval), replay consumes the identical helpers.

## Implemented in this slice

- `engine/sol-equity.ts` — pure USD↔SOL valuation, drawdown, gate predicate,
  unrealized/fee SOL twins; deterministic fuzz coverage.
- `engine/autonomous-runtime.ts` — SOL baseline load/persist (additive
  metadata keys, empty-sentinel clearing), dual-aware
  `shouldTriggerSafetyPause` / `shouldAutoResolveDailyDrawdownPause`
  (optional SOL inputs; absent = legacy USD behavior bit-identical).
- `engine/program.ts` — per-cycle live SOL price resolution (only when
  SOL telemetry or the gate is enabled; failure → unknown, USD untouched),
  SOL baseline seeding at rollover mirroring the USD seed (including the
  empty-reap correction converted at the seed SOL price), dual drawdown
  arming/resolution, SOL fields in the cycle log.
- `engine/db-service.ts` / `engine/services.ts` — optional
  `getDailyRealizedPnlSumSol` (absent/failing read → SOL baseline unknown).
- `engine/config-service.ts` — `SOL_DAILY_DRAWDOWN_TELEMETRY_ENABLED`
  (default `true`, observability only), `SOL_DAILY_DRAWDOWN_ENABLED`
  (default `false`), `MAX_SOL_DAILY_DRAWDOWN_PCT` (default `0`, clamped
  0–100). **All defaults preserve current USD behavior exactly.**
- `cli/status.ts` — SOL equity + daily SOL drawdown view (JSON + human),
  fetched fail-open; unknown values stay explicit `null` fields in the
  `solEquity` JSON object and are omitted from human output, never
  fabricated. `cli/portfolio.ts` — SOL equity in the portfolio summary/format
  (no daily SOL drawdown view).
- Lean kernel `solDailyDrawdownBreached` + laws in
  `native/lean/PrismFormal/Kernels.lean` / `Laws.lean` (disabled/unknown/
  zero-threshold never breach; exact-boundary breaches). No new TLA model:
  the SOL breach feeds the existing `daily_drawdown` pause state machine
  (same reason, same resolver contract), so no new TLA state space exists;
  the SOL-specific predicate is exactly what the Lean kernel pins.

## Needs operator approval (not changed here)

1. **Enabling the SOL gate live** and its threshold. Suggested calibration:
   run paper telemetry ≥ 1–2 weeks, look at the daily SOL-drawdown
   distribution, then pick a threshold near/above its p95. Starting guesses
   to evaluate (not defaults): paper trial `MAX_SOL_DAILY_DRAWDOWN_PCT=8`
   against the current USD 5; live candidate `10` (SOL-equity volatility is
   driven by the non-SOL share of the book, which is usually the volatile
   part — expect SOL daily drawdowns to run wider than USD ones).
2. **Replacing** (rather than supplementing) the USD daily gate with the SOL
   one — only on telemetry evidence that USD breaches on this book are
   beta-only.
3. SOL-denominated ticket sizing (`MAX_ENTRY_SIZE_SOL`) and any change to
   lane caps/min-ticket in SOL terms.
4. SOL-denominated trailing-stop peak (new `highest_value_sol` column) and
   any EXIT-behavior change from it.
5. A SOL-price snapshot column for replay parity.
6. Any change to `MAX_DAILY_DRAWDOWN_PCT`, halt thresholds, or risk-gate
   percentages.
