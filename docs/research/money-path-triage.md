# Money-path triage: #570, #586, #590, #594

Read-only analysis of `main` at `523dec3` (2026-12-22). No engine code was changed by this
document. Every claim below cites the code path that produces it; where the code alone cannot
settle a question, the answer is marked **unknown** instead of guessed.

Scope note on issue references: all four issues link research notes under a `docs/plan/` tree that
the public repo no longer ships — that whole tree was removed in #688 ("ship one basic default
profile, move research local"), together with the tuned profiles named in #594. Claims in the
issues that depend on those files are therefore unverifiable from this checkout and are called out
where they matter.

## Summary

| Issue | Verdict | Where |
|---|---|---|
| #570 slot-aware sizing fail-open | **Fixed** — PR #571 (`ebc95fb`), merged 2026-12-20; verified by re-running the issue's exact repro | `engine/entry-sizing.ts:190-197` |
| #586 idle live book | Gate drought is structural, not one broken knob; the single smallest change that admits an already-qualified pool is `CONFIDENCE_THRESHOLD=0.60` | `engine/risk-service.ts:110`, `engine/cycle/live-entry-lanes.ts:626` |
| #590 ticket floor vs $1.27 overhead | Only the **rent part** of the $1.27 can come back; the sunk share (entry tx fee, prep slippage) is **unmeasured here**. The full round trip costs `2 × 0.5% = 1.0%` of ticket — more than the 0.79–0.98% of fees it earns — so no ticket size breaks even on fees; a $25 floor is justified only by the measured PF taxonomy | `engine/fee-capture.ts:1074`, `engine/entry-sizing.ts:40-47` |
| #594 fee realization A/B | Claim-to-wallet is what ships; auto-compound and accumulate-sol are fully implemented but off by default, and the profiles #594 says should set them no longer exist | `engine/cycle/live-claim-fees.ts:229-233,584-600,720-741` |

---

## #570 — does the slot-aware sizing fail-open still exist?

**No. It is fixed on `main`.**

### The bug, as reported

TLA-ts found that `computeSlotAwareEntrySizeUsd` treated non-finite caps as *unbounded*. The
helper `finiteNonNegativeOrInfinity` mapped every non-finite input except `+Infinity` to
`+Infinity`, so a NaN or `-Infinity` TVL/allocation cap fell through to "no cap". The issue's
recorded repro (before the fix) was: `poolTvlUsd: NaN` with a $20 allocation cap → `20`;
`tvlCapUsd: NaN` → `20`; `maxPoolAllocationUsd: NaN` → `50`; `tvlCapUsd: -Infinity` → `20`.

Blast radius if live: `proposeNormalEntrySizeUsd` passes `Math.max(0, portfolioValueUsd *
maxPerPoolAllocationPct - currentPoolExposureUsd)` and `pool.tvlUsd` straight in
(`engine/cycle/live-entry-lanes.ts:827-834`). A pool whose TVL or exposure read produced a
non-finite value would have sized the ticket against the equal-slot budget and the entry ceiling
instead of the pool's allocation/TVL share — a single-position over-allocation, bounded above by
`MAX_ENTRY_SIZE_USD` and the spendable/slot budget but not by the per-pool cap. It could not breach
the wallet: `walletBalanceUsd` non-finite still fails closed, because `hasFiniteSlotSizingCore`
gates on it (`engine/entry-sizing.ts:216-223`).

### The fix

`engine/entry-sizing.ts:190-197` now reads:

```ts
function finiteNonNegativeOrInfinity(value: number | null | undefined): number {
  // Absent caps mean unbounded; invalid caps (NaN, -Infinity) fail closed to 0
  // instead of silently widening the entry.
  if (value == null) return Number.POSITIVE_INFINITY;
  if (value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, value);
}
```

