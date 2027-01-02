# Blood S6 cutover — S5 soak evidence and TS cycle-module retirement plan (RFC, read-only)

Status: **RFC / read-only analysis. No code change, no config change, no service
restart.** S6 (retiring TypeScript cycle modules) is a separate policy change: per
`docs/blood-orchestration-design.md` (policy reconciliation + §6 risk 8) it needs its
own owner / Captain approval and is **not authorized** by the S5 canary-paper
exception. This file records what the S5 primary soak proves today, what it does
not yet prove, and the exact gates and per-module retirement list an S6 approval
would have to clear.

Evidence snapshot: **2027-01-01T15:07Z** on `prism-new`, read-only (`ssh`,
`/v1/capabilities`, `/v1/summary`, `prism audit-pnl --json` with a read-only ledger
connection, log scan). Soak window starts **2027-01-01T10:55:35Z**; the 24 h mark is
**2027-01-02T10:55:35Z**.

## 1. S5 primary soak evidence (4.2 h of the 24 h window)

Mode: `PRISM_BLOOD_ORCHESTRATOR=primary` via the canary drop-in
`40-blood-orchestrator-primary.conf` on `prism-canary-paper.service` (paperTrading
true, paper book, isolated config/data dirs). Unit start 2027-01-01T10:55:35Z, PID
1130860; `orchestrate` child PID 1130917 spawned 10:55:40.799Z; kernel worker PID
1130883. Build `0.31.3-canary.20270101T105126-a4a32e44` (main `a4a32e44`, S5).

| Counter (`/v1/capabilities` `bloodOrchestrator`) | Value at 15:07:13Z |
| --- | ---: |
| `mode` | `primary` |
| `ticks` | 553 |
| `primaryDecisions` | 1,326 |
| `mismatches` | 0 |
| `fallbacks` | 0 |
| `aborts` | 0 |
| `restarts` | 0 |
| `circuitOpen` | false |
| `rejectedPending` / `oracleUnavailable` | 0 / 0 |
| `p95TickMs` | 4.82 ms |
| `sidecarRssKb` (orchestrate child) | 6,548 kB (~6.4 MiB) |

| Supporting evidence | Value |
| --- | --- |
| Unit restarts (`NRestarts`) | 0 since 10:55:35Z |
| Kernel worker (`bloodKernel`) | 31 families, 10,531 calls, 0 mismatches, 0 fallbacks, 0 restarts, p95 2.15 ms, `lastMismatchFamily` null |
| Every family ran | yes — per-family `calls > 0`, `mismatches == 0`, `fallbacks == 0` for all 31 |
| Process RSS | orchestrate child 6,548 kB, kernel worker 5,296 kB, bun host 156,488 kB |
| Unit cgroup memory | current 135.2 MiB, peak 193.5 MiB, `MemoryMax` 300 MiB, `memory.events` high 0 / max 0 / oom 0 |
| Health (`/v1/summary`) | healthy=true, paperTrading=true, safetyPause=null, open 0, equity $9,740.73, realized −$259.27 |
| `audit-pnl` drift (canary ledger, read-only) | 56 closed / 56 ok / 0 drift / 0 unpriced / 0 quarantined; reported == adjusted == −$259.2704 == `/v1/summary` `realizedPnlUsd` |
| Closes inside the soak window | 2 classic paper closes: SOLC/SOL +$6.5996 at 13:00:51Z, Max/SOL −$20.6139 at 13:14:56Z |
| `[ERROR]` lines in the window | 0 |
| Orchestrator warnings in the window | 0 (one INFO `blood_orchestrator_spawn` line; no fallback / mismatch / circuit / refused lines) |
| Window `[WARN]` lines | 255, none from `BloodOrchestratorSupervisor` — 110 RPC rotation, 51 RPC degraded window, 63 safety-screening rejects, 17 batch-account 403s, 93 `429 Too Many Requests` retries, rest venue/gecko noise |

Reading: the primary path is live on the canary paper tick — 553 scheduler
round-trips and 1,326 applied primary Blood verdicts with zero mismatches, zero
fallbacks, zero aborts, zero child/unit restarts and a closed circuit, at 6.4 MiB
RSS against a 300 MiB unit cap, and the ledger still reconciles (reported ==
adjusted, 0 drift) with two real paper closes in the window. `primaryDecisions`
is the **aggregate** of every applied primary dispatch: the eight S4a–S4h assembly
verdicts plus each scheduler-plan round-trip (`resolveSchedule`). It is not a
per-assembly count (see §1.1).

