# Replay matched-cohort calibration (2026-12-10, BR12)

Method: replay the verify profile's captured ticks through the deployed
replay CLI on the box (`backtest --source replay --db <verify db> --pools
<top3> --days 7`) and compare against the verify profile's actual closes
for the same pools/window (read-only queries on the verify DB).

## Cohort (verify profile, 7d to 2026-12-10T14:19Z)

| Pool | Actual closes | Actual realized | Snapshots |
|---|---|---|---|
| ANCx141SujgVdbKz9NTEH8F38qWsnyyXsVju64aU3qLB | 28 | −$2.08 | 2,647 |
| 81GpCm4d13y8TozYtThabuSCLQN2o3bbrvDogXFPn8sA | 26 | −$1.42 | 2,319 |
| 8Md1op47WS2gUbddVMHF4HnoRcenjWGqQCc2uocVKpqR | 24 | −$2.87 | 1,487 |
| **Total** | **78** | **−$6.37** | 6,453 |

Actual exit reasons (`position_events` EXIT metadata): **76× TA-exhaustion, 2× trailing-stop** — the recent verify week is TA-driven churn at $20 size, roughly breakeven-to-slightly-negative on this cohort (the profile's +$332 lifetime comes from earlier pools/windows).

## Replay result (deployed kernel, same cohort/window)

**0 admissions on all three pools.** Rejection census dominated by
`[candidate-gate]` (2,492/2,647 · 2,255/2,319 · 1,449/1,487), then
`[drift-gate]`, few `[fee-il-gate]`. Replay therefore measured nothing —
ENTER parity was broken for captured ticks, not just noisy.

## Root causes

1. **Bin-utilization scalar absent in deployed captures.** Routine
   snapshots store `bins: []` (lightweight form); replay reconstructs
   utilization from bins or the v30 capture scalar
   (`snapshotBinArray` → `binUtilizationOverride`). The box build deployed
   at calibration time predates the v30 capture enrichments
   (`buildPersistedSnapshot` scalar writes), so recent rows carry
   `bin_utilization = NULL` (4/143 rows in the last hour had it).
2. **`binUtilizationKnown` ignored the override.** `computeMetrics`
   required stocked bins for `known=true` even when a valid capture
   scalar was present, while `computeBinUtilization` honored the scalar
   for the value. The kernel candidate gate requires
   `known && utilization > 0.4`, so scalar-bearing ticks still rejected
   everywhere. **Fixed in BR12** (override counts as measured), with a
   fidelity test (empty bins + scalar 0.9 → no candidate-gate rejects).
3. **Evolved-threshold divergence (secondary).** Live verify thresholds
   had evolved to volume-auth 0.53 / fee-IL 1.15 (DB metadata) vs replay
   static defaults 0.7 / 1.2. Replay intentionally uses static defaults
   (documented divergence, same class as ENTER-chain replay before the
   parity series); with (1)+(2) fixed this is a calibration offset to
   keep in mind when comparing admission counts, not a parity break.

## Status / next steps

- Exit-side parity (TA/IL/volume-auth/fee-IL/yield/trailing) is modeled
  (BR8–BR11); the **entry** side could not be exercised at all on
  pre-scalar captures. After the BR12 fix + redeploy, new captures carry
  the scalar and the same cohort replay should admit. Re-run this exact
  cohort/window procedure after redeploy and compare admission counts
  and exit-reason mix (actuals baseline above: 76 TA / 2 trailing).
- Sweep rankings remain untrustworthy until that re-run shows nonzero
  admissions tracking the actuals. Live-profitability conclusions are
  unaffected (verify actuals are the ground truth; replay is a model).

## Addendum 2026-12-11 (0.3.3 re-run, last-24h matched cohort)

Scalar captures are now the norm (100% of rows since the 0.3.3 deploy;
93–99% last-24h on cohort pools). Replay admits on all three cohort
pools: config admissions C1=3, C2=4, C3=6, C4=3 vs 10 live ENTERs /
12 live closes (TA ×10, rotation ×2; −$0.62). `[candidate-gate]`
collapsed from 2,492/2,255/1,449 (per pool, 7d) to 3–4 per config —
exactly the residual null-scalar ticks. Remaining divergences, in
order: (1) `[expected-profit]` is now the binding gate (e.g. 209–260
rejects on C1) — live admits more because evolved thresholds are
looser (auth ≈0.48–0.56, fee-IL ≈0.93–1.01 vs replay statics);
(2) hot-window lane has no replay counterpart (live hot-window exits
were 15/38 all-pool; a hot-window-only pool replayed 0/18 on
`[tvl-gate]`); (3) rotation exits absent (per-pool independent
portfolios); (4) replay exit mix is TA-only. Verdict: ENTER parity is
no longer zero and tracks live directionally; quantitative parity
needs evolved-threshold replay inputs and hot-window/rotation lanes.
Re-run the literal strict post-deploy window after ≥24h of closes
accumulate.

## Addendum 2026-12-11 (AX-P: hot-window lane + evolved inputs; rotation unmodeled)

- **Hot-window lane (opt-in, default off).** `BacktestConfig.hotWindowEnabled`
  (CLI `--hot-window`) admits a flat pool meeting the live
  `evaluateHotWindowEnter` printing/depth conditions — measured datapi 1h
  fee/TVL ratio from the tick's captured fee windows at/above the printing
  floor, TVL inside the share-economic depth band — at the lane's fixed
  entry size as `positionMode: "hot-window"`, bypassing the normal TVL
  pre-filter/candidate gates (live lane ownership: `gatePoolQuality` keeps
  the pool alive for the lane even when the normal pre-filter fails). Held
  hot positions exit ONLY via the live lifecycle in `evaluateHotWindowExit`
  order — **halt > oor > timebox** (the daily-loss halt is the driver's
  per-day hot realized ledger, trips the per-day counter; both mirror
  `readHotWindowDayState`) — and the generic TA/IL/fee/yield/trailing chain
  plus the driver's rebalance/drift artifacts are skipped for hot holds,
  mirroring live Phase1/Phase2 skipping hot positions. NOT mirrored: the
  flash volume-spike trigger B (needs the live flash config + DB snapshot
  baseline window), the wallet/cooldown/wash/token-risk ENTER gates live
  still runs on hot entries, and per-lane evolved thresholds. Default off
  keeps the synthetic golden byte-identical.
- **Evolved thresholds (replay source).** `--source replay --db <path>` now
  reads `evolved_min_fee_il_ratio` / `evolved_volume_auth_threshold` /
  `evolved_min_bin_utilization` via `db.getEvolvedThresholds`, clamped into
  the live evolution bands on read (pre-band rows repaired, like live), and
  fills the corresponding `BacktestConfig` fields (explicit cfg wins; the
  run logs which source was used). They feed the fee/IL hard floor +
  candidate multiple, the volume-auth EXIT, and the entry pre-filter
  auth/bin-util floors. Still static in replay: the candidate gate's
  hardcoded auth >0.8 / bin-util >0.4 / TVL >2×min (identical in live),
  the pre-filter TVL literal, and evolved signal weights.
- **Rotation stays unmodeled — deliberately.** Live rotation compares NET
  APR across held positions portfolio-wide, exits the lowest, and frees the
  slot for a different pool next cycle. The replay driver is a per-pool
  state machine (one position, independent $10k portfolio per pool,
  `processBacktestPool` runs pools sequentially and sums results), so no
  cross-pool state exists to compare against or to free; a within-pool
  exit/re-enter analogue would not be rotation (live forbids same-cycle
  exit+re-enter on one pool, and the rotation target is another pool's
  position). Faithful rotation needs a portfolio-level driver: pools on a
  shared tick timeline under one wallet/`MAX_OPEN_POSITIONS` budget with
  shared rotation-arm and fee-capture state. Until that restructure exists,
  replay rotation absence remains a documented divergence — expected-profit
  and candidate-gate reject counts on rotation-heavy cohorts are not
  comparable to live.
