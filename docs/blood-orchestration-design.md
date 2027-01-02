# Blood-hosted orchestration — feasibility spike (design, no behaviour change)

Status: **design spike, read-only analysis; no production switch, no code moved, no
config keys added.** Base `origin/main` at `ca7463312`, Blood pin `0.0.29` (the doc’s original draft named 0.0.28; corrected to the repository pin)
(`DI` entrypoint + `tls.Disabled` + `bsqlite` + `std.json` + `toml`/`config` +
`std.tasks`/clock), on top of the opt-in DI sidecar supervisor
(`engine/blood-sidecar-supervisor.ts`) and the read-only `bsqlite` ledger subcommands.

Scope: decide whether the orchestration layer (`engine/cycle/` + its host glue) can
run inside a Blood process while a thin TypeScript supervisor keeps secrets, signing,
RPC/TLS and the SQLite writer; and define the first safe slice. Related:
`docs/blood-migration.md` (delivered history, DI spike, sidecar supervisor),
`docs/blood-orchestration-design.md` (this file).

### Policy reconciliation (read this first)

`AGENTS.md` — the current governing instructions — says TS (`engine/`, `cli/`,
`bench/`) stays the source of truth and Blood is a second lane, "never a
replacement", and `engine/config-service.ts` is the config truth. This spike is
requested under the owner's standing direction to move as much as possible into
Blood, with a thin TS supervisor as the end state. The two are reconciled as
follows, and the plan below only executes within the reconciled boundary:

- **S0–S4 stay inside the current dual-lane policy**: additive, opt-in,
  default-off, TS remains authoritative (the TS loop and TS kernel path keep
  running; Blood only shadows/compares). Nothing in S0–S4 changes the source of
  truth, config truth, or defaults.
- **S5 is owner-approved for the canary paper scope only (2027-01-01).** The
  owner approved amending the `AGENTS.md` source-of-truth rule for this scope:
  `PRISM_BLOOD_ORCHESTRATOR=primary` makes the S4a–S4h decision assemblies and
  the scheduler plan drive the orchestrated tick on the canary **paper**
  service. It is flag-gated (unset = no change, `shadow` = compare only), scope-
  guarded (`primary` refuses to start and falls back to the TS path whenever
  `paperTrading` is false, so live cannot pick it up), and rolls back with one
  flag flip to `shadow`/unset. The TS oracle is retained as the cross-check and
  the fallback: any Blood protocol error, timeout, child crash or oracle
  mismatch logs a warning, increments the fallback counter and uses the TS
  verdict — never a hard stop. Keys, signing, tx submission, RPC/TLS, HTTPS
  feeds and the SQLite ledger writer stay TypeScript; Blood keeps no write
  handles (`tls.Disabled` stays mandatory).
- **S6 (retiring TS cycle modules) is a separate policy change, not authorized
  here.** Moving the rest of the loop or deleting TS cycle modules still needs
  its own owner / Captain decision.
- **Config truth is not delegated**: `engine/config-service.ts` remains canonical;
  Blood receives the resolved non-secret snapshot over the protocol and never
  parses config files as a second source (see the boundary table).
- **The modular porting guidance (`blood-anything` and the dual-lane rule)
  does not cover an orchestrator port.** This document is the written exception
  request; approving S1 (shadow only) does not approve S5–S6.

## 1. What the orchestration layer is today (measured)

Measured on `origin/main` at `ca7463312`:

| Area | Files | LOC |
| --- | ---: | ---: |
| `engine/cycle/` (loop, state, entry/exit/rebalance/paper decisions) | 114 | 49,781 |
| `engine/blood-*.ts` + `engine/cycle/blood-*` / `*-kernels.ts` host glue | 48 | 16,323 |
| — of which inside `engine/cycle/` (kernel adapters) | 10 | 2,074 |
| `engine/replay/` (record-and-replay one-cycle harness, existing oracle) | 11 | 2,428 |

Bucket split inside `engine/cycle/` (non-overlapping, by file prefix):

