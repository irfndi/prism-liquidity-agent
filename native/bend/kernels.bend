import Base

# Kernels: pure strategy/risk/gate math ported from engine/strategy-service.ts
# (clampThreshold, nudgeThreshold, evolveThresholds, computeFeeIlRatio) and
# engine/program.ts (feeIlHardFloorReason, driftHardFloorReason,
# passesMeasuredCandidateGates, fee/IL EXIT, paper accrual guard).
#
# Fixed-point Nat encoding: every ratio/threshold is an integer in hundredths
# (1.00 = 100n). Division floors. This keeps all kernels computable so LAWS
# can be proved by reflexivity — F32 comparisons are uninterpreted axioms in
# Bend 2.0.21 and closed F32 comparisons do not reduce to Bool (verified by
# probe: a bare F32 literal prints, a `{13.92 == 13.92 : Bool}` law errors
# "expected: Bool, observed: F32"). Version note: `bend --help` reports
# 2.0.21 and the launcher offers 2.0.23; the probe above ran on the 2.0.21
# binary at ~/.bend/bend/bin/bend. Re-verify on any version bump.
# TS mapping: feeIl [0.3,3.0] -> [30n,300n], auth [0.1,0.9] -> [10n,90n],
# util [0.05,0.8] -> [5n,80n], MAX_FEE_IL_RATIO 20 -> 2000n, EXIT 0.5 -> 50n.

# Absolute evolution bands (strategy-service.ts MIN_*_EVOLVED_*).
def fee_il_lo() -> Nat:
  30n

def fee_il_hi() -> Nat:
  300n

def auth_lo() -> Nat:
  10n

def auth_hi() -> Nat:
  90n

def util_lo() -> Nat:
  5n

def util_hi() -> Nat:
  80n

def max_fee_il() -> Nat:
  2000n

# clampThreshold: non-finite -> min has no Nat analogue (no NaN); callers pass
# only measured values. Otherwise Math.min(Math.max(v, min), max).
def clamp_thr(+x: Nat, +lo: Nat, +hi: Nat) -> Nat:
  Nat.min(Nat.max(x, lo), hi)

# nudgeThreshold branch on the computed order must live in a helper matching
# on its parameter (Bend forbids match on computed values).
def nudge_go(+cur: Nat, +tgt: Nat, +cap: Nat, ord: Cmp) -> Nat:
  match ord:
    case LT{}:
      Nat.sub(cur, Nat.min(Nat.sub(cur, tgt), cap))
    case GT{}:
      Nat.add(cur, Nat.min(Nat.sub(tgt, cur), cap))
    case EQ{}:
      cur

# nudgeThreshold(current, target, maxChangePct=num/den).
def nudge_thr(+cur: Nat, +tgt: Nat, +num: Nat, +den: Nat) -> Nat:
  nudge_go(cur, tgt, Nat.div(Nat.mul(cur, num), den), Nat.cmp(tgt, cur))

# Evolution target: current * (1 +/- lift), lift = lnum/lden, saturating down.
def evolve_tgt(+cur: Nat, up: Bool, +lnum: Nat, +lden: Nat) -> Nat:
  match up:
    case True{}:
      Nat.add(cur, Nat.div(Nat.mul(cur, lnum), lden))
    case False{}:
      Nat.sub(cur, Nat.div(Nat.mul(cur, lnum), lden))

# evolveThresholds one leg: nudge toward the lift target, then pin to band.
def evolve_thr(+cur: Nat, up: Bool, +lnum: Nat, +lden: Nat, +nnum: Nat, +nden: Nat, +lo: Nat, +hi: Nat) -> Nat:
  clamp_thr(nudge_thr(cur, evolve_tgt(cur, up, lnum, lden), nnum, nden), lo, hi)

# computeFeeIlRatio: il<=0 -> fees>0 ? MAX : 0, else min(fees/il, MAX).
def fee_ratio_zero(fees: Nat) -> Nat:
  match fees:
    case 0n:
      0n
    case 1n+p:
      2000n

def fee_ratio_nz(+fees: Nat, +il: Nat) -> Nat:
  Nat.min(Nat.div(fees, il), 2000n)

def fee_ratio(+fees: Nat, il: Nat) -> Nat:
  match il:
    case 0n:
      fee_ratio_zero(fees)
    case 1n+p:
      fee_ratio_nz(fees, 1n+p)

# feeIlRatioKnown: datapi-only (strategy-service.ts computeMetrics).
def fee_known(datapi: Bool) -> Bool:
  datapi

# [fee-il-gate] ENTER floor: blocks iff protection on AND ratio known AND
# ratio < min. Unknown (modeled) ratios pass through — never vote.
def enter_blocked(il_on: Bool, known: Bool, +ratio: Nat, +floor: Nat) -> Bool:
  Bool.and(il_on, Bool.and(known, Nat.is_lt(ratio, floor)))