Shipping vehicle: **PR #571**, "fix(entry-sizing): fail closed on non-finite slot-aware caps +
TLA-ts verification note", merge commit `ebc95fb`, merged 2026-12-20T15:38:55Z, +4/−2 in
`engine/entry-sizing.ts` plus 33 lines of directed tests in `bench/slot-aware-sizing.test.ts`.
`git merge-base --is-ancestor ebc95fb HEAD` confirms it is on current `main`. The working-branch
commit hash quoted in the issue body (`f8e4f7a`) does not exist in this repository; #571 is what
actually landed.

Note that #602 deliberately re-implemented nothing here — its description says the slot-aware fix
"is already in #571 and intentionally excluded here to avoid duplicate changes", so there is no
second, competing fix to reconcile.

### Verification performed

Running the issue's four repro inputs against current `main` (all now return `0`, i.e. fail
closed), plus the neighbouring cases:

| Input | Size returned |
|---|---|
| `poolTvlUsd: NaN` (no explicit TVL cap) | `0` |
| `tvlCapUsd: NaN` | `0` |
| `maxPoolAllocationUsd: NaN` | `0` |
| `tvlCapUsd: -Infinity` | `0` |
| `walletBalanceUsd: NaN` | `0` |
| `minTicketUsd: NaN` | `0` |
| `maxEntryUsd: NaN` | `0` |
| `remainingSlots: NaN` | `0` |
| `poolTvlUsd: Infinity` / `maxPoolAllocationUsd: Infinity` | sized, unbounded by that cap (intended) |
| all-healthy baseline | sized |

`bun run test bench/slot-aware-sizing.test.ts` → 12/12 passing.

### One residual fail-open, latent only

`resolveGasReserveUsd` (`engine/entry-sizing.ts:225-227`) maps a non-finite gas reserve to `0` —
that is, an unpriceable gas reserve reserves *nothing*, the widest possible spendable balance:

```ts
function resolveGasReserveUsd(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) ? Math.max(0, value) : 0;
}
```

A `gasReserveUsd: NaN` input sizes at the full healthy amount. This is **not reachable from either
caller**:

- The live lane (`engine/cycle/live-entry-lanes.ts:812-819`) passes `0` in paper, otherwise
  `(Number(rt.solGasReserveLamports) / 1e9) * dynamicSolPriceUsd` guarded by a `> 0` check, and
  falls back to `frame.walletBalanceUsd` (the documented fail-closed branch). All three are finite.
- The diagnostic planner (`engine/capital-deployment.ts:423-432`) omits the field entirely.

So it is a latent hazard for a future caller, not a live defect. Worth a directed test if that
helper ever gains a second production call site.

---

## #586 — every gate that can hold the book empty, ranked

The live snapshot in the issue (0/3 positions, 9.4% 24h slot utilization, 15,932 pool-cycles) is
the issue author's own audit read; this checkout has no DB, so the *shares* below are quoted from
the issue and the *defaults* are cited from code. The ranking is by (share of rejections) ×
(is a single config knob).

### The gate chain, in the order a pool actually hits it

