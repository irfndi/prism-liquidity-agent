# Money-path constant inventory: derived vs fixed (AX-CAP)

Scope: the sizing, exposure, exit and admission keys that touch capital. Not the
full config surface (510 keys) — only the ones whose value is a *capital decision*
rather than a policy preference.

Verdicts: **DERIVE** = the value is knowable from live state and a fixed number is
a guess that will be wrong at some equity level. **FIXED** = the value is a
judgement, a safety bound, or a market fact that live state does not determine.

## Already derived before this change

| Key | Verdict | Why |
|---|---|---|
| `MIN_ENTRY_SIZE_PCT` | DERIVE | Already the equity-scaled form of the min ticket; it is the pattern the rest follows. |
| `MAX_ENTRY_SIZE_PCT` | DERIVE (now the DEFAULT) | The equity-scaled ticket ceiling across every ENTER lane. As of stage 2 it defaults to `0.05` and is the operating ceiling, so the ticket tracks the book. |

## Newly derived by this change

| Key | Verdict | Why |
|---|---|---|
| `MAX_OPEN_POSITIONS` | DERIVE (as a clamp) | A count is not a capital decision; the count should follow `deployedCeiling / ticket`. Now the derived count's safety **ceiling**, not the operating value. |
| Ticket per position | DERIVE | `equity x CAPITAL_PER_POSITION_PCT`, clamped by the static ceiling and the measured-overhead floor. |
| Total deployed ceiling | DERIVE | `equity x CAPITAL_DEPLOYED_PCT`. This is the number that was missing entirely. |
| Minimum ticket floor | DERIVE | `fixedOverhead x CAPITAL_OVERHEAD_MULTIPLE / (1 - prep slippage)`, where fixedOverhead is measured from the executor's own rent/entry-tx/wrap budgets at the live SOL price. |

## Stage 2: the flat caps stop binding

The stage-1 A/B proved the derived policy was INERT at the shipped defaults:
`MAX_ENTRY_SIZE_USD` ($500) clamped the derived ticket, and the static count then
capped total deployment, so a $5k book and a $500k book committed the same
dollars. Stage 2 changes the DEFAULT meaning of the caps rather than adding more
clamps.

| Key | Verdict | Why |
|---|---|---|
| `MAX_ENTRY_SIZE_PCT` | DERIVE, DEFAULT `0.05` | Now the operating per-entry ceiling. The ticket is `min(equity x 0.05, MAX_ENTRY_SIZE_USD)` and the conservative wallet/TVL fractions still bound it per pool, so deployment scales with equity while a $100k pool still caps a ticket at $500. |
| `MAX_ENTRY_SIZE_USD` | FIXED, default `$10,000` | The ONE flat number that stays, and it changed meaning: the absolute clamp no percentage can cross. It bounds a pathological input (a mis-set percentage or a bad equity read — $1e9 x 10% would otherwise size a $1e8 ticket), not a normal book. It binds only above a $200k book at the 5% default; raising it is the operator's explicit choice. |
| Idle-redeploy equity ceiling (removed) | gone | The idle-redeploy lane was deleted (HOME-429): a 15-minute arm produced 49 lane rows and no dispatch, 39 of them `max open positions reached (3/3)` and 10 `capped — [pool-held] Per-pool position cap reached (1/1)` — the path it actually ran contradicts the allocation gate it must clear. The ceiling no longer exists. |
| `LAUNCH_POSITION_MAX_SIZE_PCT` | DERIVE, default `0` (off) | Same treatment for the launch lane, which also caps a scale-in top-up. |
| `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_PCT` | DERIVE, default `0` (off) | Same treatment for the AX-R runner clamp. `0` keeps the static dollar cap, and a static `0` still means "reject the exemption" rather than "clamp to zero". |
| Per-pool ceiling | ALREADY DERIVED | `MAX_PER_POOL_ALLOCATION_PCT` is a fraction of portfolio value, so it already scaled; there is no flat-dollar per-pool cap to convert. |
| Position-count ceiling | DERIVED (stage 1) + FIXED clamp | The derived count (`deployedCeiling / ticket`) is the operating value; `MAX_OPEN_POSITIONS` stays its absolute clamp. |
| Scale-in top-ups | GATED | `rebalanceParams.topUp` (a launch scale-in) bypassed the policy entirely — it was sized off the flat launch cap. `evaluateCapitalPolicyGate` now has a `mode: "top-up"` arm: the count is not re-checked (the position exists), the ticket is measured against the position's RESULTING size, and a top-up the policy will not fund is dropped while the band move still executes. |

`CAPITAL_TIER` presets still set absolute tickets ($25/$100/$500) and are
deliberately left that way: a tier is a chosen risk posture, not an equity
function, and `MAX_ENTRY_SIZE_PCT` still applies as a ceiling above it.