# [drift-gate] ENTER predicate: rejects a normal-lane pool whose net drift is
# strictly below the floor magnitude. Sign/magnitude split keeps Nat total:
# (True{}, m) means -m bins. Runner/launch lanes exempt at call site.
def drift_rejects(neg: Bool, +mag: Nat, +floor_mag: Nat) -> Bool:
  Bool.and(neg, Nat.is_lt(floor_mag, mag))

# Fee/IL EXIT: fires iff ratio known AND position mature AND ratio < 0.5.
def fee_exit_fires(known: Bool, mature: Bool, +ratio: Nat) -> Bool:
  Bool.and(known, Bool.and(mature, Nat.is_lt(ratio, 50n)))

# Paper accrual guard: paper mode AND no on-chain pubkey AND datapi source.
def accrual_allowed(paper: Bool, onchain: Bool, datapi: Bool) -> Bool:
  Bool.and(paper, Bool.and(Bool.not(onchain), datapi))

# TA-exhaustion EXIT confluence (thirteenth-wave spec, `engine/ta-exhaustion.ts`
# target): fires iff RSI(2) is overbought AND (close above BB-upper OR first
# MACD-green histogram). The TS side computes RSI/BB/MACD from
# `pool_snapshots.current_price` history and passes three bools here — the
# kernel is the pure AND/OR gate, so F32 indicator math never enters Bend.
# Fail-open cold start lives at the call site (fewer than
# `TA_EXHAUSTION_MIN_POINTS` history rows -> no vote, like drift).
def ta_exhausted(rsi_overbought: Bool, above_bb_upper: Bool, macd_first_green: Bool) -> Bool:
  Bool.and(rsi_overbought, Bool.or(above_bb_upper, macd_first_green))

# [ta-gate] bear-lane ENTER damper (engine/ta-signals.ts): blocks iff the
# gate is enabled AND the signal is known AND (extended top OR broken
# support). TS computes %B/Supertrend/Fib from daily bars and passes four
# bools — F32 indicator math never enters Bend. Cold start (known=False)
# and disabled never block; EXIT precedence is untouched (ENTER-only).
def ta_enter_blocked(enabled: Bool, known: Bool, extended_top: Bool, broken_support: Bool) -> Bool:
  Bool.and(enabled, Bool.and(known, Bool.or(extended_top, broken_support)))

# Pure-bool exit-order gate (no soak touch, NOT wired into
# `checkDeterministicExits`): TP-ladder hit wins over TA-exhaustion, which
# wins over any loss-side signal. Takes the three branch verdicts
# precomputed — the kernel is the precedence chain, so no exit semantics
# enter Bend beyond bool order. Fail-open cold start lives at the call site.
def exit_order(tp_hit: Bool, ta_hit: Bool, loss_hit: Bool) -> Nat:
  match tp_hit:
    case True{}:
      1n
    case False{}:
      match ta_hit:
        case True{}:
          2n
        case False{}:
          match loss_hit:
            case True{}:
              3n
            case False{}:
              0n

# Capital-protection EXIT: fires on the danger signal alone — the confidence
# argument is accepted and dropped, so no confidence value can block it.
def capital_exit(danger: Bool, +conf: Nat) -> Bool:
  danger

# URANUS-class loss-magnitude floor: mark PnL ≤ -(deposit × pct). All legs are
# fixed-point Nat in hundredths of USD (cents-as-Nat: $30.00 = 3000n). `pnl`
# is a (negative?, magnitude) pair like drift — (True{}, m) means -$m — so
# the at-or-below direction keeps its meaning without signed ints.
# The floor magnitude is PRECOMPUTED by the host (deposited × min(pct,1), in
# cents, native f64) rather than multiplied here: Bend's Nat is unary, so
# `Nat.mul(100000n, 35n)` builds 3.5M successor nodes and a probe takes
# 20-50s (measured). The kernel owns the proven COMPARISON — the at-or-below
# direction is what `loss_cap_danger` and its tighter-cap twin both consult,
# so the law pins one predicate instead of two Rust call sites. Arithmetic
# stays native f64, same as `loss_cap_danger` (position-loss-cap.ts:22-40).
# Exact-boundary parity with loss_cap_danger_guards: deposit 1000.00,
# pnl -35.00 → floor 35000n-cents → fires; pnl -34.99 → holds.
# URANUS-SOL 2026-09-20 legs: deposit $30.00, realized -$8.15 = 27.17% mark
# loss, floor at 35% = $10.50 → 815n < 1050n → HOLDS (the cap never should
# have fired; the trailing-stop 10% breach owns that close).
def loss_magnitude_fires(pnl_neg: Bool, +pnl_mag: Nat, +floor_mag: Nat) -> Bool:
  match pnl_neg:
    case True{}:
      Nat.is_le(floor_mag, pnl_mag)
    case False{}:
      False{}