### 1.1 What the evidence covers, and what is still missing

**Covers 4.19 h of the 24 h soak.** Missing:

1. **~19.8 h of the 24 h window** — the remaining soak until 2027-01-02T10:55:35Z.
   A zero-mismatch attestation over 24 h does not exist yet.
2. **Per-assembly decision mix.** `bloodOrchestrator.primaryDecisions` is a single
   aggregate — it counts every applied primary dispatch, the eight S4a–S4h
   assembly verdicts **and** each scheduler-plan round-trip (`resolveSchedule`) —
   and the status exposes no per-assembly (candidate-gate / exit-ladder /
   exit-ordering / enter-quality / enter-skip / rebalance-lane / launch-lane /
   weighted-score) counts. Proving every assembly was exercised under primary
   needs a per-label counter or a decision-mix read; today only that aggregate
   plus the kernel-level family map is available, and the aggregate cannot stand
   in for per-assembly proof. **Instrumented:** the follow-up build adds
   `bloodOrchestrator.primaryByLabel` — per-label `decisions`, `mismatches` and
   `fallbacks` for each of the eight assemblies plus `schedule` — so G3 can be
   attested per assembly once that build is deployed and the soak window restarts.
3. **Cadence parity over a full day.** `p95TickMs` is bounded (4.82 ms) and ticks
   advance, but cycles/day and start-to-start drift are not measured in this
   read-only pass.
4. **Soak with a longer market cycle** — the window so far saw 2 classic closes and
   a handful of venue closes; a 24 h window should carry more EXIT-lane decisions.
5. **`verify:blood` / `blood:probe` are not run from this pass** (read-only, device
   has no Blood toolchain); the parity suites must be run before any S6 deletion.

### 1.2 Non-Blood noise in the window (owned elsewhere)

The canary's fallback RPC leg logs `429 Too Many Requests` retries (93 in-window
retry lines, 110 endpoint-rotation warnings, 51 degraded-window warnings) and
`A maximum of 10 accounts is allowed` 403s (17 in-window) from the JSON-RPC batch
account read. That is a **batch-account chunking bug owned by a separate thread** —
it is recorded here only so the soak reader does not mistake it for Blood churn:
it produced 0 `[ERROR]` lines, 0 orchestrator warnings and no fallback. No code for
it belongs in this plan.

## 2. Remaining cycle read surface (design doc §6 risk 2, the S3 gap)

The shipped S3 slice moves only the orchestrator's own ledger inputs (active /
pending-close / closed counts, closed realized USD micro-total, schema version,
`cycle_health` heartbeat) through a read-only `bsqlite` reader.

Still TypeScript in `engine/cycle/` (design doc §1.2 inventory):

| Read class | Call sites | Distinct API |
| --- | ---: | ---: |
| `db.get*` / `getMetadata*` / `getSnapshot*` | 42 | 23 |
| `adapter.*` chain reads (wallet, pool state, bins, balances, quotes, fees) | 95 | 40 |
| writes (`db.save*` / `set*` / `delete*` / `mark*`, counters) | 74 | 22 — **stay TS** |
| HTTPS feeds (datapi, gecko, dexscreener, venue market services) | 6 services — **stay TS** |
| alerts / companion | 15 — **stay TS** |

So S6 does **not** mean "Blood reads the ledger". The 42 reads move only after the
`bsqlite` single-writer proof and a per-read parity oracle; the 74 writes, the 95
chain reads, the 6 HTTPS feed services and the 15 alert calls stay behind the TS
supervisor (`tls.Disabled` stays mandatory, keys/signing/settlement/RPC/TLS and the
SQLite writer stay TS).

## 3. S6 retirement gates

Every gate is checkable from the canary counters, the ledger or the CI gates; no
gate is a judgement call.

