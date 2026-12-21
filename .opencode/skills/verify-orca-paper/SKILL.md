---
name: verify-orca-paper
description: Check the paper-only Orca Whirlpool simulation lane invariants (paper-only gate, one-open-per-pool/max-open/no same-cycle re-entry, signed-realized virtual cash, realized close-cost identity, exit precedence, admission floors, fee/close-cost kernels) against TLA+ fixed/buggy configs, Lean laws/parity vectors, and the lane tests. Use when touching engine/orca-paper-service.ts, refreshOrcaPaperLane/paper-lane helpers in engine/cycle/scan-universe.ts, engine/orca-paper-refresh-loop.ts, orca_paper_positions migration/db methods, native/tla/OrcaPaper*, native/lean orca_* kernels/Laws, or bench/lean-parity.test.ts.
---

# Verify Orca paper lane

## The promise

The opt-in paper-only Orca Whirlpool simulation lane:

- runs only when `ORCA_PAPER_ENABLED=true` AND `PAPER_TRADING=true` (never
  in live mode), and writes only the isolated `orca_paper_positions` table;
- keeps at most `ORCA_PAPER_MAX_OPEN_POSITIONS` open simulated positions,
  at most one per pool, with no same-cycle re-entry into a just-closed pool;
- sizes entries from virtual cash = `max(0, portfolioUsd + Σ signed realized
  PnL − Σ open deposited)` — realized losses are never clamped to 0, and
  non-finite config values fail closed;
- books realized PnL as `value + fees − deposited − paperCloseCostsUsd`
  (signed, never floored to a fabricated gain), with exit precedence
  stop-loss → take-profit → timebox; a missing/unpriced observation still
  timebox-closes at the stored mark/fees;
- accrues fees only in range with share/concentration caps and a 2× refresh
  elapsed cap, and admits only healthy Orca Whirlpool pools (venue, positive
  tick-derived price/tick spacing, known tick + both decimals, usable fee
  tier, positive active liquidity, no Orca warning/blocked flag, positive
  volume, TVL/APR/age floors);
- skips the refresh on a paper-book read failure instead of resetting
  cash/caps to an empty book; duplicate observations are deduped; row-write
  failures are logged and excluded from the reported changes.

## The harm if it breaks

This is paper-only and isolated from live/Meteora capital, but it is the
evidence base for deciding whether Orca is worth a live venue. Wrong cash
or realized accounting fabricates a profitable research book; a gate bypass
would simulate live behavior; a lost cap/duplicate-pool/timebox bug can lock
virtual slots forever or silently reopen entries; dropping close costs
overstates returns and poisons promotion decisions.

## Where the property lives

- `engine/venues/clmm-paper-kernel.ts` — shared pure CLMM simulation + book
  kernel (also used by the Raydium lane): `evaluateClmmPaperLane`,
  `advanceOpenPositionBook`, `computePaperEntryCapacity`,
  `openPaperCandidates`, `updateOpenPosition`, `evaluateClmmPaperExit`,
  `computeClmmPaperFeeAccrual`, `computeClmmFeeShare`,
  `normalizeClmmPaperObservation`, `priceBandAround`,
  `alignedTickRangeForPriceBand`, `summarizeClmmPaperBook`.
- `engine/orca-paper-service.ts` — Orca-specific admission/tick-bound/row
  mapping facade over the kernel:
  `evaluateOrcaPaperLane`, `evaluateOrcaPaperExit`,
  `computeOrcaPaperFeeAccrual`, `computeOrcaWhirlpoolFeeShare`,
  `computeOrcaWhirlpoolLpValueUsd`, `isOrcaPaperCandidate`,
  `orcaPaperConfigFrom`, `summarizeOrcaPaperBook` (pure math re-exported from
  the kernel).