# Dust-cleanup EXIT arm (program.ts isDustExit): REAL mark STRICTLY below the
# dust threshold, threshold > 0. `mark`/`floor` are Nat cents; `floor_on`
# projects `dustExitUsd > 0` at the call site. Zero-disabled arm lives here
# (not at the call site) so the law can pin it: a disabled floor never fires.
def dust_exit_fires(floor_on: Bool, +mark: Nat, +floor: Nat) -> Bool:
  Bool.and(floor_on, Nat.is_lt(mark, floor))

# ── PnL accounting (position lifecycle) ───────────────────────────────────
# Ported from engine/adapter-service.ts `netWithdrawnUsd` /
# `computeEntryOverheadUsd` and engine/pnl.ts `computeRealizedPnlUsd`.
# Units: whole US cents (Nat). $19.88 is 1988n. Same fixed-point discipline as
# the strategy kernels; the host keeps f64 dollars, the kernel owns the
# PROVEN identity.
#
# Why it exists (live forensics 2026-11-26): entry measured the deposit only,
# exit measured the whole wallet delta (which includes the rent refund for the
# position, its bin arrays and its ATAs). A dead-flat round trip therefore
# booked `rent` as profit — +16% on a $20 position — and the rolling halt
# never armed. These kernels are the fix's contract.

# Deposit-only realized value for an exit: measured gross back minus the cash
# the entry spent beyond its deposit. Saturating Nat.sub IS the max(0, …)
# floor: overhead larger than the withdrawal yields 0, never a negative one.
def net_withdrawn(+gross_c: Nat, +overhead_c: Nat) -> Nat:
  Nat.sub(gross_c, overhead_c)

# Realized PnL as an unsigned magnitude plus a direction, because Bend's Nat
# has no negatives. `realized_gain_c` is what is left after covering the cost
# basis; `realized_loss_c` is the shortfall. Exactly one is non-zero.
def realized_gain_c(
  +gross_c: Nat, +overhead_c: Nat, +prior_fees_c: Nat, +rewards_c: Nat, +deposit_c: Nat,
) -> Nat:
  Nat.sub(
    Nat.add(Nat.add(net_withdrawn(gross_c, overhead_c), prior_fees_c), rewards_c),
    deposit_c,
  )

def realized_loss_c(
  +gross_c: Nat, +overhead_c: Nat, +prior_fees_c: Nat, +rewards_c: Nat, +deposit_c: Nat,
) -> Nat:
  Nat.sub(
    deposit_c,
    Nat.add(Nat.add(net_withdrawn(gross_c, overhead_c), prior_fees_c), rewards_c),
  )

# Net realized PnL with the CLOSE-cost leg (settlement + execution costs the
# exit debits after measuring the withdrawal — engine/pnl.ts
# `computeNetRealizedPnlUsd`, whose settlementCostUsd + executionCostUsd sum
# is the host-supplied `close_costs_c` precomputed floor). The pre-existing
# gain/loss pair above has NO cost leg: a flat round trip nets exactly the
# close costs here, never zero — costs are never silent-zero in the proved
# identity (Ledger-fixed `SubtractOverhead` shape, extended). Totals form
# (in = gross+fees+rewards, out = overhead+costs+deposit) with NO
# intermediate saturation, so it matches the TS float identity exactly even
# when debits exceed the withdrawal.
def realized_net_gain_c(
  +gross_c: Nat, +overhead_c: Nat, +close_costs_c: Nat,
  +prior_fees_c: Nat, +rewards_c: Nat, +deposit_c: Nat,
) -> Nat:
  Nat.sub(
    Nat.add(Nat.add(gross_c, prior_fees_c), rewards_c),
    Nat.add(Nat.add(overhead_c, close_costs_c), deposit_c),
  )

def realized_net_loss_c(
  +gross_c: Nat, +overhead_c: Nat, +close_costs_c: Nat,
  +prior_fees_c: Nat, +rewards_c: Nat, +deposit_c: Nat,
) -> Nat:
  Nat.sub(
    Nat.add(Nat.add(overhead_c, close_costs_c), deposit_c),
    Nat.add(Nat.add(gross_c, prior_fees_c), rewards_c),
  )

# Rolling realized-PnL halt: arms strictly BELOW the threshold. The bug's
# damage was not this predicate — it was feeding it rent-inflated input.
def halt_armed(+rolling_neg: Bool, +rolling_mag: Nat, +threshold_mag: Nat) -> Bool:
  match rolling_neg:
    case True{}:
      Nat.is_gt(rolling_mag, threshold_mag)
    case False{}:
      False{}

# Break-even hold in whole DAYS from round-trip cost and fee APR, both in
# basis points: days = cost_bps * 365 / apr_bps (floored).
def break_even_days(+cost_bps: Nat, +apr_bps: Nat) -> Nat:
  Nat.div(Nat.mul(cost_bps, 365n), apr_bps)

