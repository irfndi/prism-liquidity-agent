# What a 100x from this ledger would take

Snapshot: 2027-01-01T01:20Z, the live `prism-agent` deployment (v0.31.2, schema
63). Read-only analysis; no live strategy default, risk gate or server was
changed for this document.

All figures are read from the engine's own ledger and from the four paper
cohort databases on the same host. Sample sizes are stated everywhere because
most of the interesting cells are small.

## Bottom line

100x means $327 -> $32,739. At the current 7.4 trades/day and a 25%-of-equity
ticket, that needs **+0.72% net per ticket per trade for a year**, **+2.93% for
90 days** or **+8.87% for 30 days**; at 6 trades/day the same bars are
+0.84% / +3.43% / +10.37% (the table below covers more frequencies). The book
currently earns **-$0.03 per trade, -0.09% of deposited capital** (-$7.15 on
236 priced closes).

The one band with a large positive expectancy is the **2-4h hold**: 81% win
rate, +$0.97 per trade on a $37.70 average ticket = **+2.56% per ticket**,
which at 6 trades/day compounds to 100x in ~120 days. But only 16% of closes
(37 of 236) land in it, and 79% of closes fall in the three negative bands
(<1h, 1-2h, 4-8h). The 8h+ tail is also positive (+$0.148, n=12) but tiny.

So the binding constraint is **expectancy** (win rate x payoff), not
opportunity supply (19 raw ENTER snapshots/day, ~5 distinct pools/day, ~7
executed) and not ticket size (25% of $327 = $82, already past the
fixed-overhead cliff). A second constraint appears at $2,000 equity, where
`MAX_ENTRY_SIZE_USD` = 500 stops the ticket tracking 25% of equity and leaves
it at 1.5% of equity at the $32,739 target: with the cap left alone even the
2-4h economics take ~447 days at 6 trades/day (~149 at 18), and the $60+
bucket's 1.29% takes ~2.4 years at 6/day.

30 days is not supported by anything in this ledger. 90 days needs the 2-4h
band's economics **and** ~18 trades/day and no ticket cap. 365 days is
reachable from the current book if the exit-band work converts the trade mix.

---

## 1. Where the book stands

| Metric | Value | Source |
| --- | --- | --- |
| Equity | $325.55 (`feeEfficiency.equityUsd`); $327.39 daily baseline, SOL $59.75 | `prism report --json`, `metadata` |
| Positions | 373 rows / 372 closed / **236 priced** / 136 unpriced history | `positions` |
| Net realised PnL | **-$7.148** | reported == trusted |
| Claimed fees | $128.51 (1.67% of $7,698.97 deposited) | `performance.claimedFeesUsd` |
| Entry overhead | $421.67 total, mean $1.79, median $1.30 = **5.48% of deposited** (entry cash gap; includes refundable rent) | `entry_overhead_usd` |
| Trades where fees > entry overhead | **37 / 236 (15.7%)**; 21 trades claimed zero fees | ledger |
| Win rate | 52.1% (123/236) | ledger |
| Avg win / avg loss | +$0.787 / -$0.920 -> **payoff 0.86** | ledger |
| Capital deployed | **7.05%** average ($22.96 of $325.55); slot occupancy 33% (last 7d) | `feeEfficiency`, ledger |
| Trades/day | 7.4 (last 7 days, 52 closes); 6.0 over 14 days | ledger |
| Opportunity supply | **19.0 ENTER signals/day** (152 in 8 days), ~5 distinct pools/day | `signal_snapshots` |
| Ticket | 25% of equity = $82 (`MAX_ENTRY_SIZE_PCT` 0.25), capped at $500 (`MAX_ENTRY_SIZE_USD`) | live config |

On the live ledger `entry_overhead_usd` is the cash spent at entry beyond the
deposit - position/ATA rent, the entry transaction fee and the wSOL wrap -
measured from the wallet delta (`computeEntryOverheadUsd` in
`engine/adapter/withdrawal-settlement.ts`). It therefore **includes refundable
rent**: the rent comes back in the gross withdrawal and the exit subtracts the
same overhead (`netWithdrawnUsd`), so realised PnL is symmetric and the rent
cancels. The 5.48% is an entry-side cash share, not a sunk cost - the sunk
part is lower, and the ledger does not record the rent/fee split. Exit
settlement cost sits inside the realised PnL.