| Bucket | LOC | Files |
| --- | ---: | ---: |
| entry (`live-entry*`, `entry-*`) | 5,129 | 6 |
| loop / lifecycle (`program-lifecycle`, `program-runtime`, `startup-and-hydration`, `post-cycle-*`, `shutdown-stage`, `heartbeat-watch`, …) | 3,692 | 14 |
| exit (`live-exit-evaluation`, `live-exit-launch`, `live-exit-settlement`, `live-claim-fees`) | 3,305 | 4 |
| rebalance (`live-rebalance-evaluation`, `live-rebalance-dispatch`) | 2,256 | 2 |
| kernel glue (`blood-*`, `*-kernels`) | 2,074 | 10 |
| watchdog (`position-risk-watchdog`) | 1,265 | 1 |
| runtime types + model (`live-program-types`, `live-program-model`) | 1,221 | 2 |
| universe scan (`scan-universe`) | 1,116 | 1 |
| paper execution/economics | 940 | 2 |
| proposal dispatch | 370 | 1 |
| decision pipelines + helpers (`live-pool-*`, `live-entry-gates`, `quantized-pool-context`, advisory, audit, telemetry, policy, support, …) | 28,413 | 71 |

The survey's ~58k figure (PRIS-169: cycle 45.8k + host glue 10.5k) has grown to
~66k gross today (cycle 49.8k + glue 16.3k). A moved layer also collapses the
~16k host glue: kernels dispatched through NDJSON become in-process calls.

### 1.1 Loop anatomy

The loop is a small state machine wrapped around a very large decision body:

1. `engine/cycle/program-runtime.ts` (276 LOC) — `buildLayer` wires 21 Effect
   services (`ConfigService`, `AdapterService`, `StrategyService`, `MemoryService`,
   `RiskService`, `BlacklistService`, `AuditService`, `ScreenerService`,
   `DbService`, `RevenueConfigService`, `AgentStateService`,
   `HttpStatusServerService`, `EntryPrepService`, `MeteoraDatapiService`,
   `GeckoTerminalService`, `DexScreenerService`, `RaydiumMarketService`,
   `DlmmProMarketService`, `OrcaMarketService`, `AlertService`,
   `CopySignalService`); `program` records config history + deploy epoch, installs
   helper sets (startup, scan-universe, post-cycle, claim-fees, pool-screening,
   pool-support, evaluate-pool, risk watchdog), then runs
   `startupLiveRuntime` (`startup-and-hydration.ts`, 637 LOC) and
   `runLiveProgramLifecycle`.
2. `engine/cycle/program-lifecycle.ts` (429 LOC) — the scheduler:
   - hydrate the tx-history watermark from `metadata`, fork three venue paper
     refresh loops (Raydium / Orca / DLMM Pro), run the initial cycle in a stored
     fiber (`memory.initialize()` → `runScanCycle`), schedule the fire-and-forget
     tx-history backfill;
   - `runScheduledCycle`: `reconcilePositions` → `refreshPoolsToScan` →
     tx-history backfill → `claimAllFees` → `checkForAutoUpdate` → `runScanCycle`;
   - **start-to-start pacing** (`nextStartAtMs = startedAtMs + scanIntervalMs`):
     `waitForNextCycle` slices the wait into `positionRiskPollMs` chunks and runs
     the held-position risk sub-tick (`runHeldPositionRiskPoll`) between cycles
     when `!cycleInFlight && trackedPositions.size > 0`;
   - a heartbeat-watch fiber (reads `cycle_health` metadata, alerts) and the
     shutdown drain (`Fiber.interrupt`, `removeShutdownListeners`).
3. `engine/cycle/post-cycle-maintenance.ts` (279 LOC) — one tick (`runScanCycle`):
   config hot-reload at the boundary (`reloadConfigAtCycleBoundary`), threshold
   refresh, DLMM Pro hook, derived-money refresh, herding assessment, advisory
   hydration, closed-ledger read, realized-PnL halt + pool kill switch,
   settlement phase, ATA-rent sweep, candidate/universe/launch refreshes, token
   risk + datapi + cache prefetches, batched active-bin slice read, execution
   failure pause resolution, wallet reconcile, SOL budget refresh, market-stage
   telemetry, `decidePoolsInCycle`, `finalizeScanCycle`, epoch regression check,
   teardown telemetry (wire meter, policy-audit rows, cycle-complete signal).

### 1.2 Per-tick boundary inventory

Measured call sites inside `engine/cycle/`:

| Boundary | Shape | Call sites | Distinct API |
| --- | --- | ---: | ---: |
| Kernel dispatch | `runBloodEntryBatch` / `runBloodKernelPrimary` / batch primary | 39 (13 files) | ~15 families direct; more via shared primary wrappers (`engine/blood-*-kernels.ts`) |
| DB reads | `db.get*` / `getMetadata*` / `getSnapshot*` | 42 | 23 methods |
| DB writes | `db.save*` / `set*` / `delete*` / `close*` / `mark*` / counters | 74 | 22 methods |
| Chain reads | `adapter.*` (wallet, pool state, bin arrays, balances, quote, fees) | 95 | 40 methods |
| Chain writes | `executeLive`, `claimAllFees`, `swapUSDCForSOL`, tx submit paths | ~10 | adapter methods |
| HTTPS feeds | Meteora datapi, GeckoTerminal, DexScreener, Raydium/Orca/DLMM market services | service calls | 6 services |
| Alerts | `alertSvc.sendAlert`, cycle-failure alerts | 15 | 1 service |
| Other services | config, memory, risk, blacklist, audit, screener, agent state, http status | helper calls | 9 services |