# Entry cost basis gap: cash that left the wallet beyond the deposit.
def entry_overhead_c(+spent_c: Nat, +deposit_c: Nat) -> Nat:
  Nat.sub(spent_c, deposit_c)

# ── TA-exhaustion projected P&L + policy (#237) ─────────────────────────────
# Ported from engine/ta-exhaustion.ts `taExhaustionNetPnlUsd`,
# `taExhaustionPnlGateSatisfied`, `taExhaustionVote` and the reasoning label.
# Units: whole US cents (Nat), same as the PnL block above. Nat has no
# negatives, so the projected net is a gain/loss magnitude pair; exactly one is
# non-zero. Unknown inputs (fallback mark, unreadable pending fees) are a Bool
# `known` that zeroes the label — the TS returns NaN, never a fabricated 0.
#
# The label is 0n = projected P&L unknown, 1n = losing position,
# 2n = profit-exhaustion. A break-even net (loss 0) labels profit, matching the
# TS `netPnlUsd >= 0` condition.

# Projected income the close credits: mark + claimed fees/rewards + pending
# swap fees + pending LM rewards.
def ta_income_c(
  +mark_c: Nat, +fees_c: Nat, +rewards_c: Nat,
  +pending_fees_c: Nat, +pending_rewards_c: Nat,
) -> Nat:
  Nat.add(
    Nat.add(mark_c, fees_c),
    Nat.add(rewards_c, Nat.add(pending_fees_c, pending_rewards_c)),
  )

# Projected outgo the close debits: basis + prior paper rebalance + close costs.
def ta_outgo_c(+deposit_c: Nat, +rebalance_c: Nat, +close_c: Nat) -> Nat:
  Nat.add(deposit_c, Nat.add(rebalance_c, close_c))

def ta_gain_c(
  +mark_c: Nat, +fees_c: Nat, +rewards_c: Nat,
  +pending_fees_c: Nat, +pending_rewards_c: Nat,
  +deposit_c: Nat, +rebalance_c: Nat, +close_c: Nat,
) -> Nat:
  Nat.sub(
    ta_income_c(mark_c, fees_c, rewards_c, pending_fees_c, pending_rewards_c),
    ta_outgo_c(deposit_c, rebalance_c, close_c),
  )

def ta_loss_c(
  +mark_c: Nat, +fees_c: Nat, +rewards_c: Nat,
  +pending_fees_c: Nat, +pending_rewards_c: Nat,
  +deposit_c: Nat, +rebalance_c: Nat, +close_c: Nat,
) -> Nat:
  Nat.sub(
    ta_outgo_c(deposit_c, rebalance_c, close_c),
    ta_income_c(mark_c, fees_c, rewards_c, pending_fees_c, pending_rewards_c),
  )

# Provenance: a real on-chain mark AND readable pending fees/rewards AND a
# measured entry overhead AND no transfer-fee leg (the close withdraws net
# amounts, so a fee leg makes the gross mark unknown). Any unknown makes the
# projection unknown (the TS returns NaN; a live close without overhead books
# NULL realized).
def ta_known(
  mark_known: Bool, pending_known: Bool, overhead_known: Bool, net_known: Bool,
) -> Bool:
  Bool.and(mark_known, Bool.and(pending_known, Bool.and(overhead_known, net_known)))

# 0n unknown / 1n losing / 2n profit-exhaustion (net >= 0).
def ta_label(+loss_c: Nat, known: Bool) -> Nat:
  match loss_c:
    case 0n:
      match known:
        case False{}:
          0n
        case True{}:
          2n
    case 1n+p:
      match known:
        case False{}:
          0n
        case True{}:
          1n

# Non-negative projected P&L requires a KNOWN projection with zero loss.
def ta_nonnegative(known: Bool, +loss_c: Nat) -> Bool:
  match known:
    case False{}:
      False{}
    case True{}:
      match loss_c:
        case 0n:
          True{}
        case 1n+p:
          False{}

# TA_EXHAUSTION_REQUIRE_NONNEGATIVE_PNL: off -> always true; on -> nonnegative
# OR a MEASURED fee/IL at/above the floor. Unknown (modeled) ratios can never
# satisfy the alternative leg.
def ta_pnl_gate(
  require: Bool, nonnegative: Bool, ratio_known: Bool, +ratio: Nat, +floor: Nat,
) -> Bool:
  match require:
    case False{}:
      True{}
    case True{}:
      Bool.or(nonnegative, Bool.and(ratio_known, Nat.is_le(floor, ratio)))

# TA_EXHAUSTION_MIN_HOLD_MS: at/above the floor passes; floor 0 always passes.
def ta_hold_ok(+age_ms: Nat, +min_hold_ms: Nat) -> Bool:
  Nat.is_le(min_hold_ms, age_ms)

# TA_EXHAUSTION_RSI_THRESHOLD: strict overbought (rsi > threshold). A threshold
# of 100 can never trip because RSI <= 100.
def ta_rsi_trips(+rsi: Nat, +threshold: Nat) -> Bool:
  Nat.is_lt(threshold, rsi)