| # | Gate | Code | Default | Configurable? | Observed share (24h) |
|---|---|---|---|---|---|
| 1 | Safety screen: blacklist / freeze / **Token-2022** / mint authority | `engine/cycle/live-pool-screening.ts:638-810` | on; `ALLOW_TRANSFER_FEE_TOKENS` relaxes the transfer-fee subset only | **partly** | 52.3% |
| 2 | `[ta-gate]` broken support / extended top | `engine/cycle/live-entry-gates.ts:731-783` | `TA_GATE_ENABLED=true` (`engine/config/sections/market-scan.ts:416`) | yes (one bool, all-or-nothing) | 16.5% |
| 3 | `[cooldown-gate]` + kill-switch cooldowns | `engine/cycle/live-entry-gates.ts:284-333` | `OOR_COOLDOWN_MS=4h`, `REPEAT_OOR_COOLDOWN_MS=12h`, `MIN_REENTRY_COOLDOWN_MS=2h`, `FEE_DENSITY_COOLDOWNS=true`, `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS` (`engine/config/sections/strategy.ts:357-373,339-349`) | yes (5 knobs) | 11.7% |
| 4 | `[fee-il-gate]` fee/IL floor | `engine/cycle/live-entry-gates.ts:841-871` | `MIN_FEE_IL_RATIO=1.2` (`engine/config/sections/core-rpc.ts:226`) | yes | 5.1% |
| 5 | `[expected-profit]` | `engine/config/sections/strategy.ts:280-291` | `EXPECTED_PROFIT_MIN_NET_USD=0`, `EXPECTED_PROFIT_HOLDING_MS=0` | yes | 3.8% |
| 6 | No signal | — | — | n/a | 7.0% |
| 7 | Confidence (`risk-service` gate 2) | `engine/risk-service.ts:103-117` | `CONFIDENCE_THRESHOLD=0.65` (`engine/config/sections/core-rpc.ts:269`) | yes | 2.1% |
| 8 | Drift / runner-drift | `engine/cycle/live-entry-gates.ts:797-833,671-720` | `MAX_NEGATIVE_DRIFT_BINS=-8`, runner floor `-8` | yes | 0.5% |
| 9 | Daily drawdown pause | `engine/daily-drawdown-pause.ts:31`, `engine/risk-service.ts:181-199` | `MAX_DAILY_DRAWDOWN_PCT`, hard 10% gate on `recentPnlUsd` | yes / partly hardcoded | not reported |
| 10 | Rolling realized-PnL halt | `engine/risk-service.ts:143-149` | `REALIZED_PNL_HALT_ENABLED=false` | yes | not reported |
| 11 | ~~Idle-redeploy rescue~~ **removed** (HOME-429: 49 lane rows, 0 dispatches in a 15-min arm; its dominant capture site contradicts its own allocation gate) | — | — | — | — |

### Ranking, and why

1. **Safety/Token-2022 (52.3%) — the dominant cause, and only partly a knob.** The screen is a
   deterministic TLV inspection (`engine/cycle/live-pool-screening.ts:761-810`). It is *not* fully
   unconditional: `ALLOW_TRANSFER_FEE_TOKENS` is threaded into `screenToken2022Mint`
   (`engine/adapter/live/market-and-pool.ts:241-245`) and suppresses exactly the two transfer-fee
   rejection reasons (charging fee, live transfer-fee authority) in
   `validateTransferFeeExtension` (`engine/token2022-screen.ts:156-188`). Everything else —
   unconditional dangerous-extension rejects, and the 1,560 RPC fail-closed rows — has no knob at
   all. So the split inside the 52.3% is unknown from this checkout (see Unknowns), and the largest
   addressable part is the RPC work, not the policy. Relaxing the transfer-fee policy is a safety
   trade the operator must make explicitly, not a free unblock.
2. **`[ta-gate]` (16.5%) — the largest *single* config lever, but all-or-nothing and deliberately
   not the recommendation.** It is one boolean for the whole normal lane, and the issue's own
   reading is that it is behaving as designed in a weak-support market.
3. **Cooldowns (11.7%) — mostly self-clearing.** Two of these are 48h `[pool-pnl-kill-switch-consec]`
   arms from pre-v0.9.1 churn; `engine/config/sections/strategy.ts:339-349` arms them for
   `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS` (default 48h) and they expire without intervention.
   The `MIN_REENTRY_COOLDOWN_MS=2h` term is the part that would respond to a config change.
4. **fee/IL (5.1%), expected-profit (3.8%) — secondary, and tightening not loosening is indicated
   for expected-profit** (the live profile's `EXPECTED_PROFIT_MIN_NET_USD=-0.3` admits trades whose
   expected net is negative by up to $0.30; the code default is `0`).
5. **Confidence (2.1%) — small share, but the highest *marginal* value per config change**, because
   the pools it rejects already clear every other gate.

### The minimal config change

`CONFIDENCE_THRESHOLD=0.60`.

Arithmetic, from the code rather than from the issue's prose. Confidence for the launch lane is
`entryConfidenceForMetrics(frame.metrics, { confBoost: 0 })` (`engine/cycle/live-entry-lanes.ts:626`),
which for measured fees is `normalEntryConfidence` (`engine/strategy-service.ts:1309-1320`):