## 2. What the cohorts say

### 2.1 Hold-duration win curve (live, n=236 priced closes)

| Hold | n | win % | avg win | avg loss | payoff | E per trade |
| --- | --- | --- | --- | --- | --- | --- |
| <1h | 97 | 35% | +0.47 | -0.58 | 0.80 | **-0.215** |
| 1-2h | 42 | 62% | +0.62 | -1.69 | 0.36 | **-0.262** |
| **2-4h** | **37** | **81%** | **+1.30** | **-0.44** | **2.94** | **+0.967** |
| 4-8h | 48 | 50% | +0.93 | -1.47 | 0.64 | **-0.268** |
| 8h+ | 12 | 75% | +0.39 | -0.59 | 0.67 | +0.148 |

The profit zone is real but narrow. It is not "1-4h" in this ledger: the
1-2h bucket has a 62% win rate and still loses (-$0.262) because its losses
are 2.7x its wins. The large positive band is 2-4h; the 8h+ tail is also
positive (+$0.148, n=12). The 2-4h win rate has a Wilson 95% interval of
[65.8%, 90.5%] at n=37.

This is observational, not causal: the trades that closed at 3h are not the
same trades that closed at 1h. Asking a position to stay open for 2h does not
import the band's expectancy - it can hold losers longer. P1 below treats the
duration mix as a hypothesis to test against a control, with the stop and the
other risk exits untouched.

### 2.2 Venue results (paper cohorts, paper DBs on the same host)

| Lane | closed | win % | net $ | net % of deposited | median hold |
| --- | --- | --- | --- | --- | --- |
| Raydium CLMM (`prism-canary-paper`) | 13 | 38.5% | +$5.43 | **+0.42%** | 4.00h |
| Orca Whirlpool (`prism-canary-paper`) | 17 | 29.4% | -$14.36 | -0.85% | 4.00h |
| DLMM Pro (`prism-canary-paper`) | 28 | 32.1% | -$220.10 | **-7.86%** | 12.00h |
| DLMM Classic (canary `positions`) | 54 | 51.9% | -$245.26 | -1.27% | 1.22h |
| paper-0xmaxi0 defensive high-yield | 7 | 14.3% | -$47.93 | -9.02% | 0.42h |
| paper-flip | 23 | 69.6% | -$5.15 | -0.28% | 0.33h |
| paper-bidask | 2 | 0% | -$4.34 | -1.72% | 0.87h |

Only Raydium is positive, on 13 trades (win-rate 95% CI [17.7%, 64.5%]) - too
small to promote. DLMM Pro is the worst by a distance and its 12h median hold
sits outside the profit zone. paper-flip makes the win-rate point: 70% wins,
still loses, because the payoff is 0.4.

### 2.3 Ticket size: the fixed-overhead cliff

| Ticket bucket | trades | gross fee yield | net after cost |
| --- | --- | --- | --- |
| <$15 | 13 | 1.04% | -0.268% |
| $15-25 | 101 | 0.29% | **-0.930%** |
| $25-40 | 40 | 2.33% | -0.579% |
| $40-60 | 70 | 2.18% | **+0.191%** |
| $60+ | 12 | 2.05% | **+1.293%** |

The curve is uneven, not monotone: the dust bucket (<$15) is less negative
than the $15-25 one, and it rises from -0.93% at $15-25 to +1.29% at $60+.
Two buckets are positive - $40-60 (+0.19%, n=70) and $60+ (+1.29%, n=12, win
rate CI [39%, 86%]). The mechanism shows in the gross fee yield column: 0.29%
at $15-25, then 2.0%+ from $25 up, consistent with a fixed dollar overhead
(mean $1.79) eating 7% of a $25 ticket and 2.2% of an $82 one. The 25% cap
($82 today) puts the live book in the $40-60 / $60+ range.