# Full TA vote: enabled AND mature AND confluence AND P&L policy.
def ta_vote(enabled: Bool, hold_ok: Bool, confluent: Bool, pnl_ok: Bool) -> Bool:
  Bool.and(enabled, Bool.and(hold_ok, Bool.and(confluent, pnl_ok)))
# ── Selection + evolution ────────────────────────────────────────────────
# The market gate is the door to every lane: a floor that rejects everything
# silently turns the agent off, and a floor relaxed during tuning must never
# un-admit a pool that already qualified. These kernels pin both directions.

# One admission floor (TVL, fees24h, volume24h, holders all reduce to this).
def pool_admitted(+value: Nat, +floor: Nat) -> Bool:
  Nat.is_ge(value, floor)

# How many pools actually get scanned: ranked ∩ TOP_K ∩ MAX_POOLS.
def active_count(+ranked: Nat, +top_k: Nat, +max_pools: Nat) -> Nat:
  Nat.min(Nat.min(ranked, top_k), max_pools)

# ── Dynamic hold ─────────────────────────────────────────────────────────
# How long a position must live before an ECONOMIC exit may fire, from its
# own realized fee rate. A fixed age gate is wrong for both a 30,000% pool
# (round trip covered in minutes) and a 40% pool (needs days).
#
# Units: cost and fees in whole cents, time in whole HOURS. Bend's Nat is
# unary, so a seconds encoding (500 x 864000) would build 4.3e8 successor
# nodes and never finish; hours keep the same identity computable.
#   hold_h = roundTripCost_c * age_h / accruedFees_c
def break_even_hold_h(+cost_c: Nat, +age_h: Nat, +fees_c: Nat) -> Nat:
  Nat.div(Nat.mul(cost_c, age_h), fees_c)

# The gate actually used: the measured hold when it is known (non-zero),
# else the configured fallback. `nonzero` carries the comparison (Bend cannot
# match on a computed value). No cap: capping re-imposes the fixed gate.
def maturity_gate_s(+measured_s: Nat, +fallback_s: Nat, nonzero: Bool) -> Nat:
  match nonzero:
    case True{}:
      measured_s
    case False{}:
      fallback_s

# An OPTIONAL ceiling for callers that want one (min is the only added rule).
def maturity_gate_capped_s(+measured_s: Nat, +cap_s: Nat) -> Nat:
  Nat.min(measured_s, cap_s)

# ── Entry momentum (normal / market lane) ────────────────────────────────
# Ported from engine/strategy-service.ts `entryMomentumBoost` and
# `normalEntryConfidence`.
#
# Fixed-point unit is THOUSANDTHS (0.565 = 565n, 0.05 = 50n, fee/IL 1.20 =
# 1200n). Hundredths was not enough: a pool 2 bins into a 20-bin reference at
# the default 0.05 weight earns 0.005 of confidence, which truncates to zero at
# hundredths (2 x 5 / 20 = 0) and made the kernel disagree with the TS source
# on any sub-unit drift. The repo's own parity rule is that the kernel proves
# the same number as the source of truth, so the unit is 10x finer.
#
# `neg` carries the drift sign (Bend's Nat cannot hold it). A negative drift
# contributes ZERO: there is no credit for falling prices. `ref = 0` is the
# unknown-reference case, which contributes zero rather than dividing.
#
# The division ROUNDS to nearest, not down: `drift x weight / ref` at 1 x 50 / 20
# is 0.0025 and TS rounds it to 3 thousandths, while flooring said 2. Both the
# +1-bin and the +2-bin cases sit on this boundary, so flooring silently broke
# parity on the smallest momentum the gate will ever see.
def round_div(+num: Nat, +den: Nat) -> Nat:
  Nat.div(Nat.add(num, Nat.div(den, 2n)), den)

def momentum_scaled(neg: Bool, +drift: Nat, +ref: Nat, +weight_milli: Nat) -> Nat:
  match neg:
    case True{}:
      0n
    case False{}:
      match ref:
        case 0n:
          0n
        case 1n+p:
          round_div(Nat.mul(Nat.min(drift, 1n+p), weight_milli), 1n+p)

# normalEntryConfidence: min(0.500 + feeIlRatio x 0.05 + momentum, 0.850).
#
# The two contributions are combined BEFORE the single rounding. Rounding them
# separately and adding made feeIl 1.25 with 1 bin of drift return 566 while
# `normalEntryConfidence` returns 0.565: each half-up rounded up, and the
# fractional part of the drift disappeared twice.
#
#   milli = 500 + (feeMilli x ref + clamp(drift, ref) x weightMilli x 20) / (20 x ref)
#
# `fee_il_milli` is clamped at 7000 (fee/IL 7.0) first: at 7.0 the fee term alone
# is 0.350, so `500 + 350` is the 850 ceiling and momentum cannot matter.
# Clamping keeps `Nat.mul` small — unary arithmetic, and 20_000 fee x 20
# reference builds 400k nodes for a number the ceiling discards anyway.
def conf_ceiling_fee_milli() -> Nat:
  7000n

