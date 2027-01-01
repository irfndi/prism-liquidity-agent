# Keeping the book deployed — idle-time evidence and cadence policy

Owner request: keep the book deployed (always a position open) rather than
idling flat. This note records what the live ledger actually shows, why the
book is flat, and the cadence levers available without lowering safety gates
by default. **No live default, risk gate, or server was changed by this work**;
the only shipped addition is a read-only measurement tool.

## How this was measured

Read-only analysis of the live ledger (`/root/.local/share/prism/prism.db`) on
prism-new over the 7 days ending 2027-01-01 01:54Z (window
`2026-12-25 01:54Z -> 2027-01-01 01:54Z`, 168 h), plus the last 48 h. The
shipped tool is:

```bash
bun run idle-book -- --db /root/.local/share/prism/prism.db --days 7
bun run idle-book -- --db /root/.local/share/prism/prism.db --days 7 --json
```

It opens the SQLite file `readonly: true`, reconstructs the open-position
timeline from `positions.timestamp`/`closed_at`, finds the flat gaps, and
attributes every rejected ENTER row (`audit` where `action = 'ENTER' AND
executed = 0`) inside each gap by its first `[gate]` tag and category:

- **quality** — entry economics/quality gates (`expected-profit`, `fee-il-gate`,
  `candidate-gate`, `drift-gate`, `range-width`, `overextension-gate`,
  `token-risk`, `token-block`, `falling-knife-gate`, ...)
- **cadence** — tunable re-entry pacing (`cooldown-gate` only when the reason
  is the generic "Re-entry cooldown after exit", plus `entry-backoff` and
  `churn-guard`)
- **safety** — pool kill switch, loss-cap/OOR/low-yield exit cooldowns
  (must never be shortened to chase deployment)
- **capacity** — slot / lane caps (`lane-cap`)
- **sizing** — ticket / reserve bounds (`min-ticket`, `wallet-reserve`)

## Measured idle profile

| Window | Flat (0 open) | 1 open | 2+ open | Gaps | Median gap |
|---|---|---|---|---|---|
| 7 days (168 h) | **84.26 h (50.2%)** | 35.6% | 14.3% | 27 | 1.75 h |
| Last 48 h | **24.84 h (51.8%)** | 33.6% | 14.6% | 9 | 2.49 h |

Daily flat share and live closes:

| Day (UTC) | Flat % | Closes | Realized PnL |
|---|---|---|---|
| 12-25 | 43.3% | 10 | +$3.19 |
| 12-26 | 40.5% | 9 | −$4.95 |
| 12-27 | 57.4% | 3 | −$0.01 |
| 12-28 | 78.8% | 4 | −$5.44 |
| 12-29 | 28.4% | 7 | −$6.60 |
| 12-30 | 67.8% | 7 | −$0.02 |
| 12-31 | 35.8% | 10 | +$14.10 |

7-day totals: 50 closes, realized net **+$0.27**, 0 unpriced. The 27 flat gaps
total 84.4 h; the five largest (18.6 h, 11.5 h, 9.4 h, 7.1 h, 5.7 h) are
**62% of all flat time**.

## What caused the flat time

ENTER rejections over 7 days: 37,900.

| Category | All rejections | Share | While flat |
|---|---|---|---|
| quality | 31,371 | 82.8% | **17,897 (88.8%)** |
| safety | 2,969 | 7.8% | 1,556 (7.7%) |
| capacity (`lane-cap`) | 2,450 | 6.5% | **0** |
| cadence (`cooldown-gate` re-entry + `churn-guard` + `entry-backoff`) | 1,042 | 2.7% | **699 (3.5%)** |
| sizing | 68 | 0.2% | 1 |

Top gates while flat (20,153 total flat-time rejections):

| Gate | Flat rejections | What it is |
|---|---|---|
| `expected-profit` | 8,634 | 6,263 `[risk-reward]` (expected net < 0.25× stop risk) + 2,371 `min-net`; `EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO=0.25`, `EXPECTED_PROFIT_MIN_NET_USD=0` |
| `fee-il-gate` | 2,926 | `MIN_FEE_IL_RATIO=1.2` |
| `drift-gate` | 2,053 | `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS=-8` (falling price) |
| `candidate-gate` | 1,752 | `feeIlRatio <= 1.5 × MIN_FEE_IL_RATIO` (1.80) |
| `cooldown-gate` | 1,657 | 1,550 safety (kill switch 944, loss-cap 314, OOR 258, low-yield 34) vs 101 generic re-entry |
| `range-width` | 1,233 | `MIN_RANGE_HALF_WIDTH_PCT=5` |
| `overextension-gate` | 732 | `ENTRY_MAX_1H_PUMP_PCT` (+8%) |
| `churn-guard` | 403 | `CHURN_MAX_ENTRIES_PER_POOL_PER_DAY=2` |
| `token-risk` | 270 | token safety |
| `entry-backoff` | 195 | funding-condition retry |

Key findings:

1. **No flat gap was cadence-dominated.** `cadenceDominatedGapCount = 0` over
   the 7 days (and over the last 48 h). Every idle period was led by quality
   gates rejecting the entire candidate set, cycle after cycle (scans were
   running — 40k+ ENTER evaluations in flat minutes).
2. **Capacity is not the constraint.** `lane-cap` produced 0 rejections while
   flat: slots were free. `MAX_OPEN_POSITIONS=2` and
   `NORMAL_LANE_MAX_OPEN_POSITIONS=2` already give a second slot, and the
   second slot was filled only 14.3% of the time while one slot sat open 35.6%
   of the time. A "second-pool entry budget" would change nothing.