Kernels requested during a cycle are already Blood: market-scan admission
(`market-gate` batch, dispatched only on ticks where the market-universe refresh
is due — not every lifecycle tick), entry guards (`entry-band`, `sol-bid`, `runner-guards`,
`ticket-sizing`, `volume-auth`, `bin-utilization`, `tvl-threshold`, `fee-decay`,
`falling-knife`, `downtrend-guard`, `capital`, `small-predicates`,
`ta-profit-floor`, `decide-guards`), exit guards (`exit-ta-guards`,
`cooldown`/`cooldown-win`, `low-yield`, `maker-unwind`, `trailing-tp`,
`shortfall`, `rebalance-force`, `capital-exit`), plus policy/strategy/launch
admission families through the shared primary dispatch. Today each is an NDJSON
request to a child process; inside a Blood host it would be a direct in-process
call.

State: `LiveProgramRuntime` (`live-program-types.ts`, 1,041 LOC; model 180 LOC)
holds ~150 fields/methods — service handles, service-derived policy
(`microSol`, `derivedMoney`, thresholds), `trackedPositions`,
`allPositions`, scan sets, caches (`positionRangeStatsCache`,
`lastKnownPoolStates`, `entryFailureBackoff`, `entryMintBackoff`,
`stalePositionReads`, `sentinelAuditLastRows`, `universeSafetyExclusions`),
hysteresis trackers (`fallingKnifeHysteresis`, `tremorTracker`,
`makerUnwindStartedAtMs`), cycle/equity counters (`scanCount`, daily baseline,
safety pause, failure counters, applied-proposal ids), and the lifecycle fibers.
All of it is mutated through the helper closures installed at boot.

## 2. Boundary decision: what moves into a Blood process

Constraint order (from the user and `docs/blood-migration.md`): Blood is pre-alpha;
ability is not the limit, audit and maturity are. Keys/signing/settlement/RPC
auth/TLS and the SQLite writer stay TypeScript until Blood's crypto/TLS is audited
(`anomalyco/blood#12067`, aws-lc, currently unaudited) and `bsqlite` has a
single-writer crash/transaction proof.

| Responsibility | Blood process | TS supervisor | Why |
| --- | --- | --- | --- |
| Tick scheduler (start-to-start pacing, backoff, sub-ticks, retry, cadence) | **yes** | drives/configures only | pure state machine + clock |
| Tick plan / kernel batch assembly and decisions | **yes** (kernels already Blood) | supplies inputs, applies results | in-process kernels, no NDJSON |
| Loop state (caches, cooldowns, hysteresis, budgets, counters) | **yes** (read model) | **authoritative persistence** | TS still owns the ledger |
| Config (non-secret) | **input only** (resolved snapshot over the protocol) | **yes** — resolves `engine/config-service.ts` (config truth), injects secrets, redacts | one config truth; Blood never parses config files; secrets never enter Blood |
| Ledger reads | later (`bsqlite` reader) | primary today | read-only proven; writes not |
| Ledger writes / migrations / backup / lock | **no** | **yes** | single-writer duty |
| Chain reads + RPC auth/TLS | **no** | **yes** | crypto/TLS audit |
| HTTPS feeds (datapi/gecko/dexscreener/venue markets) | **no** | **yes** | TLS audit |
| Signing, tx build/submit, wallet keys, settlement submission | **no** | **yes** | custody + audit |
| Process lifecycle, binary resolution, restart/backoff, redaction, health | **no** | **yes** (exists: sidecar supervisor) | host duty |
| Alerts / companion | **no** | **yes** | HTTPS + secrets |
| Float-boundary decisions (`clamp_thr`, `evolve_thr`, `effectiveEntrySwapCostPct`) | **no** | **yes** | float rule |

Roughly **the scheduler, the tick state machine, and eventually the decision
pipelines** can live in Blood; the IO that touches credentials or the ledger
stays behind a supervisor message boundary. What remains permanently TS is the
3–5k host (secret custodian, supervisor, ledger steward, RPC/TLS proxy).

## 3. Target architecture (slice-oriented)