### 2.4 Fee realisation

`prism report --json` `feeDisposition`: claimed $142.21, exit-swept $27.13,
compounded $2.96, converted to SOL $18.64, booked converted fees $53.70,
conversion shortfall $0.59, **idle fee tokens $85.55**, 216 conversion failure
events, retention 99.65%, efficiency **28.8%**.

The A/B arms in `docs/fee-realization-ab.md` (claim_to_wallet, default,
auto_compound, accumulate_sol) are deterministic *model* fixtures, not paper
evidence; promoting any of them still needs a paper run.

The plain reading: claimed fees are 1.67% of deposited against a 5.48%
entry-side overhead, and 60% of what is claimed ($85.55 of $142.21) is idle
fee tokens that has not reached the compounding base as SOL. Converting that
idle share is worth **1.11% of deposited capital** (about $0.36 per trade on
the average $32.6 ticket) - a real addition, and of the same order as the
claimed fee yield itself. It is still second-order to the exit-band gap, but
it is not negligible.

### 2.5 Opportunity supply and utilisation

- 19.0 raw ENTER snapshots/day over the last 8 days (peak 57 on 12-29) but
  only **~5 distinct pools/day** once deduplicated; 7.4 closes/day executed.
  A repeated ENTER snapshot for a pool is not a new opportunity, and some
  signals fail later entry checks, so the executable-opportunity count is not
  known and is close to the executed flow - a supply headroom is not
  established.
- `MAX_OPEN_POSITIONS` = 2, average hold 2.14h -> **33% slot occupancy** and
  7.05% average capital deployed (per-exit capital-time share 10.4%).
- The engine is idle ~93% of capital-time, so utilisation has room; whether
  there are enough *distinct* executable pools to fill more slots is the open
  question, not a demonstrated 2.6x.

## 3. The compounding math

### 3.1 Required net return per trade

With ticket = 25% of equity, per-trade return on equity is 0.25 x per-trade
return on ticket. Growth = (1 + 0.25r)^k per day at k trades/day.

| Horizon | 2/day | 6/day | 12/day | 18/day | 24/day |
| --- | --- | --- | --- | --- | --- |
| 30 days | 31.9% | 10.37% | 5.15% | 3.43% | 2.57% |
| 90 days | 10.37% | 3.43% | 1.71% | 1.14% | 0.85% |
| 365 days | 2.53% | 0.84% | 0.42% | 0.28% | 0.21% |

(values are net % of ticket per trade required)

### 3.2 What the measured bands imply

| Band | r per ticket | k/day | 100x in |
| --- | --- | --- | --- |
| 2-4h hold (n=37) | 2.56% | 6 | 120 days |
| 2-4h hold | 2.56% | 12 | 60 days |
| 2-4h hold | 2.56% | 18 | 40 days |
| $60+ ticket bucket (n=12) | 1.29% | 6 | 238 days |
| $60+ ticket bucket | 1.29% | 12 | 119 days |
| **whole book today** | -$0.03/trade (-0.09% of deposited) | 7 | never |

The static $500 ceiling matters at scale. With ticket = min(25% equity, $500)
the compounding stops being geometric at $2,000 equity:

| r per ticket | k/day | days to $2,000 | days from $2,000 | total |
| --- | --- | --- | --- | --- |
| 2.56% (2-4h band) | 6 | 47 | 400 | **447** |
| 2.56% | 18 | 16 | 133 | **149** |
| 1.29% ($60+ bucket) | 6 | 94 | 794 | **888 (~2.4y)** |
| 1.29% | 18 | 31 | 265 | **296** |

Without the cap the same bands give 120 / 40 / 238 / 80 days. Raising the
ceiling, raising trade frequency, or both is required for a one-year 100x once
equity passes $2,000.

### 3.3 What win rate / payoff would be needed

E = p x W - (1-p) x L, at the observed loss size L = 1.12% of ticket. Required
win rate p by payoff ratio R = W/L:

| Horizon (k/day) | R = 0.86 (today) | R = 1.5 | R = 2.0 | R = 2.94 | R = 4.0 |
| --- | --- | --- | --- | --- | --- |
| 365d @ 6 | 94% | 70% | 58% | **44%** | 35% |
| 90d @ 12 | 136% | 101% | 84% | 64% | 51% |
| 90d @ 18 | 108% | 81% | 67% | **51%** | 40% |
| 30d @ 18 | 218% | 162% | 135% | 103% | 81% |

Read it as a map, not a wish: at the current payoff (0.86) the 365-day bar is
a 94% win rate - impossible. At the 2-4h band's payoff (2.94) it is a 44% win
rate - and the band actually runs at 81%. The prize is in the payoff, not in
winning more often.

## 4. The binding constraint

Ranked, with the evidence for each:

1. **Expectancy (the payoff ratio).** 52% win with a 0.86 payoff = -$0.03 per
   trade (-0.09% of deposited). Nothing else matters until this is above the
   0.72% (7/day) or 0.84% (6/day) line.
2. **Exit-band discipline.** 79% of closes sit in bands with negative E
   (<1h -$0.215, 1-2h -$0.262, 4-8h -$0.268); 16% sit in the 2-4h band (the
   8h+ tail is also positive, n=12). Worst observed loser is -69% of a ticket
   against an 8% stop.
3. **Capital utilisation.** 7.05% average deployed, 33% slot occupancy, 2
   slots. Every point of utilisation multiplies the edge the book has.
4. **The $500 ticket ceiling.** Not binding at $327; binding at $2,000, and it
   sets the asymptotic rate of the whole plan.
5. **Fee realisation.** $85.55 idle fee tokens, 216 conversion failures,
   efficiency 28.8%. Converting the idle share is worth 1.11% of deposited -
   real, but second-order to 1-4.
6. **Not established: opportunity count.** ~5 distinct pools/day against 7.4
   closes/day; the 19 raw ENTER snapshots/day overstate supply.
7. **Not binding: venue.** Only Raydium is positive, on 13 trades.

## 5. What the data does not support

- **Fee-only carry.** Claimed fees are 1.67% of deposited vs a 5.48%
  entry-side overhead (which includes refunded rent, so the true sunk cost is
  lower, but the fee yield is still ~1/3 of it); 84% of trades never cover
  overhead from fees. A "just let it earn yield" path is not in this ledger.
- **"Hold longer."** 4-8h is 50% win, -$0.268 per trade; the only longer-hold
  positive is the 8h+ tail (n=12, +$0.148). DLMM Pro's 12h median hold is the
  worst lane.
- **Venue expansion as a growth lever.** Orca -0.85%, DLMM Pro -7.86%, DLMM
  Classic -1.27%, 0xmaxi0 -9.02%, flip -0.28%, bidask -1.72%. Raydium is
  +0.42% on 13 trades: a candidate, not a conclusion.
- **Win rate as the target.** paper-flip is 69.6% win and still loses (-$5.15);
  the 1-2h live bucket is 62% win and loses. Payoff ratio is the lever.
- **"Just trade bigger."** The ticket curve rises from -0.93% ($15-25) to
  +1.29% ($60+), but two buckets are positive and the dust bucket breaks the
  trend; the top bucket is 12 trades, the ceiling bites at $2,000, and sizing
  cannot fix a negative edge.
- **30-day 100x.** Needs +10.4% per ticket per trade at 6/day (or 3.43% at
  18/day). The best hold band averages 2.56% and the best single trade in the
  whole ledger is +9.1%. No combination in the data gets there.
- **Compounding without an edge.** 0 x time = 0. At today's expectancy the
  equity is flat, which is what the ledger shows (-$7.15 over 236 trades,
  -0.09% of deposited).
- **A causal hold-time lever.** The hold bands are observational; forcing a
  position open to 2h does not give it the band's expectancy and can hold
  losers longer. It has to be tested with a control arm.

## 6. Phased plan, with kill gates