- `engine/cycle/scan-universe.ts` — `refreshOrcaPaperLane` /
  `scheduleOrcaPaperRefresh` and helpers (`resolveOrcaPaperObservations`,
  `persistOrcaPaperRows`, `logOrcaPaperChanges`): background
  fire-and-forget scheduling off the scan scheduler, gate/throttle,
  read-failure skip, close-before-entry persistence ordering, write result
  filtering. `engine/orca-paper-refresh-loop.ts` +
  `engine/cycle/program-lifecycle.ts` fork a lifecycle-owned loop at the
  configured Orca cadence independently of the Meteora scan interval (both
  paper gates, single-flight guard, shutdown interrupt).
- `engine/db.ts` migration v44 + `engine/db/paper.ts` +
  `engine/db-service.ts`: `orca_paper_positions` table, partial unique
  open-per-pool index, `saveOrcaPaperPosition`
  (`ON CONFLICT(position_id) DO UPDATE`), `getOrcaPaperPositions`,
  `readOrcaPaperBookReadOnly`.
- `engine/config/sections/launch-venues.ts` + `engine/config/fields.ts` —
  `ORCA_PAPER_*` flags/defaults/ranges (`orcaPaperConfigFrom` mirrors them
  for the pure lane).
- `cli/orca-paper.ts` — read-only report (`prism orca-paper`) plus `reset`
  subcommand (generation-bumped book clear, DLMM-Pro pattern).
- Formal:
  - `native/tla/OrcaPaper.tla` — invariants `PaperOnlyGate`,
    `OneOpenPerPool`, `OpenCountWithinCap`, `NoSameCycleReentry`,
    `AvailableCashMatchesSignedBook`, `RealizedMatchesIdentity`,
    `ExitPrecedenceRespected`, `EntryCashGuardRespected`, `TypeInvariant`.
  - `native/tla/OrcaPaperFixed.cfg`, `OrcaPaperGateOff.cfg`,
    `OrcaPaperDisabled.cfg` (must pass); `OrcaPaperBuggy.cfg`
    (clamp losses → `AvailableCashMatchesSignedBook`),
    `OrcaPaperOmitCostsBuggy.cfg` (`RealizedMatchesIdentity`),
    `OrcaPaperGateBuggy.cfg` (`PaperOnlyGate`) (must fail exactly one).
  - `scripts/tla-verify.sh` registers all six with `run_must_pass` /
    `run_must_fail`.
  - `native/lean/PrismFormal/Kernels.lean` — `orca_paper_runs`,
    `orca_candidate_admitted`, `orca_exit_reason`, `orca_sl_hit`,
    `orca_exit_c`, `orca_close_costs_c`, `orca_realized_gain_c`,
    `orca_realized_loss_c`; laws in `native/lean/PrismFormal/Laws.lean`
    (54 `orca_*` theorems); CLI dispatch in `native/lean/Main.lean`.
  - `bench/lean-parity.test.ts` — 3 TS↔Lean parity test blocks (gate, admission, exit vectors) over the real
    `engine/orca-paper-service.ts` / `paperCloseCostsUsd` functions.

## Run the check

```bash
bun run verify:tla && bun run verify:lean && bun run test -- bench/orca-paper-service.test.ts bench/orca-paper-e2e.test.ts bench/orca-paper-cli.test.ts bench/orca-paper-refresh-loop.test.ts bench/lean-parity.test.ts
```

Pass:

- every `OrcaPaper*` line in `verify:tla` reports `ok`; every negative
  control violates exactly its named invariant (`AvailableCashMatchesSignedBook`,
  `RealizedMatchesIdentity`, `PaperOnlyGate`);
- `verify:lean` builds and `native/lean/.lake/build/bin/prism-kernels main`
  prints `300`;
- `bench/lean-parity.test.ts` passes with 0 skipped (Orca blocks included) (build Lean first
  or set `LEAN_PARITY_REQUIRED=1` to fail closed on a missing binary);
- the three Orca paper test files pass (pure math/decision/fuzz, program/DB
  isolation including failed-close capacity skip, missing-observation timebox
  and row-write failure fail-open, spawned CLI report) and
  `bench/orca-paper-refresh-loop.test.ts` covers the lifecycle-owned cadence
  loop and its both-gates fork rule.