One Blood child per host, `prism-blood-kernels orchestrate` (new subcommand of the
existing DI binary: same `main` → `provide { tls.Disabled }` → dispatch; no new
package dependency beyond what `package.blood` already pins — `std.tasks` and the
clock capability are stdlib).

```
TS supervisor (existing sidecar host, extended)
  ├─ spawns `prism-blood-kernels orchestrate` (allowlisted env, tls.Disabled)
  ├─ restart / circuit breaker / orphan reaping / redacted stderr (reused)
  ├─ owns: config+secrets, wallet/signing, RPC/TLS, HTTP feeds, SQLite writer
  └─ NDJSON stdio: orchestrator protocol v1 (below)
        ▲ detached child keeps the in-process kernel table (`run_family`)
        ▼
Blood scheduler loop (new)
  ├─ tick state machine (interval, backoff, sub-ticks, failure counters)
  ├─ tick plan → kernel batch (in-process) → decisions
  └─ SchedulerState JSON (versioned, injected clock, no wall-clock reads)
```

### 3.1 Wire contract (`orchestrator-v1`, additive to `serve` NDJSON)

One JSON object per line, same stdio framing the kernel worker and sidecar
supervisor already use. **The supervisor owns every wake-up and every clock
reading**: after `orchestrator_ready` it sends a `scheduler_config`, then blocks
on Blood output; Blood blocks on stdio input and never sleeps, never reads the
system clock, and never holds secrets or a ledger write handle. A tick is
started by the supervisor sending `tick_inputs` at the scheduled instant (S1),
with the start timestamp anchored before any input preparation.

| Direction | Type | Payload (essentials) |
| --- | --- | --- |
| Blood → TS | `orchestrator_ready` | `{v:1, mode:"shadow", capabilities:{tls:"disabled"}, stateVersion}` |
| TS → Blood | `scheduler_config` | `{scanIntervalMs, firstTickAtMs, resumeSeq, riskSubTickMs}` — sent once after ready; defines the first tick and the cadence; `resumeSeq` resumes after the last committed tick |
| TS → Blood | `tick_inputs` | `{seq, reason:"startup"\|"interval"\|"risk_subtick", tickStartedAtMs, configDigest, state, batch?:{pools\|frames\|facts}}` — sent at `nextStartAtMs`; `tickStartedAtMs` is sampled **before** inputs are prepared (`nowMs === tickStartedAtMs`) |
| Blood → TS | `tick_decisions` | `{seq, decisions, batch?:{requests, results}, nextState, nextStartAtMs}` with `nextStartAtMs = tickStartedAtMs + scanIntervalMs` (start-to-start; input-preparation latency never shifts the next start) |
| TS → Blood | `tick_applied` | `{seq, applied:true}` after the effects + `SchedulerState` commit (or `tick_rejected` with reason) |
| Blood → TS | `tick_aborted` | `{seq, reason:"invalid_input"\|"kernel_error"\|"shutdown"}` (fail closed; TS path untouched) |
| TS → Blood | `shutdown` | `{reason, drainDeadlineMs}` — Blood stops scheduling, lets an in-flight tick finish up to `drainDeadlineMs` (emitting its final `tick_decisions` if reachable), then exits; TS reconciles any unacknowledged tick before closing |

Rules:

- **Atomic tick commit / dedupe.** TS applies a tick's DB effects and persists
  `SchedulerState` (including `lastCommittedSeq`) in **one** SQLite transaction
  keyed by the tick `seq` before sending `tick_applied`. On restart it resumes at
  `lastCommittedSeq + 1` via `scheduler_config.resumeSeq`; Blood ignores input
  with `seq <= lastCommittedSeq` and re-emits any uncommitted decision; duplicate
  `tick_applied`/retry of a committed `seq` is a no-op, so a crash between apply
  and ack never re-applies effects.
- **Deterministic clock.** `tickStartedAtMs` is the only time value Blood sees
  for decisions; no Blood-side wall clock or timers (the supervisor drives
  wake-ups). `nextStartAtMs` is always derived from `tickStartedAtMs`, matching
  the TS loop's start-to-start pacing.
- Per-phase timeouts (reuse the sidecar's `PRISM_BLOOD_SIDECAR_REQUEST_TIMEOUT_MS`
  tuning); unknown/stale `seq` ignored; a crash mid-tick rejects pending work
  and the existing restart/backoff/circuit breaker applies; `SchedulerState` is
  versioned (`schedulerStateVersion`) and hydrated by TS at boot.
