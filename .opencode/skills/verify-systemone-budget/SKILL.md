---
name: verify-systemone-budget
description: Check System One spend admission (atomic check+reserve under the daily cap, durable reservation before transport, local-refusal rollback only) against SystemOneBudget.tla and the systemone gate/service suites. Use when touching engine/systemone-gate.ts budget functions, tryConsumeCallBudget/releaseSystemOneBudgetReservation in engine/systemone-service.ts, or SYSTEMONE budget config.
---

# Verify System One budget

## The promise

System One (Clef-2) is shadow/soft-only, but its spend is real money, so
admission is exact:

- Check-then-reserve is **one synchronous block**: `tryConsumeCallBudget`
  checks the projected spend (`spend + estimatedCost <= cap`) and records
  the reservation (`recordSystemOneSpend`) atomically — spend never
  exceeds the cap, even under concurrent consults/batches.
- A durable reservation is written **before** transport (hydrated from
  persisted records via `hydrateSystemOneBudgetFromRecords`).
- Only a proven **local** refusal (request never reached the provider —
  `SystemOneLocalRefusalError` / pre-dispatch abort) releases the
  reservation (`releaseSystemOneBudgetReservation`). A provider-attempted
  call stays charged, including timeouts and 429s.
- Missing credentials/disabled config spend nothing; the gate breaker and
  verdict cache are separate mechanisms and never refund budget.

## The harm if it breaks

A split check/reserve lets two concurrent consults both pass the cap
check and overspend the daily budget — the exact defect
`SystemOneBudgetBuggy` models (spend reaches 2× cap). The opposite break
(releasing on provider timeouts/429s) leaks spend invisibly: the meter
says under-cap while the provider bills over it, and on a metered
Workers AI account that is a direct cost surprise. Because System One
never drives ENTER/EXIT, the failure is silent in trading terms — only
the budget invariant notices.

## Where the property lives

- `engine/systemone-gate.ts`: `checkSystemOneCallBudget`,
  `recordSystemOneSpend`, `releaseSystemOneBudgetReservation`,
  `hydrateSystemOneBudgetFromRecords`, `systemOneGateStats`; breaker
  (`recordSystemOneFailure`/`isSystemOneBreakerOpen`) and verdict cache
  are adjacent, not budget.
- `engine/systemone-service.ts`: `tryConsumeCallBudget` (the atomic
  check+reserve), called from `consultSystemOneJudgments` and
  `consultSystemOneBatch`; local-refusal release sites in both paths.
- Formal: `native/tla/SystemOneBudget.tla` — invariants
  `BudgetCapRespected` (`spend <= Cap`),
  `LocalRefusalReleasesOwnReservation`, `TypeInvariant`;
  `SystemOneBudgetFixed.cfg` (pass), `SystemOneBudgetBuggy.cfg`
  (`SplitCheckAndReserve` → `BudgetCapRespected`); registered in
  `scripts/tla-verify.sh`. No Lean kernel for this lane.
- Tests: `bench/systemone-gate.test.ts`, `bench/systemone-service.test.ts`,
  `bench/systemone-multiprovider-batch.test.ts` (budget paths).

## Run the check

```bash
bun run test -- bench/systemone-gate.test.ts bench/systemone-service.test.ts bench/systemone-multiprovider-batch.test.ts && bun run verify:tla
```

Pass: the suites pass (atomic admission under concurrency, cap refusal,
local-refusal release, provider-failure stays charged, hydration), and
`SystemOneBudgetFixed` reports `ok` while `SystemOneBudgetBuggy`
violates exactly `BudgetCapRespected`.

## If it fails

1. **Read the invariant.** `BudgetCapRespected` → check and reserve are
   no longer atomic in `tryConsumeCallBudget`, or a caller path reserves
   without checking (batch chunking is the usual suspect).
   `LocalRefusalReleasesOwnReservation` → a release site fires on a
   provider-attempted call, or releases more than its own reservation.
2. **Confirm against the code.** Trace every `releaseSystemOneBudgetReservation`
   call site back to its catch: only local refusals (never written to the
   wire) may release.
3. **Real break = restore atomicity.** Never weaken the invariant or
   delete the buggy control. A cap-semantics change (per-model caps,
   window rollovers) updates the TLA constants/actions and this skill
   together.

## Prove the check still works

The negative control runs on every `verify:tla`. Scratch breaks the
suites must catch (revert after): split `checkSystemOneCallBudget` and
`recordSystemOneSpend` across an `await` in `tryConsumeCallBudget`;
release the reservation on a provider 429/timeout; skip hydration so a
restart resets spend to zero.

## Scope and limits

- **Modeled (TLA+)**: atomic admit vs split admit, local-refusal
  rollback, provider-attempted completion, with `Cap = Cost = 1` —
  the smallest overspend witness. Multi-unit costs and batch chunking
  are argued by the same atomicity, not enumerated.
- **Not modeled**: USD cost estimation accuracy, daily-window rollover
  timing, breaker pacing (`systemone-gate` 429 escalation), and verdict
  cache TTL — covered by TS tests where they are safety-relevant at all.
- **No Lean kernel** exists for the budget gate; the TLA contract is the
  formal claim.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/systemone-gate.ts` | `checkSystemOneCallBudget`, `recordSystemOneSpend`, `releaseSystemOneBudgetReservation`, `hydrateSystemOneBudgetFromRecords` |
| `engine/systemone-service.ts` | `tryConsumeCallBudget`, release sites in `consultSystemOneJudgments` / `consultSystemOneBatch` |
| `native/tla/SystemOneBudget.tla` + configs, `scripts/tla-verify.sh` | `BudgetCapRespected`, fixed pass + split-check buggy control |
| `bench/systemone-gate.test.ts`, `bench/systemone-service.test.ts`, `bench/systemone-multiprovider-batch.test.ts` | real-code companion tests |

Last confirmed in sync at commit: `66e6640`. Move that marker forward
only after re-running the check and reading every release call site.
