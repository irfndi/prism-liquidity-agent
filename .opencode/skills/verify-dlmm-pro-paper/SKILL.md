---
name: verify-dlmm-pro-paper
description: Check the paper-only Meteora DLMM Pro lane invariants (paper-only gate, fail-closed activation/circuit-breaker access, scheduled-fee horizon averaging and decay-floor bounds, reset-generation coordination with in-flight refreshes, close-failure entry suppression) against TLA+ fixed/buggy configs, Lean laws/parity vectors, and the real DLMM Pro tests. Use when touching engine/dlmm-pro-paper-service.ts, engine/dlmm-pro-market-service.ts, engine/venues/dlmm-pro-readonly.ts, engine/cycle/scan-universe.ts DLMM Pro refresh, engine/db/paper.ts DLMM Pro helpers, cli/venue.ts, cli/dlmm-pro-paper.ts, native/tla/DlmmProPaper*, native/lean dlmm_pro_* kernels/Laws, or bench/lean-parity.test.ts.
---

# Verify DLMM Pro paper lane

## The promise

- The lane runs only when `DLMM_PRO_PAPER_ENABLED=true` AND `PAPER_TRADING=true`;
  it writes only `dlmm_pro_paper_positions` and a reset-generation metadata key.
- Access is fail-closed: inactive, unknown activation, pre-activation, unknown
  or tripped circuit breaker, disabled actions, or ineligible access blocks
  ENTER; scheduled metrics evaluate at the current `nowMs` on decaying curves.
- The scheduled-fee horizon average stays within `[floor, ceiling]`, is
  non-increasing across longer horizons, and settles at the floor forever
  once the decay floor is reached; extreme exponential decay never hangs.
- A failed close persistence skips new entries (capacity released by that close
  is never spent by the same refresh).
- `prism dlmm-pro-paper reset` atomically deletes rows and bumps the persisted
  generation; a refresh that started before the reset aborts its writes
  inside the DB transaction and never resurrects deleted rows.
- `prism venue inspect` honors the canonical `DLMM_PRO_API_URL`.

## The harm if it breaks

The lane is paper-only and isolated from live capital, but it is the evidence
base for deciding whether Meteora DLMM Pro is worth a live venue. A stale
decaying-fee read fabricates fee APR; an access-gate bypass simulates entries
into unactivated/circuit-broken pools; a reset race resurrects deleted paper
positions; a failed close spending capacity corrupts the virtual book; an
infinite exponential floor loop hangs the process; an out-of-range activation
timestamp crashes triage.

## Where the property lives

- `engine/dlmm-pro-paper-service.ts` — paper admission over the shared CLMM
  paper kernel; evaluates scheduled fees at `nowMs` (not cached `observedAt`).
- `engine/venues/dlmm-pro-readonly.ts` — `expectedAverageFeePctFromNow`
  (pre-activation fails closed), `feePctAtTime`, `validSchedule` (exercises the
  closed-form average), activation/circuit-breaker access gate, timestamp
  validation, and `DLMM_PRO_API_URL` base URL.
- `engine/pool-kind.ts` — `exponentialKFloor` safe-integer guards and
  `normalizeExponentialSchedule` rejection of precision-collapsed decay.
- `engine/cycle/scan-universe.ts` — `refreshDlmmProPaperLane` captures the
  reset generation before awaiting observations; conditional persistence and
  close-failure entry suppression live in helpers. `engine/cycle/program-lifecycle.ts`
  forks the shared lifecycle-owned refresh loop (`engine/orca-paper-refresh-loop.ts`)
  at the configured DLMM Pro cadence.
- `engine/dlmm-pro-market-service.ts` — read-only paced/cached/breaker-gated
  observations consumed by the paper lane (`getPool` / `getTopPools`).
- `engine/db/paper.ts` — `resetDlmmProPaperBook` atomic transaction and
  `saveDlmmProPaperPositionIfResetGeneration` conditional transaction.
- `engine/db.ts` — migration v49 (`dlmm_pro_paper_positions`) is the LAST
  migration, after v48, so an interrupted upgrade cannot skip v45–v48.
- `cli/venue.ts` + `engine/venue-inspect.ts` — config-loaded `dlmmProApiUrl`.
- `engine/venue-triage.ts` — invalid timestamp guard and `feePctNow` vs
  expected-average cliff warning.
- Formal:
  - `native/tla/DlmmProPaper.tla` with `DlmmProPaperFixed.cfg` (must pass) and
    negative controls `DlmmProPaperAccessBuggy.cfg` (`NoUnsafeEntry`),
    `DlmmProPaperCloseFailBuggy.cfg` (`FailedCloseBlocksEntry`),
    `DlmmProPaperResetRaceBuggy.cfg` (`NoStaleResurrection`), registered in
    `scripts/tla-verify.sh`.
  - `native/lean/PrismFormal/Kernels.lean` — `dlmm_pro_paper_runs`,
    `dlmm_pro_activation_ready`, `dlmm_pro_breaker_clear`,
    `dlmm_pro_access_open`, `dlmm_pro_candidate_admitted`,
    `dlmm_pro_period_fee`, `dlmm_pro_sum_fee`, `dlmm_pro_avg_fee`.
  - `native/lean/PrismFormal/Laws.lean` — `dlmm_pro_*` laws (activation
    boundary, breaker/access rejection, fee floor/ceiling bounds, period
    antitone + floor stability, average bounds + horizon monotonicity).
  - `native/lean/Main.lean` dispatch + `bench/lean-parity.test.ts` parity block.