Every phase: change one thing, in paper/canary first, measure against the gate
before the next phase, and revert on a missed gate. No live default moves
without the gate clearing.

### P0 - Instruments (days 0-2, no behaviour change)

Goal: make the numbers above repeatable weekly, from `prism report --json`
(`feeEfficiency.byTicketBucket`, `feeDisposition`) plus three ledger queries:
hold-bucket E, slot occupancy, ENTER signal count.
Gate: three consecutive days recorded on an unchanged strategy; 50-trade
rolling value of net% per ticket exists and is visible.

### P1 - Exit-band discipline (the 16% -> 50% mix)

Hypothesis (observational, must be tested): the 2-4h band is the one
large-sample positive-E hold; the book leaks in the <1h, 1-2h and 4-8h bands.
Change: in paper/canary, a min-hold/timebox so an unstoppable position is not
closed opportunistically before 2h and does not drift past 4h - with the stop
and the other risk exits untouched, and with the current policy run as a
control arm so the comparison is not causal-by-assertion.
Measure: hold-bucket distribution, E per bucket, exit-tag mix (the dominant
tag today is `ta-exhaustion`, 127 exits), and the difference against the
control arm.
**Kill gate:** after 50 closed trades, revert if net% per ticket < +0.5%, or if
the 2-4h share of closes has not risen, or if the forced holds lose more than
the control arm.

### P2 - Deploy the capital (slots 2 -> 3-4)

Only after P1 clears. `MAX_OPEN_POSITIONS` is the throttle: 33% slot occupancy
with ~5 distinct pools/day against 7.4 executions/day.
Measure: trades/day, capital-time utilisation (7.05% -> 25%+), avg hold,
concurrent-position correlation.
**Kill gate:** revert if net% per ticket falls below 75% of the P1 level or
daily drawdown vs baseline breaks its ceiling.

### P3 - Ticket ceiling

Trigger at equity >= $2,000 (the point where `MAX_ENTRY_SIZE_USD` = 500 binds
and the ticket stops tracking equity). One step at a time, with the
overhead/ticket ratio measured after each step (today 2.2% of an $82 ticket;
keep it <= 1%).
Measure: overhead/ticket, per-trade net%, worst single-day loss.
**Kill gate:** two consecutive 50-trade blocks net-positive before the next
step.

### P4 - Raydium, on paper evidence only

13 closed, +0.42%. Gate to spend engineering: >=50 closed and net% >= +1%.
Kill if 50 closed trades land below +0.5%.

### P5 - Fee realisation

$85.55 idle fee tokens, 216 conversion failure events, efficiency 28.8%.
Measure `feeDisposition` per arm; promote nothing from the fixture A/B until a
paper run shows conversions booked at >= 90% of claimed fees.

## 7. Scoreboard (what to read weekly)

| Metric | Now | 100x/365 target | 100x/90 target |
| --- | --- | --- | --- |
| net% per ticket | -$0.03 (-0.09% of deposited) | +0.84% @6/day | +3.43% @6/day |
| 2-4h share of closes | 15.7% | 50%+ | 50%+ |
| payoff (avg win / avg loss) | 0.86 | >= 2.0 | >= 2.0 |
| capital-time utilisation | 7.05% | >= 25% | >= 40% |
| trades/day | 7.4 | 6+ | 18+ |
| overhead % of ticket | 5.48% entry-side (2.2% at $82) | <= 1% | <= 1% |
| fee efficiency | 28.8% | >= 90% | >= 90% |
| ENTER signals/day | 19 raw, ~5 distinct pools | not established | not established |

## 8. The number that would change the plan

If the 2-4h band is a small-sample artifact (n=37), the whole 365-day case
falls with it: the Wilson lower bound on its 81% win rate is 65.8%, which at
the observed payoff still gives +1.86% per ticket - above the 365-day bar, so
the band survives its own confidence interval. If a 50-trade block in P1 does
not reproduce it, the honest conclusion is that the ledger's one edge was
noise, and the plan should stop at P1 rather than resize anything.
