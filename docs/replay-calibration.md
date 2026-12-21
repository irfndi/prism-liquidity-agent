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

## Addendum 2026-12-21 (lane-scope guard: unmodeled opt-in lanes refuse replay)

`ops/backtest` loads the effective live `AppConfig` risk/range/execution
defaults (B4), but the replay driver models only the normal lane plus the
opt-in `--hot-window` lane. Newer opt-in lane flags used to be silently
ignored, so a replay on a lane-heavy profile could be misread as live parity.

- **Detected unmodeled lane flags** (`ops/backtest/replay-lanes.ts`):
  `FALLEN_ANGEL_ENABLED`, `SUPPORT_RANGE_ENABLED`, `SOL_BID_RESEARCH_ENABLED`,
  `BIDASK_FLIP_ENABLED`, `BONUS_STAGE_ENABLED`, `TP_REARM_ENABLED`,
  `MARKET_SCAN_ROTATION_ENABLED`, `NORMAL_LANE_ROTATION_ENABLED`. Detection
  reads the effective `AppConfig` (env / `.env` / config.toml / DB sidecar),
  not raw env strings.
- **Replay refuses explicitly:** `prism backtest --source replay` exits
  non-zero before loading snapshots when any flag is enabled, naming each
  lane/flag and the remediation (disable the flag(s) or run replay with an
  isolated normal-lane config directory; see this doc).
- **Synthetic warns:** `--source synthetic` logs the same enabled-lane list as
  a warning and still runs the baseline normal-lane stress test (unchanged
  seeded output when no lane is enabled).
- **Reporting:** the backtest limitation banner lists every unmodeled lane
  flag alongside the existing rotation/hot-window notes. With all flags off,
  replay/synthetic behavior is byte-identical to before this guard. Rotation
  stays unmodeled as documented above; hot-window remains opt-in via
  `--hot-window`.

## Addendum 2026-12-11 (AX-Q: rotation lockstep assessment — blocked, no behavior change)

**Verdict: not implemented.** A faithful lockstep rotation mode needs a
driver restructure well beyond ~400 lines plus snapshot state ticks do not
carry today (below). A smaller approximation would silently diverge from
live semantics, so AX-Q ships this analysis only; `BacktestConfig` and the
replay driver are unchanged and the synthetic golden is untouched.

### Live rotation semantics a faithful replay must reproduce

Source: `maybeRotateForRunnerLaunch` + `checkLaunchGates` in
`engine/program.ts`, pure helpers in `engine/market-runner.ts` /
`engine/fee-capture.ts`, arm check in `engine/program.ts`
(`checkRotationArm` / `isExitRotationBlocked`).

1. **Trigger path.** Rotation is evaluated only inside the launch gates,
   only when the candidate already passed `enterCandidate.qualified`
   (measured candidate conditions + weighted score), only for a
   market-runner candidate, and only when the *portfolio* is full
   (`trackedPositions.size >= MAX_OPEN_POSITIONS`). A full launch cap alone
   never rotates. Firing consumes the challenger's ENTER for that cycle
   (`[launch-cap]` audit) — the freed slot can admit it next cycle at the
   earliest (no same-cycle exit-and-re-enter).
2. **Runner classification.** `isMarketRunnerPool` requires: runner lane
   enabled, pool ∈ the admitted scan set (watchlist ∪ market top-K ∪
   eligible autonomous candidates ∪ launch radar — the ENTER
   unmanaged-pool guard's set; live previously required bare
   `marketScanPools` top-K membership, which left hot non-market pools on
   the normal lane), datapi-measured
   fees, fee APR ≥ `MARKET_SCAN_RUNNER_MIN_FEE_APR` (default 500), net drift
   ≥ the runner floor (default −8, unknown drift fails open), not a
   self-outlier APR print, and persistence (next item).
3. **Persistence ring.** `aprob:<pool>` metadata, newest-first, max 4,
   measured (datapi) observations only, appended once per pool per scan in
   `trackRunnerApr`. Gap tolerance is 3× scan interval for detail prints or
   3× universe-refresh interval for reused universe prints, tracked via a
   print timestamp (`observedAtMs`); any already-seen-or-older print is
   deduped. Admission and rotation superiority both require
   `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` (default 2) consecutive above-floor
   observations (`consecutiveAboveFloorObservations`, exported pure).