3. **Tunable cadence is a small slice.** Generic re-entry cooldowns, churn
   guard, and entry backoff were 3.5% of flat-time rejections; the rest of
   `cooldown-gate` is loss protection (kill switch, loss-cap, OOR cooldowns)
   that must stay.
4. **The flat time is the gates doing their job.** The 18.6 h gap (12-28
   05:29 → 12-29 00:04) and the 11.5 h gap (12-27 01:34 → 13:06) had 4,506 and
   1,114 rejections respectively, dominated by `expected-profit` and
   `fee-il-gate`. Reaching "always deployed" from here requires accepting
   entries the economics gates currently refuse.
5. **Exit churn exists but is not the flat driver.** 50 closes in 7 days,
   median hold 72 min (22 under 60 min). The loss side is dominated by
   `position-loss-cap` (6 closes, −$25.68); the winners by `ta-exhaustion`
   (+$15.11), `volatility` (+$9.28), `tp-target` (+$4.16). Exits are rule
   behaviour, not a cadence bug.

## Policy recommendation

Because the evidence does not support a cadence change (no cadence-dominated
gap; cadence gates are 3.5% of flat rejections and mostly safety), **no
behaviour flag ships enabled and no default changes**. The knobs below are the
exact, ordered levers if the owner wants to buy deployment with quality
tolerance. All are opt-in, paper-first, one knob at a time, and none touches
safety floors.

### Tier 0 — already in place (no change needed)

| Knob | Live value | Behaviour |
|---|---|---|
| `WIN_REENTRY_COOLDOWN_MS` | default `300000` (5 min) | faster re-entry after a verified winning exit (win-eligible tags) |
| `WIN_REENTRY_MIN_NET_USD` | default `0.05` | minimum verified net win for the win-aware cooldown |
| `MAX_OPEN_POSITIONS` / `NORMAL_LANE_MAX_OPEN_POSITIONS` | `2` / `2` | second position slot already available |
| `MAX_POSITIONS_PER_POOL` | `1` | one position per pool |
| `SOL_MIN_ENTRY_LAMPORTS` | `80000000` | SOL reserve floor (not binding: 0 `wallet-reserve` flat rejects) |

### Tier 1 — cadence-only tuning (lowest risk, smallest expected effect)

| Knob | Live value | Suggested | Measured ceiling |
|---|---|---|---|
| `MIN_REENTRY_COOLDOWN_MS` | `7200000` (2 h) | `1800000` (30 min) | generic re-entry cooldown was 101 flat rejections |
| `CHURN_MAX_ENTRIES_PER_POOL_PER_DAY` | `2` | `4` | `churn-guard` 403 flat rejections |
| `CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY` | unset | `4` | opt-in win-aware ceiling (must be ≤ base cap) |

This package cannot remove the flat time — it only shortens the wait after an
exit on pools that already re-qualify. Expect a small share (~3% of flat
rejections at most).

### Tier 2 — entry-economics levers (the actual constraint; requires paper-first evidence)

Ranked by rejection volume while flat:

| Knob | Live value | Candidate change | Flat rejections exposed |
|---|---|---|---|
| `EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO` | `0.25` | `0.15` (or `EXPECTED_PROFIT_HOLDING_MS` `14400000` → `28800000`, which raises modeled fee accrual instead of lowering the payoff floor) | 6,263 `[risk-reward]` |
| `EXPECTED_PROFIT_MIN_NET_USD` | `0` | `-0.5` (accept small modelled net negatives) | part of the 8,634 `expected-profit` |
| `MIN_FEE_IL_RATIO` | `1.2` | `1.0` | 2,926 `fee-il-gate` + 1,752 `candidate-gate` (candidate floor is 1.5×) |
| `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS` | `-8` | `-12` | 2,053 `drift-gate` |

Prefer `EXPECTED_PROFIT_HOLDING_MS` over lowering the risk-reward ratio: the
small-book experiment (`docs/small-book-economics.md`) found 4 h holds the only
arm clearing every threshold, and longer holds amortize round-trip cost over
more fee accrual without redefining the risk floor. Do **not** move
`ENTRY_MAX_1H_PUMP_PCT` or `MIN_RANGE_HALF_WIDTH_PCT` on this evidence: the
pump guard has direct field evidence against it (it is what prevents vertical
pump entries from becoming loss-cap disasters).

### Safety floors — do not shorten for deployment

`POOL_PNL_KILL_SWITCH_*`, `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS`,
`LOSS_CAP_COOLDOWN_MS`, `HEAVY_LOSS_COOLDOWN_MS`/`PCT`, `OOR_COOLDOWN_MS`,
`MAX_POSITION_LOSS_PCT`, `MIN_ENTRY_SIZE_USD`, `SOL_MIN_ENTRY_LAMPORTS`,
token-risk/block gates. Also keep the previously retired idle-redeploy lane
off: `docs/small-book-economics.md` measured it raising drawdown to ~34%
(>20% threshold), and the live ledger confirms capacity/sizing is not binding.

### Rollout procedure (if a tier is approved)

1. Paper-first on the canary profile only; never edit live config or the live
   service in the same step.
2. Flip one knob at a time for 7 days.
3. Measure with `bun run idle-book -- --db <ledger> --days 7 --json` and
   compare `flatSharePct`, `cadenceDominatedGapCount`, and the gate table.
4. Pass gate: flat share falls materially while realized net PnL per day and
   max drawdown are not worse on the same ledger window. Anything else is a
   revert.
5. Only after a clean paper soak does the owner consider the live profile.

## Verification

- `bun --bun vitest run bench/idle-book-report.test.ts`
- `bun run idle-book -- --db <prism.db> --days 7` (read-only; run against
  prism-new in this analysis with no writes outside `/tmp` copy of the script).
