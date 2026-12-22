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
| `MAX_ENTRY_SIZE_PCT` | DERIVE | Already the equity-scaled ticket ceiling across every ENTER lane. |

## Newly derived by this change

| Key | Verdict | Why |
|---|---|---|
| `MAX_OPEN_POSITIONS` | DERIVE (as a clamp) | A count is not a capital decision; the count should follow `deployedCeiling / ticket`. Now the derived count's safety **ceiling**, not the operating value. |
| Ticket per position | DERIVE | `equity x CAPITAL_PER_POSITION_PCT`, clamped by the static ceiling and the measured-overhead floor. |
| Total deployed ceiling | DERIVE | `equity x CAPITAL_DEPLOYED_PCT`. This is the number that was missing entirely. |
| Minimum ticket floor | DERIVE | `fixedOverhead x CAPITAL_OVERHEAD_MULTIPLE / (1 - prep slippage)`, where fixedOverhead is measured from the executor's own rent/entry-tx/wrap budgets at the live SOL price. |

## Should become derived next (same class of bug, not fixed in this change)

| Key | Verdict | Why |
|---|---|---|
| `IDLE_REDEPLOY_MAX_SIZE_USD` | DERIVE | Same shape as the ticket: a flat dollar cap on idle deployment that ignores equity. Should be `equity x pct` clamped by the static value. |
| `LAUNCH_POSITION_MAX_SIZE_USD` | DERIVE | A flat launch cap means a $500k book risks the same dollars per launch as a $5k book. |
| `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD` | DERIVE | Same; the AX-R exemption's size clamp should scale with equity. |
| `MARKET_SCAN_MIN_TVL_USD` and `MARKET_SCAN_MAX_TVL_USD` | DERIVE | Pool depth admits should scale with the ticket: a $5k ticket in a $50k pool is 10% of the book and self-defeating, while a $500 ticket there is fine. `MARKET_SCAN_MIN_TVL_USD x ticket / 500` is the honest form. |
| `MIN_POOL_TVL_USD` | DERIVE | Same reasoning as the market-scan TVL band. |
| `MIN_REBALANCE_INTERVAL_MS` | DERIVE | The economic question is "does the rebalance earn back its cost"; that is a ratio of fee accrual to the measured overhead, not a wall-clock constant. |
| `OOR_COOLDOWN_MS` / `REPEAT_OOR_COOLDOWN_MS` | PARTLY | Already interpolated by measured fee density (`FEE_DENSITY_COOLDOWNS`); the remaining static bounds should follow measured per-pool re-entry outcome. |
| `HARVEST_MIN_NET_USD` / `HARVEST_TX_COST_USD_EST` | DERIVE | Both are expressions of the measured tx overhead the capital policy now computes; sharing that measurement removes a second, drifting copy. |
| `SOL_MIN_ENTRY_LAMPORTS` | MEASURED, not derived | It is an executor requirement (rent + ATA + priority buffer), not a policy dial. It should be *measured* from the transaction it must fund, not scaled by equity — but it should not be a hand-set number either. |

## Should stay fixed

| Key | Why it stays a constant |
|---|---|
| `MAX_ENTRY_SIZE_USD` | Absolute per-ticket safety ceiling. It is the clamp the derived ticket cannot cross, so it must not itself float. |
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
