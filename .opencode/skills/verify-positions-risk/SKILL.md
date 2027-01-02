---
name: verify-positions-risk
description: Check the multi-pool × multi-position risk state machine (per-pool and global position caps, aggregate per-pool exposure headroom, EXIT always approved under hostile gates, ENTER-only gates never block REBALANCE, cooldown blocks ENTER only, no same-cycle re-entry) with native everystate TLA+ fixed/buggy configs and complementary risk-gate tests. Use when touching engine/risk-service.ts evaluateRisk/evaluatePerPoolAllocation, engine/cycle/live-entry-gates.ts or live-pool-signals.ts ENTER/EXIT/REBALANCE/cooldown branches, native/tla/PositionsRisk*, or the risk-gate Lean kernels/parity.
---

# Verify positions & risk state machine

## The promise

Across multiple pools and multiple positions per pool:

- ENTER is gated by the hostile gate state (rolling PnL halt / drawdown /
  confidence), `MAX_POSITIONS_PER_POOL`, `MAX_OPEN_POSITIONS`, aggregate
  per-pool exposure headroom (`Σ currentValue + newDeposit <= cap`), the pool
  cooldown, and the same-cycle re-entry ban;
- EXIT is **always approved** while a position exists, under every hostile
  gate state (capital protection is first in `evaluateRisk`);
- ENTER-only gates (halt/hostile, caps, cooldown, re-entry) **never block
  REBALANCE**;
- the separate lifetime rebalance cap (`MAX_REBALANCES_PER_POSITION`, default
  0 = off) is a REBALANCE-ONLY gate (gate 1a): it may reject a REBALANCE whose
  recorded `position_events` REBALANCE count reached an armed cap, and it
  never touches EXIT, ENTER or HOLD;
- a cooldown blocks ENTER only and never EXIT;
- a pool that exited in a cycle cannot re-enter in the same cycle.

If this breaks, the agent blocks loss-cutting exits, over-deploys capital past
the per-pool/global caps, re-enters a just-exited pool (churn bleed), or blocks
position reshaping during a halt.

## Where the property lives

- `native/tla/PositionsRisk.tla` — the temporal model: actions
  `AttemptEnter(p, deposit)`, `AttemptExit(p, withdrawal)`,
  `AttemptRebalance(p)`, `Tick`, `SetHostile`; invariants `TypeInvariant`,
  `PoolCountWithinCap`, `TotalOpenWithinCap`, `PoolExposureWithinCap`,
  `ExitAlwaysAllowed`, `EnterOnlyGatesNeverBlockRebalance`,
  `CooldownBlocksEnter`, `NoSameCycleReentry`.
- Configs under `native/tla/`:
  - `PositionsRiskFixed.cfg` (must pass);
  - negative controls (must fail exactly one invariant):
    `PositionsRiskPoolCapBuggy.cfg` (`PoolCountWithinCap`),
    `PositionsRiskTotalCapBuggy.cfg` (`TotalOpenWithinCap`),
    `PositionsRiskExposureBuggy.cfg` (`PoolExposureWithinCap`),
    `PositionsRiskExitGateBuggy.cfg` (`ExitAlwaysAllowed`),
    `PositionsRiskRebalanceGateBuggy.cfg`
    (`EnterOnlyGatesNeverBlockRebalance`),
    `PositionsRiskCooldownBuggy.cfg` (`CooldownBlocksEnter`),
    `PositionsRiskReentryBuggy.cfg` (`NoSameCycleReentry`).
- `scripts/tla-verify.sh` registers the model and all eight configs; its
  registry check fails if any `.cfg` in `native/tla/` is unregistered.
- Engine source the model mirrors (read alongside any change):
  `engine/risk-service.ts` — `evaluateRisk` (EXIT branch first),
  `checkRollingPnlHaltGate`, `checkPerPoolPositionCapGate`,
  `checkDrawdownGate`, `checkPositionSizeGate`, `checkRebalanceCountCapGate`,
  `evaluatePerPoolAllocation`;
  `engine/cycle/live-entry-gates.ts` — `checkEnterCooldownGate`,
  `checkEnterPoolEligibility` (same-cycle exit/re-entry and per-pool cap
  guards); `engine/cycle/live-evaluate-pool.ts` — `poolExitFired` per-cycle
  flag; `engine/cycle/live-pool-signals.ts` — `resolveExitCooldown`.