def conf_flat(+fee_il_milli: Nat) -> Nat:
  Nat.min(
    Nat.add(500n, round_div(Nat.min(fee_il_milli, conf_ceiling_fee_milli()), 20n)),
    850n,
  )

# NOTE on exact halves: this kernel rounds the exact rational. The TS reference
# carries IEEE-754 error, so an input whose exact result sits on .5 can land
# just below it in JS (`0 + 0.0025` is 0.0024999... there) and `Math.round`
# floors it. Those inputs are excluded from the parity vectors on purpose; a
# law cannot encode a floating-point representation choice, and the money-path
# decisions this gate informs turn on 0.65, not on the last thousandth.

# `neg` is matched before `ref`: Bend cannot match a binder that follows an
# earlier match in the same definition.
def normal_conf_milli(+fee_il_milli: Nat, neg: Bool, +drift: Nat, +ref: Nat, +weight_milli: Nat) -> Nat:
  match neg:
    case True{}:
      conf_flat(fee_il_milli)
    case False{}:
      match ref:
        case 0n:
          conf_flat(fee_il_milli)
        case 1n+r:
          Nat.min(
            Nat.add(
              500n,
              round_div(
                Nat.add(
                  Nat.mul(Nat.min(fee_il_milli, conf_ceiling_fee_milli()), 1n+r),
                  Nat.mul(Nat.min(drift, 1n+r), Nat.mul(weight_milli, 20n)),
                ),
                Nat.mul(20n, 1n+r),
              ),
            ),
            850n,
          )

# Evolution may move a threshold, but a hard safety floor still bounds it:
# `evolveThresholds` clamps to the band, then the safety floor applies.
def with_hard_floor(+evolved: Nat, +hard_floor: Nat) -> Nat:
  Nat.max(evolved, hard_floor)

# ── Candidate gates + provenance-aware confidence (replay parity) ─────────
# Ported from engine/strategy-service.ts `passesMeasuredCandidateGates`,
# the unmeasured branch of `entryConfidenceForMetrics`, and
# `laneConfidenceFromMetrics`. Milli units (thousandths) as above. The
# modeled fee/IL ratio never votes: unknown fees skip the ratio leg, and
# unmeasured confidence derives from known signals only.

def candidate_fee_leg(fees_known: Bool, +ratio_milli: Nat, +min_milli: Nat) -> Bool:
  match fees_known:
    case True{}:
      Nat.is_gt(Nat.mul(ratio_milli, 2n), Nat.mul(min_milli, 3n))
    case False{}:
      True{}

def candidate_gates(
  fees_known: Bool, +ratio_milli: Nat, +min_milli: Nat,
  vol_known: Bool, +auth_milli: Nat,
  bin_known: Bool, +bin_util_milli: Nat,
  +tvl_usd: Nat, +min_tvl_usd: Nat,
) -> Bool:
  Bool.and(
    candidate_fee_leg(fees_known, ratio_milli, min_milli),
    Bool.and(
      Bool.and(vol_known, Nat.is_gt(auth_milli, 800n)),
      Bool.and(
        Bool.and(bin_known, Nat.is_gt(bin_util_milli, 400n)),
        Nat.is_gt(tvl_usd, Nat.mul(min_tvl_usd, 2n)),
      ),
    ),
  )

def known_conf_vol_term(vol_known: Bool, +auth_milli: Nat) -> Nat:
  match vol_known:
    case True{}:
      Nat.add(100n, round_div(Nat.sub(auth_milli, 800n), 4n))
    case False{}:
      0n

def known_conf_bin_term(bin_known: Bool, +bin_util_milli: Nat) -> Nat:
  match bin_known:
    case True{}:
      Nat.add(50n, round_div(bin_util_milli, 10n))
    case False{}:
      0n

def confidence_from_known(
  vol_known: Bool, +auth_milli: Nat,
  bin_known: Bool, +bin_util_milli: Nat,
  neg: Bool, +drift: Nat, +ref: Nat, +boost_milli: Nat,
) -> Nat:
  Nat.min(
    Nat.add(
      Nat.add(
        Nat.add(500n, known_conf_vol_term(vol_known, auth_milli)),
        known_conf_bin_term(bin_known, bin_util_milli),
      ),
      momentum_scaled(neg, drift, ref, boost_milli),
    ),
    850n,
  )

def lane_conf(
  measured: Bool, +ratio_milli: Nat, +base_milli: Nat, +slope_milli: Nat, +cap_milli: Nat,
) -> Nat:
  match measured:
    case True{}:
      Nat.min(
        Nat.add(base_milli, round_div(Nat.mul(ratio_milli, slope_milli), 1000n)),
        cap_milli,
      )
    case False{}:
      base_milli