```
confidence = min(0.5 + feeIlRatio * 0.05 + momentumBoost, 0.85)
```

With the launch lane's boost pinned to 0, clearing a `0.65` threshold needs
`feeIlRatio >= (0.65 - 0.5) / 0.05 = 3.0`. The pool the issue cites (`7sq5…`, fee/IL 2.055,
volume auth 1.0, bin utilisation 1.0) scores `0.5 + 2.055 * 0.05 = 0.603`, so it can never clear
0.65 at any size — but it clears 0.60 outright.

Clearing confidence is **not** the end of the admission path. `risk-service.ts:110` is the only
comparison for the threshold itself, but the risk stage continues past it and can still reject the
same entry — the rolling-PnL halt and the drawdown gates run after the confidence check — and the
expected-profit check belongs to the normal lane rather than the launch lane. So `0.60` should be
read as "the pool clears the confidence gate", which is the binding check for this pool, not as a
guarantee of admission.
this one value is a complete, reversible change that admits exactly the class of pool that already
passes `MIN_FEE_IL_RATIO=1.2`, the volume-authenticity floor, the bin-utilisation floor and the
expected-profit gate.

It is a real risk increase (it admits fee/IL ≈ 2 pools instead of ≈ 3), which is why the issue asks
for a paper A/B first — that ask is correct and this document does not override it.

Second-smallest, if the operator wants turnover rather than entry quality: `MIN_REENTRY_COOLDOWN_MS=0`,
which removes the 2h post-exit block without touching any quality gate.

**What will not help.** `MAX_ENTRY_SIZE_PCT` and `MAX_PER_POOL_ALLOCATION_PCT` both sit at `0.4`
and both compute `0.4 × $127.35 = $50.94`, so raising either alone does nothing — the ticket stays
$50.94 until both move. Neither has anything to do with the book being empty: the drought is
upstream of sizing.

---

## #590 — break-even ticket size from the actual cost constants

### The numbers, computed from code

The modelled **close** cost is `liveCloseCostsUsd` (`engine/fee-capture.ts:1287-1296`) — the exit
swap leg, both transactions and the per-day claim transactions:

```
cost = RUNNER_SWAP_COST_PCT * ticket + 2 * HARVEST_TX_COST_USD_EST + FEE_CAPTURE_HARVEST_COST_USD * ageDays
```

with the shipped defaults `RUNNER_SWAP_COST_PCT=0.005` (`engine/config/sections/market-scan.ts:199`),
`HARVEST_TX_COST_USD_EST=0.001` (`:298`), `FEE_CAPTURE_HARVEST_COST_USD=0.01` (`:191`), and the
issue's measured 2.1h average hold:

| Ticket | Modelled sunk close cost | % of ticket |
|---:|---:|---:|
| $10.00 | $0.0529 | 0.53% |
| $20.00 | $0.1029 | 0.51% |
| $25.00 | $0.1279 | 0.51% |
| $47.40 | $0.2399 | 0.51% |
| $100.00 | $0.5029 | 0.50% |