Read every TLA+ result with everystate's native diagnostics (zero Java):
`node_modules/.bin/everystate -json -config native/tla/OrcaPaperFixed.cfg native/tla/OrcaPaper.tla`
prints the result/counterexample as one JSON object, and
`-dump projected:VAR <out>` writes the reachable state graph projected on a
variable (for example `openPools`, `realizedUsd`, `cash`) as JSON.

## If it fails

1. **Read the failing invariant or test name.**
   - `PaperOnlyGate` → the paper-only gate in `scheduleOrcaPaperRefresh` or TLA
     `GateOpen`/buggy config drifted; live `PAPER_TRADING=false` must run no
     transitions.
   - `OpenCountWithinCap` / `NoSameCycleReentry` → entry capacity/slot/
     closed-pool exclusion drifted. `OneOpenPerPool` is structural in the TLA
     model (`OpenCount <= 2` with one Boolean slot per pool) and cannot detect
     duplicates: check the v44 partial unique index / upsert contract and
     duplicate-position tests in `bench/orca-paper-e2e.test.ts` directly.
   - `AvailableCashMatchesSignedBook` / `EntryCashGuardRespected` → signed
     realized sum or virtual cash formula drifted (loss clamping!).
   - `RealizedMatchesIdentity` / `orca_realized_*` parity → close-cost
     identity or `paperCloseCostsUsd` composition drifted.
   - `OrcaPaperBuggy`/`OmitCostsBuggy`/`GateBuggy` passing (exit 0) → the
     negative control stopped detecting its defect; fix the model/config before
     trusting a green run.
   - TS test failures for stale-observation timebox, read-failure skip,
     duplicate dedupe, non-finite config, or range bounds → restore the
     fail-closed behavior in `engine/orca-paper-service.ts` /
     `engine/cycle/scan-universe.ts`; do not weaken the regression tests.
2. **Confirm against the real code, not only the model.** Open the cited TS
   functions and check the model/model-scope still describes them. If the
   behavior intentionally changed, update `OrcaPaper.tla` + fixed/buggy
   configs (or Lean kernels/laws/parity + `bench/lean-parity.test.ts`) together
   with the code and state the new promise here.
3. **Real bug = restore the guard/identity.** Never weaken a TLA invariant,
   delete a negative control, or lower a Lean law to get green.

## Prove the check still works

The negative controls run on every `verify:tla`; a scratch break of the real
code should be caught by the companion tests:

- remove the `paperTrading !== true` guard in `scheduleOrcaPaperRefresh` or
  the TLA gate → gate test / `PaperOnlyGate` fails;
- drop either paper gate from `forkOrcaPaperRefreshLoop` → refresh-loop
  test fails;
- clamp realized losses with `Math.max(0, realizedPnlUsd)` in
  `computePaperEntryCapacity` → signed-loss test fails (`OrcaPaperBuggy`
  models this class);
- remove `− closeCostsUsd` from `evaluateOrcaPaperExit` → realized identity
  tests/parity fail;
- gate the exit check behind a present observation → stale timebox test fails;
- catch the `getOrcaPaperPositions` failure to `[]` → read-failure skip E2E
  fails (fresh opens on reset cash/cap);
- remove observation dedupe or finite config guards → dedupe/non-finite tests
  fail.

Revert scratch breaks and re-run the command above.

## Scope and limits

- **Modeled (TLA+)**: bounded small universe (2 pools, `MaxOpenPositions=1`,
  2 cycles), paper-only gate, book/slot/cash/realized/exit-precedence
  invariants; mark/fee accrual abstracted to finite choices and constant
  close cost; observation fetching, stale-observation timebox, admission
  floors, fee-share math, multi-slot books, and persistence are out of the
  TLA model (covered by TS tests). **Structural limitation:** each modeled
  pool is a single Boolean slot and `OneOpenPerPool` is checked as
  `OpenCount <= 2`; it cannot detect duplicate positions or persistence/
  unique-index/upsert drift. Direct duplicate-position and persistence checks
  live in `bench/orca-paper-e2e.test.ts` (DB round-trip + partial unique
  index rejection), not in the TLA model.