# ── Equity trailing stop ────────────────────────────────────────────────────
# Ports: launch-helpers.ts trailingEquityUsd + computeTrailingDrawdown, and
# program.ts checkTrailingStopExit (launch exemption + confirm-cycle counter).
# Money is in CENTS, fractions in MILLI (the conf-kernel convention).
#
# equity = mark + max(0, fees+rewards - recompounded) — Nat.sub saturates, so
# recompounded >= banked contributes zero and equity never drops below mark.
# The peak is the EQUITY peak (highestValueUsd tracks equity live), ratcheted
# by the caller on PRE-accrual equity before the drawdown check.
#
# Money inputs are whole cents: TS monies are floats, so sub-cent inputs can
# differ by a cent between per-term Bend rounding and the TS float sum
# (e.g. mark 10.0049 + banked 0.0049 → TS rounds the total to 1001c). Parity
# vectors use exact cents; the kernels model the cent-quantized policy.
def equity_cents(+mark_c: Nat, +banked_c: Nat, +recomp_c: Nat) -> Nat:
  Nat.add(mark_c, Nat.sub(banked_c, recomp_c))

def equity_peak_c(+highest_c: Nat, +equity_c: Nat) -> Nat:
  Nat.max(highest_c, equity_c)

# Drawdown vs the peak in milli, rounded to nearest (round_div). TS computes
# the float ratio; exact .5 milli results can differ by one unit in IEEE-754
# (same documented caveat as the conf kernels) — parity vectors avoid them.
# QUANTIZATION BAND: milli rounding followed by trailing_fires' strict >
# flips breach decisions in (threshold, threshold + 0.05pp] vs the TS float
# compare (e.g. peak 10000c, equity 8996c: TS DD 10.04% breaches a 10% stop;
# milli rounds to 100 → no fire). The runtime kernel uses the float compare;
# these kernels model the policy at milli resolution — laws pin the band
# edge (drawdown_milli_quantizes_down_to_threshold) so it stays explicit.
# Equity above the peak clamps to 0 (TS goes negative; breached=false either
# way, which is the only consumer).
def drawdown_below_peak(above_peak: Bool, +highest_c: Nat, +equity_c: Nat) -> Nat:
  match above_peak:
    case True{}:
      0n
    case False{}:
      round_div(Nat.mul(Nat.sub(highest_c, equity_c), 1000n), highest_c)

def drawdown_milli(+highest_c: Nat, +equity_c: Nat) -> Nat:
  match highest_c:
    case 0n:
      0n
    case 1n+h:
      drawdown_below_peak(Nat.is_gt(equity_c, highest_c), highest_c, equity_c)

# Confirm-cycle counter: a non-breaching cycle RESETS the count (live deletes
# the map entry); a breaching cycle increments it. The caller passes the count
# INCLUDING the current cycle to trailing_fires.
def next_breach_count(breached: Bool, +prev: Nat) -> Nat:
  match breached:
    case True{}:
      Nat.add(prev, 1n)
    case False{}:
      0n

# Fire condition: launch positions are EXEMPT (their own drawdown lifecycle
# owns the downside); otherwise strict drawdown > threshold AND the confirmed
# breach count has reached the required cycles.
def trailing_fires(
  is_launch: Bool, +dd_milli: Nat, +threshold_milli: Nat, +breaches: Nat, +required: Nat,
) -> Bool:
  Bool.and(
    Bool.not(is_launch),
    Bool.and(Nat.is_gt(dd_milli, threshold_milli), Nat.is_ge(breaches, required)),
  )

# ── TA maturity floor (hold-policy resolveTaMaturityFloorMs) ───────────────
# Money in CENTS, time in HOURS (Bend Nat is unary; ms/usd floats would
# explode the prover). Composition mirrors program.ts taPolicy:
#
# QUANTIZATION BAND (same caveat class as drawdown_milli): break-even is
# round_div to whole hours and money rounds to cents, so outside
# hour/cent-exact inputs the kernel can differ from the TS ms/float value
# by up to ~0.5h + cent rounding (e.g. accrued $3.00 / RT $1.00 at 1h: TS
# floor 20min, kernel round_div(100,300)=0h — pinned by
# ta_maturity_subhour_rounds_to_zero). Sub-cent money (accrued=RT=$0.004)
# rounds both sides to 0c -> RT=0 branch -> fallback, while TS computes a
# 6h break-even (pinned by ta_maturity_subcent_rounds_to_fallback). The
# runtime kernel (evaluate-pool) uses the real TS functions; these kernels
# model the policy at hour/cent resolution.
#   floor off -> static hold
#   accrued < roundtrip -> max(static, fallback)         [cliff guard]
#   accrued >= roundtrip -> max(static, break-even)      [roundtrip*age/accrued]
#   unmeasurable (age 0 or roundtrip 0) -> fallback branch of the above.
def ta_maturity_rt_h(+accrued_c: Nat, +roundtrip_c: Nat, +age_h: Nat, +fallback_h: Nat) -> Nat:
  match roundtrip_c:
    case 0n:
      fallback_h
    case 1n+r:
      round_div(Nat.mul(roundtrip_c, age_h), accrued_c)

