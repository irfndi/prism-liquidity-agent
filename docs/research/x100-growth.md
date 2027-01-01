# What a 100x from this ledger would take

Snapshot: 2027-01-01T01:20Z, live `prism-agent` v0.31.2 on prism-new
(`/root/.local/share/prism/prism.db`, schema 63). Read-only analysis; no live
strategy default, risk gate or server was changed for this document.

All figures are read from the engine's own ledger and from the four paper
cohort databases on prism-new. Sample sizes are stated everywhere because most
of the interesting cells are small.

## Bottom line

100x means $327 -> $32,739. At the current 7 trades/day and a 25%-of-equity
ticket, that needs **+0.84% net per ticket per trade for a year**, **+3.43% for
90 days** or **+10.37% for 30 days** (6 trades/day; the table below covers more
frequencies). The book currently earns **-0.03% per trade** (net -$7.15 on 236
priced closes).

The one band that already clears the bar is the **2-4h hold**: 81% win rate,
+$0.97 per trade on a $37.70 average ticket = **+2.56% per ticket**, which at
6 trades/day compounds to 100x in ~120 days. But only 16% of closes (37 of
236) land in it, and 61% of closes fall in the two negative bands (<1h and
4-8h).

So the binding constraint is **expectancy** (win rate x payoff), not
opportunity supply (19 ENTER signals/day, ~7 executed) and not ticket size
(25% of $327 = $82, already past the fixed-overhead cliff). A second
constraint appears at $2,000 equity, where `MAX_ENTRY_SIZE_USD` = 500 pins the
ticket to 15% of equity and then to 1.5% at the target: with the cap left
alone, even the 2-4h economics take ~2.4 years to reach 100x.

30 days is not supported by anything in this ledger. 90 days needs the 2-4h
band's economics **and** ~18 trades/day. 365 days is reachable from the current
book if the exit-band work converts the trade mix.

---

## 1. Where the book stands

| Metric | Value | Source |
| --- | --- | --- |
| Equity | $325.55 (`feeEfficiency.equityUsd`); $327.39 daily baseline, SOL $59.75 | `prism report --json`, `metadata` |
| Positions | 373 rows / 372 closed / **236 priced** / 136 unpriced history | `positions` |
| Net realised PnL | **-$7.148** | reported == trusted |
| Claimed fees | $128.51 (1.67% of $7,698.97 deposited) | `performance.claimedFeesUsd` |
| Entry overhead | $421.67 total, mean $1.79, median $1.30 = **5.48% of deposited** | `entry_overhead_usd` |
| Trades where fees > entry overhead | **37 / 236 (15.7%)**; 21 trades claimed zero fees | ledger |
| Win rate | 52.1% (123/236) | ledger |
| Avg win / avg loss | +$0.787 / -$0.920 -> **payoff 0.86** | ledger |
| Capital deployed | **7.05%** average ($22.96 of $325.55); slot occupancy 33% (last 7d) | `feeEfficiency`, ledger |
| Trades/day | 7.4 (last 7 days, 52 closes); 6.0 over 14 days | ledger |
| Opportunity supply | **19.0 ENTER signals/day** (152 in 8 days), ~5 distinct pools/day | `signal_snapshots` |
| Ticket | 25% of equity = $82 (`MAX_ENTRY_SIZE_PCT` 0.25), capped at $500 (`MAX_ENTRY_SIZE_USD`) | live config |

Overhead is the non-refundable entry leg only (swap + tx + priority fee,
`engine/execution-reality.ts`); exit settlement cost sits inside the realised
PnL. Rent is refundable and nets to zero.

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
are 2.7x its wins. The positive band is 2-4h only, and its win rate has a
Wilson 95% interval of [65.8%, 90.5%] at n=37.

### 2.2 Venue results (paper cohorts, prism-new paper DBs)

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

Monotone from -0.93% to +1.29%: the $1.79 average overhead is a fixed dollar
cost, so at a $25 ticket it eats 7% of the trade and at $82 it eats 2.2%. The
25% cap already moved the live book into the only positive bucket, but that
bucket is 12 trades and its win-rate CI is [39%, 86%].

### 2.4 Fee realisation

`prism report --json` `feeDisposition`: claimed $142.21, exit-swept $27.13,
compounded $2.96, converted to SOL $18.64, booked converted fees $53.70,
conversion shortfall $0.59, **idle fee tokens $85.55**, 216 conversion failure
events, retention 99.65%, efficiency **28.8%**.

The A/B arms in `docs/fee-realization-ab.md` (claim_to_wallet, default,
auto_compound, accumulate_sol) are deterministic *model* fixtures, not paper
evidence; promoting any of them still needs a paper run.

The plain reading: fee capture is 1.67% of deposited against 5.48% of entry
overhead, and three quarters of what is claimed does not yet reach the
compounding base as SOL. Fee realisation is a real leak, but it is second-order
next to the exit-band gap: at the current fee yield, even perfect conversion
adds well under 1% of ticket per trade.

### 2.5 Opportunity supply and utilisation

- 19.0 ENTER signals/day over the last 8 days (peak 57 on 12-29), ~5 distinct
  pools/day; 7.4 closes/day executed.
- `MAX_OPEN_POSITIONS` = 2, average hold 2.14h -> **33% slot occupancy** and
  7.05% average capital deployed (per-exit capital-time share 10.4%).
- So supply is ~2.6x the executed flow, and the engine is idle ~93% of
  capital-time. Opportunity count is not what is holding growth back.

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
| **whole book today** | -0.03% | 7 | never |

