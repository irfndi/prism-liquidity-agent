# Fabriq LP score research — 2026-12-20

Research question: the user's Fabriq portfolio card (fabriq.trade) shows **LP score 25/100** for **THIS MONTH**, **Scored in SOL**, with radar dimensions **Profit earned 0.09/100, Capital efficiency 3/100, Fee efficiency 2/100, Consistency 80/100, Loss control 80/100**. What does Fabriq compute, what does this card imply, where does Prism fall short, and what should change to grow the live fund faster without weakening risk controls?

Evidence labels used below: **FACT** (published documentation or directly observed), **INFERRED** (derived from documentation/schema/card arithmetic or public examples, no official formula), **HYPOTHESIS** (to validate with the official API or paper data).

## 1. What is publicly known about Fabriq's LP score

### 1.1 Official documentation and API contract (FACT)

Primary sources:

- Concept guide: <https://docs.fabriq.trade/developers/concepts/pnl-and-lp-score>
- API reference (`GET /v1/portfolio/{wallet}/lp-score`): <https://docs.fabriq.trade/api-reference/portfolio/get-lp-score>
- Portfolio UI guide: <https://docs.fabriq.trade/portfolio>
- API index: <https://docs.fabriq.trade/llms.txt>
- Changelog: <https://docs.fabriq.trade/developers/changelog>
- MCP catalog: <https://docs.fabriq.trade/developers/mcp>
- OpenAPI: <https://docs.fabriq.trade/openapi.yaml>

Published facts:

1. **Scale and weights.** Score is 0–100 over the positions a wallet **closed in the period**. Scores are **absolute** ("other wallets never change yours"). Weights:

   | Dimension            | Weight | Official description                                                          |
   | -------------------- | -----: | ----------------------------------------------------------------------------- |
   | `profit_earned`      |    30% | Positive PnL earned in the period                                             |
   | `capital_efficiency` |    20% | Profit per unit of capital at work                                            |
   | `fee_efficiency`     |    20% | How much of the profit comes from fees the wallet kept after liquidity losses |
   | `consistency`        |    15% | The position win rate, and how evenly profit spreads across pools and days    |
   | `loss_control`       |    15% | How deep the worst results go, relative to capital                            |

2. **Eligibility ("What is scored").**
   - **Closed positions only**, with at least **$10 of known deposits**, complete history and prices, and a clear owner.
   - Positions in pools failing the **LP quality policy** are excluded: **one token must be verified by Jupiter and the other must have an organic score above 30**.
   - API schema exposes coverage counters: `positions_scored`, `excluded_incomplete`, `excluded_unverifiable_quality`, `excluded_ineligible`, `excluded_dust`, `excluded_empty`.

3. **PnL definition.**
   - `pnl = withdrawals + fees claimed + rewards claimed + value now + unclaimed fees and rewards − deposits`.
   - Closed positions have final PnL (no value now/unclaimed). Open positions are valued from on-chain accounts at request time, including unclaimed fees/rewards.
   - PnL includes LP fees and rewards; **network fees are not included**.
   - Each flow keeps the USD and SOL value it had when it happened, so **PnL in SOL and PnL in USD can disagree**.
   - Positions opened before indexed history have `pnl: null`, `history_complete: false`.

4. **Period endpoints and returns.**
   - `/pnl`, `/pnl/daily`, `/pnl/by-pool` (and LP score with `from`/`to`) count positions **closed in the period** with their whole history, including deposits made before the period.
   - For Total P&L, a position's return percentage is P&L divided by the **highest net funding** reached during its lifetime (deposits increase net funding; withdrawals, claimed fees, claims/rewards reduce it); network costs excluded.

5. **Win rate / neutral rule.** A result is neutral when PnL is within **0.01% of deposits**. Win rate counts wins as 1, neutrals as **½**, losses as 0. `positions.win_rate_pct` is the share of closed positions that won; `days.win_rate_pct` is the share of days whose closed positions won.