**G1 — Soak duration.** 24 h continuous at `PRISM_BLOOD_ORCHESTRATOR=primary` on
`prism-canary-paper.service` (the window in progress starts 2027-01-01T10:55:35Z,
mark 2027-01-02T10:55:35Z), with `NRestarts == 0` on the unit and `restarts == 0` on
both the orchestrator and the kernel worker for the whole window. Any restart resets
the window. **The qualifying window starts only after the build that exposes the
per-assembly counters is deployed** (G3): adding counters needs a new build and a
service restart, so the 2027-01-01T10:55:35Z window cannot itself satisfy G3 and the
24 h clock restarts with that deploy.

**G2 — Zero-mismatch window.** Over the full 24 h: `bloodOrchestrator.mismatches == 0`,
`fallbacks == 0`, `aborts == 0`, `rejectedPending == 0`, `oracleUnavailable == 0`,
`circuitOpen` never true; and every family slated for deletion shows
`calls > 0`, `mismatches == 0`, `fallbacks == 0` in `bloodKernel.families`.

**G3 — The primary path demonstrably ran.** `primaryDecisions > 0`, **every one of
the eight assemblies exercised at least once under primary — proven by a
per-assembly counter or an equivalent decision-mix read, never by the aggregate
`primaryDecisions` alone** (`bloodOrchestrator.primaryByLabel` reports each of
the eight assembly labels plus `schedule`, with per-label mismatch/fallback
counts), at least one EXIT decision and one close produced under primary,
and cadence parity measured (`cycles/day` within tolerance, boundary `p95TickMs`
bounded, no start-to-start drift).

**G4 — `bsqlite` single-writer proof.** Crash / transaction / WAL / backup tests
prove writer parity; the ledger fixture is byte-identical before and after a
Blood-driven run; Blood never opens a write handle (reader constructor only,
handle closed per read); TS remains the sole writer and migration owner. Required
before **any** of the 42 cycle reads moves. Proof and verdict: [`docs/bsqlite-writer-proof.md`](bsqlite-writer-proof.md)
— bsqlite 0.0.30 exposes a writer API but `open_rw` refuses the real ledger
schema (`Error.Unsupported`: the two `positions` expression indexes and the
non-FTS5 `vec_memory` virtual table), so G4 stays closed and Blood stays
reader-only.

**G5 — Crypto/TLS audit (`anomalyco/blood#12067`).** Required only if a retired
module would touch RPC auth/TLS, HTTPS feeds, signing or settlement. It does not in
this S6 scope — any such module stays TS. G5 is therefore a **non-goal boundary**,
not a blocker for the S4a–S4h / glue retirements.

**G6 — Policy.** Owner / Captain approval recorded in
`docs/blood-orchestration-design.md`, and the `AGENTS.md` source-of-truth rule
amended for exactly the retired module list (S5's canary-paper exception currently
covers only `PRISM_BLOOD_ORCHESTRATOR=primary`; it does not authorize deletions).

**G7 — Pre-merge verification.** Each check named because none of them runs the
others. The weekly/diagnostic `.github/workflows/blood-parity.yml` job remains
non-blocking (every step is `continue-on-error`), but the required CI `lint` job now
owns the merge-blocking pinned Blood check/test, fixture-parity and wire-contract
steps:

- **Parity:** a successful, **non-skipped** parity step result — the required CI
  `lint` job step "TS <-> Blood parity over the fixture tables" concluded
  `success`, or a local `BLOOD_PARITY_REQUIRED=1 bun run verify:blood` run that did
  not print `SKIP` (without a Blood toolchain the script prints `SKIP` and exits
  0). `verify:blood` checks fixture freshness and compares Blood output against the
  registered fixtures; it does **not** run negative controls, so a recorded
  negative-control result is required separately — make the new leg wrong and show
  the gate fails.
- **Blood law tests:** `blood check .` and `blood test .` in `native/blood` must
  succeed in the required CI `lint` job step "Blood kernels check, test and build".
  `blood lint .` remains advisory until its pre-existing advice findings are
  cleaned; it is not a merge gate.
- **Proofs:** `bun run verify:lean` **and** `bun run verify:tla` (or
  `bun run verify`) — `verify:blood` and `check:pr` do not run them.
- **Probe:** `bun run blood:probe --json` OK for every kernel family affected — the
  probe covers the kernel families only (55 names in `engine/blood-kernel-probe.ts`);
  the eight S4 assembly names are **not** probed, so the assembly gate is the soak
  counters (G3) plus the fixture parity, and an assembly probe is an open item
  (§7 item 2).