## Run the check

```bash
bun run verify:tla && bun run verify:lean && \
  bun run test -- bench/pool-kind.test.ts bench/dlmm-pro-readonly.test.ts \
    bench/dlmm-pro-paper-service.test.ts bench/dlmm-pro-paper-e2e.test.ts \
    bench/venue-inspect.test.ts bench/migration-chain.test.ts \
    bench/orca-paper-refresh-loop.test.ts bench/lean-parity.test.ts
```

Pass: every `DlmmProPaper*` line reports `ok`; Lean builds with no `sorry`;
`prism-kernels main` prints `300`; all eight test files pass with 0 skipped.

## Failure map

- `NoUnsafeEntry` → fixed access gate or `dlmm_pro_access_open` drifted;
  pre-activation/unknown/breaker states must never enter.
- `FailedCloseBlocksEntry` → refresh persistence no longer skips entries when
  `closedSaved.failed > 0`.
- `NoStaleResurrection` → generation capture/conditional write drifted;
  check `saveDlmmProPaperPositionIfResetGeneration` transaction.
- Lean `dscheduled`/`davg` law failure → fee formula/floor index or `nowMs`
  projection drifted from `engine/pool-kind.ts` / `dlmm-pro-readonly.ts`.
- `bench/lean-parity.test.ts` mismatch → TS kernel boundary changed without
  updating the Lean port/Main dispatch.

## Scratch-break proof

Temporarily flip `IgnoreAccess = TRUE`, `CloseFailBug = TRUE`, or
`ResetRaceBug = TRUE` in `DlmmProPaperFixed.cfg` (or bypass the generation
check in `saveDlmmProPaperPositionIfResetGeneration`) and confirm the
corresponding invariant fails; restore before commit.

## Scope limits

The TLA+ model abstracts the shared CLMM paper mark/accrual/exit math (covered
by the Raydium/Orca paper configs) and models one paper pool/row and one reset
race; Lean quantizes fees to hundredths of a percent and models the linear
schedule average (exponential schedules are covered by JS regression tests).

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/dlmm-pro-paper-service.ts`, `engine/venues/dlmm-pro-readonly.ts`, `engine/pool-kind.ts`, `engine/dlmm-pro-market-service.ts` | `evaluateDlmmProPaperLane`, `dlmmProPaperConfigFrom`, `summarizeDlmmProPaperBook`, `isDlmmProPaperCandidate` (private), `hasOpenAccessState`, `expectedAverageFeePctFromNow`, `feePctAtTime`, `validSchedule`, `expectedAverageFeePct`, `feePctAt`, `exponentialKFloor`/`normalizeExponentialSchedule`, `DlmmProMarketLive` |
| `engine/cycle/scan-universe.ts`, `engine/cycle/program-lifecycle.ts`, `engine/orca-paper-refresh-loop.ts` | `refreshDlmmProPaperLane`, `scheduleDlmmProPaperRefresh`, `resolveDlmmProPaperObservations`, `persistDlmmProPaperRows`, `logDlmmProPaperChanges`, reset-generation capture, close-failure entry suppression, lifecycle cadence loop |
| `engine/db.ts`, `engine/db/paper.ts`, `engine/db-service.ts` | migration v49 `dlmm_pro_paper_positions` (last migration) + partial unique index, `resetDlmmProPaperBook`, `saveDlmmProPaperPositionIfResetGeneration`, `getDlmmProPaperResetGeneration`, `getDlmmProPaperPositions`, `readDlmmProPaperBookReadOnly` |
| `engine/config/sections/launch-venues.ts`, `engine/config/fields.ts`, `cli/venue.ts`, `cli/dlmm-pro-paper.ts`, `engine/venue-inspect.ts`, `engine/venue-triage.ts` | `DLMM_PRO_*` loaders/defaults/bounds, `dlmmProApiUrl` forwarding, `prism dlmm-pro-paper status/list/history/reset`, activation timestamp guard, `feePctNow` vs expected-average cliff warning |
| `native/tla/DlmmProPaper.tla` + 4 configs, `scripts/tla-verify.sh` | `NoUnsafeEntry`, `FailedCloseBlocksEntry`, `NoStaleResurrection`; fixed + 3 negative controls |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `native/lean/Main.lean`, `bench/lean-parity.test.ts` | `dlmm_pro_*` kernels/laws, dispatch, parity block |
| `bench/pool-kind.test.ts`, `bench/dlmm-pro-readonly.test.ts`, `bench/dlmm-pro-paper-service.test.ts`, `bench/dlmm-pro-paper-e2e.test.ts`, `bench/venue-inspect.test.ts`, `bench/migration-chain.test.ts`, `bench/orca-paper-refresh-loop.test.ts` | real-code companion tests (fee bounds/guards, access fail-closed, activation timestamps/cliff warning, reset race, close-failure entry suppression, CLI report, migration chain, shared loop gates) |

## Last confirmed in sync

2026-12-20 — re-scanned at base `d8c3168`: PR #537 review fixes retained
(migration v49 last, exponentialKFloor guards, reset-generation DB
coordination, config URL forwarding, nowMs fee evaluation, activation
timestamp validation, feePctNow cliff warning, pre-activation horizon
fail-closed, DlmmProPaper TLA+ + Lean/parity coverage). Re-ran `verify:tla`,
`verify:lean`, and the eight test files above; added the coverage record and
shared lifecycle-loop coverage note.