- Complementary Lean kernels + parity (pure subsets):
  `native/lean/PrismFormal/Kernels.lean` — `alloc_approved_c`,
  `alloc_adjusted_c`, `size_gate_c`, `halt_blocks_enter`,
  `pool_count_blocks_enter`, `lane_cap_allows`, `enter_gate`, `mark_exit_fires`;
  laws in `Laws.lean`; differential parity in `bench/lean-parity.test.ts`.
- Blood leg (three-way parity, W8/W9): `native/blood/policy_guard_kernels.blood` —
  `lane_cap_allows` (vs `laneCapAllows` in `engine/strategy-service.ts`; 138
  lane-cap rows in `native/blood/fixtures/policy-guard-cases.json` via
  `scripts/blood/parity-policy-guards.ts`); `native/blood/ops_market_guard_kernels.blood`
  — `halt_blocks_enter` and `pool_count_blocks_enter` (vs `evaluateRisk`
  gates 2a/3a; 8 + 160 rows in `native/blood/fixtures/ops-market-guard-cases.json`
  via `scripts/blood/parity-ops-market-guards.ts`); Lean `lane_cap_*` /
  `halt_*` / `pool_count_*` laws replayed in `native/blood/kernel_tests.blood`.
- Lifetime rebalance cap (gate 1a) formal twins: Lean
  `rebalance_count_cap_blocked` + `rebalance_count_cap_*` laws (EXIT/ENTER/HOLD
  never blocked, cap-0 default off, enforcement, monotonicity) and the Blood
  `rebalance-count-cap` family (`native/blood/rebalance_count_cap_kernels.blood`,
  85 fixture rows, `scripts/blood/parity-rebalance-count-cap.ts`); the real-code
  companion matrix is `bench/rebalance-count-cap.test.ts` (EXIT approved with a
  hostile blocked verdict, cap-0 inert, unreadable ledger fail-open).
- Real-code property test: `bench/risk-exit-precedence.test.ts`
  (`verify-exit-precedence` skill).

## Tool and why

TLA+ checked by the native **everystate** model checker (single Rust binary
from the lockfile-pinned devDependency; **zero Java**, no TLC/JDK/mutable jar).
TLC-style state exploration is the cheapest tool for event-ordering properties
(interleaved ENTER/EXIT/REBALANCE/Tick/hostile), while the pure gate arrows
are proved in Lean and checked by differential parity tests.

## Run the check

```bash
bun run verify:tla
```

Pass:

- `PositionsRiskFixed` reports `ok: … holds`;
- each of the seven negative controls exits 12 and violates **exactly** its
  named invariant;
- all other TLA+ models still pass and the script reports the complete `.cfg`
  registry (`115 configs executed, 0 Java` at the time of writing).

Diagnose a counterexample without Java using everystate's native output:

```bash
node_modules/.bin/everystate -json -config native/tla/PositionsRiskFixed.cfg native/tla/PositionsRisk.tla
node_modules/.bin/everystate -json -config native/tla/PositionsRiskFixed.cfg native/tla/PositionsRisk.tla -dump projected:poolCount /tmp/positions-risk-poolcount
```

`-json` prints the verdict/counterexample as one JSON object; `-dump
projected:VAR FILE` writes the reachable state graph merged on `VAR` as JSON.
Read every TLA+ result with this native everystate output (no Java tooling).

## If it fails

