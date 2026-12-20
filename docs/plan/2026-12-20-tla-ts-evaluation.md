# TLA-ts evaluation — complementary checker for TLA+ specs and pure TS kernels

Status: research note (no adoption now)
Date: 2026-12-20
Base: `d8c3168`
Tool: `tla` npm package `0.0.23` (https://www.tla-ts.com, https://github.com/aidenybai/tla-ts)
Follow-up issue: #570

## What TLA-ts is

TLA-ts (npm `tla`, MIT, Node 26; created 2026-10-26) is two things in one CLI/library:

1. **A TypeScript-to-TLA+ transpiler.** A `.ts` / `.tla.ts` model file is parsed
   with the TypeScript compiler and compiled to a TLA+ module (`ProgramCode` +
   JS semantic runtime modules), then model checked. Top-level `let`s are state,
   exported functions that mutate state are actions, exported no-argument
   boolean functions are invariants, and JSDoc tags express `@always`,
   `@eventually`, `@fair`, `@view`, `@symmetric`, `@constraint`, `@refines`,
   etc. Action parameter types are enumerated over finite bounded domains
   (`number` = -3..3, `string` = `"" | "a" | "b"`, booleans, literals, tuples,
   arrays up to length 3).
2. **A TypeScript port of TLC/SANY/TLAPM.** `tla Spec.tla` model checks
   existing TLA+ specs with sibling `.cfg` files and TLC options/output/exit
   codes; `tla tlapm Module.tla` proves modules (SMT/Zenon/Isabelle/PTL ports).
   It aims for TLC compatibility (270 documented intentional deviations) and is
   an early research preview: 0.x, frequent releases, partial TypeScript
   coverage, explicit "a passing run is bounded" limits.

It is **not** a replacement for Lean or fast-check, and it is not a
proof assistant for arbitrary production TypeScript: async functions are
modelled as one atomic step, unsupported types/modules cause skipped exports or
load errors, and only values inside the declared finite bounds are explored.

## Experiments (synthetic, isolated in `/tmp/opencode/tla-ts-spike`)

### 1. Cross-check existing `native/tla` specs

Ran `tla -config <cfg> <spec>` on copies of `native/tla` (no repo files touched):

- All **36 fixed/win configs outside Cooldown** passed (exit 0), with distinct
  state counts matching Everystate on every compared config (26 measured,
  e.g. `LedgerFixed` 20,481; `LedgerSettlementFixed` 51,793; `PolicyFixed`
  127,776; `SettlementFixed` 160,875; `ProposalsFixed` 153,474;
  `DlmmProPaperFixed` 233).
- All **63 buggy configs outside Cooldown** failed with exit 12 and exactly the
  expected invariant name (same as `scripts/tla-verify.sh`).
- **Cooldown blocked by a TLA-ts config-parser bug:** `CONSTANT TrailingThreshold = -150`
  makes `tla` exit 151 (`It was expecting = or <-` at EOF) because negative
  cfg constants are not parsed; `0 - 150`/`(-150)` also fail. A local copy
  encoding the constant as positive (`trailingSum + TrailingThreshold < 0`)
  passed fixed Cooldown with 28,506 distinct states — identical to
  Everystate's 28,506.
- Speed: Node startup dominates small models. Everystate (native binary) was
  faster on most (e.g. `StaleReadFixed` 0.065s vs 0.24s; `SettlementFixed` 0.23s
  vs 0.55s), while TLA-ts was faster on one large model (`ProposalsFixed` 1.96s
  vs 8.58s). Both are seconds-scale for our specs.

### 2. Direct model checking of real engine TypeScript

Models imported production modules by absolute path in `/tmp`:

- `engine/cooldown.ts`: state model calling real `computeCooldownForExit` /
  `nextOorExitCount`; 193 generated / 53 distinct states, invariants for OOR
  escalation, low-yield preservation, density band values/monotonicity pass
  (~0.6s).
- `engine/stale-position-read.ts`: model over the real
  `StalePositionReadTracker` class (Map/Set fields); 776 generated / 169
  distinct states, ~1.5s; invariants for forced-only-stale, threshold floor,
  warn-once, boot grace pass.
- Importable and smoke-checked: `engine/pnl.ts` (including its `fee-capture.ts`
  / `types.ts` type-only edges), `engine/entry-sizing.ts` (the `effect`
  package import compiles/loads fine), `engine/fee-capture.ts`,
  `engine/sol-equity.ts`, `engine/pool-pnl-kill-switch.ts`.
- Blocked by host modules today: `engine/copy-signal-v2.ts` and
  `engine/config-pack.ts` fail at load on `node:crypto`; `engine/jupiter-v2-route.ts`
  pulls crypto via its schema/Solana import chain; `engine/risk-service.ts`
  fails through `services.ts` → `db-config.ts` → `bun:sqlite`.

### 3. Bug found via TLA-ts model (`computeSlotAwareEntrySizeUsd`)

A TLA-ts model calling the real `engine/entry-sizing.ts` showed non-finite caps
were treated as unbounded instead of fail-closed:

Before the fix (direct Bun repro):

- `poolTvlUsd: NaN` with a $20 allocation cap returned `20` (TVL cap ignored)
- `tvlCapUsd: NaN` returned `20`
- `maxPoolAllocationUsd: NaN` returned `50` (allocation cap ignored)
- `tvlCapUsd: -Infinity` returned `20`

`finiteNonNegativeOrInfinity` mapped every non-finite value except
`+Infinity` to `+Infinity`. Fixed to map NaN/`-Infinity` to `0` (absent and
`+Infinity` remain unbounded), with directed tests in
`bench/slot-aware-sizing.test.ts` and a patch changeset.

## Fit and recommendation

- **Not now as a dependency or CI gate.** TLA-ts is a weeks-old 0.x research
  preview with a 58 MB npm package, Node 26 requirement, and explicit bounded /
  partial-TS limits. Everystate already gives us zero-Java TLA+ checking with
  exact negative-control gates; Lean covers proof kernels; fast-check/Tear cover
  randomized/model-based TS tests. Adding TLA-ts to `verify` now would add a
  large dependency and a second checker whose own bugs/limitations are still
  being discovered (e.g. negative cfg constants).
- **Valuable later as a complementary differential checker.** When we want an
  independent TLC-compatible oracle on Node, TLA-ts matches our specs' state
  counts/invariants on all non-Cooldown configs tested and could be run
  optionally (not as a required gate) once the negative-constant cfg parser bug
  is fixed/upstreamed.
- **Most valuable future direction: direct TS kernel models.** TLA-ts can check
  leaf pure modules directly against invariants without hand-maintaining a
  parallel TLA+ spec (`@refines` can also target a `.tla` contract). To use it
  on high-risk gates we would need (a) node:crypto support upstream for
  copy-signal/config-pack and Jupiter V2 verify, and (b) extract the pure
  `evaluateRisk` / gate decision kernel out of `risk-service.ts` /
  `evaluate-pool.ts` into a leaf module with no `services.ts`/`bun:sqlite`
  imports. Track as follow-up; do not replace Everystate/Lean/fast-check.

## Repro pointers

- Existing spec check: `npx tla -config StaleReadFixed.cfg StaleRead.tla` (in a
  temp copy of `native/tla`).
- Negative cfg parser repro: any spec + `CONSTANT X = -1`.
- Bug repro (before fix): call `computeSlotAwareEntrySizeUsd` with
  `poolTvlUsd: NaN` / `tvlCapUsd: NaN` / `maxPoolAllocationUsd: NaN`.
- Spike files live outside the repo in `/tmp/opencode/tla-ts-spike` (models
  `cooldown.tla.ts`, `stale.tla.ts`, `sizing-probe2.tla.ts`); no tla-ts
  dependency or lockfile change was added to the repo.
