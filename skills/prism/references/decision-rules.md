# Prism Decision Rules

This reference mirrors the deterministic decision/risk chain orchestrated by
`engine/cycle/live-evaluate-pool.ts` — per-position EXIT evaluation in
`engine/cycle/live-exit-evaluation.ts`, ENTER-slot gates in
`engine/cycle/live-entry-gates.ts`, and the proposal/risk/execution tail in
`engine/cycle/live-decision-risk.ts` — plus its shared pure replay kernel in
`ops/backtest/replay/evaluate-pool.ts`. (`engine/program.ts` is now only the service
wiring/bootstrap; the scan-loop helpers extracted from it live under
`engine/cycle/`.) Canonical defaults live in `engine/config-service.ts`; the
human env reference is `docs/environment.md`.

## Per-cycle flow

For every pool in the active scan set (watchlist ∪ market-scan top-K ∪
eligible autonomous candidates ∪ launch/fallen-angel/support-range pools ∪
held-position pools; held pools scan first):

1. Fetch pool state and bin array.
2. Resolve TVL/volume/fees through the four-tier stats pipeline (datapi →
   dexscreener → geckoterminal → heuristic) and compute `PoolMetrics` with
   explicit known flags. Measured fees are datapi-only; modeled/fabricated
   fees never vote.
3. Safety screen early-rejects blacklist/freeze/token-risk hits.
4. Pre-filter: skip if TVL, volume auth, or bin utilization below thresholds
   (unknown metrics skip the gate with a warning and block ENTER).
5. Check memory for recent warnings.
6. Evaluate EXIT conditions per held position.
7. Evaluate REBALANCE conditions per held position.
8. HOLD or ENTER (at most one ENTER per pool per cycle).
9. In `supervised` proposal mode, resolve the latest approved queued proposal
   for the pool and validate it (structural/confidence/sizing/range/targeting
   gates + hard floors).
10. Run risk gates.
11. Execute (paper or live).
12. Record audit and snapshot.

## Current lanes

- **normal** (default; `positionMode` null): standard market-scan/watchlist
  entries and rebalances.
- **launch/runner**: `LAUNCH_SCAN_ENABLED` launch radar and
  `MARKET_SCAN_RUNNER_ENABLED` high-yield rotation (`positionMode: "launch"`);
  time-boxed launch posture, dip-anchored band, drawdown stop, drift floor
  (`MARKET_SCAN_RUNNER_MIN_DRIFT_BINS`), persistence confirmation, scale-in,
  and net-fee rotation when the portfolio is full.
- **hot-window**: `HOT_WINDOW_ENABLED` (`positionMode: "hot-window"`);
  short-window volume trigger, bounded hold, daily loss halt, and re-entry
  block after a losing hot close.
- **fallen-angel**: `FALLEN_ANGEL_ENABLED` (`positionMode: "fallen-angel"`);
  deep-drawdown mean-reversion entries with a TP ladder and invalidation stop.
- **support-range**: `SUPPORT_RANGE_ENABLED` (paper-only, default OFF);
  support-anchored asymmetric range geometry for normal-lane entries with
  support-invalidation/timebox exits.
- **TP-ladder / take-profit**: fallen-angel ladder rungs — any reached rung is
  a FULL exit at confidence 1 (`[fa-tp-ladder]`; rung fractions are nominal,
  the adapter is full-close-only, and no remainder is automatically re-opened)
  — plus `TAKE_PROFIT_ENABLED` single-rung `[tp-target]` exits and
  `TP_REARM_ENABLED` below-market re-arm bids.
- **expected-profit**: normal-lane ENTER gate (`EXPECTED_PROFIT_MIN_NET_USD`,
  `EXPECTED_PROFIT_HOLDING_MS`) that prices expected fees over the holding
  period against round-trip costs; entries whose modeled net is not positive
  are skipped.

Paper-only research lanes (`SOL_BID_RESEARCH_ENABLED`, and the Raydium/Orca
paper prototypes) are isolated and never execute live.