1. **Read the failing invariant or test name.**
   - `PoolCountWithinCap` → `checkPerPoolPositionCapGate` /
     `evaluatePerPoolAllocation` per-pool count cap drifted, or the TLA
     `IgnorePoolCap` path was taken; restore the cap check.
   - `TotalOpenWithinCap` → `MAX_OPEN_POSITIONS` guard in allocation drifted,
     or the TLA `IgnoreTotalCap` path was taken.
   - `PoolExposureWithinCap` → aggregate per-pool exposure headroom formula
     (`portfolioValueUsd × maxPerPoolAllocationPct − existingPoolExposureUsd`
     across all positions of the pool, floored at 0) drifted, or gate 6 stopped
     clamping/rejecting.
   - `ExitAlwaysAllowed` → a gate moved above the `decision.action === "EXIT"`
     return in `evaluateRisk`, or a new gate blocks EXIT. Restore precedence.
   - `EnterOnlyGatesNeverBlockRebalance` → halt/cooldown/caps/same-cycle guards
     leaked onto REBALANCE. Only the separate stop-loss gate and the separate
     lifetime rebalance cap (gate 1a) may reject a REBALANCE.
   - `CooldownBlocksEnter` → cooldown active check allowed ENTER
     (`checkEnterCooldownGate` / `Date.now() < cooldownUntil`).
   - `NoSameCycleReentry` → an EXIT in the cycle no longer suppresses the same
     pool's ENTER (the per-cycle exit-and-reenter guard).
   - A buggy config passing (exit 0) → the model stopped detecting its defect;
     fix the model/config before trusting green.
2. **Confirm against real code**, not only the model. Open the cited TS
   functions and check `PositionsRisk.tla` still describes them. If behavior
   intentionally changed, update model + fixed/buggy configs + script
   registrations together with the code and state the new promise here.
3. **Real bug = restore the guard/ordering.** Never weaken an invariant, delete
   a negative control, or lower a Lean law to get green.

## Prove the check still works

The negative controls run on every `verify:tla`. To exercise the real-code
companion check on a scratch edit:

1. Move `checkConfidenceGate` above the EXIT branch in `evaluateRisk` →
   `bench/risk-exit-precedence.test.ts` fails; the `PositionsRiskExitGateBuggy`
   model class shows the same defect.
2. Remove the same-cycle exclusion or cooldown guard in
   `engine/cycle/live-entry-gates.ts` → the corresponding engine test fails
   and the TLA negative control still demonstrates the invariant is
   detectable.
3. Move `checkRebalanceCountCapGate` above the gate-1 EXIT return or widen it
   past `action === "REBALANCE"` → `bench/rebalance-count-cap.test.ts` (EXIT
   approved with a hostile blocked verdict) fails, and the Lean
   `rebalance_count_cap_exit_never_blocked` law still pins the contract.
4. Revert the scratch edit and re-run the command above.

A check you have never seen fail proves nothing.

## Scope and limits

- **Modeled (TLA+)**: 2 pools, bounded `MaxPerPool=2`, `MaxOpen=3`,
  `ExposureCap=1000`, deposit set {100, 600}, bounded clock (2 cycles),
  hostile gate toggle, cooldown arms on EXIT (`cycle + CooldownLen`),
  aggregate exposure per pool, ghost flags for REJECT/REBALANCE/cooldown/
  re-entry violations. EXIT/REBALANCE attempts require an open position.
- **Modeled (Lean, pure)**: allocation headroom/approval, gate 6 size verdict,
  halt/pool-count ENTER-only predicates, the REBALANCE-only lifetime rebalance
  cap (`rebalance_count_cap_blocked`; exit sovereignty, default off,
  enforcement, monotonicity), measured-metric gates (`enter_gate`,
  `mark_exit_fires`), with `bench/lean-parity.test.ts` differential vectors.
- **Not modeled**: the lifetime rebalance cap's REBALANCE rejection (a
  REBALANCE-only gate, not an ENTER-only gate; its EXIT sovereignty is proved
  in the Lean laws + `bench/rebalance-count-cap.test.ts`), actual on-chain
  execution/slippage, fee/IL/volume/auth
  arithmetic (covered by engine tests and other Lean kernels), the separate
  stop-loss gate's REBALANCE rejection (intentional), drawdown numeric math,
  multi-wallet/portfolio composition, persistence of `pool_cooldowns`,
  cooldown-ledger read failure (modeled in `Cooldown.tla` /
  `verify-cooldown-breaker`), stale-read add blocking, and the allocation
  gate's clamp-to-headroom adjustment (the model rejects an oversized deposit
  instead of modeling the clamp to remaining headroom).