- **Modeled (Lean)**: gate, admission predicate, exit precedence/threshold
  cents kernels, close-cost composition cents kernel, realized gain/loss
  cents kernels; 54 laws; parity vectors. Close-cost kernel floors each term
  in Nat while TS sums floats (parity exact on exact-division vectors, ±cents
  off), and exit thresholds use precision-aware inclusive comparisons in TS
  that match the exact cross-multiplied kernel (boundary tested).
- **Not kernelized**: float sqrt LP mark, fee-share/concentration/accrual
  math, and stale-observation/read-failure/duplicate/dedupe/config validation
  paths — covered by `bench/orca-paper-service.test.ts` /
  `bench/orca-paper-e2e.test.ts` / `bench/orca-paper-cli.test.ts`.
- **Not covered**: live Orca execution (deliberately out of scope — this
  lane is paper-only), persistence crash-atomicity beyond the read-skip/write-
  log handling, and multi-position-per-pool (one open per pool today).

## Coverage record

| Covered files                                                                                               | Covered symbols                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `engine/orca-paper-service.ts` + `engine/venues/clmm-paper-kernel.ts`                                    | `evaluateOrcaPaperLane`, `advanceOpenPositionBook`, `computePaperEntryCapacity`, `openPaperCandidates`, `updateOpenPosition`, `evaluateOrcaPaperExit`, `computeOrcaPaperFeeAccrual`, `computeOrcaWhirlpoolFeeShare`, `computeOrcaWhirlpoolLpValueUsd`, `isOrcaPaperCandidate`, `orcaPaperConfigFrom`, `summarizeOrcaPaperBook`, shared kernel geometry/mark/fee/book helpers |
| `engine/cycle/scan-universe.ts`                                                                             | `refreshOrcaPaperLane`, `scheduleOrcaPaperRefresh`, `resolveOrcaPaperObservations`, `persistOrcaPaperRows`, `logOrcaPaperChanges`                                                                                                                                                                |
| `engine/orca-paper-refresh-loop.ts`, `engine/cycle/program-lifecycle.ts`                                     | `runOrcaPaperRefreshLoop`, `forkOrcaPaperRefreshLoop`, `interruptOrcaPaperRefreshLoop`, lifecycle fork at the configured cadence                                                                                                                                                                     |
| `engine/db.ts`, `engine/db/paper.ts`, `engine/db-service.ts`                                                 | migration v44 `orca_paper_positions` + partial unique index; `saveOrcaPaperPosition`, `getOrcaPaperPositions`, `readOrcaPaperBookReadOnly`                                                                                                                                                       |
| `engine/config/sections/launch-venues.ts`, `engine/config/fields.ts`                                         | `ORCA_PAPER_*` loaders/defaults/bounds                                                                                                                                                                                                                                                                    |
| `native/tla/OrcaPaper.tla` + configs                                                                     | 9 invariants, 3 pass + 3 negative-control configs                                                                                                                                                                                                                                                            |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `native/lean/Main.lean`, `bench/lean-parity.test.ts`   | `orca_*` kernels, 54 laws, 3 parity blocks                                                                                                                                                                                                                                                              |
| `bench/orca-paper-service.test.ts`, `bench/orca-paper-e2e.test.ts`, `bench/orca-paper-cli.test.ts`, `bench/orca-paper-refresh-loop.test.ts` | real-code companion tests (math/exit boundaries/quote scaling, program/DB isolation, capacity skip, timebox, row-write failure fail-open, CLI formatting, lifecycle cadence loop)                                                                                                                             |

Last confirmed in sync at commit: `17ccad8` (base `d8c3168` + the
row-write-failure companion test). Re-ran `verify:tla`, `verify:lean`, the
Orca paper + refresh-loop tests, and `bench/lean-parity.test.ts`, then re-read
the cited code/TLA/Lean sources: fixed stale `engine/program.ts` paths and
the `computeOrcaWhirlpoolFeeShare`/`computeOrcaWhirlpoolLpValueUsd` symbol
names. Move that marker forward only after re-running the check and reading
the cited code/TLA/Lean sources to confirm the models still describe them.
