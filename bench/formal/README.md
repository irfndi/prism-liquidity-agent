# Formal models (tla-ts) for pure decision code

These `[name].tla.ts` models import the real engine functions and model-check
the rules stated in `docs/money-float-audit.md`, `AGENTS.md`, and the matching
`bench/*.test.ts` files. They use the [tla-ts](https://tla-ts.com/llms.txt)
method (`npx tla <file>.tla.ts`), which transpiles the model to TLA+ and model
checks it with a TypeScript port of TLC (no JVM).

## Run

Install the skill once (per the tla-ts instructions):

```sh
npx skills add aidenybai/tla-ts --skill tla -y
```

Then run any model (or all of them):

```sh
npx tla bench/formal/capital-exit-guards.tla.ts -noTE
npx tla "bench/formal/*.tla.ts" -noTE
```

`-noTE` disables the trace-explorer spec on a failing run. A pass prints
`Model checking completed. No error has been found.` and the distinct state
count; a failure prints `Error: Invariant <name> is violated.` plus the call
trace.

## Models

| Model                        | Code under test                                                                                                | Rule checked                                                                                                                                                                                                                                                                                 | Bounds (literals in the file)                                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `capital-exit-guards.tla.ts` | `engine/capital-exit-guards.ts` (`stopLossBreached`, `trailingDrawdownBreached`)                               | Stop-loss fires iff `deposited > 0` and `(deposited − current)/deposited > stopLossPct` (strict). Trailing drawdown fires iff `highest > 0` and `(highest − current)/highest > trailingStopPct` (strict); an absent peak falls back to the deposit and a non-positive peak reads drawdown 0. | deposits $0–$2 in 1¢ steps; current $0–$1.50; thresholds 0/15%/50%/100%; peak present/absent                           |
| `bin-utilization.tla.ts`     | `engine/bin-utilization.ts` (`binUtilizationThresholdBps`, `binUtilizationBelowBps`, `binUtilizationAboveBps`) | A bps-grid threshold quantizes to itself; for `totalBins > 0` the below/above compares equal the exact rational `active/total ? bps/10000` (strict, so equality fires neither); `totalBins <= 0` is unknown and never fires.                                                                 | counts 0–3, 30, 100; thresholds 0/0.30/0.40/0.50/1.00                                                                  |
| `volume-auth-floor.tla.ts`   | `engine/volume-auth-floor.ts` (`volumeAuthFloorMilli`, `volumeAuthMeetsFloor`, `volumeAuthBelowFloor`)         | The floor is the smallest integer milli score `m` with `m/1000 >= threshold` (`threshold ≤ 0` → 0; `threshold > 1` / NaN → 1001); ENTER meets iff `score >= floor`, below is its strict complement.                                                                                          | thresholds `m/1000` for m ∈ {0,1,300,650,700,849,850,900,999,1000} plus −0.1, 1+2ε, NaN; scores at the same boundaries |
| `cooldown-low-yield.tla.ts`  | `engine/cooldown.ts` (`computeCooldownForExit` low-yield branch)                                               | Duration is clamped to `[minMs, staticMs]`; density at/above the high band gives the floor, at/below the low band the static duration; inside the band it is `staticMs − floor((d − low)·(staticMs − minMs)/(high − low))`; monotone non-increasing in density.                              | static 3600/7200 ms, floor 900/1800 ms, bands 1000–2000 → 5000–10000 ppm, density 0–12000 ppm                          |
| `scan-set-rebuild.tla.ts`    | `engine/scan-set.ts` (`buildActiveScanSet`)                                                                    | Held pools lead the scan set in held order and are never dropped; every approved pool is present; nothing outside held ∪ approved enters; no duplicates; a pending remainder leads the positionless tail.                                                                                    | pool sets over 2 pools (`p1`, `p2`), all held/approved/pending presence combinations                                   |
| `scan-set-pending.tla.ts`    | `engine/scan-set.ts` (`nextPendingTail`)                                                                       | Empty when `budgetSkipped === 0`; otherwise exactly the scan-order pools that are neither held nor evaluated, in scan order, without duplicates.                                                                                                                                             | scan/held/evaluated presence over 2 pools, budgetSkipped true/false                                                    |
| `scan-set-budget.tla.ts`     | `engine/scan-set.ts` (`shouldSkipNewPoolForCycleBudget`)                                                       | Held pools never skipped; a zero budget never skips; otherwise skip iff `now − started >= budgetMs`.                                                                                                                                                                                         | budget 0/100/500, started 0/100/200, now 0/50/100/300, held true/false                                                 |

## What a pass means (and does not)

- A pass covers the model's stated bounds and literal value grid, not the
  whole numeric domain. Values outside those literals are unchecked.
- tla-ts lists only integer literals in action parameter types, so thresholds
  and USD amounts are passed as integer cents / basis points / milli and
  divided inside the action. The rule invariants use exact integer/rational
  arithmetic, so they check the decision itself, not the float rendering.
- The models check safety rules only; liveness and timing (wall-clock) are
  not modeled.
- `fee-il-exact.ts`, `exit-impact.ts`, the F4 settlement guard, the F1/F5/F10
  kernels, the epoch-regression comparator, and the rest of the codebase are
  NOT modeled here.
- tla-ts 0.0.24 raised `TlaError: A state refers to an object of another kind
  than it holds there` when two independent actions were combined in a single
  file whose state held arrays from imported functions. The scan-set
  scheduler checks are therefore split into three focused files; each action
  file is a genuine check of the real function, not a weakened property.

## Mutation check

Every invariant was verified non-vacuous by flipping the rule in a scratch
copy and confirming `Error: Invariant <name> is violated.` (stop-loss `>` →
`>=`, bin below `<` → `<=`, volume-auth `>=` → `>`, cooldown floor form, held
ordering, pending remainder when not skipped, held-never-skipped).