def ta_maturity_dynamic_h(+accrued_c: Nat, +roundtrip_c: Nat, +age_h: Nat, +fallback_h: Nat) -> Nat:
  match age_h:
    case 0n:
      fallback_h
    case 1n+a:
      ta_maturity_rt_h(accrued_c, roundtrip_c, age_h, fallback_h)

def ta_maturity_ge(
  covered: Bool, +accrued_c: Nat, +roundtrip_c: Nat, +age_h: Nat, +fallback_h: Nat, +static_h: Nat,
) -> Nat:
  match covered:
    case False{}:
      Nat.max(static_h, fallback_h)
    case True{}:
      Nat.max(static_h, ta_maturity_dynamic_h(accrued_c, roundtrip_c, age_h, fallback_h))

def ta_maturity_h(
  floor_on: Bool, +accrued_c: Nat, +roundtrip_c: Nat, +age_h: Nat, +fallback_h: Nat, +static_h: Nat,
) -> Nat:
  match floor_on:
    case False{}:
      static_h
    case True{}:
      ta_maturity_ge(
        Nat.is_ge(accrued_c, roundtrip_c), accrued_c, roundtrip_c, age_h, fallback_h, static_h,
      )

# ── Yield-regression predicate (hold-policy yieldRegressionFires) ──────────
# APRs in MILLI-percent, threshold in milli-fraction (500n = 0.5). Fires iff
# entry > 0 AND current > 0 AND current*1000 < entry*pct (strict, mirroring
# the TS `<`). The maturity gate is ta_maturity_dynamic_h above
# (resolveExitMaturityMs core: break-even, or fallback when unmeasurable)
# WITHOUT the TA cliff guard — live yield maturity uses
# economicExitMature = age >= resolveExitMaturityMs directly, so a
# near-zero-accrual position gets the full exploded break-even there,
# unlike the TA floor. Do not compose ta_maturity_h for yield.
#
# QUANTIZATION: inputs are whole milli-percent. Sub-milli TS values round
# (4999.6 -> 5000 holds here, fires in TS) and realistic runner APRs
# (2,628% = 2,628,000 milli) exceed comfortable unary proof sizes — laws
# pin the small-value domain; pct_milli = 0 pins the disable case.
# ta_maturity_dynamic_h domain: accrued > 0 whenever reached via
# ta_maturity_h's coverage branch (accrued >= roundtrip > 0) or via the
# yield maturity composition on measured prints; a direct accrued=0 call
# divides by zero (Bend Nat.div is total, yields 0) while TS
# resolveExitMaturityMs returns the fallback — outside the modeled domain,
# never reached on composed paths.
def yield_regression_fires(
  +current_milli: Nat, +entry_milli: Nat, +pct_milli: Nat,
) -> Bool:
  Bool.and(
    Nat.is_gt(entry_milli, 0n),
    Bool.and(
      Nat.is_gt(current_milli, 0n),
      Nat.is_lt(Nat.mul(current_milli, 1000n), Nat.mul(entry_milli, pct_milli)),
    ),
  )

# ── Expected-profit ENTER gate (BR10) ───────────────────────────────────────
# The decision frontier only (the expected-value arithmetic itself —
# stable-window selection, concentration share, velocity — stays in TS
# fee-capture, like activeShareEstimate which has no Bend twin): blocks
# iff measurable AND gross <= roundtrip cost + min-net allowance, mirroring
# live `expected == null || expected > minNet` pass condition exactly
# (frontier equality BLOCKS). Money in whole CENTS.
def expected_profit_blocks(
  measurable: Bool, +gross_c: Nat, +cost_c: Nat, +min_net_c: Nat,
) -> Bool:
  Bool.and(
    measurable,
    Nat.is_le(gross_c, Nat.add(cost_c, min_net_c)),
  )

# Volume-authenticity EXIT (BR11): fires iff volume is measured AND the
# authenticity score is strictly below the threshold. Milli units
# (700n = 0.7 live default). Maturity does NOT gate this exit live.
def volume_auth_fires(measured: Bool, +auth_milli: Nat, +threshold_milli: Nat) -> Bool:
  Bool.and(measured, Nat.is_lt(auth_milli, threshold_milli))

# Normal-lane open-position cap (AX-I): allows iff the cap is disabled
# (0, encoded cap < 1n) OR the lane is below the cap. Counts are positions.
def lane_cap_allows(+open_n: Nat, +cap_n: Nat) -> Bool:
  Bool.or(Nat.is_lt(cap_n, 1n), Nat.is_lt(open_n, cap_n))

def main() -> Nat:
  clamp_thr(1392n, 30n, 300n)