- **Repo gates:** `bun run check:pr`, `bun run docs:audit`, `bun run format:check`
  green; a changeset; a record-and-replay cycle capture diffed TS vs Blood
  byte-identical.

## 4. What would be deleted, per module

Approximate sizes from `origin/main` at `ffd681926`; counts are gross LOC and the
retained TS oracle + tests are excluded from the deletion.

| Module / surface | Today | S6 action | Retained |
| --- | --- | --- | --- |
| `engine/cycle/market-gate-kernel-batch.ts` (NDJSON batch dispatch) | TS builds the market-gate batch request and dispatches it through the kernel worker; the orchestrator only receives a captured compare copy (`captureBloodOrchestratorShadowBatch`) and returns nothing to the ranking caller in `engine/cycle/scan-universe.ts` | **not in this S6 slice** — the orchestrator is compare-only for this batch and is not started when the flag is unset; an authoritative orchestrator replacement for the ranking callers (including the flag-unset mode) must land and be verified first | kernel-worker dispatch stays until then |
| `engine/blood-*-kernels.ts` host glue (60 files, ~20.0k LOC; 10 of them inside `engine/cycle/`, 2,074 LOC) | one NDJSON round-trip per family | delete the NDJSON glue path **only where every caller has a named, verified replacement** (the family has a TypeScript twin and the orchestrator/worker path serves it); keep the dispatch for Blood-primary families with no TypeScript twin — e.g. `engine/blood-epoch-kernels.ts` (`epoch`) dispatches through `runBloodKernelBatchPrimary` with no TS twin and returns no-signal values when the kernel is unavailable, so its callers (`engine/epoch-regression.ts`, `engine/deploy-epochs.ts`) have no other path | pure TS oracle per family where one exists + `bench/blood-*` parity tests |
| `engine/cycle/blood-orchestrator-shadow.ts` (1,763 LOC) | shadow + primary glue, fallback wrappers | shrink to the host boundary (spawn, protocol, telemetry) **only if the flag-only rollback is kept wired and tested** — today `shadow`/off return the TS verdict supplied by that same path, so removing the fallback wiring removes the flag rollback; otherwise the module stays and the rollback is a revert (§5) | supervisor, protocol schemas, telemetry |
| `engine/cycle/live-entry-gates.ts` / `live-enter-quality-gates.ts` gate-ordering precedence | TS precedence body + Blood override at the 3 call sites | delete the duplicated precedence constants/ordering once Blood owns the verdict | TS oracle (`engine/blood-enter-quality.ts`, `-enter-skip`, `-candidate-gates`, `-weighted-score`) |
| `engine/cycle/live-exit-evaluation.ts` exit-ladder/ordering precedence | TS ladder body + Blood override | same: delete the duplicated ordering body | TS oracle (`engine/blood-exit-ladder.ts`, `-exit-ordering`) |
| `engine/cycle/live-rebalance-evaluation.ts` / `live-exit-launch.ts` branch precedence | TS branch body + Blood override | same | TS oracle (`engine/blood-rebalance-lane.ts`, `-launch-lane`) |
| `engine/cycle/program-lifecycle.ts` scheduler pacing (429 LOC) | TS pacing + Blood schedule plan | **not in this S6 slice** — the loop still runs TS; Blood's plan is advisory until a later slice | TS loop + `engine/blood-orchestrator-scheduler.ts` oracle |
| `engine/cycle/live-program-types.ts` / `live-program-model.ts` runtime state (~1,221 LOC) | TS runtime state | not in this S6 slice | TS |
| Everything that is IO on the boundary — config resolution (`engine/config-service.ts`), ledger reads/writes, chain reads, HTTPS feeds, alerts, telemetry, proposal lifecycle, audit rows | TS | out of scope, permanently TS for the write/secret classes | TS |
| settlement lane (signing, tx submit, settlement attribution) | TS | permanently TS (G5) | TS |

## 5. Rollback

- **Flag rollback (minutes, no code change) — valid only while the TS-oracle
  fallback wiring is still in the tree:** set `PRISM_BLOOD_ORCHESTRATOR=shadow`
  (or unset) in `40-blood-orchestrator-primary.conf` (canary only), then
  `systemctl --user daemon-reload` and restart the service. Today the `shadow`/off
  modes return the verdict supplied by the TS path itself
  (`engine/cycle/blood-orchestrator-shadow.ts` primary/shadow branches), so the
  flip works only while that wiring exists. An S6 deletion that removes the TS
  precedence body **must first preserve and test the flag-only path** (a shadow/off
  run that still computes the TS verdict) or it forfeits the flag rollback.