The static $500 ceiling matters at scale. With ticket = min(25% equity, $500)
and r = 1.29% at 6/day: equity triples to $2,000 in ~93 days, then the dollar
profit per day freezes at ~$39/day and the remaining 16.4x takes 794 days ->
**~2.4 years**. At 18 trades/day the same path is ~358 days. Raising the
ceiling, raising trade frequency, or both is required for a one-year 100x once
equity passes $2,000.

### 3.3 What win rate / payoff would be needed

E = p x W - (1-p) x L, at the observed loss size L = 1.12% of ticket. Required
win rate p by payoff ratio R = W/L:

| Horizon (k/day) | R = 0.86 (today) | R = 1.5 | R = 2.0 | R = 2.94 | R = 4.0 |
| --- | --- | --- | --- | --- | --- |
| 365d @ 6 | 94% | 70% | 58% | **44%** | 35% |
| 90d @ 12 | 136% | 101% | - | 64% | 51% |
| 90d @ 18 | 108% | 81% | - | **51%** | 40% |
| 30d @ 18 | 218% | 162% | - | 103% | 81% |

Read it as a map, not a wish: at the current payoff (0.86) the 365-day bar is
a 94% win rate - impossible. At the 2-4h band's payoff (2.94) it is a 44% win
rate - and the band actually runs at 81%. The prize is in the payoff, not in
winning more often.

## 4. The binding constraint

Ranked, with the evidence for each:

1. **Expectancy (the payoff ratio).** 52% win with a 0.86 payoff = -$0.03 per
   trade. Nothing else matters until this is above the 0.84% line.
2. **Exit-band discipline.** 61% of closes sit in bands with negative E
   (<1h -$0.215, 1-2h -$0.262, 4-8h -$0.268); 16% sit in the only positive
   band. Worst observed loser is -69% of a ticket against an 8% stop.
3. **Capital utilisation.** 7.05% average deployed, 33% slot occupancy, 2
   slots, 19 signals/day available. Every point of utilisation multiplies the
   edge the book has.
4. **The $500 ticket ceiling.** Not binding at $327; binding at $2,000, and it
   sets the asymptotic rate of the whole plan.
5. **Fee realisation.** $85.55 idle fee tokens, 216 conversion failures,
   efficiency 28.8%. Real, but small compared with 1-4.
6. **Not binding: opportunity count** (2.6x supply over execution) and
   **venue** (only Raydium is positive, on 13 trades).

## 5. What the data does not support

- **Fee-only carry.** Fees are 1.67% of deposited vs 5.48% of entry overhead;
  84% of trades never cover overhead from fees. A "just let it earn yield" path
  is not in this ledger.
- **"Hold longer."** 4-8h is 50% win, -$0.268 per trade; the only longer hold
  is the 8h+ tail (n=12). DLMM Pro's 12h median hold is the worst lane.
- **Venue expansion as a growth lever.** Orca -0.85%, DLMM Pro -7.86%, DLMM
  Classic -1.27%, 0xmaxi0 -9.02%, flip -0.28%, bidask -1.72%. Raydium is
  +0.42% on 13 trades: a candidate, not a conclusion.
- **Win rate as the target.** paper-flip is 69.6% win and still loses (-$5.15);
  the 1-2h live bucket is 62% win and loses. Payoff ratio is the lever.
- **"Just trade bigger."** The monotone ticket curve is real to $60+, but the
  top bucket is 12 trades, the ceiling bites at $2,000, and sizing cannot fix a
  negative edge.
- **30-day 100x.** Needs +10.4% per ticket per trade at 6/day (or 3.43% at
  18/day). The best bucket averages 2.56% and the best single trade in the
  whole ledger is +9.1%. No combination in the data gets there.
- **Compounding without an edge.** 0 x time = 0. At today's expectancy the
  equity is flat, which is what the ledger shows (-7.15 over 236 trades).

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

Hypothesis: the 2-4h band is the only positive-E hold; the book leaks in the
<1h, 1-2h and 4-8h bands.
Change: in paper/canary, a min-hold/timebox so an unstoppable position is not
closed opportunistically before 2h and does not drift past 4h.
Measure: hold-bucket distribution, E per bucket, exit-tag mix (the dominant
tag today is `ta-exhaustion`, 127 exits).
**Kill gate:** after 50 closed trades, revert if net% per ticket < +0.5%, or if
the 2-4h share of closes has not risen.

### P2 - Deploy the capital (slots 2 -> 3-4)

Only after P1 clears. `MAX_OPEN_POSITIONS` is the throttle that holds 19
signals/day at 7 executions (33% slot occupancy).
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
| net% per ticket | -0.03% | +0.84% @6/day | +3.43% @6/day |
| 2-4h share of closes | 15.7% | 50%+ | 50%+ |
| payoff (avg win / avg loss) | 0.86 | >= 2.0 | >= 2.0 |
| capital-time utilisation | 7.05% | >= 25% | >= 40% |
| trades/day | 7.4 | 6+ | 18+ |
| overhead % of ticket | 5.48% (2.2% at $82) | <= 1% | <= 1% |
| fee efficiency | 28.8% | >= 90% | >= 90% |
| ENTER signals/day | 19.0 | supply headroom 2.6x | headroom assumed |

## 8. The number that would change the plan

If the 2-4h band is a small-sample artifact (n=37), the whole 365-day case
falls with it: the Wilson lower bound on its 81% win rate is 65.8%, which at
the observed payoff still gives +1.86% per ticket - above the 365-day bar, so
the band survives its own confidence interval. If a 50-trade block in P1 does
not reproduce it, the honest conclusion is that the ledger's one edge was
noise, and the plan should stop at P1 rather than resize anything.