- **Not covered**: execution failures after approval, reconcile adoption of
  external positions, and the full decision tree (covered by
  `bench/multi-position.test.ts`, `bench/risk-exit-precedence.test.ts`,
  `bench/lean-parity.test.ts`).

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `native/tla/PositionsRisk.tla` | `AttemptEnter`, `AttemptExit`, `AttemptRebalance`, `Tick`, `SetHostile`; invariants `PoolCountWithinCap`, `TotalOpenWithinCap`, `PoolExposureWithinCap`, `ExitAlwaysAllowed`, `EnterOnlyGatesNeverBlockRebalance`, `CooldownBlocksEnter`, `NoSameCycleReentry`, `TypeInvariant` |
| `native/tla/PositionsRisk*.cfg` | fixed + seven negative-control constant sets (incl. `PositionsRiskTotalCapBuggy.cfg`) |
| `scripts/tla-verify.sh` | registration, `run_must_pass`/`run_must_fail`, `.cfg` registry completeness check |
| `engine/risk-service.ts` | reviewed target: `evaluateRisk` (EXIT gate 1), `checkRebalanceCountCapGate` (gate 1a, REBALANCE-only), `checkRollingPnlHaltGate`, `checkPerPoolPositionCapGate`, `checkDrawdownGate`, `checkPositionSizeGate`, `evaluatePerPoolAllocation` |
| `engine/cycle/live-entry-gates.ts`, `engine/cycle/live-evaluate-pool.ts`, `engine/cycle/live-pool-signals.ts` | reviewed target: `checkEnterCooldownGate`, `checkEnterPoolEligibility` same-cycle/per-pool guards, `poolExitFired`, `resolveExitCooldown` |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `bench/lean-parity.test.ts` | `alloc_approved_c`, `alloc_adjusted_c`, `size_gate_c`, `halt_blocks_enter`, `pool_count_blocks_enter`, `lane_cap_allows`, `enter_gate`, `mark_exit_fires` + parity |
| `native/blood/policy_guard_kernels.blood`, `scripts/blood/gen-policy-guard-fixtures.ts`, `scripts/blood/parity-policy-guards.ts` | Blood twin: `lane_cap_allows` vs `laneCapAllows` (138 lane-cap rows in the `policy-guards` family) + Lean `lane_cap_*` law replays |
| `native/blood/ops_market_guard_kernels.blood`, `scripts/blood/gen-ops-market-guard-fixtures.ts`, `native/blood/fixtures/ops-market-guard-cases.json`, `scripts/blood/parity-ops-market-guards.ts` | Blood twin (W9): `halt_blocks_enter` + `pool_count_blocks_enter` vs `evaluateRisk` gates 2a/3a (8 + 160 rows in the `ops-market-guards` family) + Lean halt/pool-count law replays |
| `bench/risk-exit-precedence.test.ts` | constructive real-function EXIT-precedence matrix (companion test) |
| `engine/rebalance-count-cap.ts`, `engine/blood-rebalance-count-cap-kernels.ts`, `native/blood/rebalance_count_cap_kernels.blood`, `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `bench/rebalance-count-cap.test.ts`, `bench/lean-parity.test.ts` | lifetime rebalance cap: Lean `rebalance_count_cap_blocked` laws, Blood `rebalance-count-cap` (85 rows), real-code cap matrix + EXIT sovereignty |

Last confirmed in sync at commit: `e1024cb4`.

Blood W8 recheck (2026-12-25): the `policy-guards` family ports
`lane_cap_allows` (138 lane-cap rows); `verify:blood` was green across all
nineteen kernel families and seven frames, and `blood test` passed 163 tests.
Lean/TLA sources unchanged.

Blood W9 recheck (2026-12-25): the `ops-market-guards` family ports
`halt_blocks_enter` and `pool_count_blocks_enter` (8 + 160 rows);
`verify:blood` was green across all twenty-one kernel families and seven
frames, and `blood test` passed 188 tests. Lean/TLA sources unchanged.

Move that commit forward only after re-running `bun run verify:tla` and reading
`PositionsRisk.tla` against the cited `evaluateRisk`/ENTER/EXIT/REBALANCE/
cooldown code to confirm the model still describes it. If a gate moves or a new
hostile gate/position cap appears, update the model and add a buggy control
first.

For bringing this back in line after changes that did not recheck it, use the
user-level `/maintain-formal-verification-skill` skill.