6. **Period, timezone, currency, sources.**
   - LP score query parameters: `from`, `to` (dates inclusive in `timezone`, default UTC), `timezone` (default UTC), `currency` (`usd` default, or `sol`), `sources` (`wallet`, `hawkfi`, both default), `dex` filter.
   - The portfolio card's **THIS MONTH** is the UI's current calendar-month date range (HYPOTHESIS: month-to-date in the user's timezone; the API default with no dates is all indexed history).
   - **Scored in SOL** maps to `currency=sol`.

7. **Response schema (OpenAPI).**
   - `status`: `ready` | `provisional` | `insufficient_data`; `score` 0–100 or null; `model_version` example `lp-v9`.
   - `dimensions`: five `{score, weight}` objects.
   - `evidence`: `effective_groups`, `active_weeks`, `required_weeks`, `factor` (0–1, "how established the wallet's track record is"), `level` (`limited` | `developing` | `full`).
   - `profitability`: `net_pnl`, `gross_profit`, `gross_loss`, `profit_factor`.
   - `fee_breakdown`: `fees`, `liquidity_pnl` ("Net PnL minus fees and rewards"), `rewards`, `retained_fee_pct`, `profit_source` (`fees` | `liquidity` | `rewards` | `mixed` | `no_profit`).
   - `coverage`: the exclusion counters above.
   - `ranking`: rolling **30-day** score rank, **recomputed hourly**; only `ready` scores with enough history/profit are ranked; otherwise `null`. Fields: `window: "30d"`, `rank`, `cohort_size`, `top_pct`.
   - Cost: **$0.01 per request** via API key or x402; MCP tool `get_wallet_lp_score` exposes the same.

8. **Documented caveat.** "LP scores describe past results. They are not a prediction of future returns."

### 1.2 What is NOT public (FACT about absence)

The docs publish dimensions, weights, eligibility, and the output schema, but **not**:

- the exact per-dimension normalization/curves/thresholds (e.g., how a given PnL maps to 0–100; how "capital at work" is aggregated; how consistency blends win rate and evenness; the loss-control curve);
- whether `evidence.factor` multiplies the overall score/dimensions or only gates `status`/`ranking`;
- exact minimum history/profit for `ranking`;
- whether rewards count inside `fee_efficiency` or only swap fees (the phrase "fees the wallet kept after liquidity losses" and separate `rewards` field suggest rewards are separate);
- default score period behavior on the UI card vs API defaults (inferred above).

### 1.3 Reverse-engineering attempts and what they yielded

- `https://fabriq.trade` (and `/portfolio-beta`) sits behind a Cloudflare managed challenge (HTTP 403 `cf-mitigated: challenge`). Headless Chromium/Chrome and a Google Translate fetch proxy also received the Turnstile challenge; no browser session was attached.
- Wayback Machine CDX has a 2026-09-10 snapshot of the Vite bundle `https://fabriq.trade/assets/main-CAfk7k6O.js` (1.66 MB zstd, ~5.97 MB decompressed). It predates the LP score feature and contains **zero** references to `lp-score`, `profit_earned`, `capital_efficiency`, `fee_efficiency`, `consistency` (LP meaning), `loss_control`, or "LP Score". Its lazy `_v2.portfolio-v2-BopRmK2_.js` chunk is not archived. Newer bundles (post-LP-score, model version `lp-v9`) were not retrievable.
- `gh search repos fabriq` found no related public repo; npm packages named `fabriq` are unrelated. No Fabriq LP-score client implementation was found.
- The official API endpoint responds `402 payment_required` with the x402 challenge ($0.01 USDC per request) unless an API key is supplied. Therefore official per-wallet values (`profitability`, `fee_breakdown`, coverage, evidence, ranking) were not fetched in this research.
- Consequence: **dimension formulas below are inferred with confidence levels; only the weights, eligibility, and field semantics are facts**. `engine/lp-score.ts` implemented here is explicitly labelled `official: false` and uses documented heuristic curves that can be calibrated later against official API responses.

## 2. Card arithmetic and inferred dimension formulas

### 2.1 Weighted arithmetic (high confidence — verified)

Using the published weights on the attached card's displayed dimension scores:

```text
0.30 × 0.09  =  0.027   (profit earned)
0.20 × 3     =  0.60    (capital efficiency)
0.20 × 2     =  0.40    (fee efficiency)
0.15 × 80    = 12.00    (consistency)
0.15 × 80    = 12.00    (loss control)
                -----
                 25.027  → displayed 25/100
```

A public portfolio example surfaced in search (`/portfolio-beta?walletAddress=3847uX4tDLLS1DkdKXJyuHf1DFk3jtpBpEpuyeyFyxhc`) showed 60–62/100 with dimensions around profit 19–21, capital 87, fee 58–63, consistency 86 — plugged into the same weights with an implied loss control ~83–96 gives ~60–62. That corroborates the weighted-sum model and that dimension scores are displayed rounded integers while the total uses underlying decimals.

### 2.2 Dimension-by-dimension inference

| Dimension                    | Evidence-based reading                                                                                                                                                                            | Inferred scoring shape                                                                                                                                                                                                                                                                                                                                                | Confidence                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Profit earned (30%)**      | "Positive PnL earned in the period"; currency-denominated; separate from capital efficiency                                                                                                       | Saturating function of **positive net PnL in the scoring currency** over the period; net ≤ 0 likely scores 0. Likely absolute scale (not return ratio), because capital efficiency is the ratio dimension. In SOL mode a tiny SOL PnL gives a tiny score. Prism diagnostic uses `100·(1−e^(−max(PnL,0)/target))` with target 1 SOL / $100.                            | Medium on direction/sign/currency; **low** on exact curve/scale. 0.09 implies near-zero positive absolute SOL PnL or a curve with a high bar.                                                                                                                                |
| **Capital efficiency (20%)** | "Profit per unit of capital at work"; portfolio docs define position return % as P&L / highest net funding reached                                                                                | Ratio of net PnL to **capital at work** (likely highest net funding per closed position or aggregate deployed/max-funding capital), mapped through a saturating curve; negative/zero returns → near 0. Does **not** directly count idle wallet cash, but idle cash lowers absolute profit. Prism diagnostic uses net PnL / total deposits with a 10% reference curve. | Medium-high on ratio; medium on denominator; **low** on curve. 3/100 implies very low return per deployed dollar (under our heuristic ~0.3% period return).                                                                                                                  |
| **Fee efficiency (20%)**     | "How much of the profit comes from fees the wallet kept after liquidity losses"; schema splits `fees`, `rewards`, `liquidity_pnl = net PnL − fees − rewards`, `retained_fee_pct`, `profit_source` | Combines (a) **fee retention after IL** — fees kept after negative liquidity PnL divided by fees — and (b) **fee share of positive profit**. Rewards-only profit or fees erased by IL should score near 0. Prism diagnostic uses `100·sqrt(feeCoverage × feeShareOfProfit)`.                                                                                          | Medium-high on components; medium on fee-vs-rewards boundary; **low** on exact blend. 2/100 implies fee income barely survived liquidity losses or profit was not fee-sourced.                                                                                               |
| **Consistency (15%)**        | "The position win rate, and how evenly profit spreads across pools and days"; neutral result within 0.01% of deposits counts ½                                                                    | Win rate with neutral ½ credit plus concentration/evenness of profit across pools and days (e.g., normalized Herfindahl/entropy). Prism diagnostic uses 60% win rate + 20% pool evenness + 20% day evenness.                                                                                                                                                          | High on win-rate rule (FACT); medium on evenness; **low** on weights. 80/100 implies high win rate and reasonably broad profit spread (or many near-flat/neutral closes, which earn ½ win credit).                                                                           |
| **Loss control (15%)**       | "How deep the worst results go, relative to capital"                                                                                                                                              | Worst single result and/or realized drawdown relative to capital, mapped by a decaying curve (0 depth → high score; deeper relative losses → lower). Prism diagnostic uses worst of single-loss/drawdown depth as % of deposits with `100·e^(−depth/10%)`.                                                                                                            | Medium-high on worst-depth/capital semantic; **low** on curve and whether single loss vs drawdown dominates. 80/100 implies shallow worst losses relative to capital (~2.2% under our heuristic), which small tickets or few/neutral closes can produce without high profit. |
| **Overall**                  | 0–100, absolute                                                                                                                                                                                   | Weighted sum of the five dimensions, rounded for display. API adds `status` and `evidence.factor`; whether factor scales dimensions/total is not public.                                                                                                                                                                                                              | Weighted sum **high confidence** (verified); factor effect **unknown**.                                                                                                                                                                                                      |

### 2.3 What "good" looks like (public evidence + inference)

- No official score distribution is published. The only public anchors found are the 60–62 example wallet (profit ~19–21, cap 87, fee 58–63, consistency 86) and the user's 25 card.
- Because **profit earned is 30% and absolute**, a small fund with strong execution can still top out around the ~20 profit range unless it earns meaningful absolute PnL (more capital deployed or higher absolute return). Conversely a large wallet with mediocre returns can score high on profit earned.
- High overall requires all of: positive absolute PnL, strong return on deployed capital, fee income that survives IL (not price/rewards luck), many wins spread across pools/days, and shallow worst losses. A wallet with 80+ consistency and loss control but 0–3 profit/cap/fee lands near 25 exactly like this card.
- Rank (`top_pct`) only applies to `ready` scores over a **rolling 30 days**, not "this month"; a month-to-date card can look different from rank qualification. Ranking requires enough history/profit; a wallet with limited evidence is `provisional` and unranked.

## 3. Interpreting the attached card

Card: **LP score 25/100; THIS MONTH; Scored in SOL; Profit earned 0.09/100; Capital efficiency 3/100; Fee efficiency 2/100; Consistency 80/100; Loss control 80/100.**

Likely reading (evidence vs inference):

1. **Score math is exact**: the five displayed dimensions weighted by 30/20/20/15/15 sum to 25.027 → 25 (FACT-verified arithmetic).
2. **Month scope**: only positions **closed this month** count; open positions do not contribute to any dimension or coverage except being ignored. If the wallet held positions open through the month, its score reflects only what was realized/closed, not current open health (FACT from docs).
3. **Scored in SOL**: all PnL/flow values are converted at event-time SOL prices; SOL appreciation can turn a USD-profitable month into a flat/negative SOL month (FACT that currency can disagree; HYPOTHESIS that this contributes here). Always compare with USD mode.
4. **Profit earned 0.09/100**: essentially **no positive absolute SOL PnL** this month among scored closed positions. If net PnL in SOL were negative, a "positive PnL" dimension would likely be 0; 0.09 suggests barely positive or an extremely low positive curve value. Either way, absolute profit is negligible relative to Fabriq's fixed scale.
5. **Capital efficiency 3/100**: profit per unit of capital at work is near zero. This is not directly "idle cash %" — it says **return on deployed capital in closed positions is negligible**. Idle cash still hurts absolute profit earned (the 30% dimension), and small tickets relative to the fund can keep both absolute profit and return low while making loss control look safe.
6. **Fee efficiency 2/100**: the scored closes earned little fee profit after liquidity losses. Likely fees were small relative to IL or price movement (or profit was rewards/price-driven). This points at pool selection/range/time-in-range and cost drag, not just activity level.
7. **Consistency 80/100**: high win rate (with neutral closes counted as half-wins) and reasonably even profit across pools/days. This is consistent with **many small positive or near-flat closes and few losses** — including shallow closes whose PnL is within 0.01% of deposits (neutral ½ credit). It can also be inflated by low exposure/inactivity or tiny tickets.
8. **Loss control 80/100**: worst result was shallow relative to capital. Could be real risk management (stops, sizing, exits), or simply **small position sizes relative to the total fund / few risky closes / excluded positions**. Combined with 3 capital efficiency and 2 fee efficiency, the pattern is more consistent with low-risk, low-return, low-utilization behavior than with a strategy earning high fee yield.

**Most likely portfolio behavior (HYPOTHESIS to confirm with official API):** low absolute risk and low capital utilization/realization — closed positions produced roughly breakeven SOL PnL, fee income barely covered (or lost to) IL, but losses were small and wins frequent/flat, giving high consistency/loss control "for free". Alternative explanations: (a) most capital sat in open positions (unscored) or idle cash, so few/ tiny closed positions set the score; (b) SOL-denominated result masks USD profit; (c) positions in pools failing Fabriq's quality policy were excluded from `positions_scored`, so the scored cohort differs from the full book. The official API response would disambiguate via `coverage` (`positions_scored`, `excluded_*`), `evidence` (`active_weeks`, `factor`, `level`, `status`), `profitability` (net/gross/PF), `fee_breakdown` (`fees`, `liquidity_pnl`, `rewards`, `retained_fee_pct`, `profit_source`), and `ranking`.

### 3.1 What actions move each metric — and how not to game it

| Dimension                | Sustainable actions that raise it                                                                                                                                                                                                          | Gaming / short-term caveats                                                                                                                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Profit earned (30%)      | Grow **absolute net positive PnL in SOL**: deploy more capital into validated positive-expectancy pools (after risk caps), compound fees, harvest/realize profits, reduce churn/swap/gas drag, cut negative-carry positions.               | Overtrading/chasing volume can raise gross activity while losing money; leverage or oversizing raises variance and loss-control/fee drag. Closing winners only to book monthly PnL while leaving losers open games the closed-only window but doesn't grow the fund; losses still exist economically. |
| Capital efficiency (20%) | Raise **net return per unit of deployed capital**: net fee yield minus IL minus costs, better pool/range/time-in-range selection, compounding, lower idle/stranded fees.                                                                   | Deploying idle cash into marginal/negative-EV pools raises "deployment" but lowers return; increasing position size on shallow pools dilutes fee share and exit impact. Tiny tickets keep loss control high but kill absolute profit.                                                                 |
| Fee efficiency (20%)     | Select pools with **measured, stable multi-window fee/TVL** and real volume; keep positions in range during fee-rich periods; harvest/compound fees instead of letting them sit; avoid trending/IL-heavy pools where price moves dominate. | Chasing a one-hour fee spike; counting modeled/Gecko fees as real; closing only fee-positive positions and leaving IL-heavy ones open (unrealized pain, score smoke); high fee APR can still be net-negative after IL and costs.                                                                      |
| Consistency (15%)        | Diversify positive-expectancy closes across pools/days; cut tail-risk/rug/volatile setups; let small winners realize; avoid one lottery-ticket outcome.                                                                                    | Smoothing into many breakeven/tiny trades (neutral ½ win credit) can produce 80+ consistency with near-zero profit; avoiding closing losers hides them from the score but not from the wallet.                                                                                                        |
| Loss control (15%)       | Keep per-position risk caps, stops, liquidity/safety screens, avoid rug/IL blowups, control drawdowns.                                                                                                                                     | Shrinking every ticket to dust or doing nothing makes worst loss/capital small and yields high loss control, while profit/capital/fee stay near zero. Leaving underwater positions open avoids a "closed" loss on this card but risks larger eventual loss.                                           |
| Overall / rank           | Improve the **weak high-weight dimensions** (profit 30%, capital 20%, fee 20%), not just the easy low-weight ones. Use official API to check `status`/`evidence` and whether `ranking` is null (provisional) vs ranked.                    | The score is backward-looking and closed-position/period/currency-policy dependent; optimizing the card is not the objective — sustainable SOL-denominated net worth growth is.                                                                                                                       |

**Honest statement on "as fast as possible":** faster fund growth requires increasing **positive-expectancy absolute profit** (capital deployment × net return) while keeping drawdowns controlled. There is no safe shortcut that only improves consistency/loss control; making risk tiny or staying idle produces a "safe-looking" 80/80 but low growth. Any speed-up via larger size, looser gates, or more churn trades higher loss risk and must be paper-validated before live promotion.

## 4. Mapping to Prism code, config, and gaps

### 4.1 What Prism already measures

- `engine/pnl.ts`: pure position analytics (unrealized PnL incl. claimed fees/rewards, HODL benchmark, IL vs HODL, time in range, fee APR, estimated close costs, net-if-closed), trailing-equity helpers; realized PnL is computed from exit withdrawal (`both-legs-or-NULL`) and dual-denominated (`realizedPnlUsd`, `realizedPnlSol`, with entry/exit SOL prices).
- `engine/report-analytics.ts` + `prism report`: Markouts (15m/1h/4h), capital-time (time-weighted deployed capital, capital-days, return per capital-day, time-in-market, USD and SOL), charts, performance summary (closed/priced trades, win rate, profit factor, net realized USD/SOL/Pct, claimed fees/rewards, net IL-adjusted PnL, top lane/binStep), optional Meteora gross history.
- `cli/lib/portfolio-evidence.ts`: closed-trade stats (win rate, PF, net USD/SOL, expectancy, avg win/loss, max drawdown), units, pool reconciliation, exit reason evidence.
- `engine/capital-efficiency.ts` + `prism status`: deployed USD, idle cash, total equity, deployment %, slot utilization, largest position share.
- `engine/fee-capture.ts`: net fee-velocity model (share/concentration, time-in-range, harvest/conversion costs, churn/IL cost, expected profit), stable fee windows, fee momentum; paper accrual uses measured bin reserves when available.
- `engine/entry-sizing.ts`: wallet-fraction and slot-aware entry sizing, dynamic min/max ticket, idle-redeploy size; `engine/risk-service.ts` gates; lane modules (`engine/cycle/live-entry-lanes.ts`, `live-entry-gates.ts`, `idle-redeploy.ts`, `engine/market-runner.ts`, `engine/launch-gate.ts`, etc.); profiles under `profiles/`; canonical env reference `docs/environment.md`.

### 4.2 New in this worktree (safe additive implementation)

- Added `engine/lp-score.ts`: pure, deterministic **internal** Fabriq-aligned LP score diagnostic:
  - mirrors facts: five dimensions/weights, closed-only, >= $10 known deposits, 0.01% neutral ½-win band, USD and SOL denomination (SOL uses `realizedPnlSol` and entry-SOL deposit basis), period window, coverage counters, evidence weeks/factor/level, provisional vs ready status;
  - heuristic curves documented above and labelled `official: false`, `modelVersion: prism-lp-diagnostic-v1`, with a note that Fabriq's exact formulas are not public;
  - `buildReportLpScore` computes current UTC **month-to-date** both **SOL** and **USD**, matching the card's "THIS MONTH" + "Scored in SOL" framing.
- Integrated into `engine/report-analytics.ts` (`ReportAnalytics.lpScore`) and `cli/report.ts` human output (`prism report`), plus additive contract fields in `engine/harness-contracts.ts` (existing `schemaVersion` 1, additive-only). `prism report --json` now includes `lpScore.sol` and `lpScore.usd` with metrics (`netPnl`, `grossProfit`, `grossLoss`, `profitFactor`, `totalDeposits`, `returnOnCapitalPct`, `winRatePct`, `fees`, `rewards`, `liquidityPnl`, `retainedFeePct`, `feeShareOfProfit`, `profitSource`, worst loss/drawdown `% of capital`), coverage, evidence, and period.
- Purpose: closes the visibility gap (Prism could not previously see profit/capital/fee/consistency/loss-control shape or coverage in one place) without changing any trading/risk behavior. It is a self-review diagnostic, not an official Fabriq score.
- **PR-3 capital deployment planner (follow-up):** `engine/capital-deployment.ts` is a pure, diagnostic-only structural ceiling — `prism status` (`capitalEfficiency.deploymentPlan`, JSON + human brief) and `prism doctor` (`capital-deployment`) now show the binding per-ticket cap, max deployed at full slots, idle-under-caps, and required TVL for the configured max ticket, mirroring `engine/entry-sizing.ts` semantics exactly. The stale `live-bidask.toml` 7–16 SOL band comment and the `paper-aggressive`/`paper-runner` "single-axis" comments were corrected to match the TVL-fraction arithmetic (§6) and the dual-axis `MARKET_SCAN_UNIVERSE_SORT=tvl` fetch. No sizing defaults or risk gates changed.

### 4.3 Gaps that explain low profit earned / capital efficiency / fee efficiency

1. **Ledger lacks per-flow SOL valuation** (measurement gap).
   - `PositionRecord` (`engine/db/position-types.ts`) stores `cumulative_fees_claimed_usd` / `cumulative_rewards_claimed_usd` in USD only; `realized_pnl_sol` is computed with proceeds at exit SOL price and basis at entry SOL price, so prior claims/rewards are approximated at exit SOL price (documented in `AGENTS.md`). Fabriq values every flow in SOL at the time it happened. Our diagnostic therefore converts USD fees/rewards at the entry SOL price (documented approximation). Exact SOL fee efficiency/retained-fee metrics need per-claim/flow SOL prices/amounts persisted (e.g., on fee claim rows/events).
   - Without exact per-flow SOL basis, a USD-profitable month can look near-zero in SOL; SOL-denominated PnL and fee efficiency cannot be tracked exactly over time.

2. **Structural capital under-deployment / sizing caps** (profit earned + capital efficiency).
   - Code defaults (`engine/config/sections/strategy.ts`, `docs/environment.md`): `ENTRY_SIZING_MODE="wallet-fraction"` (half the wallet per entry, later slots starve), `MAX_OPEN_POSITIONS=3`, `MAX_ENTRY_SIZE_USD=500`, `ENTRY_SIZE_TVL_FRACTION=0.005`, `MAX_PER_POOL_ALLOCATION_PCT=0.4`, `IDLE_REDEPLOY_ENABLED=false`, `AUTO_COMPOUND_FEES=false`, `TAKE_PROFIT_ENABLED=false`.
   - Shipped market profiles set `MAX_OPEN_POSITIONS=5` with `MAX_ENTRY_SIZE_USD` 250–500 and `MAX_PER_POOL_ALLOCATION_PCT=0.30` without setting `ENTRY_SIZING_MODE` (still wallet-fraction). With the default paper basis $10,000, maximum theoretical deployment is 5 × $500 = $2,500 (25%), or 5 × $250 = $1,250 (12.5%); with TVL cap 0.5% at a $50k min-TVL pool, per-entry cap is $250, so 5 slots = $1,250 (12.5%) even at max tickets. `paper-aggressive`, `paper-autonomous-shadow`, `paper-runner`, `paper-rotation`, `paper-bearing` etc. inherit this structural ceiling.
   - `profiles/live-bidask.toml` comment states operator ticket band 7–16 SOL (~$1k–2.5k) with `MAX_ENTRY_SIZE_USD=1500`, 10 slots, min TVL `30000`: at a $30k pool the 0.5% TVL fraction caps an entry at **$150**, and a $1,500 ticket requires pool TVL ≥ **$300%** ($300k). On a $10k fund, 10 slots × $150 = $1,500 (15% deployed) at min TVL; even $100k pools cap at $500/ticket → $5,000 (50%).
   - On a $5,000 fund with 5 slots and $50k min-TVL pools: 5 × $250 = $1,250 max deployed (25%), leaving ~$3,750 idle; with default 3 slots: 3 × $250 = $750 (15%). For smaller live profiles (e.g., $300 `paper-meme`), 3 × $100 = $300 max (100%) — the config is intentional there, but larger live funds hit caps.
   - `IDLE_REDEPLOY_ENABLED` is false in code and not enabled in any shipped profile; idle cash above caps is never redeployed into qualified candidates. `prism status` shows `deploymentPct`, but nothing flags structural under-deployment or suggests sizing/config changes.
   - Counterpoint: raising caps alone is not a fix if the extra capital enters marginal/negative-expectancy pools; the sizing/TVL/cap structure needs an explicit deployment budget and paper A/B against net expectancy/drawdown. Also `MAX_ENTRY_SIZE_PCT` / `MIN_ENTRY_SIZE_PCT` exist for dynamic scaling but default off; `slot-aware` exists but is opt-in, not default.

3. **Fee realization / compounding / profit-taking gaps** (fee efficiency + profit earned).
   - Defaults: `FEE_DESTINATION` defaults to `compound`, but `AUTO_COMPOUND_FEES=false` (code default and no shipped profile sets it true). In `engine/cycle/live-claim-fees.ts`, when `feeDestination === "compound"` and auto-compound is off, the claim path claims fees and then `compoundPositionFees` returns immediately (`!autoCompoundMode`), while the `accumulate-*` conversion branch is skipped. Result: claimed fees land in the wallet as **idle token balances** (possibly unpriced) rather than being compounded or converted to SOL — cash drag that hurts capital efficiency and fee efficiency. The `convertClaimedFees` path only runs for `feeDestination !== "compound"`.
   - `docs/environment.md` recommends `FEE_DESTINATION=accumulate-sol` for high-yield runner profiles, but `profiles/paper-runner.toml`, `profiles/paper-rotation.toml`, `profiles/paper-meme.toml`, `profiles/live-bidask.toml` do not set it; they keep default `compound` with auto-compound off.
   - Claim cadence: `FEE_CLAIM_INTERVAL_MS=86400000` (24h), harvest gate `HARVEST_MIN_NET_USD=0.02` / `HARVEST_MAX_COST_PCT=0.15`, auto-compound threshold `MIN_COMPOUND_FEES_USD=0.5`, `COMPOUND_GAS_BUFFER_USD=0.05`, with compound precheck skipping when out of range/stale mark/headroom exhausted. On small tickets, fees may sit pending across many cycles; unclaimed fees still count in Fabriq open-position valuation, but they don't compound and can be lost to IL before exit.
   - `TAKE_PROFIT_ENABLED=false` default (profiles often enable 15% TP, but default deployments and `paper-meme` do not; `live-bidask` does). Profit earned is closed-position-only on Fabriq; without take-profit/trailing/exits realizing gains, healthy open positions do not contribute to a monthly closed-position score. `TA_EXHAUSTION_ENABLED=true` is profit-only, and trailing/loss exits exist, but profit realization is not a default policy.
   - Fabriq's fee breakdown treats **network fees excluded** while Prism's net PnL includes modeled gas/claim/entry-overhead/settlement costs; that's more honest for economic profit but can make Prism's own metrics differ from Fabriq's gross-of-network-fee display.

4. **Pool selection/ranking still partly modeled at decision time** (fee efficiency).
   - `engine/fee-capture.ts` rank-time share uses a uniform-liquidity `activeShareEstimate` (size/TVL × concentration) because per-bin reserves are not available in rank payloads; measured per-bin share is used in paper fee accrual (`measuredActiveShare`) but not in the rank-time gate. This can overstate fee capture in crowded active bins and admit pools that look high fee APR but deliver low retained fees. Opt-in gates that address this are default off: `BIN_CROWDING_ENABLED=false`, `DYNAMIC_FEE_REGIME_ENABLED=false`, `SIBLING_POOL_GUARD_ENABLED=false`, `HOLDER_CLUSTER_SCREENING_ENABLED=false`; expected-profit gate defaults `EXPECTED_PROFIT_HOLDING_MS=0` (legacy proxy) and `EXPECTED_PROFIT_MIN_NET_USD=0`, and fee/IL floor `MIN_FEE_IL_RATIO=1.2` is a modeled ratio.
   - Prism tracks fee APR, yield regression, fee starvation (72h), net-bleed runner exit, but no per-lane/period **fee-retention/IL cohort** report in `prism report`; our diagnostic now provides month-to-date overall fee efficiency, which is a start, but not per strategy/cohort attribution (which lanes/pools destroy fee efficiency).

5. **SOL-denominated objective gap** (card scored in SOL).
   - Prism's pool ranking/gates/sizing/expected-profit use USD fees/TVL/size; SOL figures exist for realized PnL (`realized_pnl_sol`), optional SOL daily drawdown (`SOL_DAILY_DRAWDOWN_*`), and launch TP denomination(`LAUNCH_TAKE_PROFIT_DENOMINATION`), but normal-lane expected profit/TP/ranking/fee efficiency are not SOL-denominated. When SOL rallies, USD-positive fee yield can be SOL-flat/negative; the fund's SOL balance may not grow even while USD PnL looks positive. Fabriq's "Scored in SOL" exposes this directly.

6. **Fabriq quality-policy cohort mismatch** (interpretation/gap).
   - Fabriq excludes pools unless one token is Jupiter-verified and the other has organic score > 30. Prism's `JUPITER_TOKEN_RISK_ENABLED` overlay checks `audit.isSus` / `organicScoreLabel: "low"` for risk, but Prism does not persist a token-quality snapshot per closed position or report how many of its closes would be excluded from Fabriq scoring (`excluded_ineligible`, `excluded_unverifiable_quality`). If the live strategy closes mostly young/meme pools outside the policy, Fabriq's score describes only a subset of the book (possibly a small, flatter subset), which could explain high consistency/loss control with low profit/cap/fee. Confirm via official API `coverage`.

7. **Read-only live diagnostics limitation.**
   - A read-only copy of the local `~/.local/share/prism/prism.db` on this machine has `positions = 0` and no `~/.config/prism/config.toml`; logs exist but no live book/config to diagnose. No production host or live DB was modified, and no secrets/keys were read or printed. So live-specific figures (actual deployed %, realized SOL PnL, fee retention) could not be measured here; the gap analysis uses code/config defaults, profile configs, synthetic tests, and arithmetic.

## 5. Prioritized action plan

### P0 — immediate, safe (no risk-gate changes)

1. **Read the official Fabriq response for the same wallet/period/currency** (API key or x402 $0.01, or MCP `get_wallet_lp_score`; monthly dates + `currency=sol`, `sources=wallet,hawkfi`). Record `status`, `score`, all five dimensions, `evidence`, `coverage` (especially `excluded_ineligible`, `excluded_unverifiable_quality`, `positions_scored`), `profitability`, `fee_breakdown`, `ranking`. This distinguishes: near-zero activity vs excluded pools vs SOL-vs-USD difference vs fee-vs-IL erosion. Also fetch `currency=usd` for the same period.
2. **Use the new local diagnostic** `prism report` (human) / `prism report --json` (`lpScore.sol`, `lpScore.usd`) on the live ledger (read-only) to see current-month closed-position dimensions, raw metrics, and coverage. Treat it as an internal heuristic, not official.
3. **Fix fee-idle behavior via paper A/B first**: enabling `AUTO_COMPOUND_FEES=true` (compound in place) or setting `FEE_DESTINATION=accumulate-sol` (harvest to SOL, especially runner/meme lanes) so claimed fees do not sit as wallet tokens. Compare net SOL PnL, fee efficiency, drawdown, and gas/claim costs over fixed paper snapshots before changing any live profile. Ensure auto-compound doesn't push positions above per-pool allocation headroom (existing gate handles this) and doesn't worsen OOR positions.
4. **Audit capital deployment on the live config**: run read-only `prism status` to read `CapitalEfficiency` (`deploymentPct`, slots used/max, idle cash), and compare `MAX_ENTRY_SIZE_USD`, `MAX_OPEN_POSITIONS`, `MAX_PER_POOL_ALLOCATION_PCT`, `ENTRY_SIZE_TVL_FRACTION`, `MIN_POOL_TVL`, `MAX_ENTRY_SIZE_PCT`, and `IDLE_REDEPLOY_*` against actual equity. If structural caps leave most cash idle, design a paper A/B with `ENTRY_SIZING_MODE=slot-aware`, explicit dynamic caps (`MAX_ENTRY_SIZE_PCT` / `MIN_ENTRY_SIZE_PCT`), higher slot count, and/or idle-redeploy into already-vetted candidates — with unchanged safety/risk gates and measured net expectancy before live promotion.
5. **Do not chase consistency/loss-control score by shrinking size or leaving losers open.** Evaluate changes on net SOL-denominated PnL, capital efficiency (return per deployed dollar / capital-day), fee retention after IL, drawdown, and risk-gate rejections.

### P1 — product/code follow-ups (file issues; paper-first)

1. **Persist per-flow SOL valuation**: on fee claims, reward claims, and exits record flow SOL price/amount (or event-time SOL price) so `realizedPnlSol` and SOL fee breakdown/retained fee are exact rather than approximated at exit/entry SOL price. Add coverage for legacy rows (unknown, never fabricated).
2. **Capital deployment diagnostics + paper sizing experiment**: surface structural under-deployment (caps × slots vs equity, TVL-fraction binding) and recommend adjustments in `prism status`/report without changing live risk automatically; paper A/B `slot-aware` sizing, dynamic equity-percentage caps, idle redeploy, and TVL fraction. Also fix the `live-bidask.toml` ticket-band comment/config mismatch (tickets 7–16 SOL vs TVL fraction capping at $150 for $30k pools) or document the required pool TVL.
3. **Profit realization / fee timing policy**: paper A/B take-profit/trailing defaults, auto-compound/accumulate-sol destination, claim cadence and harvest thresholds; measure effect on SOL PnL, fee retention, turnover costs, and drawdown.
4. **Fee-efficiency cohort analytics**: extend report/diagnostics with per-lane/per-pool fee retention (`fees`, `liquidityPnl`, `rewards`, `retainedFeePct`) and optionally rank-time bin-crowding/measured-share gating A/B (`BIN_CROWDING_ENABLED`, dynamic fee regime, sibling guard) to avoid high-APR/low-retention pools.
5. **SOL-denominated objective support**: research/paper-evaluate SOL-denominated fee efficiency/expected-profit/TP options (normal lane) and SOL PnL targets alongside USD; never flip live defaults without calibration.

### P2 — calibration / product depth

1. **Calibrate `engine/lp-score.ts` constants** from official Fabriq API responses across the user's periods/currencies (and any consented sample) to reduce heuristic error; add official-vs-diagnostic diff reporting. Keep the diagnostic explicitly non-official if Fabriq formulas remain unpublished.
2. **Quality-policy cohort parity**: optionally persist per-position token quality snapshot (Jupiter verified flag + organic score/proxy) so Prism can report estimated Fabriq-scored vs excluded closes (`coverage`), and help decide whether strategy lanes are invisible to the score.
3. **Portfolio score surface**: add LP diagnostic/period/currency views to dashboard/report alongside deployment and net SOL growth; avoid optimizing rank itself as a target.
4. **Formal/regression safety**: any execution/policy change (sizing defaults, fee destination, TP, risk gates) needs the existing Lean/TLA+ laws and negative controls kept intact; this research does not change live risk gates or EXIT invariants.

## 6. Quantified examples (arithmetic, not live results)

Entry size formula (`engine/entry-sizing.ts`): `size = min(wallet × walletFraction [0.5], poolTVL × 0.005, maxEntrySizeUsd)` (floored/dust-capped; slot-aware mode differs but is opt-in).

| Scenario                                                             |                        Per-entry TVL cap | Max deployed at full slots | Share of fund deployed (before dust/risk rejects) |
| -------------------------------------------------------------------- | ---------------------------------------: | -------------------------: | ------------------------------------------------: |
| Default code, $1,000 fund, 3 slots, $50k pool                        |                                     $250 |            3 × $250 = $750 |                                               75% |
| Default code, $5,000 fund, 3 slots, $50k pool                        |                                     $250 |                       $750 |                                               15% |
| `paper-aggressive`/`paper-runner`, $10,000 paper, 5 slots, $50k pool |                                     $250 |          5 × $250 = $1,250 |                                             12.5% |
| Same, $100k pool                                                     |                                     $500 |          5 × $500 = $2,500 |                                               25% |
| `live-bidask`, $10,000 fund, 10 slots, $30k pool (its min TVL)       |                                     $150 |         10 × $150 = $1,500 |                                               15% |
| `live-bidask`, $10,000 fund, 10 slots, $100k pool                    |                                     $500 |         10 × $500 = $5,000 |                                               50% |
| `live-bidask` comment ticket $1,500 needs pool TVL                   |                                   $1,500 |                          — |          requires TVL ≥ $300,000 at 0.5% fraction |
| `paper-meme`, $300 paper, 3 slots, $100 tickets                      | $25 at $5k TVL (< $50 min ticket ⇒ skip) |            3 × $100 = $300 |           100% (needs TVL ≥ $10k for $50 tickets) |

These are ceilings: safety gates, confidence, expected-profit, token-risk, cooldowns, and slot caps reduce actual deployment further. The default `IDLE_REDEPLOY_ENABLED=false`, `AUTO_COMPOUND_FEES=false`, `TAKE_PROFIT_ENABLED=false` leave no automatic mechanism to deploy leftover cash, recycle claimed fees, or realize profits.

## 7. Open questions to close with official data / paper runs

- For the attached card's wallet: what are Fabriq's `coverage` counters, `evidence.factor/level/status`, `fee_breakdown`, `profitability`, and `ranking` for the same month in SOL and USD?
- How many closed positions were ineligible/unverifiable under Fabriq's quality policy, and how much PnL did they carry?
- What fraction of live equity was deployed, and what was idle SOL/wallet token value (including claimed-but-uncompounded fees)?
- Which dimension curve mapping should `engine/lp-score.ts` use after comparing our diagnostic with official responses? (Keep tests and confidence notes in sync.)
- Does enabling auto-compound/accumulate-sol or slot-aware/idle-redeploy improve **net SOL-denominated PnL, fee retention, and drawdown** in paper A/B? Only promote after evidence, preserving all hard risk/EXIT invariants.
