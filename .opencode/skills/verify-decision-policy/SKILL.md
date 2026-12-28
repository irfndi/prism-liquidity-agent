---
name: verify-decision-policy
description: Check the decision-policy invariants (never exit a positive-carry matured position economically, safety-exit precedence, rotation only out of non-earning positions at a material multiple, supervised-proposal hold layer), the signed version-policy ENTER-only halt (fail-open, non-ENTER never blocked), and the market-stage ENTER posture (crash blocks ENTER only, thin throttles, disabled/unknown fail open) against Policy.tla, VersionPolicy.tla, MarketStage.tla, Lean versionPolicyBlocks*/rebalance-force/market-stage kernels and laws, the Blood `rebalance-force` and `market-stage` parity legs, and the policy suites. Use when touching engine/policy decision selection, shouldHoldForSupervisedApproval, engine/rebalance-policy.ts, engine/version-policy.ts, engine/market-stage-policy.ts, or their call sites in engine/cycle/live-decision-risk.ts.
---

# Verify decision & version policy

## The promise

Two decision tables, both exhaustive over their observation spaces:

**Policy (EXIT/HOLD/ROTATE + supervised layer):**

- Safety exit beats everything: a set capital-protection trigger
  (trailing stop, IL dominance, TVL drain) decides `safety-exit`
  regardless of carry — capital protection is never gated on economics.
- No economic exit on positive carry: an economic exit requires
  `matured` (break-even hold) **and** `carry < 0`. The 2026-11 failure
  (`HOLD_BIAS_ENABLED=false` exiting an earning in-range position on a
  fee/IL dip) is the regression this invariant exists to prevent.
- Rotation only out of a non-positive-carry incumbent, only into a
  challenger whose NET rate beats the incumbent's by `RotationMult`
  (a forecast never beats a real incumbent for free).
- Supervised layer: ENTER/REBALANCE are held for human approval in
  `supervised` mode without an applied approved proposal; EXIT/HOLD are
  never held; `autonomous` mode never applies proposals; a candidate
  action is never promoted to ENTER by the gate.

**Version policy (signed, ENTER-only halt):**

- `versionPolicyBlocksAction` blocks **ENTER only**, and only when the
  policy is enabled, valid (schema + Ed25519 signature), fresh,
  verified, past grace, unoverridden, and the current version is below
  `minSupported`. EXIT/REBALANCE/HOLD/SETTLEMENT/CLAIM/RECONCILE/CLOSE
  are never blocked in any state.
- Every fail-open state (disabled, override, invalid, stale, unverified,
  in grace, supported version, fetch failure) never blocks ENTER.