4. **Net-APR comparison.** Both sides use `runnerNetAprPct` with a
   *proportional* capture share `min(size/tvl, 1)` — not the
   concentration-aware `activeShareEstimate` paper accrual uses. Runner
   size is `launchPositionMaxSizeUsd ?? 100` regardless of the size the
   entry would actually take; incumbent size is
   `currentValueUsd ?? depositedUsd ?? 100`, from the as-of APR map (item
   6), measured entries only. Harvest ($0.01) and conversion (5%) haircuts
   apply to both sides, `timeInRangePct = 1`. The incumbent is the lowest
   net APR via `lowestAprHeldPosition` with the net scores as selection
   scores, excluding the candidate pool, excluding positions younger than
   `MIN_YIELD_EXIT_AGE_MS` (default 12h), and excluding unmeasured/zero
   gross APRs. `shouldRotate` requires runner net > 0,
   `runnerNet >= worstNet × mult` (`MARKET_SCAN_ROTATION_APR_MULT`, default
   5). The outlier-doubled multiplier in `resolveRotationAprMult` is
   unreachable as wired: `isMarketRunner` is already false for outliers.
   `incumbentNetAprByPositionId` / `resolveRotationCosts` /
   `resolveRotationAprMult` are program-internal (not exported), though
   they are pure and movable. The rotation EXIT fires even if the runner
   then fails entry next cycle — it is not contingent on entry success.
5. **Rotation arm.** At decision time the engine writes
   `rotarm:<incumbentPool>` = `{runner, at, apr}` (keyed by pool, not
   position). The EXIT executes in the candidate pool's own decision tail
   the same cycle; `executePaperExit` / live close first run
   `checkRotationArm`, which clears the arm and executes only while it is
   fresh (`MARKET_SCAN_ROTATION_ARM_MS`, default 1.8M ms) *and* the runner's
   as-of APR entry is measured and ≥ the runner floor. Otherwise
   `[rotation-canceled]`: incumbent preserved. In replay's sequential tick
   processing the arm would normally validate trivially; its live bite
   comes from decision→execution delay (agent overlay / supervised queue),
   which replay does not model anywhere.
6. **As-of APR map.** `poolFeeAprByAddress` is updated per pool as pools
   are scanned, in `rebuildPoolsToScan` order. When a candidate is
   evaluated mid-cycle, incumbents scanned later still carry *last* cycle's
   entry; entries are pruned only when older than the previous scan
   ordinal. There is no synchronized cross-pool snapshot at rotation time.
7. **Settlement.** The rotation EXIT settles like any paper EXIT (range-aware
   mark at the incumbent's current tick + accrued fees − modeled close
   costs, `Rotation:` reasoning → `rotation` census tag). The challenger's
   eventual ENTER is a *launch* entry: launch sizing
   (`launchEntrySizeUsd`), dip anchor, `positionMode: "launch"` +
   `launchRunner`, governed by the launch lifecycle (timebox / volume
   decay / drawdown / fee-IL, scale-in) — not the normal lane.

### Replay today, and why each piece blocks

`runBacktestFromTicks` in `ops/backtest.ts` is a single-pool state machine:
all ticks are one pool (`ticks[0].pool.address`), one $10k portfolio per
invocation, at most one position, and ~30 closure scalars (position
size/peak/fees/entry stamps, range bounds, valuation anchor, trailing
breach count, rebalance tick, hot ledgers) mutated by ~30 nested helpers
across the function's ~980 lines. Its window math is index-based over that
one array: fee elapsed time (`ticks[i-1]`), 26h drift anchor, TA closes
backward scan, trailing median cadence, ≤12-tick drift/bin-volatility
rings. Interleaving pools by timestamp silently breaks every one of those
(the neighboring tick belongs to another pool). `processBacktestPool` runs
pools and configs to completion sequentially; `BacktestResult` is
per-pool; there is no cross-pool invocation boundary to hook.

1. **Steppable per-pool simulator (the restructure).** Lockstep requires
   inverting control: extract the closure state into a per-pool state
   object, turn the whole-history loop into `step(state, tick, shared)`,
   give each pool its own tick subarray + cursor + windows, and add a
   timestamp-merge scheduler — before any rotation logic exists. That is
   mechanical churn over most of the driver (conservatively 600–900 lines
   touched in `ops/backtest.ts` alone), and the default path must stay
   float-identical for the golden snapshot. Calibration point: AX-P's
   hot-window lane + evolved thresholds — a *single-pool* lane with no
   state extraction — was 656 insertions across 5 files (commit c53e4c0).