- **Module rollback (S6):** the TS oracle and its `bench/blood-*.test.ts` fixtures stay
  in the tree, but retaining the oracle does not reconnect it. Where S6 removed the
  TS precedence body, the rollback is `git revert` of the S6 commit — one squash
  revert restores the TS precedence body without touching data — **followed by
  rebuild, deploy and restart** (`bun run build` to regenerate the bundle the
  canary runs, redeploy `dist`, `systemctl --user daemon-reload` + restart): a
  revert of the source alone leaves the running canary executing the S6 bundle. The
  PR body must say so. Where S6 preserved the flag-only path, the flip above remains
  the first rollback.
- **Ledger safety:** TS is the only ledger writer at every step, so no rollback path
  needs a data repair.

## 6. Preconditions for deleting any TS cycle module (explicit list)

A TS cycle module may be deleted **only** when all of the following are true:

1. **The 24 h soak is complete** (G1) with zero mismatches, zero fallbacks, zero
   aborts, zero restarts and a circuit that never opened (G2).
2. **Every family and every assembly the module implements has run under the soak
   and matched** (G2 + G3) — per-family counters, per-assembly counts from a
   per-assembly counter or decision-mix read (the aggregate `primaryDecisions`
   never satisfies this), a replay capture diff, and `bun run blood:probe --json`
   OK for every kernel family concerned.
3. **The module has no residual responsibility on the TS side** — it is a
   duplicate of a Blood verdict, not the host boundary. Anything that touches
   keys, signing, RPC/TLS, HTTPS feeds, alerts or the SQLite writer stays (G5).
4. **The read surface is proven** (G4) if and only if the module's deletion depends
   on Blood reading the ledger.
5. **Owner / Captain approval is recorded** (G6) and `AGENTS.md` is amended for
   the exact deletion list.
6. **The PR is verified — all of G7** (§3 G7, every bullet: non-skipped parity
   step or local `BLOOD_PARITY_REQUIRED=1` run plus a recorded negative control,
   `blood check .` / `blood test .` / `blood lint .` from their own CI step result,
   `bun run verify:lean` + `bun run verify:tla` (or `bun run verify`),
   `bun run blood:probe --json`, `bun run check:pr`, `bun run docs:audit`,
   `bun run format:check`, the record-and-replay diff). The change is a
   changeset-bearing PR and the rollback path (with its rebuild/deploy/restart
   steps) is in the PR body.

Until all six hold, **nothing in `engine/cycle/` is deleted** — the S5 exception
keeps TS as the fallback and the cross-check.

## 7. Open items for the S6 approval decision

1. Per-assembly decision counters (G3): **shipped** — the `bloodOrchestrator`
   status exposes `primaryByLabel` with `decisions`, `mismatches` and `fallbacks`
   for each of the eight assembly labels plus `schedule` (aggregates unchanged).
   The aggregate `primaryDecisions` (which also counts schedule plans) plus the
   kernel family map cannot attest that each assembly ran, so no aggregate
   fallback is offered. Deploying the instrumented build needs a restart of the
   canary, and G1 resets the window on a restart — so the qualifying 24 h window
   starts after that instrumented build is deployed, not at the
   2027-01-01T10:55:35Z start.
2. Assembly probe coverage: `bun run blood:probe` accepts only the kernel families
   in `engine/blood-kernel-probe.ts`; the eight S4 assembly names are rejected as
   unknown, so an assembly probe (or a named check that covers them) is needed
   before the G7 probe line applies to those retirements.
3. Per-read parity oracle + `bsqlite` writer proof (G4) for the 42 cycle reads.
4. Owner sign-off on the `AGENTS.md` amendment (G6).
5. Flag-only rollback proof: an S6 deletion that removes a TS precedence body must
   ship a test proving `PRISM_BLOOD_ORCHESTRATOR=shadow`/unset still yields the TS
   verdict, or the rollback is the revert and the PR body must say so.
6. Answer the "who owns the settlement lane after S6" boundary question — it stays
   TS by the crypto/TLS gate either way.