- `shutdown` is drain-first: an in-flight tick is allowed to finish and be
  acknowledged up to the deadline rather than being abandoned with applied
  effects unacknowledged.

### 3.2 Why this split is safe

- TS remains the single writer and the only holder of secrets; Blood receives a
  redacted input document and returns a decision document. A Blood crash costs
  one tick, never data.
- The tick boundary is already the natural unit in `program-lifecycle.ts` and the
  record-and-replay harness (`engine/replay/`, 2,428 LOC) boots the production
  `program` effect with recorded boundary services (clock/network/sqlite) and
  captures one completed cycle — the same harness can capture and replay tick
  streams for a Blood scheduler parity fixture.
- Default-off opt-in flag PRISM_BLOOD_ORCHESTRATOR (`off` default; `shadow` only in
  slice 1; `primary` reserved for slice 5) keeps the current TS loop authoritative.

## 4. First safe slice — S1: Blood-hosted shadow scheduler, one kernel batch per refresh tick

Status: S1 shipped (#1367); S2 shipped as an additive shadowed scheduler state machine — Blood answers a `schedule` plan (pacing wake kind, risk sub-tick slice/guard, heartbeat staleness, overrun, integer cycles/day) for every tick that carries a `scheduler` state snapshot, still default-off behind `PRISM_BLOOD_ORCHESTRATOR=shadow` and TS-authoritative (no loop ownership moved); S3 shipped as the first reader-only ledger input slice (see S3 below and the gap note in §6.2) — the resolved `ledgerPath` in `scheduler_config` lets Blood read the tick's ledger inputs through bsqlite and echo them in `tick_decisions.decisions.ledgerInputs`, with no write handle and the TS oracle unchanged as fallback; S4a shipped the first decision-assembly slice — the `candidate-gate` family (the `evaluateCandidateGates` quantized assembly: four leg decisions, the ordered failure legs and `passed`) with a stateless `candidate_gate_inputs`/`candidate_gate_verdicts` orchestrator-v1 pair, a pure TS oracle (`engine/blood-candidate-gates.ts`), a generated 102-case fixture and a shadow compare at the live `evaluateEnterCandidateVerdict` call site, still default-off and shadow-parity (not primary); S4b shipped the next decision-assembly slice — the `exit-ladder` family (the normal-lane economic exit precedence over the per-gate firing verdicts of `firstEconomicExit`: winning gate, EXIT/HOLD action, confidence and the ordered firing gates) with a stateless `exit_ladder_inputs`/`exit_ladder_verdicts` orchestrator-v1 pair, a pure TS oracle (`engine/blood-exit-ladder.ts`), an exhaustive 256-case fixture and a shadow compare at the live `firstEconomicExit` call site, still default-off and shadow-parity (not primary); S4c shipped the deterministic capital-protection ladder and `decidePositionExit` ordering — the `exit-ordering` family (the deterministic gate precedence over the per-gate firing verdicts of `checkDeterministicExits`, the bonus-stage/maker-unwind suppression, the economic ladder or its trailing-only cached branch and the scale-in fallback: winning outcome, EXIT/REBALANCE/HOLD action, confidence and both ordered firing-gate lists) with a stateless `exit_ordering_inputs`/`exit_ordering_verdicts` orchestrator-v1 pair, a pure TS oracle (`engine/blood-exit-ordering.ts`), a generated 2,201-case fixture and a shadow compare at the live `decidePositionExit` call site, still default-off and shadow-parity (not primary); S4d shipped the shared ENTER quality gate ladder — the `enter-quality` family (the first-firing-gate precedence over the per-gate firing verdicts of `checkEnterQualityGates`: winning gate, REJECT/PASS action and the ordered firing-gate list) with a stateless `enter_quality_inputs`/`enter_quality_verdicts` orchestrator-v1 pair, a pure TS oracle (`engine/blood-enter-quality.ts`), an exhaustive 512-case fixture and a shadow compare at the live `checkEnterQualityGates` call site, still default-off and shadow-parity (not primary); S4e shipped the capacity-style ENTER skip ladder — the `enter-skip` family (the first-firing-gate precedence over the per-gate firing verdicts of `runEnterQualityGates`: winning skip gate, SKIP/PROCEED action and the ordered firing-gate list) with a stateless `enter_skip_inputs`/`enter_skip_verdicts` orchestrator-v1 pair, a pure TS oracle (`engine/blood-enter-skip.ts`), an exhaustive 64-case fixture and a shadow compare at the live `runEnterQualityGates` call site, still default-off and shadow-parity (not primary); S4f shipped the rebalance lane — the `rebalance-lane` family (the first-firing-branch precedence over the per-branch firing verdicts of `decidePhase2Position`: winning branch, EXIT/REBALANCE/HOLD/NONE action and the ordered firing-branch list) with a stateless `rebalance_lane_inputs`/`rebalance_lane_verdicts` orchestrator-v1 pair, a pure TS oracle (`engine/blood-rebalance-lane.ts`), an exhaustive 512-case fixture and a shadow compare at the live `decidePhase2Position` call site, still default-off and shadow-parity (not primary); S4g shipped the launch lane — the `launch-lane` family (the first-firing-branch precedence over the per-branch firing verdicts of `evaluateLaunchExit` and `maybeScaleInRunner`: winning branch, EXIT/REBALANCE/NONE action and the ordered firing-branch list) with a stateless `launch_lane_inputs`/`launch_lane_verdicts` orchestrator-v1 pair, a pure TS oracle (`engine/blood-launch-lane.ts`), an exhaustive 256-case fixture and a shadow compare at the live `evaluateLaunchExit` and `maybeScaleInRunner` call sites, still default-off and shadow-parity (not primary); S4h shipped the weighted-score ordering — the `weighted-score` family (the composite tail of `evaluateEnterCandidateVerdict` over the host-quantized ppm operands: candidate-gate precedence over the strict weighted-score comparison, REJECT/PASS action and the ordered firing-gate list) with a stateless `weighted_score_inputs`/`weighted_score_verdicts` orchestrator-v1 pair, a pure TS oracle (`engine/blood-weighted-score.ts`), a 42-case fixture and a shadow compare at the live `evaluateEnterCandidate` call site, the float weighted sum and its ppm projection staying TS, still default-off and shadow-parity (not primary); only the settlement lane remains the rest of S4 (signing, tx submission, settlement attribution and SQLite writes stay TS).

Goal: prove the process model, protocol, and in-process kernel batch on one tick,
with zero behavioural change and TS authoritative throughout.

- **Blood side** (new native/blood/orchestrate.blood, ~450–600 LOC): an
  `orchestrate` subcommand that waits for `scheduler_config`, then on each
  supervisor-driven `tick_inputs` validates the document and — **only on ticks
  where TS marked the tick as a market-refresh tick** (`reason` + the presence of
  a batch input; the market-gate batch runs when the market-universe refresh is
  due, not on every lifecycle tick) — runs the market-gate admission batch
  in-process by reusing `run_family` for the same request shape the TS path
  already dispatches in `engine/cycle/market-gate-kernel-batch.ts`. On
  non-refresh ticks it completes the schedule round-trip with no kernel batch.
  It emits `tick_decisions` with `nextStartAtMs = tickStartedAtMs +
  scanIntervalMs` (start-to-start), then waits for `tick_applied`. No DB, no
  RPC, no secrets, no config-file reads (the resolved interval/snapshot is in
  the input document).
- **TS side**:
  - engine/blood-orchestrator-protocol.ts (proposed, ~180 LOC): zod schemas + version.
  - engine/blood-orchestrator-supervisor.ts (proposed, ~350–450 LOC): child lifecycle
    reusing `engine/blood-sidecar-supervisor.ts` (spawn allowlist, readiness,
    restart/backoff, redaction, telemetry) plus the tick loop above.
  - engine/cycle/blood-orchestrator-shadow.ts (proposed, ~120 LOC): called from
    `program-lifecycle.ts` only when the flag is `shadow`; anchors
    `tickStartedAtMs` before input preparation, feeds the same market-scan
    inputs the TS path uses on refresh ticks, and records a shadow diff only on
    ticks where the TS loop actually dispatched the batch.
  - `engine/capabilities` / `/v1/capabilities` telemetry (`bloodOrchestrator`:
    `enabled`, `mode`, `ticks`, `mismatches`, `p95TickMs`, `sidecarRssKb`) — the
    same read-only pattern as the existing `bloodKernel` supervisor fields.
- **Tests** (~250 LOC): bench/blood-orchestrator.test.ts (proposed) — protocol framing,
  restart/circuit, timeout, malformed input fail-closed, byte-identical decision
  batch vs the existing `runBloodEntryBatch` path on fixtures, and a
  record-and-replay one-cycle tick fixture through `engine/replay`.
- **Non-goals**: no change to strategy defaults, risk gates, live/canary servers,
  or defaults; no new config keys besides the single opt-in flag; no DB opened by
  Blood; no secrets in the child env beyond the existing allowlist.
- **Acceptance**: fixture tick decisions identical (0 mismatches) to the TS
  kernel batch on every tick where TS dispatched the batch (refresh ticks; the
  non-refresh round-trip only checks schedule parity); cadence parity measured as
  `nextStartAtMs - tickStartedAtMs === scanIntervalMs`; p95 added latency
  <5 ms/tick; 3–4 h paper canary with 0 mismatches; flag off = byte-identical
  logs and no child spawned; rollback = unset the flag.

Estimated S1 size: **~1.1–1.5k LOC** (Blood 450–600, TS 650–750, tests 250);
net deletion 0; runtime cost one extra ~4 MiB RSS Blood child.

## 5. Step order and LOC targets

| Step | Scope | Moves into Blood | Est. LOC (Blood / TS removed) | Gate |
| --- | --- | --- | --- | --- |
| **S0** | this design spike | — | ~0 | docs only |
| **S1** | shadow scheduler + one kernel batch per refresh tick (default off) | scheduler scaffold, 1 batch in-process | ~500 / 0 | fixture parity + 3–4 h canary 0 mismatches |
| **S2** | scheduler state machine + pacing/sub-tick/wait loop primary in canary | `program-lifecycle.ts` loop, `heartbeat-watch`, pacing part of state | ~800–1 200 / ~1 000 | same fixture replication; cadence parity (cycles/day, start-to-start) |
| **S3** | read-only DB inputs via `bsqlite` reader — **first slice shipped**: orchestrator ledger inputs (active/pending-close/closed counts, closed realized USD micro-total, schema version, `cycle_health` heartbeat); the wider 42-callsite cycle read surface stays TS (gap in §6.2) | orchestrator ledger read path only | ~250 / 0 (TS, not removed) | reader-only parity; no write handle |
| **S4** | entry/exit/rebalance decision assembly | ~20–25k cycle decision code | ~20–25k / ~25k | integer/float parity + Effect-semantics equivalence (cancel, ensuring, retry) |
| **S5** — **shipped (canary paper, flag-gated)**: `PRISM_BLOOD_ORCHESTRATOR=primary` applies the S4a–S4h assemblies + scheduler plan (paper-only scope guard, TS oracle cross-check + per-decision fallback, one-flag rollback); the rest of the loop and TS module retirement remain S6 | decision assemblies + scheduler plan (`engine/cycle/blood-orchestrator-shadow.ts`); remaining loop 49.8k + glue collapse 16.3k stay TS | — (S5 pilot scope) | paper soak → small live soak per soak policy; rollback flag (`shadow`/unset) |
| **S6** (policy-gated) | retire TS cycle modules + old NDJSON kernel-glue paths (TS oracle/tests retained); the concrete retirement list, gates and rollback are in `docs/blood-s6-cutover.md` (RFC, no code change) | — | — / ~16k glue | same approval + 24 h soak + no mismatches + bsqlite single-writer proof |

Aggregate: the target is ~45–55k net moved (66k gross today minus ~16k glue
collapse and retained TS oracles/tests); the permanent TS host stays ~3–5k
(supervisor + secret custodian + ledger steward).

### 5.1 S5 status — primary mode (shipped, flag-gated canary paper)

- **Flag**: `PRISM_BLOOD_ORCHESTRATOR=primary`. Unset/`off` = no child, no
  change; `shadow` = S1–S4 compare-only; `primary` = the Blood verdicts drive
  the tick. Rollback is one env flip back to `shadow`/unset (no code change).
- **Scope guard**: `primary` refuses to start and logs a warning when
  `paperTrading` is false, so a live process always stays on the TS path.
- **Applied decisions**: the S4a candidate-gate, S4b exit-ladder, S4c
  exit-ordering, S4d enter-quality, S4e enter-skip, S4f rebalance-lane, S4g
  launch-lane and S4h weighted-score assemblies, plus the S2 next-wake schedule
  plan and the S1/S3 tick round-trip. Each call is cross-checked against the TS
  oracle: a Blood error, timeout, protocol violation, child crash or mismatch
  logs a warning, increments the `fallbacks` counter and returns the TS
  verdict — never a hard stop.
- **Boundary unchanged**: TS keeps secrets, signing, tx submission, RPC/TLS,
  HTTPS feeds and the SQLite ledger writer; `tls.Disabled` stays mandatory and
  Blood keeps no write handles.
- **Telemetry**: `bloodOrchestrator` status exposes `mode`, `primaryDecisions`,
  `fallbacks` and `primaryByLabel` (per-label `decisions`/`mismatches`/`fallbacks`
  for the eight S4a–S4h assemblies plus `schedule`) beside the existing
  tick/mismatch/abort counters.

## 6. Risks, blockers and what would falsify the plan

1. **Crypto/TLS audit (`anomalyco/blood#12067`)** — blocks RPC auth/TLS, HTTPS
   feeds, signing and settlement; slices S1–S4 must keep them behind the TS
   boundary. This is the same permanent blocker recorded in `docs/blood-migration.md`.
2. **`bsqlite` single-writer proof** — S3+ is limited to read-only reader
   connections until crash/transaction/WAL/backup tests prove writer parity;
   the writer owns the ledger lock, migrations and backups.
   **S3 gap (recorded at ship time):** the shipped S3 slice covers the
   orchestrator's own ledger inputs only, not the 42 cycle DB read callsites.
   bsqlite's `Database.open` is the reader constructor (writes need
   `open_rw`/`open_writer`, which `orchestrator_ledger.blood` never calls) and
   the handle is closed after every read, but the connection-level
   `PRAGMA query_only` pin cannot be set through the bsqlite 0.0.29 query
   surface, so the "no write handle" property rests on the reader constructor
   plus the parity driver's proof that the ledger fixture is byte-identical
   before and after a run. Moving the remaining cycle reads (and the
   `cycle_health`/tracked-position parity that decides tick inputs) needs the
   single-writer proof and a per-read parity oracle.
   **G4 proof (recorded 2027-01-02):** `docs/bsqlite-writer-proof.md` —
   bsqlite 0.0.30 exposes a writer API (`open_rw`/`open_writer`, transactions,
   WAL, `export_bytes`) but writer admission refuses the real ledger schema
   with `Error.Unsupported` (expression indexes
   `idx_positions_closed_expr`/`idx_positions_pool_closed_expr` and the
   non-FTS5 sqlite-vec `vec_memory` virtual table). On a schema-compatible
   copy WAL, rollback, SIGKILL recovery, cross-engine lock serialization and
   backup/restore work. G4 stays closed; reader-only remains mandatory.