2. **Shared portfolio ledger semantics.** The driver credits fees to
   `portfolioValue` but never marks an open position to market until exit,
   so a shared `walletBalanceUsd` / allocation basis
   (`wallet + Σ open marks`) has no established replay definition: marks
   for pools not ticking at this instant are stale by up to a tick, and
   the per-pool Sharpe series has no portfolio counterpart. The kernel
   (`engine/cycle/evaluate-pool.ts`) accepts an `openPositions` array but
   enforces no global cap — `RiskConfig` has no `maxOpenPositions` field
   (live enforces it upstream in `evaluatePerPoolAllocation`, which replay
   only partially mirrors per-pool) — and `BacktestConfig` has no
   `MAX_OPEN_POSITIONS` input at all.
3. **The launch/runner lane is itself unmodeled in replay (prerequisite).**
   The kernel mints only normal entries (plus AX-P hot entries); the
   driver never sets `positionMode: "launch"`, and the launch lifecycle
   exits, launch sizing, launch cap, and dip/scale-in entry do not exist
   in replay. Rotation without it would free a slot and then enter the
   challenger through the wrong lane with wrong sizing and wrong exits —
   corrupting exactly the positions rotation creates. This is a separate
   lane item on AX-P's scale, before rotation logic (~150 lines) on top.
4. **Live-only state ticks do not carry.** `PoolSnapshot` (v30) persists
   price/TVL/fees/windows/bin scalars, but not: scan-cycle id or ordinal
   (so the as-of APR-map mix and its prune rule cannot be reconstructed —
   tick timestamps are capture times inside a cycle, and scan order is
   `rebuildPoolsToScan` order, not timestamp order), `marketScanPools`
   membership/rank at capture time (item 2 above; assuming every replayed
   pool is a member changes the classification set), launch-scan
   membership, or the print provenance (`observedAtMs`, detail vs universe)
   the persistence dedupe and gap tolerance key on. Faithful reconstruction
   needs capture-side additions (a snapshot schema bump recording cycle
   ordinal + market membership at capture), not driver code.
5. **Result/CLI shape.** Sweep configs run per pool today
   (`processBacktestPool` maps configs × one pool's ticks). Lockstep runs
   one shared portfolio per config over all pools, so attribution
   (rotation exit counted on the incumbent pool's census against shared
   cash), the per-pool result table, and the seeded-sweep path all change
   shape — new `BacktestResult` semantics, not a flag flip.

Explicit non-blockers, so they are not re-litigated: the arm's DB
persistence across restarts is irrelevant in replay (an in-memory arm map
is equivalent for a single run); the live SOL wallet-reserve budget does
not gate paper rotation and replay is paper-only by construction (live
autonomous interleaving is already globally unmodeled); the persistence
ring is reconstructable from datapi ticks modulo the provenance/dedupe
caveat in (4); the net-APR comparison reuses exported pure helpers except
the three program-internal functions noted above, which are movable.

### Smallest faithful shape (for the follow-up, not AX-Q)

Sequenced: (1) capture cycle ordinal + market-scan membership in
snapshots; (2) model the runner/launch lane in kernel + driver
(single-pool, AX-P pattern); (3) extract the steppable per-pool simulator
behind the unchanged default path, with a shared portfolio
(`cash + Σ open marks`, global `MAX_OPEN_POSITIONS`, per-pool as-of APR
map with cycle ordinals, in-memory rings/arms); (4) rotation hook at the
kernel's would-enter point: confirmed runner + full portfolio → net-APR
comparison via the live helpers → arm → settle incumbent EXIT through the
existing close path → consume challenger ENTER this tick. Gate:
`rotationEnabled` default false. Tests when built: full portfolio +
persistence-confirmed runner ⇒ lowest-net incumbent rotation exit
recorded and challenger admitted on its pool's next tick; arm-lapse
cancel preserves the incumbent; default-off outcome deep-equal to the
pre-refactor golden. Estimated total: >1,000 lines churn plus the capture
schema change — a deliberate multi-step item, not an AX-Q-sized patch.

Rejected simplifications (each silently diverges from live): assuming all
replayed pools ∈ `marketScanPools`; treating a normal-lane ENTER as the
rotation challenger; executing the exit immediately with no arm re-check
or deferring it to the incumbent's next tick (live executes in the
candidate's tail, same cycle); comparing gross/entry APRs or using the
concentration-aware accrual share instead of the proportional net APR;
re-entering the challenger the same tick; post-hoc rotation attribution
on per-pool $10k runs. Until the sequenced work above exists, replay
rotation absence remains the documented divergence: expected-profit and
candidate-gate reject counts on rotation-heavy cohorts are not comparable
to live.