**Market-stage ENTER posture (Issue #574 Slice 3):**

- `resolveMarketStageEntryPolicy` maps the shadow classifier stage to an
  ENTER-only posture: disabled/unknown/growth/reversal are no-ops; crash blocks
  new ENTERs; thin throttles (raises the measured market fee-APR floor and
  scales ENTER size down, never raising a below-min-ticket size).
- Non-ENTER actions (EXIT/REBALANCE/HOLD/SETTLEMENT/CLAIM/RECONCILE/CLOSE) are
  never blocked by the market-stage gates; unknown stage and unmeasured fees
  fail open; disabled policy is byte-identical to prior behavior.

## The harm if it breaks

An economic exit on positive carry pays a round trip to leave a trade
that was still earning — the 2026-11 live failure. A rotation out of a
positive-carry incumbent swaps a real earner for a forecast. A version
gate that blocks EXIT (or fails closed on a fetch outage) strands
capital behind a policy typo: the box cannot cut losses during the exact
outage the gate was meant to survive. Conversely a gate that never halts
when dated silently runs unsupported code the operators intended to stop.

## Where the property lives

- `ops/backtest/replay/evaluate-pool.ts` + the decision selection in
  `engine/program.ts`: safety → economic → rotate → hold ordering, the
  carry/maturity inputs; `engine/cycle/proposal-dispatch.ts`:
  `shouldHoldForSupervisedApproval` (supervised layer).
- `engine/version-policy.ts`: `evaluateVersionPolicy`,
  `versionPolicyBlocksAction`, `resolveStoredVersionPolicy`,
  `versionPolicyForceHalt`; `engine/update-check.ts` force-update halt.
- Call sites (shared ENTER tail): `engine/cycle/live-decision-risk.ts`,
  which consults `versionPolicyBlocksAction(decision.action, evaluation)`;
  the block must stay action-checked at every tail, never ENTER-assumed.
- Formal:
  - `native/tla/Policy.tla` — invariants `SafetyPrecedence`,
    `NoEconomicExitOnPositiveCarry`, `EconomicExitNeedsMaturity`,
    `NeverRotateOutOfPositiveCarry`, `RotationOnlyIfMateriallyBetter`,
    `SupervisedHoldsWithoutApproval`, `ExitNeverHeldForSupervisedApproval`,
    `AutonomousNeverAppliesProposals`, `NoNonEnterPromotion`,
    `ApprovedProposalReleasesHold`; `PolicyFixed.cfg` (pass),
    `PolicyBuggy.cfg` (`RespectCarry = FALSE` → `NoEconomicExitOnPositiveCarry`).
  - `native/tla/VersionPolicy.tla` — invariants
    `NoNonEnterActionBlocked`, `EnterHaltedWhenDated`,
    `FailOpenNeverBlocksEnter`; `VersionPolicyFixed.cfg` (pass),
    `VersionPolicyExitBlockBuggy.cfg`, `VersionPolicyFailClosedBuggy.cfg`.
  - `native/lean/PrismFormal/Kernels.lean`: `versionPolicyBlocksAction`,
    `versionPolicyBlocksEnter`; 19 `version_policy_*` laws in `Laws.lean`
    (action-exactness iff, per-action never-blocked, each fail-open state);
    rebalance `adjustedRebalanceBenefitCents`, `rebalanceBenefitOk`,
    `rebalanceForceOk` with `rebalance_*` laws in `Laws.lean` (floored
    crystallization debit, strict min-benefit gate, positive-carry force
    requirement).
  - `native/tla/MarketStage.tla` — invariants `NoNonEnterActionBlocked`,
    `CrashBlocksEnterOnly`, `DisabledNeverBlocks`, `UnknownStageNeverBlocks`,
    `GrowthReversalNeverBlocked`, `ThinStageThrottlesOnly`;
    `MarketStageFixed.cfg` (pass), `MarketStageExitBlockBuggy.cfg`,
    `MarketStageUnknownBlocksBuggy.cfg`,
    `MarketStageThinNoThrottleBuggy.cfg`; `engine/market-stage-policy.ts` +
    shared ENTER tail in `engine/cycle/live-decision-risk.ts`;
    `market_stage_entry_action` / `market_stage_blocks_enter` /
    `market_stage_fee_floor_mult_bps` / `market_stage_size_mult_bps` Lean
    kernels + `market_stage_*` laws/pins in `Kernels.lean`/`Laws.lean`.
  - `scripts/tla-verify.sh` registers all five VersionPolicy configs and all
    four MarketStage configs.
  - Blood leg (three-way parity, W8): `native/blood/policy_guard_kernels.blood`
    — `should_hold_for_supervised_approval` (vs
    `shouldHoldForSupervisedApproval`), `rebalance_direction_ok` (vs
    `rebalanceDirectionOk`) and `reshape_due` (vs `redistributionDue`'s inner
    predicate); fixtures `supervised_hold` (16 rows), `rebalance_direction`
    (27 rows) and `reshape_due` (411 rows) in
    `native/blood/fixtures/policy-guard-cases.json` via
    `scripts/blood/parity-policy-guards.ts`; Lean laws replayed in
    `native/blood/kernel_tests.blood`.
  - Blood leg (three-way parity, W11): `native/blood/rebalance_force_kernels.blood`
    — `adjusted_rebalance_benefit_cents` (vs `adjustedRebalanceBenefitUsd`),
    `rebalance_benefit_ok` (strict `>` effective min after the floored
    crystallization debit, with min from `effectiveMinRebalanceNetBenefitUsd`)
    and `rebalance_force_ok` (vs `phase2RebalanceVerdict`'s force branch:
    `forceThreshold > 0 AND recoveryProb <= forceThreshold` AND strictly positive
    carry; a threshold <= 0 disables the force path); fixtures `adjusted_benefit`
    (1,113 rows), `benefit_ok` (953 rows) and `force_ok` (231 rows) in
    `native/blood/fixtures/rebalance-force-cases.json` via
    `scripts/blood/gen-rebalance-force-fixtures.ts` and
    `scripts/blood/parity-rebalance-force.ts`; Lean laws replayed as 10 Blood
    tests in `native/blood/kernel_tests.blood`.
  - Blood leg (three-way parity, W12): `native/blood/market_stage_kernels.blood`
    — `market_stage_entry_action`, `market_stage_blocks_enter`,
    `market_stage_fee_floor_mult_bps` and `market_stage_size_mult_bps` (vs
    `resolveMarketStageEntryPolicy`): disabled/unknown/growth/reversal (and
    out-of-range stage codes) fail open to action 0 with unit multipliers,
    crash blocks ENTER only (action 2), thin throttles (action 1) and clamps
    the fee-floor multiplier to [1x, 10x] bps and the size multiplier to
    [0.05x, 1x] bps; fixtures `native/blood/fixtures/market-stage-cases.json`
    (1,748 rows) via `scripts/blood/gen-market-stage-fixtures.ts` and
    `scripts/blood/parity-market-stage.ts`; Lean laws replayed as 6 Blood tests
    in `native/blood/kernel_tests.blood`.
- Tests: `bench/version-policy.test.ts`, `bench/hold-policy.test.ts`,
  `bench/pool-policy.test.ts`, `bench/rebalance-policy.test.ts`,
  `bench/lean-parity.test.ts` (version-policy kernels where vectorized),
  `bench/program.test.ts` (supervised-hold integration).

## Run the check

```bash
bun run test -- bench/version-policy.test.ts bench/hold-policy.test.ts bench/pool-policy.test.ts bench/rebalance-policy.test.ts bench/program.test.ts && bun run verify:tla && bun run verify:lean
```

Pass: the suites pass, `PolicyFixed`/`VersionPolicyFixed` report `ok`,
each buggy config violates exactly its named invariant, and Lean builds.

- For the Blood twin: `PATH="$HOME/.blood/bin:$PATH" bun run verify:blood`
  agrees on the `market-stage` family (1,748 rows) and `rebalance-force` family
  (2,328 rows) plus all other families/frames (18,345 rows across 25 kernel
  families and 7 frames); `blood check`/`blood lint` are clean and `blood test`
  passes 213 tests including the 6 W12 market-stage law replays and 10 W11
  rebalance law replays.

## If it fails

1. **Read the invariant.** `NoEconomicExitOnPositiveCarry` → the
   economic-exit condition lost its `carry < 0` conjunct (or the
   carry input is floored/clamped positive). `SafetyPrecedence` → a gate
   moved above the safety branch (also see `verify-exit-precedence`).
   `NoNonEnterActionBlocked` → a version-policy call site blocks on
   action-blind `blocksEnter`. `FailOpenNeverBlocksEnter` →
   `evaluateVersionPolicy` treats a failure state as halted.
2. **Confirm against the code.** Both models enumerate decision tables;
   check the real inputs (carry sign, maturity, action enum) still feed
   the table the shape the model assumes — an input-construction bug
   (e.g. clamped carry) looks like a model failure but is not one.
3. **Real break = restore the table.** Never weaken an invariant, delete
   a buggy control, or lower a Lean law. A genuine policy change updates
   TLA + Lean + tests together with the new promise stated here.

## Prove the check still works

The three buggy controls run on every `verify:tla`. Scratch breaks the
suites must catch (revert after): drop `carry < 0` from the economic-exit
condition; block on `blocksEnter` without the action check in
`live-decision-risk.ts`; return halted on fetch failure in
`evaluateVersionPolicy`; hold EXIT for supervised approval.

- Blood scratch break (reverted): changing the benefit gate's strict `<` to
  `<=` in `native/blood/rebalance_force_kernels.blood` turned `verify:blood`
  red on 420 of 2,328 `rebalance-force` rows (exit 1) and failed 2 Blood law
  tests; reverting returns green.
- Market-stage Blood scratch break (reverted): changing the thin size clamp
  floor from `500` to `400` in
  `native/blood/market_stage_kernels.blood` turned `verify:blood market-stage`
  red on 40 of 1,748 rows (exit 1) and failed 1 Blood law test (`market stage
  thin throttles only and clamps multipliers`); reverting returns green.

## Scope and limits

- **Modeled (TLA+)**: exhaustive enumeration of the abstract observation
  (carry, maturity, safety, challenger/incumbent NET, proposal mode ×
  action × approval). Real carry/maturity arithmetic and proposal
  validation are TS-tested.
- **Modeled (Lean)**: the version-policy action kernel (19 laws) and the
  rebalance crystallization debit / benefit / recovery-force kernels
  (`adjustedRebalanceBenefitCents`, `rebalanceBenefitOk`, `rebalanceForceOk` +
  laws); Policy.tla has no Lean twin — its formal claim is the TLA table plus
  the TS suites.
- **Not covered**: proposal structural validation
  (`evaluateAgentProposal` — see `verify-proposals`), signature
  verification cryptography (tested, not proven here), and the
  `verify-exit-precedence` risk-gate ordering (complementary).

## Coverage record

| Covered files                                                                                                                                                                                | Covered symbols                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ops/backtest/replay/evaluate-pool.ts`, `engine/program.ts`, `engine/cycle/proposal-dispatch.ts`                                                                                                    | safety/economic/rotate ordering, `shouldHoldForSupervisedApproval`                                                                                                                                                                                                                             |
| `engine/version-policy.ts`, `engine/update-check.ts`, `engine/cycle/live-decision-risk.ts`                                                                                                   | `evaluateVersionPolicy`, `versionPolicyBlocksAction`, ENTER-tail call sites                                                                                                                                                                                                                    |
| `engine/market-stage-policy.ts`, `engine/market-stage.ts`, `engine/cycle/live-decision-risk.ts`                                                                                              | `resolveMarketStageEntryPolicy`, crash block + thin fee-floor/size gates                                                                                                                                                                                                                       |
| `native/tla/Policy.tla`, `native/tla/VersionPolicy.tla`, `native/tla/MarketStage.tla` + configs, `scripts/tla-verify.sh`                                                                     | 10 + 3 + 6 invariants, fixed pass + 3 + 3 buggy controls                                                                                                                                                                                                                                       |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`                                                                                                                                          | `versionPolicyBlocksAction`/`versionPolicyBlocksEnter` + 19 laws; `market_stage_*` kernels + 20 laws                                                                                                                                                                                           |
| `bench/version-policy.test.ts`, `bench/hold-policy.test.ts`, `bench/pool-policy.test.ts`, `bench/rebalance-policy.test.ts`, `bench/program.test.ts`                                          | real-code companion tests                                                                                                                                                                                                                                                                      |
| `native/blood/policy_guard_kernels.blood`, `scripts/blood/gen-policy-guard-fixtures.ts`, `scripts/blood/parity-policy-guards.ts`                                                             | Blood twin: `supervisedHold`, `rebalanceDirectionOk`, `reshapeDue` (16 + 27 + 411 rows in the `policy-guards` family) + Lean law replays                                                                                                                                                       |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `Main.lean`, `bench/lean-parity.test.ts`                                                                                                | rebalance `adjustedRebalanceBenefitCents`, `rebalanceBenefitOk`, `rebalanceForceOk` + laws/pins/parity vectors                                                                                                                                                                                 |
| `native/blood/rebalance_force_kernels.blood`, `scripts/blood/gen-rebalance-force-fixtures.ts`, `native/blood/fixtures/rebalance-force-cases.json`, `scripts/blood/parity-rebalance-force.ts` | Blood twin (W11): `adjusted_rebalance_benefit_cents` vs `adjustedRebalanceBenefitUsd`, `rebalance_benefit_ok` vs strict adjusted > effective min, `rebalance_force_ok` vs `phase2RebalanceVerdict` force branch (`forceThreshold > 0` AND probability <= threshold AND positive carry; threshold <= 0 disables) (1,113 + 953 + 231 rows in the `rebalance-force` family) + 10 Lean law replays |
| `native/blood/market_stage_kernels.blood`, `scripts/blood/gen-market-stage-fixtures.ts`, `native/blood/fixtures/market-stage-cases.json`, `scripts/blood/parity-market-stage.ts`             | Blood twin (W12): `market_stage_entry_action`, `market_stage_blocks_enter`, `market_stage_fee_floor_mult_bps`, `market_stage_size_mult_bps` vs `resolveMarketStageEntryPolicy` (1,748 rows in the `market-stage` family) + 6 Lean law replays                                                  |

Last confirmed in sync at commit: `66e6640`. Move that marker forward
only after re-running the check and reading both decision tables at
their call sites. New actions entering either table must be added to
the TLA enumerations first.

Recovery-force rebalance guard recheck (2026-12-25): `phase2RebalanceVerdict`
in `engine/rebalance-policy.ts` now requires strictly positive adjusted
forward carry before the recovery-force path may bypass the configured
minimum-benefit floor; non-positive carry is withheld with an explicit
`[recovery-gate] force-rebalance withheld` audit note and falls through to
HOLD/EXIT. The Lean twin `rebalanceForceOk` (+ laws/parity) models the same
positive-carry requirement; `verify:tla` (168 configs) and `verify:lean`
remain green. Last confirmed in sync at commit: `d618623b`.

Blood W8 recheck (2026-12-25): the `policy-guards` family ports
`should_hold_for_supervised_approval`, `rebalance_direction_ok` and
`reshape_due`; `verify:blood` was green across all nineteen kernel families and
seven frames, and `blood test` passed 163 tests. Lean/TLA sources unchanged.

Blood W11 recheck (2026-12-25): the `rebalance-force` family ports
`adjusted_rebalance_benefit_cents`, `rebalance_benefit_ok` and
`rebalance_force_ok` (2,328 rows: 1,123 `adjusted_benefit` + 965 `benefit_ok` +
240 `force_ok`); `verify:blood` is green across all twenty-three kernel families
and seven frames (15,716 rows), `blood check`/`blood lint` are clean, and
`blood test` passes 205 tests. Mutating the strict benefit boundary `<` to `<=`
failed 420 `rebalance-force` rows and 2 Blood law tests (negative control
verified, reverted). Lean and TLA+ sources were unchanged by W11 — the three
kernels + laws already existed and are now replayed in Blood too.

Force-threshold off-switch recheck (2026-12-28): `phase2RebalanceVerdict` now
requires a finite positive `forceThreshold` before the recovery-force branch
may fire — `forceThreshold <= 0` is the operator OFF switch, so a flat-history
pool at `recoveryProb = 0` can no longer force a top-chasing rebalance (the
prism-new LEAN-SOL/PILLY-SOL regression); the ordinary min-benefit gate is
unchanged. `shouldWithholdForceRebalance` likewise emits no telemetry for a
disabled path. The Blood `rebalance-force` fixture generator/parity derive
`force_eligible` with the same positive-threshold predicate and the fixture was
regenerated (2,297 rows: 1,113 + 953 + 231), `verify:blood` is green across all
forty-six parity legs, and the Lean parity test pins the zero-threshold vectors
with `forceEligible=false` (Lean/TLA sources unchanged: the kernel already
models eligibility as an input). `bench/rebalance-policy.test.ts`,
`bench/measured-active-share-forward-rebalance.test.ts`,
`bench/lean-parity.test.ts` and `bench/atomic-rebalance.test.ts` cover the
switch.

Market-stage Slice 3 recheck (2026-12-25): `engine/market-stage-policy.ts` +
shared ENTER tail (`engine/cycle/live-decision-risk.ts`) add crash-block and
thin-throttle ENTER-only gates (default OFF, unknown/unmeasured fail open).
`MarketStage.tla` + 4 configs are registered in `scripts/tla-verify.sh`
(172 configs executed, 0 Java), Lean `market_stage_*` kernels/laws/parity are
green, and `bench/market-stage-policy.test.ts` covers the runtime wiring.
Last confirmed in sync at commit: current branch HEAD.

Blood W12 recheck (2026-12-26): the `market-stage` family ports
`market_stage_entry_action`, `market_stage_blocks_enter`,
`market_stage_fee_floor_mult_bps` and `market_stage_size_mult_bps` (1,748 rows
covering every stage code × enabled, crash-block ENTER-only, thin fee-floor/size
clamps, out-of-range fail-open codes and seeded bps sweeps); `verify:blood` is
green across all twenty-five kernel families and seven frames (18,345 rows),
`blood check`/`blood lint` are clean, and `blood test` passes 213 tests
including the 6 W12 law replays. Mutating the thin size clamp floor from `500`
to `400` failed 40 `market-stage` rows and 1 Blood law test (negative control
verified, reverted). Lean and TLA+ sources were unchanged by W12 — the four
kernels + 20 laws already existed and are now replayed in Blood too.