Measured fee production on deposit (issue's live DB): December `$22.67 / $2,311.81 = 0.981%`,
last 7d `$15.39 / $1,943.31 = 0.792%` per round trip.

### Why the $1.27 cannot set a floor

**If the $1.27 entry overhead were fully sunk**, the break-even ticket would be
`1.27 / 0.00981 ≈ $130` (December) or `1.27 / 0.00792 ≈ $160` (7d). That is absurd on its face: the
$40–60 bucket — the only profitable one in the issue's table — averages a $47.40 ticket and could
not be profitable if it were paying $1.27 of sunk cost against ~$0.20 of fees. So the premise
"ticket floor vs ~$1.27 fixed overhead" is the wrong model.

**The reason it is wrong is in the code, not in the data.** `entry_overhead_usd` is composed of
adapter-measured rent + entry transaction fee + wSOL wrap (`computeEntryOverheadUsd`,
`engine/adapter/withdrawal-settlement.ts:588-604`) plus entry-prep swap slippage and Jupiter fee
(`bookedPrepCostUsd`, `engine/cycle/live-entry.ts:308-333`; summed at `:804-805`). At close, the
*whole* overhead is subtracted from the gross withdrawal — and the gross withdrawal includes the
**rent refund** (`netWithdrawnUsd`, `engine/adapter/withdrawal-settlement.ts:617-624`). Rent in,
rent out: it nets to zero across a complete round trip. AGENTS.md states this invariant as "both
sides of realized PnL must be LIKE-MEASURED", and records that ignoring it booked ~0.045 SOL of
refunded rent as profit (+16% on a $20 position) for three months.

What the code establishes is narrower than "the whole $1.27 is refundable": **rent nets out, and
the other two components do not**. `entry_overhead_usd` bundles adapter rent with the entry
transaction fee and prep slippage, so only the rent term can return; the transaction fee is paid to
the network and the slippage is realized against the pool, and both are genuinely sunk. The split
across those three terms for these rows is **not established by the cited code** (see the unknown
below), so no part of the $1.27 should be treated as recovered until it is measured.

That the measured bucket averages are flat ($1.19, $1.21, $1.26, $1.27 across $10→$47 tickets) is
*consistent with* a fixed, rent-shaped component dominating the average — suggestive, not proof, and
it does not tell us its size. The one conclusion that survives is the negative one this section
exists for: whatever the split is, a $1.27-per-close sunk cost cannot be paid by ~$0.20 of fees on a
$20 ticket, so a floor derived from it is not a real break-even.

**That table is an EXIT-cost-only lower bound, not a round trip**, and it must be read that way. `liveCloseCostsUsd` deliberately charges one swap leg because entry slippage already shows up
as a smaller position than the cash spent (`engine/fee-capture.ts:1223-1239`); that is right for
realized PnL, which must not double-count, but it is not the economic cost of a round trip. The
code's own full-trip model charges both legs — `expectedNetProfitUsd` subtracts
`2 × swapCostPct × positionSizeUsd + 2 × txCostUsd` (`engine/fee-capture.ts:1074`), with
`swapCostPct` defaulting to `0.005` (`:1146`); this is the model behind the normal-lane ENTER
expected-profit gate (`expectedEnterProfitUsd`, `engine/fee-capture.ts:1122-1152`).

At that model the arithmetic inverts: **1.0% of ticket in swaps against 0.981% (December) / 0.792%
(7d) of ticket in fees is negative at every ticket size.** Break-even against the round-trip model
is not a large ticket, it is *no* ticket — the gap does not close by scaling, because both sides are
proportional. So the answer to "what ticket size pays for the ~$1.27 fixed overhead" is: none,
because the $1.27 is not the binding cost. The binding cost is the two swap legs, and ticket size
cannot move it.

Consequence for the operator: the lever is not size. It is fewer swaps per unit of fee (longer
holds, less churn) or a higher fee yield per ticket. That is the same conclusion the
`EXPECTED_PROFIT_HOLDING_MS` / `MIN_FEE_IL_RATIO` knobs act on, and it is why a ticket floor alone
cannot rescue the book.

### So what floor is justified?

The floor has to come from the measured profit-factor taxonomy the repo already encodes, not from
the $1.27. `engine/entry-sizing.ts:40-47` records the on-chain result over 984 closes
(Jun–Dec 2026):

> sub-$10 tickets ran PF 0.58 and $10–25 ran PF 0.77, while $25–100 ran PF 1.03 — dust tickets burn
> round-trip cost without covering it.

PF crosses 1.0 between the $10–25 and $25–100 buckets, so **$25 is the justified floor**, and
`MIN_ENTRY_SIZE_USD` (default `0` = off, `engine/config/sections/strategy.ts:244`) is the correct
knob — it *skips* a below-floor size rather than raising it into a cap breach
(`isBelowMinTicket`, `engine/entry-sizing.ts:49-58`). The `$12.7` floor the live profile gets from
`MIN_ENTRY_SIZE_PCT=0.1` sits inside the PF 0.77 bucket and is not justified by the taxonomy.

Two caveats stated as unknown rather than guessed:

- **The fixed-vs-sunk split for these specific rows is unknown from code alone.** It needs
  `position_events` / EXIT metadata, which this checkout does not have. A $1.27 average also sits
  below the ~0.045 SOL (≈$2.70 at this book's SOL price) the AGENTS.md rent incident implies, which
  means either the rent shape differs for these pools or the average is contaminated — either way
  the decomposition must be measured before anyone treats any part of $1.27 as sunk.
- **Entry-prep slippage has no constant.** It is measured per receipt
  (`inputUsd − acquiredUsd + feeUsd`) and is genuinely sunk, but nothing in the report surfaces it
  per close, so its contribution to the round trip is **unknown**.

### On #590's "idle-redeploy gap" — the lane has since been removed

*(Historical analysis: the idle-redeploy module no longer exists — see
`reports/capital-policy-inventory.md`. The capture-site reasoning below is kept
because it explains why the lane produced no dispatch.)*

The issue states `readIdleCapitalUsd()` "for live returns only `holdings.get(USDC_MINT)`". That is
**stale**. the idle-capital reader (then at `engine/cycle/idle-redeploy.ts:1681-1709`, module since removed) enumerated every SPL holding plus native
SOL and prices them in one batch via `computeLiveIdleCapitalUsd` (`:163-170`), shipped in
**#675** ("fix(idle-redeploy): count priced SOL/SPL holdings in live idle capital").

The second half of the finding is **directionally right for the wrong reason**, and the mechanism
matters because it points follow-up work at the wrong fix. There are in fact **three** capture
sites, not one:

1. after every in-slot gate passes, whether or not the ENTER executes —
   `engine/cycle/live-entry-lanes.ts:1514`;
2. on an allocation rejection (`engine/cycle/live-entry-lanes.ts:1208`);
3. the per-pool-cap fallback governed by `isRedeployCaptureSite`, which *does* require
   `poolPositionCount >= maxPositionsPerPool` (`engine/cycle/program-policy.ts:64-79`).

`isRedeployCaptureSite` restricts only site 3. Sites 1 and 2 call `captureIdleRedeployCandidate`
without any per-pool-cap precondition, so an empty book *can* populate the queue. What is true is
narrower and comes from where those sites sit: site 1 fires only for a pool that already cleared
every in-slot gate (it was going to ENTER anyway), and site 2 only for a pool the allocation gate
rejected on a full book. A pool stopped by the *quality* gates — the actual drought in #586 — never
reaches either site, so the pass still cannot manufacture a candidate out of a gate rejection.
That is the real limitation to fix, and it is different from the one the issue states.

Separately, the lane's former `false` default (`engine/config/sections/strategy.ts:297`) and the
`candidateCount > 0` precondition meant it was inert on a stock config regardless. It has since been
deleted outright: a 15-minute arm with the flag on and the threshold at 0 produced 49 lane rows and
zero dispatches, 39 of them `skipped — max open positions reached (3/3)` and 10 `capped — [pool-held]
Per-pool position cap reached (1/1)` — the site-3 contradiction above, which is the path the lane
actually ran, and the reason a further patch had nothing to fix.

### On #590's question 5 (reporting)

Ticket-size cohort reporting already exists — `prism report` emits `ticketSizeCohorts`
(`engine/report-analytics.ts:1656`) using exactly the $15/$25/$40/$60 boundaries of the issue's
table (`engine/report-range-cohorts.ts:38-44`). What it does **not** report per bucket is entry
overhead, so the fixed-vs-sunk decomposition above cannot be done from it: `summarizeCohortFields`
(`engine/report-range-cohorts.ts:226-252`) carries realized PnL, claimed fees, rewards, PF, win
rate and median hold — no overhead field. Adding an `avgEntryOverheadUsd` column to those buckets
would be the smallest change that moves the question forward, but on its own it only **reports total
overhead per ticket**: the stored figure bundles rent, transaction fee and prep slippage, so it
cannot separate the refundable part from the sunk part. Making the question answerable needs two
more measurements per bucket — the rent actually refunded at close, and the prep slippage booked at
entry — which is a code change and out of this document's scope.

---

## #594 — fee realization: implemented vs proposed

### What is actually implemented today

The claim/realize pipeline is complete. The defaults are what make it idle.

1. **Claim cadence.** `FEE_CLAIM_INTERVAL_MS` defaults to 24h
   (`engine/config/sections/market-scan.ts:78-82`), gated before every claim
   (`engine/cycle/live-claim-fees.ts:749-751`).
2. **Harvest gate.** A claim is skipped unless pending fees clear `HARVEST_MIN_NET_USD=0.02`
   (`engine/config/sections/market-scan.ts:296`) and the estimated claim cost is at most
   `HARVEST_MAX_COST_PCT=0.15` of them (`:297`); it fails **closed** on an unpriceable pending
   figure (`engine/cycle/paper-economics.ts:305-317`).
3. **Destination dispatch.** `applyClaimedFeesDestination`
   (`engine/cycle/live-claim-fees.ts:720-741`) branches three ways: non-`compound` destinations go
   straight to `convertClaimedFees`; `compound` with per-pool headroom exhausted converts to SOL
   instead of silently skipping; otherwise it calls `compoundPositionFees`.
4. **Auto-compound.** `autoCompoundMode` requires all three of `AUTO_COMPOUND_FEES=true`
   (`engine/config/sections/strategy.ts:179`, **default `false`**), a live (non-paper) run, and
   `FEE_DESTINATION === "compound"` (`engine/cycle/live-claim-fees.ts:229-233`). When it is false,
   `compoundPositionFees` returns on its first line (`:597`, `if (!positionPubKey || !autoCompoundMode) return`).
5. **Compound pre-check (AX capital-efficiency).** With auto-compound on, `compoundPrecheck`
   (`:272-312`) holds fees *in the position* — not swept to the wallet — while the position is out
   of range, while its mark is stale, or while pending fees are below `MIN_COMPOUND_FEES_USD=0.5`
   plus `COMPOUND_GAS_BUFFER_USD` (`engine/config/sections/strategy.ts:180-181`). The claim is
   capped at the remaining per-pool headroom (`resolveCompoundTargetUsd`,
   `engine/fee-capture.ts:1325-1332`).
6. **Accumulation.** `accumulate-sol` / `accumulate-quote` swap the claimed legs through the typed
   Jupiter seam with per-leg isolation: a failed leg does not abandon the other, and each failure
   or unresolved leg is recorded as a `fee_conversion_failure` / `fee_conversion_unresolved` CLAIM
   event (`engine/cycle/live-claim-fees.ts:391-440`). Paper mode never converts.
7. **TP.** `TAKE_PROFIT_ENABLED` defaults to `false` (`engine/config/sections/market-scan.ts:386`)
   with `TAKE_PROFIT_PCT` defaulting to `0.15` (`:387`); `LAUNCH_TAKE_PROFIT_DENOMINATION`
   defaults to `"usd"` (`engine/config/fields.ts:734`), so the SOL-denominated TP exists but is
   opt-in and launch-lane-only.

### The core observation in #594 is correct, and now understated

#594 says fees are claimed out of the position but neither converted nor compounded by default.
Confirmed: with `AUTO_COMPOUND_FEES=false` and `FEE_DESTINATION=compound` (the code default,
`engine/config/fields.ts:732`), `compoundPositionFees` returns immediately, so a claim moves fees
into the wallet as token balances and nothing else happens to them. That is exactly the idle-drag
the issue describes.

### Where #594 is now stale

- **"no shipped profile sets it true"** — true, but vacuous: the public repo ships exactly one
  profile, `profiles/default.toml`, and it sets `AUTO_COMPOUND_FEES = false` (line 27) to match the
  code default. The four profiles #594 names — paper-runner.toml, paper-rotation.toml,
  paper-meme.toml and live-bidask.toml, all formerly under `profiles/` — no longer exist; they were
  removed in #688 along with the rest of the tuned-profile set. Any per-lane recommendation must
  therefore be re-expressed as operator-side profile guidance, not a repo file edit.
- **"`docs/environment.md` recommends `FEE_DESTINATION=accumulate-sol` for high-yield runner
  profiles ... but the profiles do not set it"** — the recommendation still stands
  (`docs/environment.md:163`); the "but" no longer has a subject, because the profiles are gone.
- **`AUTO_COMPOUND_FEES=true` is not a drop-in win.** The pre-check at
  `engine/cycle/live-claim-fees.ts:272-312` will hold claims while out of range or below the
  $0.5 + gas-buffer threshold. At the live book's measured $0.23 average fee per close (December),
  a `MIN_COMPOUND_FEES_USD=0.5` threshold means most closes would never qualify a compound — the
  A/B in #594 must therefore sweep the threshold too, or arm (a) will look identical to (b) for a
  reason that has nothing to do with compounding.

### A/B protocol that would settle it

The three arms named in the issue map onto existing config with no code change:
(a) `AUTO_COMPOUND_FEES=false`, `FEE_DESTINATION=compound` — today's default;
(b) `AUTO_COMPOUND_FEES=true`, same destination, with `MIN_COMPOUND_FEES_USD` swept down toward
the measured fee-per-close; (c) `FEE_DESTINATION=accumulate-sol`. Measure net SOL PnL (the ledger
now carries exact per-flow SOL legs, so this is comparable), retained-fee %, and modelled close
costs (`liveCloseCostsUsd`) per arm. Nothing needs to ship to run it; promoting an arm would.

**One trap that would silently void the experiment.** Destination dispatch sits behind the claim
cadence, and the cadence starts at entry: `makeLivePositionRecord` stamps
`lastFeeClaimAt: Date.now()` (`engine/cycle/live-entry.ts:459`), and the claim only becomes eligible
after `FEE_CLAIM_INTERVAL_MS`, which defaults to 24h
(`engine/config/sections/market-scan.ts:78-82`; gate at
`engine/cycle/live-claim-fees.ts:749-751`). Against a 2.1h mean hold, no position reaches
`applyClaimedFeesDestination` at all — its fees are swept by the exit instead, which books a
`fee_claims` row tagged `exit_sweep` and never runs the destination branch. So with the default
interval, arms (a), (b) and (c) are **identical by construction** and a null result proves nothing.
The A/B must lower `FEE_CLAIM_INTERVAL_MS` to well under the holding period (so a live arm actually
claims mid-hold) and confirm the treatment fired by checking for periodic `CLAIM` / `COMPOUND` /
conversion events rather than assuming it. Sweeping `MIN_COMPOUND_FEES_USD` alone is not enough.

Two further limits on what this experiment can show. The 2.1h figure is a **mean**, so it does not
rule out a minority of positions held past 24h — those would reach dispatch even at the default
interval, which is why the result cannot be called void, only dominated by non-treatment: with the
default cadence the arms differ only in that minority, so a null result stays uninformative rather
than proving the effect absent. And **paper mode cannot demonstrate arm (c) at all**: paper
compounding is what `paperAutoCompoundActive` exercises, so a retained-fee (accumulate) arm has no
paper counterpart and its effect on the fee base can only be observed live.

---

## Unknowns, stated rather than guessed

- Whether any part of the measured $1.27 entry overhead is irrecoverable, and in what proportion —
  requires `position_events` / EXIT metadata from a live DB.
- The entry-prep slippage cost per close on this book — measured at entry but not reported.
- Which specific extension set accounts for the 52.3% Token-2022 safety share, and how it splits
  between RPC fail-closed rows, unconditional dangerous-extension rejects, and the transfer-fee
  subset that `ALLOW_TRANSFER_FEE_TOKENS` governs — the screen emits the reasons into the audit
  trail, not into a summary this checkout can read.
- The realized effect of `CONFIDENCE_THRESHOLD=0.60` on net-of-cost PnL — needs the paper A/B the
  issue already asks for.