3. **`std.tasks` / clock maturity on `0.0.29`** — no current `native/blood/*.blood`
   uses `std.tasks` (only `std.time.wall_ns()` in `readonly_mcp.blood`), so
   structured concurrency, cancellation and deterministic clocks are unproven
   against Effect's fiber semantics; S1 deliberately avoids them (single serial
   loop driven by injected `nowMs`).
4. **Timing parity** — start-to-start pacing is load-bearing (the
   `program-lifecycle.ts` comment records sleep-then-cycle drifting cycles/day by
   −54%); the scheduler must emit `nextStartAtMs` from the observed start and the
   smoke gate must compare cycles/day and gate timing, not only decisions.
5. **State parity** — ~150 runtime fields and helper closures; the
   `SchedulerState` document must be versioned and diffed against observed TS
   state on every shadow tick before it becomes authoritative.
6. **Hot reload / shutdown** — SIGHUP at cycle boundary
   (`reloadConfigAtCycleBoundary`) and the drain deadline (`shutdown-stage`)
   need explicit messages (config snapshot, `shutdown` + deadline) rather than
   signals crossing the process boundary.
7. **Float boundary** — `clamp_thr`, `evolve_thr`, `effectiveEntrySwapCostPct`
   stay TS by the float rule.
8. **Policy conflict (`AGENTS.md`)** — the lane rule says Blood is a second
   lane, never a replacement, and TS stays the source of truth. The owner
   approved an S5 exception (2027-01-01) limited to the canary paper service:
   `PRISM_BLOOD_ORCHESTRATOR=primary` applies the orchestrated decision
   assemblies + scheduler plan behind the paper-only scope guard and the
   TS-oracle fallback; S6 (retiring TS cycle modules) still needs its own
   approval and the rest of the policy is unchanged. The S5 soak evidence and
   the S6 retirement plan (gates, per-module deletion list, rollback) are in
   `docs/blood-s6-cutover.md`.
9. **Underspec'd in this spike**: exact Blood reconstruction of Effect's
   `catchCause`/`ensuring`/interrupt semantics inside the decision pipelines is
   the largest unknown and is deferred to S4 behind the S1–S3 gates.

## 7. Recommendation

Start with **S1** (shadow scheduler, one kernel batch per refresh tick, default-off flag,
no DB/RPC/secrets) rather than a big-bang port. It is ~1.1–1.5k LOC, reuses the
0.0.29 DI entrypoint, `tls.Disabled`, the existing sidecar supervisor and the
`engine/replay` capture harness, and yields a measurable parity surface (tick
decisions, cadence, RSS) before any loop responsibility leaves TypeScript.
