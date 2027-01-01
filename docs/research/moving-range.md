# Moving-range ("reshape liquidity") vs our current triggers

Read-only study on a copy of the live `prism-agent` ledger
(`prism-new:/root/.local/share/prism/prism.db`, copied 2027-01-01 ~10:56Z
with its WAL; never opened read-write, no live process touched, no config or
default changed). Companion studies: `docs/research/x100-growth.md` (the
book's expectancy problem), the exit-band replay
(`scripts/exit-band-report.ts`) and the entry-overhead decomposition
(report #1358).

The operator asked whether HawkFi-style continuous reshape — keep the
range centred on the active bin as price drifts, plus a stop-loss that
closes in profit — would pay for itself against what the engine already
does on this ledger.

## Bottom line

**No.** On the live ledger the move is not worth trying, and no opt-in
module or default change is warranted. Two facts from the data decide it:

1. **The fee-vs-IL margin is nearly zero, so keeping a position centred
   longer mostly buys more impermanent loss.** Across the 113 replayable
   closes, the book earned **1.05% of deposited per in-range hour** in
   fees but lost **0.90% of deposited per in-range hour** to IL and close
   costs — a ~0.15 pp/hour margin. Every moving-range configuration in
   the state-model replay (re-anchoring the position's legs at each move
   with the engine's own CLMM valuation, 0.5% swap cost on the moved
   notional + $0.005 tx) loses money: **−$8.98 to −$109.78** across the
   113 closes. The least active configuration (drift > 8 bins, 60 min
   dwell, up-only, $0.50 minimum expected benefit) fires **17 moves on 16
   positions** and still loses **−$8.98**. Even 4× the observed fee yield
   or 0.1× swap cost leaves this negative.
2. **A "close in profit" stop-loss would barely change these closes.**
   Most of the positions that peaked positive and closed red only ever
   peaked by noise: 11 of 16 modelled cases peaked under 1.5% of
   deposited, only 1 peaked ≥5%, and 6 of the 16 were already closed by
   the existing `[position-loss-cap]`. A breakeven stop armed at +2%
   whipsaws 6 later winners and loses **−$11.00**; arms at +3%/+5% fire
   twice and move the total by only **+$1.65/+$1.94** on the 113 closes
   (noise). The live book already takes profit on strength — 128 closes
   exit on `[ta-exhaustion]` (+$49.67) and 13 on `[tp-target]` (+$7.99) —
   and carries a live trailing take-profit (`TRAILING_TP_ACTIVATION_PCT`
   0.08 / `TRAILING_TP_DROP_PCT` 0.03) that fired once in the full 238
   closes.

The engine already has a coarse moving-range trigger: the phase-2
rebalance fires when `|activeBin − centre| / halfWidth > 0.6` (for the
median 37-bin range, ~11 bins of drift) subject to
`MIN_REBALANCE_INTERVAL_MS` (1 h on live), `REBALANCE_DIRECTION=up`, and a
net-benefit floor. It sits exactly in the neutral-to-negative region the
grid below finds. There is no continuous in-range recentre for ordinary
normal-lane positions — and the data says adding one would hurt.

## 1. What we already have (verified in the tree)

| Trigger                                                                | Where                                                                                                                    | Live config                                                    |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Trailing stop (equity-based, confirm cycles)                           | `engine/cycle/live-exit-evaluation.ts` (`checkTrailingStopExit`)                                                         | `TRAILING_STOP_PCT=0.2`                                        |
| Trailing take-profit (positive-PnL-floored)                            | `engine/cycle/live-exit-evaluation.ts` (`checkTrailingTpExit` → `engine/blood-trailing-tp-kernels.ts`)                   | `TRAILING_TP_ACTIVATION_PCT=0.08`, `TRAILING_TP_DROP_PCT=0.03` |
| TA profit exits (`[ta-exhaustion]`, `[tp-target]`, `[ta-profit-lock]`) | exit pipeline                                                                                                            | 128 + 13 + 1 exits                                             |
| Generic phase-2 rebalance (drift, dwell, net-benefit, redistribution)  | `engine/cycle/live-rebalance-evaluation.ts` (`decidePhase2Position`, `phase2RebalanceDue`), `engine/rebalance-policy.ts` | dwell 1 h, direction `up`, net-benefit gate                    |
| Runner chase-up / relist / reposition                                  | `engine/runner-chase-relist.ts`, `engine/cycle/live-rebalance-evaluation.ts`                                             | launch runners only                                            |
| OOR exit + cooldown                                                    | `OOR_COOLDOWN_MS` (4 h default), `MIN_REENTRY_COOLDOWN_MS` (2 h)                                                         | enabled                                                        |
| Fee-decay economic exit                                                | `FEE_DECAY_EXIT_ENABLED=true`, `FEE_DECAY_EXIT_PCT=0.25` (0.15 approved on canary paper)                                 | live                                                           |

## 2. Data and method

- **Sample.** 238 priced live closes in the ledger copy (deposited $7,862.66,
  realised PnL −$8.44, claimed fees $137.37, 124 wins = 52.1%). Snapshot
  histories (`pool_snapshots`) exist from 2026-12-17 for **113 closes**
  (median 74.5 snapshots per position); the 125 older closes have no
  historical mark path and are excluded from the replay. The replayable
  subset is realised +$14.93 / fees $118.61 / 64 wins (56.6%).
- **Paths.** Per position: entry legs and range from the `ENTER` event,
  range changes from `REBALANCE` events (32 in the ledger), snapshots
  between entry and close with active bin, price, binStep, fee ratios and
  source. Range state updates only on actual rebalance events.
- **Marking.** Two models, reported separately:
  - _CLMM state model_ (primary): `clmmPositionValue` from `engine/pnl.ts`
    on the funded entry legs and range, re-anchored on each move. This
    captures the IL of a concentrated range.
  - _fee-only model_ (optimistic upper bound): counts only recovered fee
    income and move cost, ignoring the IL that a recentred range accrues
    as price keeps moving.
- **Fees.** Calibrated from the ledger: aggregate fee yield **1.05% of
  deposited per in-range hour**; applied while the active bin is inside
  the range.
- **Move cost.** Atomic rebalance (the engine's `rebalancePosition` keeps
  the position account, so no new position rent). Cost charged as 0.5% of
  the moved notional (`RUNNER_SWAP_COST_PCT`) + $0.005 tx. The measured
  mean entry overhead is $1.78, almost entirely refundable position rent
  (sunk part <$0.01 per the cost decomposition) and not charged on a move.
- **OOR time.** Time-weighted between snapshots: **41.9 h of 291.9 h held
  (14.4%)**, 106 of 113 positions spent some time out of range, median
  first OOR at 0.41 h. Because the engine exits OOR positions, the
  recoverable window is short (~22 min/position on average).
- **Limitations.** No per-cycle live marks; fee yield is a flat book
  average rather than per-position active-bin share; entry anchor bin is
  the first snapshot's bin (within one scan interval of entry); the CLMM
  model's close PnL differs from realised PnL by −$0.38 mean (median
  +$0.17), so all comparisons are deltas against the same modelled
  baseline, not absolute levels.

## 3. Question 1 — does a moving-range policy pay for itself?

Trigger: move when `|activeBin − rangeCentre| > D` bins, at least `I`
since the last move, optional up-only (matching live
`REBALANCE_DIRECTION=up`), and optional minimum expected benefit `B`
(expected fees over the next interval at the calibrated yield).

CLMM state model, delta vs the same-window baseline (113 closes):

| Config (drift / interval / dir / min benefit) | Moves | Positions | Move cost | Delta      |
| --------------------------------------------- | ----- | --------- | --------- | ---------- |
| 8 bins / 60 m / up / $0.50                    | 17    | 16        | $2.18     | **−$8.98** |
| 8 bins / 60 m / up / $0.25                    | 37    | 32        | $3.67     | −$37.81    |
| 8 bins / 60 m / up / $0                       | 58    | 45        | $5.02     | −$35.97    |
| 5 bins / 60 m / up / $0                       | 70    | 51        | $5.25     | −$35.44    |
| 10 bins / 15 m / both / $0                    | 184   | 89        | $14.06    | −$90.99    |
| 3 bins / 15 m / both / $0                     | 482   | 100       | $21.01    | −$105.48   |
| 8 bins / 60 m / up / $0.50, OOR-only          | 4     | 3         | $0.84     | −$2.10     |

Fee-only model (ignores IL, so an upper bound), same 113 closes:

| Config                     | Moves | Incremental fees | Move cost | Gross delta | Net of median IL drag |
| -------------------------- | ----- | ---------------- | --------- | ----------- | --------------------- |
| 8 bins / 60 m / up / $0.25 | 33    | $5.27            | $3.32     | **+$1.95**  | +$0.56                |
| 5 bins / 60 m / up / $0.25 | 42    | $5.26            | $3.61     | +$1.64      | +$0.26                |
| 10 bins / 15 m / up / $0   | 80    | $11.06           | $8.75     | +$2.31      | −$0.61                |
| 3 bins / 15 m / both / $0  | 482   | $12.80           | $21.90    | −$9.10      | −$12.48               |

Even the best fee-only configuration adds less than **$2** across 113
closes over two weeks — about **$0.02 per trade**, an order of magnitude
below the +$0.24/trade the x100 analysis needs. And once the IL of the
recentred range is marked (the CLMM state model), every configuration is
loss-making. The persisted result is also robust to move-cost
assumptions: at 0.1× the swap cost every configuration still loses
(−$5.24 or worse), and at 4× the fee yield they still lose.

The mechanism is simple: this book's in-range fee yield and its IL drag
are almost the same number (1.05% vs 0.90% per deposited per hour).
Recentring after a drift buys more time earning fees but pays the same
IL for the privilege, and the swap cost is a pure loss. The existing
exits (fee-decay, loss cap, volatility exit) shorten that exposure.

## 4. Question 2 — thresholds, and how often they fire

- **Drift 3–10 bins from centre** with a **15–60 min** dwell and no benefit
  gate fires **0.5–3.0 moves per position** (58–482 moves across 113
  closes) and loses money in the state model.
- A **minimum expected benefit of $0.25–$0.50** suppresses almost
  everything: with the $0.50 floor (the engine's
  `MIN_REBALANCE_NET_BENEFIT` floor for small tickets) only **0–0.2
  moves per position** fire, and those few moves still lose.
- The live profile's existing dwell (1 h) plus the $0.50 floor means a
  continuous recentre lever would be dormant anyway. The existing phase-2
  rebalance threshold (`driftPct > 0.6`, i.e. >60% of the half-width)
  already covers the region where moves are closest to break-even.

If one were to test anything, the only region that is even close is
**wide drift (8–10 bins), long dwell (60 min), up-only, with a
$0.25–$0.50 benefit floor** — and it is not justified by this data (net
−$9 to −$38 modelled, at most +$2 ignoring IL).

## 5. Question 3 — would a "close in profit" stop-loss help?

Rules replayed on the same mark paths (CLMM state model; exit at the
first observation after arming where the floor or trailing drawdown is
breached):

| Rule                             | Fired | Saved losers | Hurt winners | Delta vs modelled close |
| -------------------------------- | ----- | ------------ | ------------ | ----------------------- |
| Breakeven, armed at +2%          | 8     | 0            | 6            | **−$11.00**             |
| Breakeven, armed at +3%          | 2     | 0            | 1            | +$1.65                  |
| Breakeven, armed at +5%          | 2     | 0            | 1            | +$1.94                  |
| Trailing profit, arm 5%, drop 1% | 4     | 0            | 0            | +$1.55                  |
| Trailing profit, arm 5%, drop 2% | 3     | 0            | 0            | +$1.83                  |
| Trailing equity, live 8%/3%      | 0     | 0            | 0            | $0.00                   |
| Trailing equity, 2%/1%           | 13    | 1            | 0            | −$12.09                 |
| Trailing equity, 1.5%/0.75%      | 17    | 2            | 4            | −$12.70                 |

Why so little effect: of the 113 replayable closes, 16 modelled paths
peaked above zero and closed at/below it, but **11 of those 16 peaked
under 1.5% of deposited** (unrealised noise), only **1 peaked ≥5%**, and
6 were closed by the existing `[position-loss-cap]` before any
profit-lock could matter. Tight arms turn winners into scratch and lose
more than they save; loose arms barely fire.

The full 238-close ledger already takes profits in strength:
`[ta-exhaustion]` 128 closes +$49.67, `[tp-target]` 13 +$7.99,
`[trailing-stop]` 1 +$0.44, `[trailing-tp]` 1 −$0.06. The
[position-loss-cap] (11 closes, −$46.53) is where nearly all of the
remaining loss is concentrated, not in missed profit-locking.

## 6. Recommendation

- Do **not** ship a continuous-recentre or profit-lock module. No default
  change, no risk-gate change.
- Keep the existing phase-2 rebalance (it already covers large drift with
  dwell and benefit gates) and the existing TA/trailing profit exits.
- Re-open this question only if the observed fee-yield-to-IL margin widens
  materially (e.g. in-range fee yield >2–3× the per-hour IL drag on a
  fresh replay), or if a future book's entry tickets are large enough
  that the net-benefit floor stops dominating. At today's ~$33 median
  ticket and 0.15 pp/h margin, the lever is not worth testing.