## Should become derived next (same class of bug, not fixed in this change)
| `MARKET_SCAN_MIN_TVL_USD` and `MARKET_SCAN_MAX_TVL_USD` | DERIVE | Pool depth admits should scale with the ticket: a $5k ticket in a $50k pool is 10% of the book and self-defeating, while a $500 ticket there is fine. `MARKET_SCAN_MIN_TVL_USD x ticket / 500` is the honest form. |
| `MIN_POOL_TVL_USD` | DERIVE | Same reasoning as the market-scan TVL band. |
| `MIN_REBALANCE_INTERVAL_MS` | DERIVE | The economic question is "does the rebalance earn back its cost"; that is a ratio of fee accrual to the measured overhead, not a wall-clock constant. |
| `OOR_COOLDOWN_MS` / `REPEAT_OOR_COOLDOWN_MS` | PARTLY | Already interpolated by measured fee density (`FEE_DENSITY_COOLDOWNS`); the remaining static bounds should follow measured per-pool re-entry outcome. |
| `HARVEST_MIN_NET_USD` / `HARVEST_TX_COST_USD_EST` | DERIVE | Both are expressions of the measured tx overhead the capital policy now computes; sharing that measurement removes a second, drifting copy. |
| `SOL_MIN_ENTRY_LAMPORTS` | MEASURED, not derived | It is an executor requirement (rent + ATA + priority buffer), not a policy dial. It should be *measured* from the transaction it must fund, not scaled by equity — but it should not be a hand-set number either. |

## Should stay fixed

| Key | Why it stays a constant |
|---|---|
| `MAX_ENTRY_SIZE_USD` | Absolute per-ticket safety ceiling — the clamp no percentage can cross, so it must not float. Stage 2 made this its ONLY meaning (default $10,000). |
| `MAX_PER_POOL_ALLOCATION_PCT` | A concentration *limit*, not a target. Deriving it from equity would make the risk limit grow with the book. |
| `ENTRY_SIZE_WALLET_FRACTION` / `ENTRY_SIZE_TVL_FRACTION` | Structural shape of the conservative entry formula (how much of the wallet and of pool depth one entry may touch). A bound, not a budget. |
| `ENTRY_SIZE_FLOOR_USD` | Dust floor: the smallest size an on-chain transaction is worth submitting at all. A protocol fact, not an equity function. |
| `MIN_ENTRY_SIZE_USD` | Operator-chosen expectancy floor (the AX-X guard); it is the *override* the derived floor is maxed against. |
| `MAX_POSITIONS_PER_POOL` | Human risk preference about diversification, not an equity function. |
| `STOP_LOSS_PCT`, `TRAILING_STOP_PCT`, `TRAILING_STOP_CONFIRM_CYCLES` | Drawdown tolerance is a risk appetite. Scaling it with equity would change the *risk* when only the *capital* grew. |
| `MIN_FEE_IL_RATIO`, `VOLUME_AUTH_THRESHOLD`, `MIN_BIN_UTILIZATION`, `TVL_DROP_EXIT_PCT` | Market-quality thresholds. The same pool is or is not good regardless of our book size. |
| `CONFIDENCE_THRESHOLD` | Calibration anchor; must be stable for confidence to be comparable across cycles. |
| `EXIT_IMPACT_MAX_PCT`, `SETTLEMENT_MAX_IMPACT_PCT` | Capacity cost ceilings expressed as a share of the trade, so they already scale — a percent of a larger ticket is a larger allowance. |
| `MARKET_SCAN_MIN_FEE_APR`, `MARKET_SCAN_MIN_TURNOVER`, `MARKET_SCAN_MAX_TURNOVER`, `MARKET_SCAN_MIN_BIN_STEP`, `MARKET_SCAN_MAX_BIN_STEP` | Pool-selection bands. These describe the market, not our capital. |
| `MARKET_SCAN_MIN_HOLDERS`, `FALLEN_ANGEL_*` | Token-safety and discovery criteria; independent of equity. |
| `POOL_PNL_KILL_SWITCH_*` | Loss-breaker tuning; deliberately absolute so a small book is not protected less than a large one. |
| `SOL_GAS_RESERVE_LAMPORTS`, `SOL_WRAP_BUFFER_LAMPORTS` | Executor cash reservations. They are inputs to the measured overhead, not outputs of it. |
| `SCAN_INTERVAL_MS`, `FEE_CLAIM_INTERVAL_MS`, `MIN_YIELD_EXIT_AGE_MS`, `FEE_STARVATION_AGE_MS` | Time cadence. Wall-clock policy, not capital. |
| `EXPECTED_PROFIT_MIN_NET_USD` | The admission bar in dollars — intentionally absolute so small books are not admitted on smaller expected profit. |

## The rule this inventory encodes

A key is derived when its correct value is a **function of live state** (equity,
measured overhead, pool depth, measured fee) and a fixed number is guaranteed to
be wrong at some scale. A key stays fixed when it is a **risk appetite**, a
**safety ceiling**, a **protocol fact**, or a **market criterion** — something a
bigger book must not silently loosen.