## EXIT conditions

- TVL velocity drops more than `TVL_DROP_EXIT_PCT` (default 30%).
- Volume authenticity falls below the evolved threshold (measured volume only).
- Fee/IL ratio drops below 0.5 (requires measured fees and known bin
  utilization).
- Trailing stop triggered (equity drawdown from peak exceeds
  `TRAILING_STOP_PCT`; launch-mode positions are exempt).
- IL-dominance fast exit (OOR, known entry legs, IL exceeds claimed fees ×
  `IL_DOMINANCE_EXIT_FACTOR` and `IL_DOMINANCE_MIN_USD`).
- Stop-loss exceeded (`STOP_LOSS_PCT`, default 15%) blocks HOLD/REBALANCE at
  the risk gate.
- High volatility + drift > 60% → EXIT to wallet instead of rebalancing.
- TA exhaustion `[ta-profit-lock]` closes only in-profit positions.
- Lane lifecycle exits: launch timebox/drawdown, hot-window hold/loss limits,
  fallen-angel TP-ladder/invalidation stop, support-range invalidation/timebox,
  `[tp-target]` take-profit.
- OOR, low-yield, depeg/drain, and stale-read fast exits as described in
  `AGENTS.md`.

## REBALANCE conditions

- Drift > 60% or OOR grace expired (`OOR_GRACE_PERIOD_CYCLES`).
- Time since last rebalance > `MIN_REBALANCE_INTERVAL_MS` (default 24h).
- Net benefit USD > `MIN_REBALANCE_NET_BENEFIT_USD`.
- Gas cost repaid by N days of fees (`GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD`).
- OOR recovery probability below `OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD`
  forces rebalance.

## ENTER conditions

- Pool has capacity: fewer than `MAX_POSITIONS_PER_POOL` positions (default
  2), and no position on the pool exited in the same cycle.
- Not on cooldown or entry-failure backoff.
- Safety screen passed (blacklist/freeze/token-risk).
- `feeIlRatio > MIN_FEE_IL_RATIO * 1.5` when fees are measured (default floor
  1.2 → 1.8) and `feeIlRatio >= MIN_FEE_IL_RATIO` hard floor.
- `volumeAuth >= ENTRY_VOLUME_AUTH_MIN` (default 0.85).
- `binUtilization > 0.4`.
- `pool.tvlUsd > MIN_POOL_TVL_USD * 2` (normal lane; launch/runner candidates
  use the `LAUNCH_SCAN_MIN_TVL_USD` lane floor).
- Weighted entry score > `WEIGHTED_ENTRY_SCORE_THRESHOLD`.
- Per-pool aggregate allocation cap respected (`MAX_PER_POOL_ALLOCATION_PCT`
  across the sum of the pool's positions).
- Max open positions (`MAX_OPEN_POSITIONS`) and any lane sub-cap not exceeded.
- Lane-specific gates: runner drift/persistence, launch/fallen-angel/
  support-range geometry and TA, expected-profit, exit-impact probe,
  wallet-reserve SOL budget, and min-ticket floor.
- A pool that exited a position this cycle never re-enters in the same pass.

## Supervised proposal rules

In `supervised` mode (`AGENT_PROPOSAL_MODE`), an approved queued proposal
(human-approved via `prism approve`) may steer ENTER/REBALANCE within the
deterministic envelope only. It may never:

- Downgrade a safety EXIT to a non-EXIT action.
- Promote a non-ENTER action to ENTER.
- Bypass the hard fee/IL or drift floors, sizing caps, confidence floor,
  rebalance range gate, or the `risk.evaluate` chain.

Position targeting uses an explicit position id, a deterministic target, or
the pool's only position — otherwise it fails closed when ambiguous. Pools
may hold multiple positions (`MAX_POSITIONS_PER_POOL`, default 2).
Deterministic EXITs never require a proposal. See
[agent-harness.md](agent-harness.md) for the full safety order.
